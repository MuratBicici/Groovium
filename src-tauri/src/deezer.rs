//! Similar artists and their best-known songs, from Deezer.
//!
//! The station's artist path: what it asks when a song itself is not known.
//! It was Last.fm's `artist.getSimilar` and `artist.getTopTracks`, and Deezer
//! answers both questions in the same shape — ten similar artists, an artist's
//! five most played — with no key, in a few kilobytes and a third of a second.
//!
//! ListenBrainz can answer them too, and still does when Deezer does not know
//! an artist (see `listenbrainz_artist_candidates`). But its answer to the
//! second question is an artist's whole catalogue, most of a megabyte, and
//! eight of those made the path take nine seconds where this takes about one.
//!
//! Deezer's API is public and keyless, and allows fifty requests in five
//! seconds. A path is at most eleven.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use serde::Deserialize;

use crate::listenbrainz::{
    endpoint, fetch, first_artist, name_key, rank_factor, SimilarTrack, ARTISTS_TO_MINE,
    SIMILAR_ARTIST_LIMIT, TOP_TRACKS_CONCURRENCY, TOP_TRACKS_LIMIT,
};

const API_ROOT: &str = "https://api.deezer.com/";

/// How many songs the artist's radio is asked for, as the last resort.
const RADIO_LIMIT: usize = 25;

/// How much each place down Deezer's list of similar artists costs.
///
/// Deezer gives the list in order but without Last.fm's scores, so a score is
/// made from the place: the closest at 1, the tenth at a little over a half.
const PLACE_PENALTY: f64 = 0.05;

/// One page of anything, or Deezer's reason for not giving it.
///
/// Deezer answers a refusal — over its quota, an unknown id — with 200 and an
/// `error` object, so the status alone says everything is fine.
#[derive(Deserialize)]
struct Page<T> {
    #[serde(default = "Vec::new")]
    data: Vec<T>,
    error: Option<Refusal>,
}

#[derive(Deserialize)]
struct Refusal {
    message: Option<String>,
}

#[derive(Deserialize, Clone, Debug)]
struct Artist {
    id: u64,
    name: String,
}

#[derive(Deserialize)]
struct Track {
    title: String,
    /// The title without its version: "DARE", not "DARE (feat. Shaun Ryder)".
    title_short: Option<String>,
    artist: Artist,
}

impl Track {
    fn name(&self) -> String {
        match self.title_short.as_deref().map(str::trim) {
            Some(short) if !short.is_empty() => short.to_owned(),
            _ => self.title.clone(),
        }
    }
}

fn page<T: for<'a> Deserialize<'a>>(body: &str) -> Result<Vec<T>, String> {
    let page: Page<T> = serde_json::from_str(body).map_err(|e| format!("Unexpected response from Deezer: {e}"))?;
    if let Some(refusal) = page.error {
        return Err(format!("Deezer refused: {}", refusal.message.unwrap_or_default()));
    }
    Ok(page.data)
}

async fn get<T: for<'a> Deserialize<'a>>(path: &str, params: &[(&str, &str)]) -> Result<Vec<T>, String> {
    page(&fetch(endpoint(API_ROOT, path, params)?, None).await?)
}

/// Artists already looked for, by `name_key`; `None` for one Deezer does not have.
fn known() -> &'static Mutex<HashMap<String, Option<u64>>> {
    static KNOWN: OnceLock<Mutex<HashMap<String, Option<u64>>>> = OnceLock::new();
    KNOWN.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The artist of this name, if Deezer has one by exactly this name.
///
/// Exactly, because the search is loose: "zero pill" also finds Zero Kill, who
/// has three hundred times the listeners and nothing to do with it.
fn pick(name: &str, found: &[Artist]) -> Option<u64> {
    let key = name_key(name);
    found.iter().find(|a| name_key(&a.name) == key).map(|a| a.id)
}

async fn artist_id(name: &str) -> Result<Option<u64>, String> {
    let key = name_key(name);
    if key.is_empty() {
        return Ok(None);
    }
    if let Some(id) = known().lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        return Ok(*id);
    }
    let found: Vec<Artist> = get("search/artist", &[("q", name), ("limit", "5")]).await?;
    let mut id = pick(name, &found);
    // A song by several is written "A, B", which is nobody's name on Deezer.
    if let (None, Some(first)) = (id, first_artist(name)) {
        let found: Vec<Artist> = get("search/artist", &[("q", first), ("limit", "5")]).await?;
        id = pick(first, &found);
    }
    known().lock().unwrap_or_else(|e| e.into_inner()).insert(key, id);
    Ok(id)
}

/// A score for a place in Deezer's ordered list; see `PLACE_PENALTY`.
fn place_score(place: usize) -> f64 {
    (1.0 - PLACE_PENALTY * place as f64).max(0.1)
}

/// An artist's best-known songs, each name once.
async fn top_tracks(artist: u64) -> Result<Vec<String>, String> {
    let limit = (TOP_TRACKS_LIMIT * 2).to_string();
    let tracks: Vec<Track> = get(&format!("artist/{artist}/top"), &[("limit", &limit)]).await?;
    Ok(top_names(&tracks, TOP_TRACKS_LIMIT))
}

fn top_names(tracks: &[Track], limit: usize) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    tracks
        .iter()
        .map(Track::name)
        .filter(|name| seen.insert(name_key(name)))
        .take(limit)
        .collect()
}

/// How many of an artist's songs their page is given, in Deezer's order.
const PAGE_TOP_LIMIT: usize = 25;

/// An artist's songs as Deezer ranks them, the most played first, for the
/// artist's page; nothing for an artist Deezer does not have.
///
/// Spotify answered this itself until February 2026, when it took
/// `/artists/{id}/top-tracks` away from apps like this one. What is left there
/// is a search, which comes back in its own order rather than by how much each
/// song is played. So the order is asked of Deezer and the songs of Spotify,
/// and the page puts the one on the other.
///
/// Each name once, without its version, which is how the page matches it.
#[tauri::command(async)]
pub async fn deezer_artist_top(artist: String) -> Result<Vec<String>, String> {
    let Some(id) = artist_id(artist.trim()).await? else {
        return Ok(Vec::new());
    };
    let limit = PAGE_TOP_LIMIT.to_string();
    let tracks: Vec<Track> = get(&format!("artist/{id}/top"), &[("limit", &limit)]).await?;
    Ok(top_names(&tracks, PAGE_TOP_LIMIT))
}

async fn related_to(artist: u64) -> Result<Vec<Artist>, String> {
    let limit = SIMILAR_ARTIST_LIMIT.to_string();
    get(&format!("artist/{artist}/related"), &[("limit", &limit)]).await
}

/// How many of an artist's neighbours count as their kin; see `neighbour_names`.
const KIN_LIMIT: usize = 20;

/// The names of the artists Deezer puts beside this one, or none.
///
/// For YouTube Music's radio, which mixes songs that sound like the one
/// playing with whatever is popular that week; whether a radio song is by an
/// artist known to be near the playing one is what tells the two apart. Never
/// a failure: an artist Deezer does not know, or a Deezer that does not
/// answer, only means the radio is taken as it comes. Kept for the run.
pub(crate) async fn neighbour_names(name: &str) -> Vec<String> {
    static KEPT: OnceLock<Mutex<HashMap<String, Vec<String>>>> = OnceLock::new();
    let kept = KEPT.get_or_init(|| Mutex::new(HashMap::new()));
    let key = name_key(name);
    if let Some(names) = kept.lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        return names.clone();
    }
    let names = match artist_id(name).await {
        Ok(Some(id)) => {
            let limit = KIN_LIMIT.to_string();
            match get::<Artist>(&format!("artist/{id}/related"), &[("limit", &limit)]).await {
                Ok(related) => related.into_iter().map(|a| a.name).collect(),
                Err(e) => {
                    log::info!("[deezer] no neighbours for the radio — {e}");
                    return Vec::new();
                }
            }
        }
        Ok(None) => Vec::new(),
        Err(e) => {
            log::info!("[deezer] no neighbours for the radio — {e}");
            return Vec::new();
        }
    };
    kept.lock().unwrap_or_else(|e| e.into_inner()).insert(key, names.clone());
    names
}

/// How many of the other artists in a radio stand in for an artist with no
/// similar artists of their own.
const STAND_INS: usize = 2;

/// Neighbours for an artist Deezer has none for, from the company they keep.
///
/// An artist with a handful of listeners has no similar artists — "zero pill",
/// thirteen of them — and the station went round their own three songs. But
/// their radio has someone else in it, and that someone has neighbours:
/// SCHWVFTY, then qaraqshy, DJ Samir, h6itam, the scene the song is from. The
/// others in the radio come first, as the nearest there is, then theirs.
async fn borrowed_neighbours(seed: u64) -> Result<Vec<Artist>, String> {
    let radio: Vec<Track> = get(&format!("artist/{seed}/radio"), &[("limit", &RADIO_LIMIT.to_string())]).await?;
    let others = others_in(seed, &radio);
    let mut lists = vec![others.clone()];
    for other in &others {
        // One stand-in failing costs its neighbours, not the rest.
        if let Ok(theirs) = related_to(other.id).await {
            lists.push(theirs);
        }
    }
    Ok(neighbours_from(seed, lists))
}

/// The other artists in a radio, in the order they come, each once.
fn others_in(seed: u64, radio: &[Track]) -> Vec<Artist> {
    let mut seen = std::collections::HashSet::new();
    radio
        .iter()
        .map(|t| t.artist.clone())
        .filter(|a| a.id != seed && seen.insert(a.id))
        .take(STAND_INS)
        .collect()
}

/// Lists of artists as one list, in order, each once, without the seed.
fn neighbours_from(seed: u64, lists: Vec<Vec<Artist>>) -> Vec<Artist> {
    let mut seen = std::collections::HashSet::new();
    lists
        .into_iter()
        .flatten()
        .filter(|a| a.id != seed && seen.insert(a.id))
        .take(SIMILAR_ARTIST_LIMIT)
        .collect()
}

/// Songs by artists similar to this one, in the shape the track lookup answers in.
///
/// Ten similar artists, the first eight mined for their five best-known songs,
/// four at a time: the same path the station had on Last.fm, with the same
/// numbers. Empty when Deezer does not know the artist, or knows no one like
/// them — not even through their radio; see `borrowed_neighbours`.
pub async fn similar_artist_tracks(name: &str) -> Result<Vec<SimilarTrack>, String> {
    let Some(seed) = artist_id(name).await? else {
        // Said, because "Deezer has nobody like them" and "Deezer did not
        // recognise the name" look the same from the outside, and the second
        // is ours to fix.
        log::info!("[deezer] no artist by exactly that name");
        return Ok(Vec::new());
    };
    let mut related = related_to(seed).await?;
    if related.is_empty() {
        related = borrowed_neighbours(seed).await?;
    }

    let mined: Vec<_> = related
        .into_iter()
        .filter(|a| a.id != seed)
        .take(ARTISTS_TO_MINE)
        .enumerate()
        .collect();
    // The artist's own best-known songs go in beside their neighbours'. Left
    // out, the station could not stay with an artist even when it wanted to:
    // after a sung song it could only go to the neighbours, who were often
    // instrumental. Only beside neighbours, though — alone they would have
    // the station go round one artist, as it did round "zero pill".
    let mut candidates = if mined.is_empty() {
        Vec::new()
    } else {
        own_songs(name, top_tracks(seed).await.unwrap_or_default())
    };
    for wave in mined.chunks(TOP_TRACKS_CONCURRENCY) {
        let running: Vec<_> = wave
            .iter()
            .map(|(place, artist)| {
                let id = artist.id;
                (
                    artist.name.clone(),
                    place_score(*place),
                    tauri::async_runtime::spawn(async move { top_tracks(id).await }),
                )
            })
            .collect();
        for (artist, score, handle) in running {
            // One artist failing costs that artist's songs, not the answer.
            let Ok(Ok(titles)) = handle.await else {
                continue;
            };
            for (rank, title) in titles.into_iter().enumerate() {
                candidates.push(SimilarTrack {
                    title,
                    artist: artist.clone(),
                    match_score: score * rank_factor(rank),
                });
            }
        }
    }
    Ok(candidates)
}

/// An artist's own songs as candidates: as close as anyone, the best-known first.
///
/// Named as the artist was asked about, which is how the player wrote them,
/// so the search that finds them on Spotify uses the same spelling.
pub(crate) fn own_songs(artist: &str, titles: Vec<String>) -> Vec<SimilarTrack> {
    titles
        .into_iter()
        .enumerate()
        .map(|(rank, title)| SimilarTrack {
            title,
            artist: artist.to_owned(),
            match_score: rank_factor(rank),
        })
        .collect()
}

/// Deezer's own radio for an artist: a mix of theirs and their neighbours'.
///
/// The last thing asked, for an artist no one has similar artists for. It
/// leans on the artist's own songs, which the station spreads out on its own,
/// but it is often the one answer there is: for "zero pill", with thirteen
/// listeners on Deezer, it still had another artist in it.
pub async fn artist_radio(name: &str) -> Result<Vec<SimilarTrack>, String> {
    let Some(seed) = artist_id(name).await? else {
        return Ok(Vec::new());
    };
    let limit = RADIO_LIMIT.to_string();
    let tracks: Vec<Track> = get(&format!("artist/{seed}/radio"), &[("limit", &limit)]).await?;
    Ok(radio_from(&tracks))
}

fn radio_from(tracks: &[Track]) -> Vec<SimilarTrack> {
    let mut seen = std::collections::HashSet::new();
    tracks
        .iter()
        .filter(|t| seen.insert(format!("{}\u{1f}{}", name_key(&t.artist.name), name_key(&t.name()))))
        .enumerate()
        .map(|(place, t)| SimilarTrack {
            title: t.name(),
            artist: t.artist.name.clone(),
            match_score: place_score(place),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refusal_in_a_200_is_still_a_refusal() {
        let body = r#"{"error":{"type":"Exception","message":"Quota limit exceeded","code":4}}"#;
        let refused = page::<Artist>(body).unwrap_err();
        assert!(refused.contains("Quota limit exceeded"));
    }

    #[test]
    fn an_empty_page_is_nothing_rather_than_a_failure() {
        assert!(page::<Artist>(r#"{"data":[],"total":0}"#).unwrap().is_empty());
        assert!(page::<Artist>(r#"{"total":0}"#).unwrap().is_empty());
    }

    #[test]
    fn only_the_artist_of_exactly_that_name_is_taken() {
        let found: Vec<Artist> = page(
            r#"{"data":[{"id":5138444,"name":"Zero Kill"},{"id":406411412,"name":"zero pill"}]}"#,
        )
        .unwrap();
        assert_eq!(pick("Zero Pill", &found), Some(406411412));
        assert_eq!(pick("Zero", &found), None);

        // Spotify writes it in Turkish capitals, Deezer in lower case.
        let turkish: Vec<Artist> = page(r#"{"data":[{"id":10558363,"name":"yirmi7"}]}"#).unwrap();
        assert_eq!(pick("YİRMİ7", &turkish), Some(10558363));
    }

    #[test]
    fn a_song_is_named_without_its_version() {
        let tracks: Vec<Track> = page(
            r#"{"data":[
                {"title":"DARE (feat. Shaun Ryder & Roses Gabor)","title_short":"DARE","artist":{"id":14,"name":"Gorillaz"}},
                {"title":"Feel Good Inc.","title_short":"Feel Good Inc.","artist":{"id":14,"name":"Gorillaz"}},
                {"title":"DARE (Radio Edit)","title_short":"DARE","artist":{"id":14,"name":"Gorillaz"}},
                {"title":"Clint Eastwood","artist":{"id":14,"name":"Gorillaz"}}
            ]}"#,
        )
        .unwrap();
        assert_eq!(top_names(&tracks, 5), ["DARE", "Feel Good Inc.", "Clint Eastwood"]);
        assert_eq!(top_names(&tracks, 2), ["DARE", "Feel Good Inc."]);
    }

    #[test]
    fn an_artist_without_neighbours_borrows_those_of_the_company_they_keep() {
        let radio: Vec<Track> = page(
            r#"{"data":[
                {"title":"interruptor (Slowed)","artist":{"id":1,"name":"zero pill"}},
                {"title":"CORVO (Slowed)","artist":{"id":2,"name":"SCHWVFTY"}},
                {"title":"TEMPO ACE","artist":{"id":1,"name":"zero pill"}},
                {"title":"Another","artist":{"id":2,"name":"SCHWVFTY"}},
                {"title":"Third","artist":{"id":3,"name":"Someone"}},
                {"title":"Fourth","artist":{"id":4,"name":"Too Far"}}
            ]}"#,
        )
        .unwrap();
        let others = others_in(1, &radio);
        let names: Vec<_> = others.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(names, ["SCHWVFTY", "Someone"], "each once, the artist themselves left out");

        let theirs: Vec<Artist> = page(
            r#"{"data":[{"id":5,"name":"qaraqshy"},{"id":1,"name":"zero pill"},{"id":3,"name":"Someone"},{"id":6,"name":"DJ Samir"}]}"#,
        )
        .unwrap();
        let neighbours = neighbours_from(1, vec![others, theirs]);
        let names: Vec<_> = neighbours.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(names, ["SCHWVFTY", "Someone", "qaraqshy", "DJ Samir"]);
    }

    #[test]
    fn borrowed_neighbours_are_bounded_like_any_others() {
        let many: Vec<Artist> = (10..40).map(|id| Artist { id, name: format!("a{id}") }).collect();
        assert_eq!(neighbours_from(1, vec![many]).len(), SIMILAR_ARTIST_LIMIT);
    }

    #[test]
    fn places_score_like_last_fm_did_and_never_reach_nothing() {
        assert_eq!(place_score(0), 1.0);
        assert!(place_score(9) > 0.5);
        assert!(place_score(9) < place_score(0));
        assert!(place_score(1000) >= 0.1);
    }

    #[test]
    fn the_artists_own_songs_are_named_as_asked_and_ranked() {
        let own = own_songs("HOYO-MiX", vec!["Ravings".into(), "Regression".into()]);
        assert_eq!(own.len(), 2);
        assert!(own.iter().all(|s| s.artist == "HOYO-MiX"));
        assert_eq!(own[0].match_score, 1.0);
        assert!(own[1].match_score < own[0].match_score);
    }

    #[test]
    fn the_radio_keeps_each_song_once_in_its_order() {
        let tracks: Vec<Track> = page(
            r#"{"data":[
                {"title":"vigilant (Ultra Slowed)","title_short":"vigilant","artist":{"id":1,"name":"zero pill"}},
                {"title":"CORVO (Slowed)","title_short":"CORVO","artist":{"id":2,"name":"SCHWVFTY"}},
                {"title":"vigilant (Super Slowed)","title_short":"vigilant","artist":{"id":1,"name":"zero pill"}}
            ]}"#,
        )
        .unwrap();
        let radio = radio_from(&tracks);
        assert_eq!(radio.len(), 2);
        assert_eq!(radio[1].artist, "SCHWVFTY");
        assert_eq!(radio[1].title, "CORVO");
        assert!(radio[1].match_score < radio[0].match_score);
    }
}
