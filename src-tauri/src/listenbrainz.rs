//! Track similarity from ListenBrainz.
//!
//! This is what the station is built on. Spotify removed `/recommendations` for
//! new apps in November 2024 and `audio-features` with it, so there is no
//! similarity data left inside Spotify to use. Last.fm filled that gap until
//! 1 December 2026, when it began refusing everything but scrobbling from keys
//! whose owner does not pay for Pro (`error 33`, "Pro Required").
//!
//! ListenBrainz answers the same four questions the station asked Last.fm, from
//! open data, and this module asks them in the same shape: **names in, names
//! out**, with the same limits, the same 0..1 scores and the same order, so the
//! station, the radios and the front page's shelves did not have to change.
//! One lookup still works for a local mp3 and for a Spotify track alike.
//!
//! What differs is identity. Last.fm took names; ListenBrainz works on
//! MusicBrainz ids. A song becomes one through ListenBrainz's own lookup, the
//! call that needs the person's token. An artist becomes one through that
//! lookup's answer when there was one, or a MusicBrainz search when not.
//!
//! The calls live in Rust for the reasons the Last.fm ones did: MusicBrainz
//! asks for an identifying `User-Agent`, which browsers refuse to let
//! JavaScript set, and the token never enters the webview. It is kept in the
//! OS credential store rather than `config.json`, because unlike Last.fm's key
//! it belongs to an account and can act as it.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::keyring;
use crate::lyrics::clean::clean_title;

const API_ROOT: &str = "https://api.listenbrainz.org/1/";
const LABS_ROOT: &str = "https://labs.api.listenbrainz.org/";
const MUSICBRAINZ_ROOT: &str = "https://musicbrainz.org/ws/2/";

/// MusicBrainz asks every client for its name and a way to reach its maker,
/// and blocks the ones that do not say.
const USER_AGENT: &str = concat!(
    "Groovium/",
    env!("CARGO_PKG_VERSION"),
    " ( https://github.com/MuratBicici/Groovium )"
);

/// Where the token is kept in the OS credential store.
const TOKEN_ACCOUNT: &str = "listenbrainz:token";

/// Overrides the stored token. Convenient for development; the app never writes it.
const TOKEN_ENV: &str = "GROOVIUM_LISTENBRAINZ_TOKEN";

/// Where someone finds their token: the top of their settings, after signing in.
pub const TOKEN_PAGE_URL: &str = "https://listenbrainz.org/settings/";

/// Which of ListenBrainz's similarity datasets to ask.
///
/// The names are the datasets' own. These two are the widest: every listen
/// ever counted (9000 and 7500 days), rather than the last season's, which is
/// the nearest thing to what Last.fm's similarity was built from.
const RECORDING_ALGORITHM: &str = "session_based_days_9000_session_300_contribution_5_threshold_15_limit_50_skip_30";
/// The Music Listening Histories Dataset: Last.fm's own listeners' histories
/// from 2005 to 2013, which ListenBrainz hosts beside its own. The nearest
/// thing left to what Last.fm's similarity was made of, and wide where
/// ListenBrainz's own listening is thin — "Şımarık" has 94 similar songs here
/// and none in ListenBrainz's own — while it knows nothing of anything since.
const MLHD_ALGORITHM: &str = "session_based_mlhd_session_300_contribution_5_threshold_15_limit_50_skip_30";

/// Where songs similar to a recording are asked for, each with its dataset.
/// Asked together and put together, each answer on its own scale.
const SIMILAR_RECORDING_DATASETS: [(&str, &str); 2] = [
    ("similar-recordings/json", RECORDING_ALGORITHM),
    ("mlhd-similar-recordings/json", MLHD_ALGORITHM),
];

const ARTIST_ALGORITHM: &str =
    "session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30";

/// How many candidates to ask for.
///
/// Deliberately generous: every extra candidate is another chance to find a
/// match already in the user's library, which needs no second network call at
/// all, and so another chance to skip a Spotify search entirely.
///
/// Every candidate can come up under the weighted shuffle, so the width of the
/// pool is the width of the station. It costs nothing — one request either way.
const SIMILAR_LIMIT: usize = 100;

/// Give up rather than hang.
///
/// Pressing Next runs the same lookup on demand, so a stalled connection would
/// leave the button looking ignored with the indicator pulsing indefinitely.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);

/// MusicBrainz allows one request a second from a client, and blocks those
/// that ask faster. A little over, so a clock's rounding cannot tip it.
const MUSICBRAINZ_GAP: Duration = Duration::from_millis(1100);

/// Longest wait for ListenBrainz to let a request through again after a 429.
const LONGEST_RATE_WAIT: Duration = Duration::from_secs(10);

/// What the lookup takes at most, artist and title together.
const LOOKUP_MAX_CHARS: usize = 250;

/// One suggestion. Names only — resolving it to something playable is the
/// frontend's job, and it deliberately tries the local library first.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SimilarTrack {
    pub title: String,
    pub artist: String,
    /// How similar, 0..1, the closest at 1. Results arrive already sorted.
    pub match_score: f64,
}

// --- The token ----------------------------------------------------------------

/// The token as last read from the store: `None` until it has been read.
static TOKEN: Mutex<Option<Option<String>>> = Mutex::new(None);

fn token() -> Result<Option<String>, String> {
    if let Ok(from_env) = std::env::var(TOKEN_ENV) {
        let trimmed = from_env.trim();
        if !trimmed.is_empty() {
            return Ok(Some(trimmed.to_owned()));
        }
    }
    let mut cached = TOKEN.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(known) = cached.as_ref() {
        return Ok(known.clone());
    }
    let read = keyring::get_secret(TOKEN_ACCOUNT)?.filter(|t| !t.is_empty());
    *cached = Some(read.clone());
    Ok(read)
}

/// The token, if one is kept. The station works without one: only the looser
/// lookup and an artist's songs by listens need it. A store that cannot be
/// read is the same as no token, said in the log.
fn token_if_any() -> Option<String> {
    token().unwrap_or_else(|e| {
        log::warn!("[listenbrainz] could not read the token — {e}");
        None
    })
}

fn remember_token(value: Option<String>) {
    *TOKEN.lock().unwrap_or_else(|e| e.into_inner()) = Some(value);
}

/// Catch an obviously wrong value before asking ListenBrainz about it.
///
/// A user token is a UUID: 36 characters, hex in groups of 8-4-4-4-12.
pub fn validate(token: &str) -> Result<(), String> {
    if token.is_empty() {
        return Err("empty".into());
    }
    let shaped = token.len() == 36
        && token.char_indices().all(|(at, c)| match at {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_hexdigit(),
        });
    if !shaped {
        return Err("malformed".into());
    }
    Ok(())
}

#[derive(Deserialize)]
struct Validity {
    #[serde(default)]
    valid: bool,
}

#[tauri::command(async)]
pub fn listenbrainz_has_token() -> bool {
    matches!(token(), Ok(Some(_)))
}

/// Keep a token, once ListenBrainz has said it is one.
///
/// Asked first so that a token copied short, or from the wrong place, fails
/// here with a reason rather than later as a station that never finds anything.
#[tauri::command(async)]
pub async fn listenbrainz_set_token(token: String) -> Result<(), String> {
    let token = token.trim().to_owned();
    validate(&token).map_err(|e| {
        format!("That token is {e}. A ListenBrainz user token is 36 characters, in groups like xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx.")
    })?;
    let url = endpoint(API_ROOT, "validate-token", &[])?;
    let body = fetch(url, Some(&token)).await?;
    let answer: Validity =
        serde_json::from_str(&body).map_err(|e| format!("Unexpected response from ListenBrainz: {e}"))?;
    if !answer.valid {
        return Err("ListenBrainz does not know that token. Copy it again from the top of your ListenBrainz settings.".into());
    }
    keyring::set_secret(TOKEN_ACCOUNT, &token)?;
    remember_token(Some(token));
    Ok(())
}

#[tauri::command(async)]
pub fn listenbrainz_clear_token() -> Result<(), String> {
    keyring::delete_secret(TOKEN_ACCOUNT)?;
    remember_token(None);
    Ok(())
}

#[tauri::command(async)]
pub fn listenbrainz_open_account(app: AppHandle) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;

    app.opener()
        .open_url(TOKEN_PAGE_URL, None::<&str>)
        .map_err(|e| format!("Could not open the browser: {e}"))
}

// --- Transport --------------------------------------------------------------

pub(crate) fn endpoint(root: &str, path: &str, params: &[(&str, &str)]) -> Result<reqwest::Url, String> {
    reqwest::Url::parse_with_params(&format!("{root}{path}"), params)
        .map_err(|e| format!("Could not build the request: {e}"))
}

/// The one HTTP client, built once and kept.
///
/// A `reqwest::Client` owns a connection pool; building a new one per request
/// throws that away and pays for a fresh TCP connect and TLS handshake every
/// time — measured against Last.fm, 514ms against 54ms on a warm one. The
/// artist path is nine requests, so it is the difference a listener hears.
fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .build()
            // Only fails if the TLS backend cannot start, and a default client
            // is a better answer than refusing every lookup for the session.
            .unwrap_or_default()
    })
}

/// Which service a URL is, for messages.
fn service(url: &reqwest::Url) -> &'static str {
    match url.host_str() {
        Some("musicbrainz.org") => "MusicBrainz",
        Some("api.deezer.com") => "Deezer",
        _ => "ListenBrainz",
    }
}

/// What a refusal says about itself, when it says anything.
///
/// Last.fm's refusal said why ("Pro Required") in its body, and only the status
/// reached the log: "403 Forbidden", which sent the first look at the wrong
/// end. The reason is kept now.
fn reason_in(body: &str) -> String {
    #[derive(Deserialize)]
    struct Refusal {
        error: Option<serde_json::Value>,
        message: Option<String>,
    }
    let Ok(refusal) = serde_json::from_str::<Refusal>(body) else {
        return String::new();
    };
    let text = match (refusal.error, refusal.message) {
        (Some(serde_json::Value::String(e)), _) => e,
        (_, Some(m)) => m,
        _ => return String::new(),
    };
    format!(" — {}", text.chars().take(200).collect::<String>())
}

/// Why a request got no answer, in words a log can be read by.
///
/// reqwest's own message is "error sending request for url (…)" for a refused
/// connection and for a server that never answered alike; the first report of
/// a lookup failing could not tell the two apart. The cause is underneath.
fn why_unreached(e: &reqwest::Error, timeout: Duration) -> String {
    if e.is_timeout() {
        return format!("no answer within {} s", timeout.as_secs());
    }
    // The URL is left out: it is long, and the service is named already.
    let text = e.to_string();
    let mut why = match text.find(" for url (") {
        Some(at) => text[..at].to_owned(),
        None => text,
    };
    let mut source = std::error::Error::source(e);
    while let Some(cause) = source {
        why.push_str(&format!(": {cause}"));
        source = cause.source();
    }
    why
}

/// One answer, whatever its status.
struct Answer {
    status: reqwest::StatusCode,
    /// How long ListenBrainz says to wait, on a 429.
    wait: Option<Duration>,
    body: String,
}

async fn ask(url: &reqwest::Url, token: Option<&str>, timeout: Duration) -> Result<Answer, String> {
    let name = service(url);
    let mut request = client()
        .get(url.clone())
        .timeout(timeout)
        .header("User-Agent", USER_AGENT);
    if let Some(token) = token {
        request = request.header("Authorization", format!("Token {token}"));
    }
    let response = request
        .send()
        .await
        .map_err(|e| format!("Could not reach {name}: {}", why_unreached(&e, timeout)))?;
    let status = response.status();
    let wait = response
        .headers()
        .get("x-ratelimit-reset-in")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(Duration::from_secs);
    let body = response
        .text()
        .await
        .map_err(|e| format!("Could not read the {name} response: {}", why_unreached(&e, timeout)))?;
    Ok(Answer { status, wait, body })
}

fn body_of(url: &reqwest::Url, answer: Answer) -> Result<String, String> {
    if !answer.status.is_success() {
        return Err(format!("{} returned {}{}.", service(url), answer.status, reason_in(&answer.body)));
    }
    Ok(answer.body)
}

/// One GET, returning the raw body.
///
/// ListenBrainz counts requests in a short window and answers 429 past it,
/// saying how long until the window opens again; that is waited out once.
pub(crate) async fn fetch(url: reqwest::Url, token: Option<&str>) -> Result<String, String> {
    fetch_within(url, token, REQUEST_TIMEOUT).await
}

/// `fetch`, giving up sooner or later than usual.
async fn fetch_within(url: reqwest::Url, token: Option<&str>, timeout: Duration) -> Result<String, String> {
    let mut answer = ask(&url, token, timeout).await?;
    if answer.status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        let wait = answer
            .wait
            .unwrap_or(Duration::from_secs(2))
            .clamp(Duration::from_secs(1), LONGEST_RATE_WAIT);
        tokio::time::sleep(wait).await;
        answer = ask(&url, token, timeout).await?;
    }
    body_of(&url, answer)
}

/// How many times MusicBrainz is asked before its "busy" is taken as an answer.
const MUSICBRAINZ_TRIES: u32 = 3;

/// A MusicBrainz GET, never sooner than a second after the last one.
///
/// MusicBrainz answers 503 "currently busy" now and then even to a client well
/// inside its one-a-second rule — two in a row in an afternoon's testing, from
/// any client. Taken as final, it cost a station its artist path; asked again a
/// couple of seconds later, it answered.
async fn musicbrainz(url: reqwest::Url) -> Result<String, String> {
    static LAST: OnceLock<tokio::sync::Mutex<Option<Instant>>> = OnceLock::new();
    let mut last = LAST.get_or_init(|| tokio::sync::Mutex::new(None)).lock().await;
    let mut tries = 0;
    loop {
        tries += 1;
        if let Some(at) = *last {
            let since = at.elapsed();
            if since < MUSICBRAINZ_GAP {
                tokio::time::sleep(MUSICBRAINZ_GAP - since).await;
            }
        }
        let answer = ask(&url, None, REQUEST_TIMEOUT).await;
        *last = Some(Instant::now());
        let answer = answer?;
        if answer.status == reqwest::StatusCode::SERVICE_UNAVAILABLE && tries < MUSICBRAINZ_TRIES {
            tokio::time::sleep(MUSICBRAINZ_GAP * tries).await;
            continue;
        }
        return body_of(&url, answer);
    }
}

// --- Names and ids ------------------------------------------------------------

/// A name's comparable form: letters and digits only, lower case.
///
/// Lower-cased before it is filtered, not after: "İ" lower-cases to "i" and a
/// combining dot, and a dot left in made "YİRMİ7" on Spotify a different name
/// from "yirmi7" on Deezer, which is how a Turkish hit found nothing. Accents
/// that arrive as combining marks go the same way, and the dotless "ı" counts
/// as "i", since the same name is written both ways from one service to the
/// next.
pub(crate) fn name_key(name: &str) -> String {
    name.chars()
        .flat_map(char::to_lowercase)
        .map(|c| if c == 'ı' { 'i' } else { c })
        .filter(|c| c.is_alphanumeric())
        .collect()
}

/// The first of several artists, as Groovium writes a song by more than one:
/// "yirmi7, Someone" is yirmi7. `None` when there is only one.
///
/// Only as a second try. A comma is in some names — "Tyler, The Creator" —
/// so the whole is always asked first.
pub(crate) fn first_artist(artist: &str) -> Option<&str> {
    let (first, _) = artist.split_once(", ")?;
    let first = first.trim();
    (!first.is_empty()).then_some(first)
}

/// The first artist of a credit: "Gorillaz featuring Shaun Ryder" is Gorillaz.
///
/// ListenBrainz names a recording by its whole credit, where Last.fm named the
/// main artist, and a Spotify search for the whole credit finds less.
fn primary_artist(credit: &str) -> String {
    // ASCII lower-casing keeps every byte where it was, so an index found in
    // the lowered copy is an index into the original.
    let lowered = credit.to_ascii_lowercase();
    let cut = [" featuring ", " feat. ", " feat ", " ft. ", " ft "]
        .iter()
        .filter_map(|marker| lowered.find(marker))
        .min();
    match cut {
        Some(at) => credit[..at].trim().to_owned(),
        None => credit.trim().to_owned(),
    }
}

/// Artists already turned into ids, by `name_key`; `None` for one MusicBrainz
/// does not know, so it is not searched for again this run.
fn artist_ids() -> &'static Mutex<HashMap<String, Option<String>>> {
    static IDS: OnceLock<Mutex<HashMap<String, Option<String>>>> = OnceLock::new();
    IDS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn remember_artist(name: &str, id: Option<String>) {
    let key = name_key(name);
    if !key.is_empty() {
        artist_ids().lock().unwrap_or_else(|e| e.into_inner()).insert(key, id);
    }
}

#[derive(Deserialize)]
struct ArtistSearch {
    #[serde(default)]
    artists: Vec<FoundArtist>,
}

#[derive(Deserialize)]
struct FoundArtist {
    id: String,
    name: String,
    #[serde(default)]
    score: u32,
}

/// The one MusicBrainz says this name is, if it is sure.
///
/// The artist named exactly so wins; failing that, a full-score match, which
/// is how an alias answers ("IU" for 아이유). Anything less sure is no answer,
/// the same as Last.fm saying it did not know the artist.
fn pick_artist(name: &str, found: &[FoundArtist]) -> Option<String> {
    let key = name_key(name);
    found
        .iter()
        .find(|a| a.score >= 90 && name_key(&a.name) == key)
        .or_else(|| found.iter().find(|a| a.score >= 100))
        .map(|a| a.id.clone())
}

/// An artist's MusicBrainz id, from what is known or a search.
async fn artist_id(name: &str) -> Result<Option<String>, String> {
    let key = name_key(name);
    if key.is_empty() {
        return Ok(None);
    }
    if let Some(known) = artist_ids().lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        return Ok(known.clone());
    }
    // A phrase, so only `"` and `\` need escaping inside it.
    let phrase = name.replace('\\', "\\\\").replace('"', "\\\"");
    let url = endpoint(
        MUSICBRAINZ_ROOT,
        "artist/",
        &[("query", &format!("artist:\"{phrase}\"")), ("limit", "5"), ("fmt", "json")],
    )?;
    let found: ArtistSearch = serde_json::from_str(&musicbrainz(url).await?)
        .map_err(|e| format!("Unexpected response from MusicBrainz: {e}"))?;
    let mut id = pick_artist(name, &found.artists);
    // "A, B" is two artists, and nobody's name.
    if id.is_none() {
        if let Some(first) = first_artist(name) {
            id = Box::pin(artist_id(first)).await?;
        }
    }
    remember_artist(name, id.clone());
    Ok(id)
}

#[derive(Deserialize)]
struct Lookup {
    recording_mbid: Option<String>,
    #[serde(default)]
    artist_mbids: Vec<String>,
    artist_credit_name: Option<String>,
}

/// What a lookup found: one recording of the song, and its artist's id.
struct Found {
    recording: String,
    artist: Option<String>,
}

/// The lookup's answer, keeping the artist's id when the artist it found is
/// the one asked about: that saves the artist path a MusicBrainz search.
fn found_from(asked_artist: &str, lookup: Lookup) -> Option<Found> {
    let recording = lookup.recording_mbid?;
    let artist = lookup.artist_mbids.first().cloned();
    if let (Some(credit), Some(id)) = (lookup.artist_credit_name.as_deref(), artist.as_ref()) {
        if name_key(&primary_artist(credit)) == name_key(asked_artist) {
            remember_artist(asked_artist, Some(id.clone()));
        }
    }
    Some(Found { recording, artist })
}

/// The song by its artist and title exactly, forgiving case and punctuation.
/// Fast, and needs no token.
async fn exact_lookup(artist: &str, title: &str) -> Result<Option<Found>, String> {
    let url = endpoint(
        LABS_ROOT,
        "acr-lookup/json",
        &[("artist_credit_name", artist), ("recording_name", title)],
    )?;
    let found: Vec<Lookup> = serde_json::from_str(&fetch(url, None).await?)
        .map_err(|e| format!("Unexpected response from ListenBrainz: {e}"))?;
    Ok(found.into_iter().next().and_then(|found| found_from(artist, found)))
}

/// The song by a looser match, which forgives spelling the way Last.fm's
/// `autocorrect` did. Needs the token, and is slower.
async fn fuzzy_lookup(token: &str, artist: &str, title: &str) -> Result<Option<Found>, String> {
    let url = endpoint(
        API_ROOT,
        "metadata/lookup/",
        &[("artist_name", artist), ("recording_name", title)],
    )?;
    let found: Lookup = serde_json::from_str(&fetch_within(url, Some(token), FUZZY_TIMEOUT).await?)
        .map_err(|e| format!("Unexpected response from ListenBrainz: {e}"))?;
    Ok(found_from(artist, found))
}

/// How long the looser lookup is given. It answers in well under a second when
/// it is up; when it is down it hangs, and every second here is a second the
/// next song waits.
const FUZZY_TIMEOUT: Duration = Duration::from_secs(3);

/// How long the looser lookup is left alone after it fails.
///
/// When ListenBrainz's search is down it does not refuse, it hangs: every song
/// the exact match did not know waited the whole timeout, eight seconds, for
/// nothing, before the station could try anything else.
const FUZZY_REST: Duration = Duration::from_secs(10 * 60);

/// When the looser lookup last failed.
static FUZZY_DOWN_AT: Mutex<Option<Instant>> = Mutex::new(None);

fn fuzzy_is_down() -> bool {
    FUZZY_DOWN_AT
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_some_and(|at| at.elapsed() < FUZZY_REST)
}

fn fuzzy_went_down() {
    *FUZZY_DOWN_AT.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
}

/// How many of a song's recordings are asked about.
const RECORDINGS_ASKED: usize = 2;

/// Which of a song's recordings to ask about: the ones listened to most.
///
/// One song is many recordings — the album cut, the single, each reissue — and
/// ListenBrainz keeps similarity under whichever ones people listened to, not
/// under the one MusicBrainz calls canonical. "Feel Good Inc." has nothing
/// under its canonical recording, and 50 and 89 similar songs under the two its
/// listens went to. The artist's list by listens says which those are.
fn recordings_of_song(title: &str, top: &[RawTopRecording]) -> Vec<String> {
    let key = name_key(&clean_title(title));
    let mut ids: Vec<String> = Vec::new();
    for recording in top {
        if name_key(&clean_title(&recording.recording_name)) == key && !ids.contains(&recording.recording_mbid) {
            ids.push(recording.recording_mbid.clone());
            if ids.len() == RECORDINGS_ASKED {
                break;
            }
        }
    }
    ids
}

/// The recordings of a song to ask about, or none if the song is not known.
///
/// Asked by the title as it would be on the record: "Interruptor - Slowed" and
/// "Firuze (Remastered)" are the song with a word about the recording after it.
/// The exact match first, then the looser one. The looser one is a search, and
/// ListenBrainz's search goes down on its own — it did on the day of the move,
/// and every lookup that reached it hung for the whole timeout — so its failing
/// is taken as "not known", and only both failing as a failure.
async fn song_recordings(token: Option<&str>, artist: &str, title: &str) -> Result<Vec<String>, String> {
    let title = clean_title(title);
    if artist.chars().count() + title.chars().count() > LOOKUP_MAX_CHARS {
        return Ok(Vec::new());
    }
    let mut exact = exact_lookup(artist, &title).await;
    if let (Ok(None), Some(first)) = (&exact, first_artist(artist)) {
        exact = exact_lookup(first, &title).await;
    }
    let found = match exact {
        Ok(Some(found)) => Some(found),
        // Without a token there is no looser lookup to try.
        _ if token.is_none() || fuzzy_is_down() => match exact {
            Ok(_) => None,
            Err(first) => return Err(first),
        },
        _ => match fuzzy_lookup(token.unwrap_or_default(), artist, &title).await {
            Ok(found) => found,
            Err(e) => {
                fuzzy_went_down();
                match exact {
                    Ok(_) => {
                        log::warn!(
                            "[listenbrainz] the looser lookup failed, and is left alone for {} min — {e}",
                            FUZZY_REST.as_secs() / 60
                        );
                        None
                    }
                    Err(first) => return Err(first),
                }
            }
        },
    };
    let Some(found) = found else {
        return Ok(Vec::new());
    };

    let mut ids = match (&found.artist, token) {
        (Some(artist), Some(token)) => match top_recordings(token, artist).await {
            Ok(top) => recordings_of_song(&title, &top),
            Err(e) => {
                log::warn!("[listenbrainz] could not read the artist's songs — {e}");
                Vec::new()
            }
        },
        // Without a token, the recording the lookup found is asked about alone.
        _ => Vec::new(),
    };
    if ids.is_empty() {
        ids.push(found.recording);
    }
    Ok(ids)
}

#[derive(Deserialize)]
struct RawSimilarRecording {
    recording_mbid: String,
    recording_name: String,
    artist_credit_name: String,
    #[serde(default)]
    score: f64,
}

/// One list of suggestions out of several, as Last.fm's 0..1: the closest at 1.
///
/// Each recording asked about answers on its own scale — the raw scores are
/// counts of listening sessions, and mean nothing but their proportions — so
/// each list is scaled against its own closest before they are put together.
/// A song in both, or in one twice under two recordings, is kept once, at the
/// higher score.
fn similar_from(lists: Vec<Vec<RawSimilarRecording>>, seeds: &[String]) -> Vec<SimilarTrack> {
    let mut best: HashMap<String, SimilarTrack> = HashMap::new();
    for list in lists {
        let list: Vec<_> = list.into_iter().filter(|r| !seeds.contains(&r.recording_mbid)).collect();
        let top = list.iter().map(|r| r.score).fold(0.0, f64::max);
        for r in list {
            let score = if top > 0.0 { r.score / top } else { 0.0 };
            let artist = primary_artist(&r.artist_credit_name);
            let key = format!("{}\u{1f}{}", name_key(&artist), name_key(&r.recording_name));
            if best.get(&key).map_or(true, |kept| kept.match_score < score) {
                best.insert(key, SimilarTrack { title: r.recording_name, artist, match_score: score });
            }
        }
    }
    let mut all: Vec<_> = best.into_values().collect();
    all.sort_by(|a, b| {
        b.match_score
            .total_cmp(&a.match_score)
            .then_with(|| a.artist.cmp(&b.artist))
            .then_with(|| a.title.cmp(&b.title))
    });
    all.truncate(SIMILAR_LIMIT);
    all
}

/// Tracks similar to the given one, most similar first.
///
/// Returns an empty list rather than an error when ListenBrainz simply knows
/// nothing about the track — that is an ordinary outcome for obscure or
/// local-only music, and the station should fall quiet rather than show a
/// failure.
pub(crate) async fn similar_tracks(artist: &str, title: &str) -> Result<Vec<SimilarTrack>, String> {
    let token = token_if_any();
    let seeds = song_recordings(token.as_deref(), artist, title).await?;
    if seeds.is_empty() {
        log::info!("[listenbrainz] the song is not known");
        return Ok(Vec::new());
    }

    // Every recording, in both datasets, at the same time: none of these
    // depends on another.
    let mut running = Vec::new();
    for seed in &seeds {
        for (dataset, algorithm) in SIMILAR_RECORDING_DATASETS {
            let url = endpoint(LABS_ROOT, dataset, &[("recording_mbids", seed), ("algorithm", algorithm)])?;
            running.push(tauri::async_runtime::spawn(async move { fetch(url, None).await }));
        }
    }
    let mut lists = Vec::new();
    let mut failed = None;
    for handle in running {
        match handle.await {
            Ok(Ok(body)) => lists.push(
                serde_json::from_str::<Vec<RawSimilarRecording>>(&body)
                    .map_err(|e| format!("Unexpected response from ListenBrainz: {e}"))?,
            ),
            Ok(Err(e)) => failed = Some(e),
            Err(e) => failed = Some(format!("The lookup stopped: {e}")),
        }
    }
    // One dataset answering for one recording is an answer; none is a failure.
    if lists.is_empty() {
        if let Some(e) = failed {
            return Err(e);
        }
    }
    let similar = similar_from(lists, &seeds);
    log::info!(
        "[listenbrainz] {} songs like the song, from {} of its recordings",
        similar.len(),
        seeds.len()
    );
    Ok(similar)
}

// --- The track lookup ---------------------------------------------------------

/// Songs like this one, from the first source that knows it.
///
/// YouTube Music's radio first, NetEase's similar songs second, ListenBrainz
/// third. The first two are unofficial and know far more; ListenBrainz is open
/// and will be there. Each is asked only when the one before had nothing, and
/// any of them failing — unreachable, refusing, answering in a shape this app
/// no longer reads — is said in the log and passed over, never the end of the
/// station. Only every source failing is a failure.
#[tauri::command(async)]
pub async fn station_similar_tracks(artist: String, title: String) -> Result<Vec<SimilarTrack>, String> {
    let (artist, title) = (artist.trim(), title.trim());
    if artist.is_empty() || title.is_empty() {
        return Ok(Vec::new());
    }
    let mut failures = Vec::new();

    match crate::youtube_music::similar_tracks(artist, title).await {
        Ok(found) if !found.is_empty() => return Ok(found),
        Ok(_) => {}
        Err(e) => {
            log::warn!("[youtube music] passed over — {e}");
            failures.push(e);
        }
    }
    match crate::netease::similar_tracks(artist, title).await {
        Ok(found) if !found.is_empty() => return Ok(found),
        Ok(_) => {}
        Err(e) => {
            log::warn!("[netease] passed over — {e}");
            failures.push(e);
        }
    }
    match similar_tracks(artist, title).await {
        Ok(found) => {
            if found.is_empty() && failures.len() == 2 {
                return Err(failures.remove(0));
            }
            Ok(found)
        }
        Err(e) => {
            log::warn!("[listenbrainz] passed over — {e}");
            if failures.len() == 2 {
                Err(failures.remove(0))
            } else {
                Ok(Vec::new())
            }
        }
    }
}

// --- The artist fallback ----------------------------------------------------

/// How many similar artists to ask for.
pub(crate) const SIMILAR_ARTIST_LIMIT: usize = 10;

/// How many of those artists actually have their top tracks fetched.
///
/// Each one is a request. This whole path runs only when the track lookup came
/// back empty, so this is a handful spent rarely rather than a burst spent
/// every song.
///
/// Was four, and four was the reason infinite play kept running dry. The
/// frontend holds the last three artists back so a run does not cluster, and
/// the seed's own artist on top of that — so a pool of four distinct artists
/// had nothing left to offer by the third time somebody came back to the same
/// song. Eight leaves five artists standing after the memory has taken its
/// three, which is the difference between a pool that thins and one that empties.
pub(crate) const ARTISTS_TO_MINE: usize = 8;

/// Top tracks taken from each artist.
///
/// Forty candidates, spread across eight artists. Which artist a suggestion is
/// by matters far more here than which of their songs it is.
pub(crate) const TOP_TRACKS_LIMIT: usize = 5;

/// How many artists are asked about at the same time.
///
/// The calls are independent, so queuing them was pure latency: eight in a row
/// is most of a second, which a listener felt as the gap before the next song.
/// Four rather than all eight because ListenBrainz counts requests in a short
/// window; two waves is two round trips and does not look like a burst.
pub(crate) const TOP_TRACKS_CONCURRENCY: usize = 4;

/// How much a track's rank within its artist discounts that artist's score.
///
/// Small on purpose: which artist it is matters far more than whether this was
/// their third or their eighth most played song.
const RANK_PENALTY: f64 = 0.05;

#[derive(Deserialize)]
struct RawSimilarArtist {
    artist_mbid: String,
    name: String,
    #[serde(default)]
    score: f64,
}

#[derive(Deserialize, Clone)]
struct RawTopRecording {
    recording_mbid: String,
    recording_name: String,
}

/// The artists to mine, with Last.fm-style 0..1 scores, closest first.
fn similar_artists_from(raw: Vec<RawSimilarArtist>, seed: &str) -> Vec<(String, String, f64)> {
    let mut raw: Vec<_> = raw.into_iter().filter(|a| a.artist_mbid != seed).collect();
    raw.sort_by(|a, b| b.score.total_cmp(&a.score));
    raw.truncate(SIMILAR_ARTIST_LIMIT);
    let top = raw.first().map(|a| a.score).unwrap_or(0.0);
    raw.into_iter()
        .map(|a| {
            let score = if top > 0.0 { a.score / top } else { 0.0 };
            (a.artist_mbid, a.name, score)
        })
        .collect()
}

/// An artist's best-known song names, most listened first, each name once.
///
/// The list arrives as recordings, and one song is often several — the album
/// cut, the single, a remaster — which Last.fm had already folded together.
fn top_names_from(top: &[RawTopRecording]) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    top.iter()
        .map(|r| r.recording_name.clone())
        .filter(|name| seen.insert(name_key(name)))
        .take(TOP_TRACKS_LIMIT)
        .collect()
}

/// How much of an artist's list by listens is kept. A song further down than
/// this is asked about by the one recording the lookup found.
const TOP_RECORDINGS_KEPT: usize = 300;

/// An artist's recordings, most listened first. Kept for the run: the answer
/// is the artist's whole catalogue, most of a megabyte for a big one, and both
/// the track lookup and the artist path read it.
async fn top_recordings(token: &str, artist: &str) -> Result<Vec<RawTopRecording>, String> {
    static KEPT: OnceLock<Mutex<HashMap<String, Vec<RawTopRecording>>>> = OnceLock::new();
    let kept = KEPT.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(top) = kept.lock().unwrap_or_else(|e| e.into_inner()).get(artist) {
        return Ok(top.clone());
    }
    let url = endpoint(API_ROOT, &format!("popularity/top-recordings-for-artist/{artist}"), &[])?;
    let mut top: Vec<RawTopRecording> = serde_json::from_str(&fetch(url, Some(token)).await?)
        .map_err(|e| format!("Unexpected response from ListenBrainz: {e}"))?;
    top.truncate(TOP_RECORDINGS_KEPT);
    kept.lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(artist.to_owned(), top.clone());
    Ok(top)
}

/// One artist's best-known songs, by name.
async fn top_tracks(token: &str, artist: &str) -> Result<Vec<String>, String> {
    Ok(top_names_from(&top_recordings(token, artist).await?))
}

/// Candidates drawn from artists similar to this one.
///
/// What `station_similar_tracks` falls back to. The artist is almost
/// always known even when the song is not, and a station that stops dead on
/// one unknown song loses a run that was going fine.
///
/// Asked of Deezer first (`deezer.rs`): the same ten artists and five songs
/// each that Last.fm gave, in about a second. Of ListenBrainz when Deezer does
/// not know the artist. And when no one has anyone similar, Deezer's radio for
/// the artist, which is mostly their own songs but is not nothing.
///
/// Answers in exactly the shape the track lookup does, so everything that
/// consumes it is unchanged. Fails only when every source failed.
#[tauri::command(async)]
pub async fn listenbrainz_artist_candidates(artist: String) -> Result<Vec<SimilarTrack>, String> {
    let token = token_if_any();
    let artist = artist.trim();
    if artist.is_empty() {
        return Ok(Vec::new());
    }
    let mut failed = None;

    match crate::deezer::similar_artist_tracks(artist).await {
        Ok(found) if !found.is_empty() => {
            log::info!("[deezer] {} songs by similar artists", found.len());
            return Ok(found);
        }
        Ok(_) => {}
        Err(e) => {
            log::warn!("[deezer] similar artists failed — {e}");
            failed = Some(e);
        }
    }
    // ListenBrainz's own artist path needs the token for an artist's songs.
    let by_listenbrainz = match token.as_deref() {
        Some(token) => similar_artist_tracks(token, artist).await,
        None => Ok(Vec::new()),
    };
    match by_listenbrainz {
        Ok(found) if !found.is_empty() => {
            log::info!("[listenbrainz] {} songs by similar artists", found.len());
            return Ok(found);
        }
        Ok(_) => {}
        Err(e) => {
            log::warn!("[listenbrainz] similar artists failed — {e}");
            failed = Some(e);
        }
    }
    match crate::deezer::artist_radio(artist).await {
        Ok(found) => {
            log::info!("[deezer] {} songs from the artist's radio", found.len());
            if found.is_empty() {
                if let Some(e) = failed {
                    return Err(e);
                }
            }
            Ok(found)
        }
        Err(e) => Err(failed.unwrap_or(e)),
    }
}

/// The same, from ListenBrainz: its similar artists, and their most listened.
async fn similar_artist_tracks(token: &str, artist: &str) -> Result<Vec<SimilarTrack>, String> {
    let token = token.to_owned();
    let Some(seed) = artist_id(artist).await? else {
        return Ok(Vec::new());
    };

    let url = endpoint(
        LABS_ROOT,
        "similar-artists/json",
        &[("artist_mbids", &seed), ("algorithm", ARTIST_ALGORITHM)],
    )?;
    let raw: Vec<RawSimilarArtist> = serde_json::from_str(&fetch(url, None).await?)
        .map_err(|e| format!("Unexpected response from ListenBrainz: {e}"))?;
    let artists = similar_artists_from(raw, &seed);
    for (id, name, _) in &artists {
        remember_artist(name, Some(id.clone()));
    }

    // The artist's own songs beside their neighbours', as on Deezer's path;
    // see `deezer::similar_artist_tracks`.
    let mut candidates = if artists.is_empty() {
        Vec::new()
    } else {
        crate::deezer::own_songs(artist, top_tracks(&token, &seed).await.unwrap_or_default())
    };

    // In waves rather than one at a time, and not all at once either; see
    // `TOP_TRACKS_CONCURRENCY`.
    for wave in artists
        .into_iter()
        .take(ARTISTS_TO_MINE)
        .collect::<Vec<_>>()
        .chunks(TOP_TRACKS_CONCURRENCY)
    {
        let running: Vec<_> = wave
            .iter()
            .map(|(id, name, score)| {
                let token = token.clone();
                let id = id.clone();
                (
                    name.clone(),
                    *score,
                    tauri::async_runtime::spawn(async move { top_tracks(&token, &id).await }),
                )
            })
            .collect();

        for (artist, score, handle) in running {
            // One artist failing costs that artist's suggestions, not the
            // answer. Giving up here would put back the dead end this exists
            // to remove — and a task that panicked is the same kind of nothing
            // as a request that failed.
            let Ok(Ok(tracks)) = handle.await else {
                continue;
            };
            for (rank, title) in tracks.into_iter().enumerate() {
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

/// How much of an artist's score a track keeps, given its rank among their top.
pub(crate) fn rank_factor(rank: usize) -> f64 {
    (1.0 - RANK_PENALTY * rank as f64).max(0.1)
}

// --- Tags --------------------------------------------------------------------

/// How many of an artist's tags are worth having. Past ten they are noise.
const ARTIST_TAG_LIMIT: usize = 10;

/// How many songs one page of a tag holds.
const TAG_TRACK_LIMIT: u32 = 50;

/// One of the words an artist is filed under, and how much.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Tag {
    pub name: String,
    /// Its weight on this artist, 0..100, the strongest at 100.
    pub count: f64,
}

#[derive(Deserialize)]
struct RawArtistMetadata {
    tag: Option<RawArtistTags>,
}

#[derive(Deserialize)]
struct RawArtistTags {
    #[serde(default)]
    artist: Vec<RawTag>,
}

#[derive(Deserialize)]
struct RawTag {
    tag: String,
    #[serde(default)]
    count: f64,
}

/// What this artist's music is called, strongest first.
///
/// What the front page's genre shelves are made from. Spotify still has a
/// field for genres and leaves it empty for most artists; MusicBrainz's tags
/// are written by the people listening, and most artists have some.
#[tauri::command(async)]
pub async fn listenbrainz_artist_tags(artist: String) -> Result<Vec<Tag>, String> {
    let Some(id) = artist_id(artist.trim()).await? else {
        return Ok(Vec::new());
    };
    let url = endpoint(API_ROOT, "metadata/artist/", &[("artist_mbids", &id), ("inc", "tag")])?;
    parse_artist_tags(&fetch(url, None).await?)
}

/// The tags, strongest first, weighed 0..100 against the strongest as
/// Last.fm's were. The raw counts are votes, often one or two.
fn parse_artist_tags(body: &str) -> Result<Vec<Tag>, String> {
    let parsed: Vec<RawArtistMetadata> =
        serde_json::from_str(body).map_err(|e| format!("Unexpected response from ListenBrainz: {e}"))?;
    let mut tags = parsed
        .into_iter()
        .next()
        .and_then(|a| a.tag)
        .map(|t| t.artist)
        .unwrap_or_default();
    tags.sort_by(|a, b| b.count.total_cmp(&a.count));
    tags.truncate(ARTIST_TAG_LIMIT);
    let top = tags.first().map(|t| t.count).unwrap_or(0.0);
    Ok(tags
        .into_iter()
        .map(|t| Tag {
            name: t.tag,
            count: if top > 0.0 { (t.count / top * 100.0).round() } else { 0.0 },
        })
        .collect())
}

#[derive(Deserialize)]
struct RawTagRecording {
    recording_mbid: String,
    #[serde(default)]
    percent: f64,
}

#[derive(Deserialize)]
struct RawRecordingMetadata {
    recording: Option<RawName>,
    artist: Option<RawName>,
}

#[derive(Deserialize)]
struct RawName {
    name: String,
}

/// Which band of popularity a page is: the first the most listened.
///
/// Last.fm's tag pages were a ranking, fifty to a page. ListenBrainz gives the
/// songs of a tag by where they rank on listens, as a percentile, and picks at
/// random within the band asked for; so a page is a band of ten points from
/// the top down.
///
/// The top is 0, not 100. ListenBrainz's own description says the most popular
/// are at 100, but the dataset is built as `(rank - 1) / (last rank - 1)` with
/// rank 1 the most listened (`listenbrainz_spark/tags/tags.py`), and asking for
/// 90..100 brings back songs almost nobody has played.
fn popularity_band(page: u32) -> (u32, u32) {
    let page = page.clamp(1, 10);
    (10 * (page - 1), 10 * page)
}

/// The songs most listened to under a tag, a page at a time.
///
/// Names only, in the same shape the station's lookups answer in, so finding
/// them on Spotify is the station's own work done again.
#[tauri::command(async)]
pub async fn listenbrainz_tag_tracks(tag: String, page: u32) -> Result<Vec<SimilarTrack>, String> {
    let name = tag.trim();
    if name.is_empty() {
        return Ok(Vec::new());
    }
    let (from, to) = popularity_band(page);
    let url = endpoint(
        API_ROOT,
        "lb-radio/tags",
        &[
            ("tag", name),
            ("pop_begin", &from.to_string()),
            ("pop_end", &to.to_string()),
            ("count", &TAG_TRACK_LIMIT.to_string()),
        ],
    )?;
    let mut found: Vec<RawTagRecording> = serde_json::from_str(&fetch(url, None).await?)
        .map_err(|e| format!("Unexpected response from ListenBrainz: {e}"))?;
    if found.is_empty() {
        return Ok(Vec::new());
    }
    // The most listened first, as Last.fm's ranking was; see `popularity_band`.
    found.sort_by(|a, b| a.percent.total_cmp(&b.percent));

    // The tag answers with ids; their names are one more request, all at once.
    let ids: Vec<&str> = found.iter().map(|r| r.recording_mbid.as_str()).collect();
    let url = endpoint(
        API_ROOT,
        "metadata/recording/",
        &[("recording_mbids", &ids.join(",")), ("inc", "artist")],
    )?;
    let names: HashMap<String, RawRecordingMetadata> = serde_json::from_str(&fetch(url, None).await?)
        .map_err(|e| format!("Unexpected response from ListenBrainz: {e}"))?;
    Ok(tag_tracks_from(&found, &names))
}

fn tag_tracks_from(
    found: &[RawTagRecording],
    names: &HashMap<String, RawRecordingMetadata>,
) -> Vec<SimilarTrack> {
    found
        .iter()
        .filter_map(|r| {
            let meta = names.get(&r.recording_mbid)?;
            Some(SimilarTrack {
                title: meta.recording.as_ref()?.name.clone(),
                artist: primary_artist(&meta.artist.as_ref()?.name),
                // A tag's list is a ranking, not a similarity: every song on
                // it is equally a song of that tag.
                match_score: 1.0,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Placeholder with the right shape, not anyone's token.
    const EXAMPLE_TOKEN: &str = "01234567-89ab-cdef-0123-456789abcdef";

    #[test]
    fn accepts_a_correctly_shaped_token() {
        assert!(validate(EXAMPLE_TOKEN).is_ok());
    }

    #[test]
    fn rejects_the_usual_mistakes() {
        for bad in [
            "",
            "0123",
            // A Last.fm key, or a Spotify Client ID: 32 hex, no dashes.
            "0123456789abcdef0123456789abcdef",
            "01234567-89ab-cdef-0123-456789abcdefaa",
            "0123456789-ab-cdef-0123-456789abcdef",
            "https://listenbrainz.org/settings/",
        ] {
            assert!(validate(bad).is_err(), "should reject {bad:?}");
        }
    }

    #[test]
    fn similar_recordings_are_scored_against_the_closest() {
        let body = r#"[
            {"recording_mbid":"b","recording_name":"D.A.N.C.E.","artist_credit_name":"Justice","score":613},
            {"recording_mbid":"seed","recording_name":"One More Time","artist_credit_name":"Daft Punk","score":900},
            {"recording_mbid":"c","recording_name":"DARE","artist_credit_name":"Gorillaz featuring Shaun Ryder","score":459.75}
        ]"#;
        let raw: Vec<RawSimilarRecording> = serde_json::from_str(body).expect("parses");
        let tracks = similar_from(vec![raw], &["seed".to_owned()]);

        assert_eq!(tracks.len(), 2, "the song itself is not its own suggestion");
        assert_eq!(tracks[0], SimilarTrack { title: "D.A.N.C.E.".into(), artist: "Justice".into(), match_score: 1.0 });
        assert_eq!(tracks[1].artist, "Gorillaz", "the main artist, as Last.fm named it");
        assert!((tracks[1].match_score - 0.75).abs() < 1e-9);
    }

    #[test]
    fn a_track_nobody_knows_yields_an_empty_list() {
        // Not an error: plenty of local music is unknown, and the station
        // should go quiet rather than show a failure.
        let raw: Vec<RawSimilarRecording> = serde_json::from_str("[]").expect("parses");
        assert!(similar_from(vec![raw], &[]).is_empty());
        assert!(similar_from(Vec::new(), &[]).is_empty());
        let none: Lookup = serde_json::from_str("{}").expect("an unknown song is an empty object");
        assert!(found_from("Anyone", none).is_none());
    }

    #[test]
    fn keeps_no_more_than_the_limit() {
        let many: Vec<String> = (0..150)
            .map(|i| format!(r#"{{"recording_mbid":"r{i}","recording_name":"t{i}","artist_credit_name":"a","score":{}}}"#, 1000 - i))
            .collect();
        let raw: Vec<RawSimilarRecording> = serde_json::from_str(&format!("[{}]", many.join(","))).expect("parses");
        assert_eq!(similar_from(vec![raw], &[]).len(), SIMILAR_LIMIT);
    }

    #[test]
    fn two_recordings_answers_are_put_together_each_on_its_own_scale() {
        let first: Vec<RawSimilarRecording> = serde_json::from_str(
            r#"[
                {"recording_mbid":"x1","recording_name":"Kids","artist_credit_name":"MGMT","score":400},
                {"recording_mbid":"y1","recording_name":"DARE","artist_credit_name":"Gorillaz","score":200}
            ]"#,
        )
        .expect("parses");
        let second: Vec<RawSimilarRecording> = serde_json::from_str(
            r#"[
                {"recording_mbid":"y2","recording_name":"DARE","artist_credit_name":"Gorillaz","score":30},
                {"recording_mbid":"z","recording_name":"Crazy","artist_credit_name":"Gnarls Barkley","score":15},
                {"recording_mbid":"b","recording_name":"Feel Good Inc.","artist_credit_name":"Gorillaz","score":99}
            ]"#,
        )
        .expect("parses");
        let tracks = similar_from(vec![first, second], &["a".to_owned(), "b".to_owned()]);
        let names: Vec<_> = tracks.iter().map(|t| (t.title.as_str(), t.match_score)).collect();
        // DARE leads the second list, so it is a 1 there, not the first's 0.5;
        // the song asked about is not among them, under either recording.
        assert_eq!(names, [("DARE", 1.0), ("Kids", 1.0), ("Crazy", 0.5)]);
    }

    #[test]
    fn a_song_is_found_among_its_artists_by_its_most_listened_recordings() {
        let top: Vec<RawTopRecording> = serde_json::from_str(
            r#"[
                {"recording_mbid":"main","recording_name":"Feel Good Inc."},
                {"recording_mbid":"other","recording_name":"Clint Eastwood"},
                {"recording_mbid":"main","recording_name":"Feel Good Inc."},
                {"recording_mbid":"single","recording_name":"Feel Good Inc"},
                {"recording_mbid":"third","recording_name":"Feel Good Inc. (Remastered)"},
                {"recording_mbid":"remix","recording_name":"Feel Good Inc. (Stanton Warriors remix)"}
            ]"#,
        )
        .expect("parses");
        assert_eq!(recordings_of_song("Feel Good Inc. - 2005 Remaster", &top), ["main", "single"]);
        assert!(recordings_of_song("Dirty Harry", &top).is_empty());
    }

    #[test]
    fn a_credit_is_cut_to_its_main_artist() {
        assert_eq!(primary_artist("Gorillaz featuring Shaun Ryder"), "Gorillaz");
        assert_eq!(primary_artist("Daft Punk feat. Pharrell Williams"), "Daft Punk");
        assert_eq!(primary_artist("Sezen Aksu Ft. Tarkan"), "Sezen Aksu");
        // "&" is part of many names, and so is "ft" inside a word.
        assert_eq!(primary_artist("Simon & Garfunkel"), "Simon & Garfunkel");
        assert_eq!(primary_artist("Daft Punk"), "Daft Punk");
        assert_eq!(primary_artist("Swift Delivery"), "Swift Delivery");
        // Bytes after a non-ASCII letter stay where they were.
        assert_eq!(primary_artist("Barış Manço feat. Kurtalan Ekspres"), "Barış Manço");
    }

    #[test]
    fn names_compare_without_case_or_punctuation() {
        assert_eq!(name_key("AC/DC"), name_key("ac dc"));
        assert_eq!(name_key("Barış Manço"), "barişmanço");
        assert!(name_key("--").is_empty());
    }

    #[test]
    fn a_turkish_capital_i_is_the_same_name_in_lower_case() {
        // "İ" lower-cases to "i" and a combining dot; the dot kept "YİRMİ7"
        // apart from "yirmi7", and a Turkish hit found nothing.
        assert_eq!(name_key("YİRMİ7"), name_key("yirmi7"));
        assert_eq!(name_key("BARIŞ MANÇO"), name_key("Barış Manço"));
        assert_eq!(name_key("Sezen Aksu"), name_key("SEZEN AKSU"));
    }

    #[test]
    fn several_artists_are_tried_by_the_first() {
        assert_eq!(first_artist("yirmi7, Someone"), Some("yirmi7"));
        assert_eq!(first_artist("Tyler, The Creator"), Some("Tyler"), "a second try, after the whole");
        assert_eq!(first_artist("yirmi7"), None);
        assert_eq!(first_artist(", Someone"), None);
    }

    #[test]
    fn the_artist_named_exactly_so_wins_over_a_higher_place() {
        let body = r#"{"artists":[
            {"id":"wrong","name":"Nirvana (UK)","score":100},
            {"id":"right","name":"Nirvana","score":98}
        ]}"#;
        let found: ArtistSearch = serde_json::from_str(body).expect("parses");
        assert_eq!(pick_artist("nirvana", &found.artists).as_deref(), Some("right"));
    }

    #[test]
    fn an_alias_is_taken_only_at_full_score() {
        let alias: ArtistSearch =
            serde_json::from_str(r#"{"artists":[{"id":"iu","name":"아이유","score":100}]}"#).expect("parses");
        assert_eq!(pick_artist("IU", &alias.artists).as_deref(), Some("iu"));
        let unsure: ArtistSearch =
            serde_json::from_str(r#"{"artists":[{"id":"x","name":"Someone Else","score":72}]}"#).expect("parses");
        assert_eq!(pick_artist("Nobody", &unsure.artists), None);
    }

    #[test]
    fn similar_artists_are_scored_like_last_fm_and_bounded() {
        let many: Vec<String> = (0..30)
            .map(|i| format!(r#"{{"artist_mbid":"a{i}","name":"n{i}","score":{}}}"#, 10000 - i * 100))
            .collect();
        let body = format!(r#"[{{"artist_mbid":"seed","name":"Seed","score":20000}},{}]"#, many.join(","));
        let raw: Vec<RawSimilarArtist> = serde_json::from_str(&body).expect("parses");
        let artists = similar_artists_from(raw, "seed");

        assert_eq!(artists.len(), SIMILAR_ARTIST_LIMIT);
        assert_eq!(artists[0].0, "a0", "the seed is not its own neighbour");
        assert_eq!(artists[0].2, 1.0);
        assert!((artists[1].2 - 0.99).abs() < 1e-9);
    }

    #[test]
    fn one_song_in_several_recordings_counts_once() {
        let body = r#"[
            {"recording_mbid":"1","recording_name":"Harder, Better, Faster, Stronger"},
            {"recording_mbid":"2","recording_name":"Digital Love"},
            {"recording_mbid":"3","recording_name":"Harder Better Faster Stronger"},
            {"recording_mbid":"4","recording_name":"Aerodynamic"},
            {"recording_mbid":"5","recording_name":"One More Time"},
            {"recording_mbid":"6","recording_name":"Around the World"},
            {"recording_mbid":"7","recording_name":"Technologic"}
        ]"#;
        let raw: Vec<RawTopRecording> = serde_json::from_str(body).expect("parses");
        assert_eq!(
            top_names_from(&raw),
            ["Harder, Better, Faster, Stronger", "Digital Love", "Aerodynamic", "One More Time", "Around the World"]
        );
    }

    #[test]
    fn parses_an_artist_tags_response() {
        let body = r#"[{"artist_mbid":"x","name":"Daft Punk","tag":{"artist":[
            {"tag":"house","count":2,"genre_mbid":"g"},
            {"tag":"french house","count":4,"genre_mbid":"g"},
            {"tag":"seen live","count":1}
        ]}}]"#;
        let tags = parse_artist_tags(body).expect("parses");
        assert_eq!(tags.len(), 3);
        assert_eq!(tags[0], Tag { name: "french house".into(), count: 100.0 });
        assert_eq!(tags[1].count, 50.0);
        assert_eq!(tags[2].count, 25.0);
    }

    #[test]
    fn an_artist_without_tags_has_none() {
        assert!(parse_artist_tags(r#"[{"artist_mbid":"x","name":"N"}]"#).expect("parses").is_empty());
        assert!(parse_artist_tags("[]").expect("parses").is_empty());
    }

    #[test]
    fn keeps_only_an_artists_strongest_tags() {
        let many: Vec<String> = (0..25).map(|i| format!(r#"{{"tag":"t{i}","count":{}}}"#, 100 - i)).collect();
        let body = format!(r#"[{{"tag":{{"artist":[{}]}}}}]"#, many.join(","));
        assert_eq!(parse_artist_tags(&body).expect("parses").len(), ARTIST_TAG_LIMIT);
    }

    #[test]
    fn a_tags_songs_keep_their_order_and_lose_the_unnamed() {
        let found: Vec<RawTagRecording> = serde_json::from_str(
            r#"[{"recording_mbid":"a","percent":100},{"recording_mbid":"gone","percent":99},{"recording_mbid":"b","percent":98}]"#,
        )
        .expect("parses");
        let names: HashMap<String, RawRecordingMetadata> = serde_json::from_str(
            r#"{
                "b":{"recording":{"name":"Autobahn"},"artist":{"name":"Kraftwerk"}},
                "a":{"recording":{"name":"Hallogallo"},"artist":{"name":"Neu! feat. Someone"}}
            }"#,
        )
        .expect("parses");
        let tracks = tag_tracks_from(&found, &names);
        assert_eq!(tracks.len(), 2);
        assert_eq!(tracks[0].title, "Hallogallo");
        assert_eq!(tracks[0].artist, "Neu!");
        assert_eq!(tracks[1].artist, "Kraftwerk");
        assert_eq!(tracks[1].match_score, 1.0);
    }

    #[test]
    fn pages_run_down_from_the_most_popular() {
        assert_eq!(popularity_band(1), (0, 10));
        assert_eq!(popularity_band(4), (30, 40));
        // Out of range is held to it, never a band ListenBrainz refuses.
        assert_eq!(popularity_band(0), (0, 10));
        assert_eq!(popularity_band(99), (90, 100));
    }

    #[test]
    fn a_refusal_says_why() {
        assert_eq!(
            reason_in(r#"{"code":401,"error":"Invalid authorization token."}"#),
            " — Invalid authorization token."
        );
        assert_eq!(reason_in(r#"{"message":"Pro Required","error":33}"#), " — Pro Required");
        assert_eq!(reason_in("<html>"), "");
    }

    #[test]
    fn rank_discounts_gently_and_never_to_nothing() {
        // Which artist it is matters more than which of their songs, so the
        // spread across one artist's top stays narrow.
        assert_eq!(rank_factor(0), 1.0);
        assert!(rank_factor(9) > 0.5, "the tenth song is still a real candidate");
        assert!(rank_factor(0) > rank_factor(9), "but the best-known one leads");
        // A floor, so a longer list could never produce a zero or negative
        // weight — which the picker reads as "never", not "unlikely".
        assert!(rank_factor(1000) >= 0.1);
    }

    #[test]
    // Constants on purpose: these pin the bounds, so a change to one fails here.
    #[allow(clippy::assertions_on_constants)]
    fn the_artist_fallback_is_bounded() {
        // It spends one request per artist mined, on top of the one that finds
        // them, so it must stay bounded and never mine more than it asked for.
        assert!(ARTISTS_TO_MINE <= 10, "bounded");
        assert!(ARTISTS_TO_MINE <= SIMILAR_ARTIST_LIMIT, "cannot mine what was not asked for");
        assert_eq!(ARTISTS_TO_MINE * TOP_TRACKS_LIMIT, 40, "the pool the station was tuned on");
    }

    #[test]
    #[allow(clippy::assertions_on_constants)]
    fn the_artist_calls_run_in_waves_rather_than_a_queue() {
        assert!(TOP_TRACKS_CONCURRENCY > 1, "a queue is what this replaced");
        assert!(TOP_TRACKS_CONCURRENCY < ARTISTS_TO_MINE, "waves, not a burst");
        assert!(ARTISTS_TO_MINE.div_ceil(TOP_TRACKS_CONCURRENCY) <= 3, "at most three round trips");
    }

    #[test]
    fn the_user_agent_identifies_the_app_and_its_maker() {
        // MusicBrainz blocks clients that do not say who they are.
        assert!(USER_AGENT.starts_with("Groovium/"));
        assert!(USER_AGENT.contains("https://"));
    }
}
