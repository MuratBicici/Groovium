//! Songs like a song, from YouTube Music's radio.
//!
//! The station's first source. YouTube Music's radio for a song — what it
//! plays after it when somebody presses "Start radio" — knows songs nothing
//! else here does: Turkish rock, game soundtracks, slowed phonk, songs from
//! last month. Measured on 1 December 2026 on four songs that ListenBrainz did
//! not know at all, it had fifty suggestions for each, in the right style.
//!
//! It is not a published API. These are the endpoints YouTube Music's own web
//! page calls (`youtubei/v1/search` and `youtubei/v1/next`), the same ones the
//! open-source `ytmusicapi` reads, asked without an account. They can change
//! without notice, and do every few months — usually the shape of the answer
//! rather than the address. So this reads as little of the answer as it can:
//! the nodes that carry a song's title, artists and id, found wherever they
//! are rather than at a fixed path, and an answer it cannot read is "nothing
//! here", never a failure that stops the station. The station then asks the
//! next source. See `station_similar_tracks`.
//!
//! What is sent is a song's title and artist, nothing about the listener.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};

use crate::listenbrainz::{first_artist, name_key, SimilarTrack};
use crate::lyrics::clean::clean_title;

const API_ROOT: &str = "https://music.youtube.com/youtubei/v1/";

/// Which client the requests say they come from: YouTube Music's web page.
/// An old version is still answered; a version YouTube stops answering shows
/// in the log as a refusal and the station moves on.
const CLIENT_NAME: &str = "WEB_REMIX";
const CLIENT_VERSION: &str = "1.20241127.01.00";

/// The search filter for songs only, as YouTube Music's page sends it.
const SONGS_ONLY: &str = "EgWKAQIIAWoKEAMQBBAJEAoQBQ==";

/// A browser's name, since that is the client these endpoints are for.
const BROWSER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

/// Give up rather than hold the next song up.
const TIMEOUT: Duration = Duration::from_secs(6);

/// How many of the radio's songs are kept. It offers fifty.
const RADIO_LIMIT: usize = 50;

/// How much of its score each place down the radio costs.
const PLACE_DECAY: f64 = 0.94;

/// How much of its score a radio song keeps when it is by nobody known to be
/// near the playing artist; see `suggestions_from`.
const STRANGER_SHARE: f64 = 0.06;

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| reqwest::Client::builder().timeout(TIMEOUT).build().unwrap_or_default())
}

/// One call, its answer as JSON.
async fn call(path: &str, mut body: Value) -> Result<Value, String> {
    body["context"] = json!({
        "client": { "clientName": CLIENT_NAME, "clientVersion": CLIENT_VERSION, "hl": "en", "gl": "US" }
    });
    let response = client()
        .post(format!("{API_ROOT}{path}?prettyPrint=false"))
        .header("User-Agent", BROWSER_AGENT)
        .header("Origin", "https://music.youtube.com")
        .header("Referer", "https://music.youtube.com/")
        .json(&body)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                format!("Could not reach YouTube Music: no answer within {} s", TIMEOUT.as_secs())
            } else {
                format!("Could not reach YouTube Music: {}", e.without_url())
            }
        })?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("YouTube Music returned {status}."));
    }
    response
        .json::<Value>()
        .await
        .map_err(|e| format!("YouTube Music answered in a form this app does not read: {e}"))
}

// --- Reading the answers ----------------------------------------------------

/// Every value under `value` kept under this key, wherever it is.
///
/// Found by name rather than at a path: where a song sits in the answer is
/// what changes from one version of YouTube Music's page to the next, and
/// what a song's node is called changes far less often.
fn find_all<'a>(value: &'a Value, key: &str, out: &mut Vec<&'a Value>) {
    match value {
        Value::Object(map) => {
            for (k, v) in map {
                if k == key {
                    out.push(v);
                }
                find_all(v, key, out);
            }
        }
        Value::Array(items) => items.iter().for_each(|v| find_all(v, key, out)),
        _ => {}
    }
}

/// The text of a YouTube text node: its runs joined, or its simple text.
fn text_of(value: &Value) -> String {
    if let Some(runs) = value.get("runs").and_then(Value::as_array) {
        return runs.iter().filter_map(|r| r.get("text").and_then(Value::as_str)).collect();
    }
    value.get("simpleText").and_then(Value::as_str).unwrap_or_default().to_owned()
}

/// A song as the answers name it.
#[derive(Debug, Clone, PartialEq)]
struct Song {
    video_id: String,
    title: String,
    /// The artists part of the byline: "Sān-Z, HOYO-MiX & BPM15Q".
    artists: String,
}

/// The artists part of a byline, which goes on to the album and the length:
/// "Sān-Z & HOYO-MiX • ReDreaming Angel • 3:10".
fn artists_part(byline: &str) -> String {
    byline.split(" • ").next().unwrap_or_default().trim().to_owned()
}

/// The artists of a byline one by one.
fn artists_of(artists: &str) -> Vec<String> {
    artists
        .split([',', '&'])
        .map(str::trim)
        .filter(|a| !a.is_empty())
        .map(str::to_owned)
        .collect()
}

fn first_video_id(value: &Value) -> Option<String> {
    let mut ids = Vec::new();
    find_all(value, "videoId", &mut ids);
    ids.into_iter().find_map(|v| v.as_str().map(str::to_owned))
}

/// The songs a search answered with.
fn search_results(answer: &Value) -> Vec<Song> {
    let mut nodes = Vec::new();
    find_all(answer, "musicResponsiveListItemRenderer", &mut nodes);
    nodes
        .into_iter()
        .filter_map(|node| {
            let columns = node.get("flexColumns")?.as_array()?;
            let column = |at: usize| {
                columns
                    .get(at)
                    .and_then(|c| c.get("musicResponsiveListItemFlexColumnRenderer"))
                    .and_then(|c| c.get("text"))
                    .map(text_of)
                    .unwrap_or_default()
            };
            let video_id = node
                .get("playlistItemData")
                .and_then(|d| d.get("videoId"))
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| first_video_id(node))?;
            let title = column(0);
            (!title.is_empty()).then(|| Song { video_id, title, artists: artists_part(&column(1)) })
        })
        .collect()
}

/// The songs of a radio, in the order it plays them.
fn radio_songs(answer: &Value) -> Vec<Song> {
    let mut nodes = Vec::new();
    find_all(answer, "playlistPanelVideoRenderer", &mut nodes);
    nodes
        .into_iter()
        .filter_map(|node| {
            let video_id = node.get("videoId").and_then(Value::as_str)?.to_owned();
            let title = node.get("title").map(text_of).unwrap_or_default();
            let byline = node
                .get("longBylineText")
                .or_else(|| node.get("shortBylineText"))
                .map(text_of)
                .unwrap_or_default();
            (!title.is_empty()).then(|| Song { video_id, title, artists: artists_part(&byline) })
        })
        .collect()
}

/// Whether a song in an answer is the one asked for.
///
/// The title as it would be on the record, so "Re: Dreaming Angel" is
/// "ReDreaming Angel"; and one of the artists asked about among its artists,
/// since a song by several is credited differently from one service to the
/// next. Shared with `netease.rs`.
pub(crate) fn same_song(want_artist: &str, want_title: &str, got_title: &str, got_artists: &[String]) -> bool {
    let title = name_key(&clean_title(want_title));
    if title.is_empty() || name_key(&clean_title(got_title)) != title {
        return false;
    }
    let got: Vec<String> = got_artists.iter().map(|a| name_key(a)).collect();
    let mut wanted: Vec<String> = artists_of(want_artist).iter().map(|a| name_key(a)).collect();
    wanted.push(name_key(want_artist));
    wanted.iter().any(|w| !w.is_empty() && got.contains(w))
}

/// The radio as suggestions: the song itself left out, each song once,
/// scored by place and by kin.
///
/// The radio mixes two kinds of song. Most sound like the one playing; some
/// are only popular that week — after a vocal HOYO-MiX song, NewJeans and a
/// Brazilian phonk track, both near the top. A song by the playing artist or
/// one of their known neighbours (`kin`, by `name_key`) keeps its score; any
/// other keeps `STRANGER_SHARE` of it. Measured on two radios, that took the
/// chance of the next song being by kin from about a third to about two thirds,
/// and a Turkish rock radio's likeliest eight songs were still eight artists.
///
/// Each place down the radio also costs `PLACE_DECAY`: the radio's own order
/// carries what it thinks is closest.
fn suggestions_from(seed: &Song, radio: Vec<Song>, kin: &HashSet<String>) -> Vec<SimilarTrack> {
    let seed_title = name_key(&clean_title(&seed.title));
    let mut seen = HashSet::new();
    let songs: Vec<Song> = radio
        .into_iter()
        .filter(|s| s.video_id != seed.video_id && name_key(&clean_title(&s.title)) != seed_title)
        .filter(|s| seen.insert(format!("{}\u{1f}{}", name_key(&s.artists), name_key(&s.title))))
        .take(RADIO_LIMIT)
        .collect();
    songs
        .into_iter()
        .enumerate()
        .map(|(place, s)| {
            let artists = artists_of(&s.artists);
            let akin = artists.iter().any(|a| kin.contains(&name_key(a)));
            SimilarTrack {
                artist: artists.into_iter().next().unwrap_or(s.artists),
                title: s.title,
                match_score: PLACE_DECAY.powi(place as i32) * if akin { 1.0 } else { STRANGER_SHARE },
            }
        })
        .collect()
}

/// The playing song's artists and the artists known to be near them.
async fn kin_of(seed: &Song, asked_artist: &str) -> HashSet<String> {
    let mut artists = artists_of(&seed.artists);
    artists.extend(artists_of(asked_artist));
    let mut kin: HashSet<String> = artists.iter().map(|a| name_key(a)).filter(|k| !k.is_empty()).collect();
    // The first two credited, at the same time: a collaboration's second name
    // is often the one with the neighbours.
    let running: Vec<_> = artists
        .iter()
        .take(2)
        .map(|a| {
            let a = a.clone();
            tauri::async_runtime::spawn(async move { crate::deezer::neighbour_names(&a).await })
        })
        .collect();
    for handle in running {
        if let Ok(names) = handle.await {
            kin.extend(names.iter().map(|n| name_key(n)));
        }
    }
    kin
}

/// Answers already had this run, by artist and title.
fn kept() -> &'static Mutex<HashMap<String, Vec<SimilarTrack>>> {
    static KEPT: OnceLock<Mutex<HashMap<String, Vec<SimilarTrack>>>> = OnceLock::new();
    KEPT.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Songs like this one, the closest first; empty when YouTube Music does not
/// have it, or answered in a way this cannot read.
pub async fn similar_tracks(artist: &str, title: &str) -> Result<Vec<SimilarTrack>, String> {
    let key = format!("{}\u{1f}{}", name_key(artist), name_key(title));
    if let Some(known) = kept().lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        return Ok(known.clone());
    }

    let asked_artist = first_artist(artist).unwrap_or(artist);
    let query = format!("{} {}", clean_title(title), asked_artist);
    let answer = call("search", json!({ "query": query, "params": SONGS_ONLY })).await?;
    let results = search_results(&answer);
    if results.is_empty() {
        // Either nothing by that name, or an answer whose shape has changed;
        // said, so a change shows in the log before anyone wonders.
        log::info!("[youtube music] no songs could be read from the search");
        return Ok(Vec::new());
    }
    let Some(seed) = results
        .into_iter()
        .find(|s| same_song(artist, title, &s.title, &artists_of(&s.artists)))
    else {
        log::info!("[youtube music] the song is not among its search results");
        return Ok(Vec::new());
    };

    let radio = call(
        "next",
        json!({ "videoId": seed.video_id, "playlistId": format!("RDAMVM{}", seed.video_id), "isAudioOnly": true }),
    )
    .await?;
    let kin = kin_of(&seed, artist).await;
    let suggestions = suggestions_from(&seed, radio_songs(&radio), &kin);
    if suggestions.is_empty() {
        log::warn!("[youtube music] the radio had no songs this app could read");
    } else {
        log::info!("[youtube music] {} songs like the song", suggestions.len());
    }
    kept().lock().unwrap_or_else(|e| e.into_inner()).insert(key, suggestions.clone());
    Ok(suggestions)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The shape of a search answer, cut down to what is read.
    fn search_answer() -> Value {
        json!({ "contents": { "tabbedSearchResultsRenderer": { "tabs": [{ "tabRenderer": { "content": {
            "sectionListRenderer": { "contents": [{ "musicShelfRenderer": { "contents": [
                { "musicResponsiveListItemRenderer": {
                    "playlistItemData": { "videoId": "seed01" },
                    "flexColumns": [
                        { "musicResponsiveListItemFlexColumnRenderer": { "text": { "runs": [{ "text": "ReDreaming Angel" }] } } },
                        { "musicResponsiveListItemFlexColumnRenderer": { "text": { "runs": [
                            { "text": "Sān-Z" }, { "text": ", " }, { "text": "HOYO-MiX" },
                            { "text": " • " }, { "text": "ReDreaming Angel" }, { "text": " • " }, { "text": "3:10" }
                        ] } } }
                    ]
                } }
            ] } }] }
        } } }] } } })
    }

    fn radio_answer() -> Value {
        let song = |id: &str, title: &str, byline: &str| {
            json!({ "playlistPanelVideoRenderer": {
                "videoId": id,
                "title": { "runs": [{ "text": title }] },
                "longBylineText": { "runs": [{ "text": byline }] }
            } })
        };
        json!({ "contents": { "singleColumnMusicWatchNextResultsRenderer": { "tabbedRenderer": {
            "watchNextTabbedResultsRenderer": { "tabs": [{ "tabRenderer": { "content": {
                "musicQueueRenderer": { "content": { "playlistPanelRenderer": { "contents": [
                    song("seed01", "ReDreaming Angel", "Sān-Z & HOYO-MiX • ReDreaming Angel • 3:10"),
                    song("a", "Original Me", "Sān-Z & HOYO-MiX • Original Me • 3:02"),
                    song("b", "Ravings (feat. Sleep1st)", "HOYO-MiX • Ravings • 2:58"),
                    song("c", "Original Me", "Sān-Z & HOYO-MiX • Original Me • 3:02"),
                    song("d", "IRIS OUT", "Kenshi Yonezu • IRIS OUT • 2:30")
                ] } } }
            } } }] }
        } } } })
    }

    #[test]
    fn reads_a_search_answer_wherever_the_songs_sit() {
        let results = search_results(&search_answer());
        assert_eq!(
            results,
            [Song { video_id: "seed01".into(), title: "ReDreaming Angel".into(), artists: "Sān-Z, HOYO-MiX".into() }]
        );
    }

    #[test]
    fn knows_the_song_asked_for_by_its_title_and_one_of_its_artists() {
        let artists = artists_of("Sān-Z, HOYO-MiX");
        assert!(same_song("HOYO-MiX", "Re: Dreaming Angel", "ReDreaming Angel", &artists));
        assert!(same_song("Sān-Z, HOYO-MiX", "ReDreaming Angel - From \"Zenless Zone Zero\"", "ReDreaming Angel", &artists));
        assert!(!same_song("HOYO-MiX", "Original Me", "ReDreaming Angel", &artists), "another song");
        assert!(!same_song("KUMOSOUND", "Re: Dreaming Angel", "ReDreaming Angel", &artists), "another artist's cover");
    }

    #[test]
    fn turns_a_radio_into_suggestions_without_the_song_itself() {
        let seed = Song { video_id: "seed01".into(), title: "ReDreaming Angel".into(), artists: "Sān-Z & HOYO-MiX".into() };
        let kin: HashSet<String> = ["sānz", "hoyomix"].iter().map(|k| name_key(k)).collect();
        let suggestions = suggestions_from(&seed, radio_songs(&radio_answer()), &kin);
        let names: Vec<_> = suggestions.iter().map(|s| (s.artist.as_str(), s.title.as_str())).collect();
        assert_eq!(
            names,
            [("Sān-Z", "Original Me"), ("HOYO-MiX", "Ravings (feat. Sleep1st)"), ("Kenshi Yonezu", "IRIS OUT")],
            "the song itself and the repeat left out, the first artist named"
        );
        assert_eq!(suggestions[0].match_score, 1.0);
        assert_eq!(suggestions[1].match_score, PLACE_DECAY, "kin, one place down");
        assert!(
            suggestions[2].match_score < 0.1,
            "a stranger to the playing artist keeps a small share, whatever its place"
        );
    }

    #[test]
    fn an_answer_of_another_shape_is_nothing_rather_than_a_failure() {
        assert!(search_results(&json!({ "contents": { "somethingNew": [] } })).is_empty());
        assert!(radio_songs(&json!({ "error": { "code": 400 } })).is_empty());
        assert!(radio_songs(&json!([1, "two", null])).is_empty());
    }

    #[test]
    fn a_byline_gives_its_artists_and_nothing_after() {
        assert_eq!(artists_part("Sān-Z & HOYO-MiX • ReDreaming Angel • 3:10"), "Sān-Z & HOYO-MiX");
        assert_eq!(artists_of("Robin, HOYO-MiX & Chevy"), ["Robin", "HOYO-MiX", "Chevy"]);
    }

    /// Against the live service: `cargo test youtube_music -- --ignored`.
    /// Not part of the suite, since it depends on YouTube Music answering.
    #[tokio::test]
    #[ignore]
    async fn live_radio_for_the_songs_that_were_hard() {
        for (artist, title) in [("HOYO-MiX", "Re: Dreaming Angel"), ("yirmi7", "Muhtemel Aşk"), ("zero pill", "interruptor")] {
            let found = similar_tracks(artist, title).await.expect("answered");
            println!("{artist} – {title}: {} → {:?}", found.len(), found.iter().take(5).map(|s| (&s.artist, &s.title)).collect::<Vec<_>>());
            assert!(found.len() > 10, "{title}");
        }
    }
}
