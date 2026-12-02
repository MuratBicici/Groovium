//! Songs like a song, from NetEase Cloud Music.
//!
//! The station's second source, asked when YouTube Music has nothing. Its
//! similar songs come from what NetEase's listeners play together, and it is
//! strong where the others are thin: Chinese and Japanese music, game and
//! anime songs, and a good deal of Turkish. It answers five songs a time, so
//! the closest two are asked about again for a second ring.
//!
//! Not a published API: the plain endpoints NetEase's web page has used for
//! years (`/api/search/get`, `/api/v1/discovery/simiSong`), asked without an
//! account. The open-source project that documented them was archived in
//! 2024, so a change here has nobody upstream to follow. Read as little as
//! possible and fall through on anything unexpected, as `youtube_music.rs`.
//!
//! What is sent is a song's title and artist, nothing about the listener.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::Deserialize;

use crate::listenbrainz::{first_artist, name_key, SimilarTrack};
use crate::lyrics::clean::clean_title;
use crate::youtube_music::same_song;

const API_ROOT: &str = "https://music.163.com/api/";

const BROWSER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

const TIMEOUT: Duration = Duration::from_secs(6);

/// How many of the first ring are asked about again.
const SECOND_RING_FROM: usize = 2;

/// Scores: the first ring from 1 down, the second ring below it.
const FIRST_RING_TOP: f64 = 1.0;
const SECOND_RING_TOP: f64 = 0.6;
const PLACE_STEP: f64 = 0.05;

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| reqwest::Client::builder().timeout(TIMEOUT).build().unwrap_or_default())
}

#[derive(Deserialize, Debug, Clone)]
struct Artist {
    #[serde(default)]
    name: String,
}

#[derive(Deserialize, Debug, Clone)]
struct Song {
    id: u64,
    #[serde(default)]
    name: String,
    #[serde(default)]
    artists: Vec<Artist>,
}

impl Song {
    fn artist_names(&self) -> Vec<String> {
        self.artists.iter().map(|a| a.name.clone()).filter(|n| !n.is_empty()).collect()
    }
}

#[derive(Deserialize)]
struct Searched {
    #[serde(default)]
    code: i64,
    result: Option<SearchResult>,
}

#[derive(Deserialize)]
struct SearchResult {
    #[serde(default)]
    songs: Vec<Song>,
}

#[derive(Deserialize)]
struct Similar {
    #[serde(default)]
    code: i64,
    #[serde(default)]
    songs: Vec<Song>,
}

async fn get(path: &str, params: &[(&str, &str)]) -> Result<String, String> {
    let url = reqwest::Url::parse_with_params(&format!("{API_ROOT}{path}"), params)
        .map_err(|e| format!("Could not build the request: {e}"))?;
    let response = client()
        .get(url)
        .header("User-Agent", BROWSER_AGENT)
        .header("Referer", "https://music.163.com/")
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                format!("Could not reach NetEase: no answer within {} s", TIMEOUT.as_secs())
            } else {
                format!("Could not reach NetEase: {}", e.without_url())
            }
        })?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("NetEase returned {status}."));
    }
    response.text().await.map_err(|e| format!("Could not read the NetEase response: {e}"))
}

/// Read an answer, or say it is in a shape this does not read.
fn read<T: for<'a> Deserialize<'a>>(body: &str) -> Result<T, String> {
    serde_json::from_str(body).map_err(|_| "NetEase answered in a form this app does not read.".to_string())
}

async fn similar_to(song: u64) -> Result<Vec<Song>, String> {
    let id = song.to_string();
    let answer: Similar = read(&get("v1/discovery/simiSong", &[("songid", &id), ("limit", "20"), ("offset", "0")]).await?)?;
    if answer.code != 200 {
        return Err(format!("NetEase refused the similar songs ({})", answer.code));
    }
    Ok(answer.songs)
}

/// Rings of similar songs as one list: each song once, at its best score, the
/// song asked about left out.
fn suggestions_from(seed: u64, first: Vec<Song>, second: Vec<Vec<Song>>) -> Vec<SimilarTrack> {
    let mut best: HashMap<String, SimilarTrack> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    let mut offer = |songs: Vec<Song>, top: f64| {
        for (place, song) in songs.into_iter().filter(|s| s.id != seed).enumerate() {
            let names = song.artist_names();
            let Some(artist) = names.first().cloned() else { continue };
            if song.name.trim().is_empty() {
                continue;
            }
            let score = (top - PLACE_STEP * place as f64).max(0.1);
            let key = format!("{}\u{1f}{}", name_key(&artist), name_key(&song.name));
            match best.get(&key) {
                Some(kept) if kept.match_score >= score => {}
                _ => {
                    if !best.contains_key(&key) {
                        order.push(key.clone());
                    }
                    best.insert(key, SimilarTrack { title: song.name.clone(), artist, match_score: score });
                }
            }
        }
    };
    offer(first, FIRST_RING_TOP);
    for ring in second {
        offer(ring, SECOND_RING_TOP);
    }
    let mut all: Vec<SimilarTrack> = order.into_iter().filter_map(|k| best.remove(&k)).collect();
    all.sort_by(|a, b| b.match_score.total_cmp(&a.match_score));
    all
}

fn kept() -> &'static Mutex<HashMap<String, Vec<SimilarTrack>>> {
    static KEPT: OnceLock<Mutex<HashMap<String, Vec<SimilarTrack>>>> = OnceLock::new();
    KEPT.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Songs like this one, the closest first; empty when NetEase does not have
/// it, or answered in a way this cannot read.
pub async fn similar_tracks(artist: &str, title: &str) -> Result<Vec<SimilarTrack>, String> {
    let key = format!("{}\u{1f}{}", name_key(artist), name_key(title));
    if let Some(known) = kept().lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        return Ok(known.clone());
    }

    let asked_artist = first_artist(artist).unwrap_or(artist);
    let query = format!("{} {}", clean_title(title), asked_artist);
    let searched: Searched = read(&get("search/get", &[("s", &query), ("type", "1"), ("limit", "10")]).await?)?;
    if searched.code != 200 {
        return Err(format!("NetEase refused the search ({})", searched.code));
    }
    let songs = searched.result.map(|r| r.songs).unwrap_or_default();
    let Some(seed) = songs.into_iter().find(|s| same_song(artist, title, &s.name, &s.artist_names())) else {
        log::info!("[netease] the song is not among its search results");
        return Ok(Vec::new());
    };

    let first = similar_to(seed.id).await?;
    // The second ring at the same time; one of them failing costs its songs only.
    let running: Vec<_> = first
        .iter()
        .take(SECOND_RING_FROM)
        .map(|s| {
            let id = s.id;
            tauri::async_runtime::spawn(async move { similar_to(id).await })
        })
        .collect();
    let mut second = Vec::new();
    for handle in running {
        if let Ok(Ok(ring)) = handle.await {
            second.push(ring);
        }
    }
    let suggestions = suggestions_from(seed.id, first, second);
    log::info!("[netease] {} songs like the song", suggestions.len());
    kept().lock().unwrap_or_else(|e| e.into_inner()).insert(key, suggestions.clone());
    Ok(suggestions)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn song(id: u64, name: &str, artists: &[&str]) -> Song {
        Song { id, name: name.into(), artists: artists.iter().map(|a| Artist { name: (*a).into() }).collect() }
    }

    #[test]
    fn reads_a_search_answer_and_finds_the_song_asked_for() {
        let body = r#"{"code":200,"result":{"songs":[
            {"id":11635785,"name":"Muhtemel Aşk (Alaturka Versiyon)","artists":[{"name":"Okan Şarlı"}]},
            {"id":480768844,"name":"Muhtemel Aşk","artists":[{"name":"Yirmi7"},{"name":"Gripin"}]}
        ]}}"#;
        let searched: Searched = read(body).unwrap();
        let songs = searched.result.unwrap().songs;
        let found = songs.iter().find(|s| same_song("yirmi7", "Muhtemel Aşk", &s.name, &s.artist_names()));
        assert_eq!(found.map(|s| s.id), Some(480768844));
    }

    #[test]
    fn puts_two_rings_together_each_song_once() {
        let first = vec![
            song(1, "天使ロード中…", &["三Z-STUDIO", "HOYO-MiX"]),
            song(2, "心、妄想色に", &["三Z-STUDIO", "HOYO-MiX"]),
            song(99, "ReDreaming Angel", &["三Z-STUDIO"]),
        ];
        let second = vec![vec![song(3, "乐园梦游计", &["三Z-STUDIO"]), song(2, "心、妄想色に", &["三Z-STUDIO", "HOYO-MiX"])]];
        let all = suggestions_from(99, first, second);
        let names: Vec<_> = all.iter().map(|s| s.title.as_str()).collect();
        assert_eq!(names, ["天使ロード中…", "心、妄想色に", "乐园梦游计"], "the song itself left out, the repeat kept once");
        assert_eq!(all[0].match_score, FIRST_RING_TOP);
        assert!(all[1].match_score > all[2].match_score, "the first ring before the second");
    }

    #[test]
    fn an_answer_of_another_shape_is_said_plainly() {
        assert!(read::<Searched>("{\"result\":\"35b1748964af8a7c\"}").is_err(), "the encrypted answer the web search gives");
        assert!(read::<Similar>("<html>").is_err());
        let empty: Similar = read("{\"code\":200}").unwrap();
        assert!(empty.songs.is_empty());
    }

    /// Against the live service: `cargo test netease -- --ignored`.
    #[tokio::test]
    #[ignore]
    async fn live_similar_songs_for_the_songs_that_were_hard() {
        for (artist, title) in [("HOYO-MiX", "Re: Dreaming Angel"), ("yirmi7", "Muhtemel Aşk"), ("zero pill", "interruptor")] {
            let found = similar_tracks(artist, title).await.expect("answered");
            println!("{artist} – {title}: {} → {:?}", found.len(), found.iter().take(5).map(|s| (&s.artist, &s.title)).collect::<Vec<_>>());
            assert!(found.len() >= 5, "{title}");
        }
    }
}
