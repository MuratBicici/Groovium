//! Time-synced lyrics for the song that is playing.
//!
//! A local song is never looked for: it answers from the lyrics matched to it
//! by hand (`manual.rs`), or with none. A Spotify song whose lyrics the
//! listener chose by hand answers from those (`chosen.rs`). For any other song
//! several places are asked in turn, and the first synced answer that is this
//! song ends the search:
//!
//! 1. LRCLIB's exact lookup, with the title as Spotify has it.
//! 2. The same, with the title cleaned of what describes the recording rather
//!    than the song ("2011 Remaster", "feat. …", "Radio Edit"), when cleaning
//!    changed it.
//! 3. LRCLIB's search on the cleaned title and first artist.
//! 4. NetEase, when it is switched on.
//!
//! Timings come first. Words without them never end the search: LRCLIB
//! having only the words still sends it on to NetEase for synced ones, and
//! the words are used only when no place has timings.
//!
//! Anything found is checked to be the same song — title, artist, and a
//! length close enough that its timings are this recording's. Words without
//! timings are kept from the first place that had them, and returned if
//! nothing synced turns up. A place that cannot be reached is passed over, not
//! fatal; but an answer reached while one of them was unreachable is not kept
//! in the cache, because that place might have had the timings.
//!
//! Requests go out from here rather than from the webview, so the page's
//! security policy does not have to name these hosts.

pub mod chosen;
pub(crate) mod clean;
mod lrc;
mod lrclib;
pub mod manual;
pub mod timings;
mod merge;
mod netease;
mod script;

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

/// Whether NetEase is asked at all. Its endpoint is unofficial and may stop
/// answering at any time; see `netease.rs`. Off here switches it off entirely.
///
/// On by the project's own decision, with no setting for it: it is what finds
/// timed lyrics for much of what LRCLIB lacks. PRIVACY.md says that the song's
/// title and first artist go to NetEase when lyrics are on.
const NETEASE_ENABLED: bool = true;

/// Every request's limit. A place that has not answered by then is passed
/// over, so one slow source cannot hold the lyrics up for long.
const REQUEST_TIMEOUT: Duration = Duration::from_millis(4_000);

/// Sent to every source. LRCLIB asks clients to say who they are.
const USER_AGENT: &str = concat!(
    "Groovium/",
    env!("CARGO_PKG_VERSION"),
    " (https://github.com/MuratBicici/Groovium)"
);

/// How far another recording's length may be from this one's for its
/// timings to be trusted. LRCLIB's own exact lookup allows two seconds.
pub const SYNCED_GAP_MS: u32 = 4_000;

/// How far it may be and still be taken for its words alone.
pub const PLAIN_GAP_MS: u32 = 10_000;

// Deserialize as well as Serialize: lyrics matched by hand are written to a
// file of their own and read back from it (`manual.rs`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct LyricLine {
    pub time_ms: u32,
    pub text: String,
    /// The line in pieces — syllables or words — each with the moment it is
    /// sung, when some source times them. Joined, they are `text` exactly.
    /// Empty when only the line is timed.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub words: Vec<Syllable>,
}

/// A piece of a line and when it is sung.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Syllable {
    pub time_ms: u32,
    pub text: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "status", content = "data")]
pub enum LyricsResult {
    Synced(Vec<LyricLine>),
    Plain(String),
    Instrumental,
    NotFound,
}

/// Which record an answer came from, so it can be checked by eye.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Matched {
    pub track_name: String,
    pub artist_name: String,
    pub album_name: String,
    pub duration_s: f64,
    /// `lrclib:get`, `lrclib:get-clean`, `lrclib:search` or `netease`.
    pub via: &'static str,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LyricsLookup {
    pub result: LyricsResult,
    pub matched: Option<Matched>,
    /// The listener's own timing for these lines, for lyrics matched by hand
    /// that they have retimed. The lines stay as the source gave them; the
    /// frontend moves them, so the timing can be changed again or undone.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timing: Option<Vec<Pin>>,
}

/// One line held at a new moment: `line` is its place among the lines, `ms`
/// when it starts now. The frontend's `LyricsPin`, which says how they move.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct Pin {
    pub line: u32,
    pub ms: u32,
}

/// What one source found for the song.
#[derive(Clone, Debug)]
pub struct Found {
    pub result: LyricsResult,
    pub track_name: String,
    pub artist_name: String,
    pub album_name: String,
    pub duration_ms: u32,
    pub via: &'static str,
}

impl From<Found> for LyricsLookup {
    fn from(found: Found) -> Self {
        LyricsLookup {
            result: found.result,
            matched: Some(Matched {
                track_name: found.track_name,
                artist_name: found.artist_name,
                album_name: found.album_name,
                duration_s: f64::from(found.duration_ms) / 1000.0,
                via: found.via,
            }),
            timing: None,
        }
    }
}

/// The song being looked for, with its title cleaned once for every source.
#[derive(Clone, Debug)]
pub struct Query {
    pub title: String,
    pub clean_title: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: u32,
}

impl Query {
    pub fn new(title: &str, artist: &str, album: &str, duration_ms: u32) -> Self {
        Query {
            title: title.to_string(),
            clean_title: clean::clean_title(title),
            artist: artist.to_string(),
            album: album.to_string(),
            duration_ms,
        }
    }
}

/// Answers already had this session, by track id and the source asked. Only
/// answers every source was reachable for, so a failed request is asked again
/// next time.
#[derive(Default)]
pub struct LyricsCache(Mutex<HashMap<String, LyricsLookup>>);

// The arguments are the invoke's own fields, as the frontend sends them;
// gathering them in a struct would only move the list into the payload.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn get_lyrics(
    app: AppHandle,
    cache: State<'_, LyricsCache>,
    track_id: String,
    track_name: String,
    artist_name: String,
    album_name: String,
    duration_ms: u32,
    source: Option<String>,
) -> Result<LyricsLookup, String> {
    // Matched by hand: the lyrics saved for it, and nobody asked. Read each
    // time rather than cached, so a new match or a cleared one takes at once.
    if let Some(saved) = crate::library::saved_lyrics(&app, &track_id) {
        return Ok(saved);
    }
    // A song on this computer is never looked for: its tags are too often
    // wrong or missing to search by. Until it is matched by hand it has none,
    // and the lyrics view offers the match.
    if track_id.starts_with("library:") {
        return Ok(LyricsLookup {
            result: LyricsResult::NotFound,
            matched: None,
            timing: None,
        });
    }
    // Chosen by hand: those, whichever source is asked for, until they are
    // taken away. Read each time, as a song's matched lyrics are.
    if let Some(chosen) = chosen::chosen_lyrics(&app, &track_id) {
        return Ok(chosen);
    }
    let from = Source::named(source.as_deref());
    let key = format!("{track_id}|{}", from.name());
    if let Some(hit) = cache.0.lock().map_err(|e| e.to_string())?.get(&key) {
        return Ok(hit.clone());
    }

    let q = Query::new(&track_name, &artist_name, &album_name, duration_ms);
    let (lookup, settled) = match from {
        Source::Any => look_up(&q).await?,
        Source::Lrclib => from_lrclib(&q).await?,
        Source::Netease => from_netease(&q).await?,
    };
    if settled {
        cache
            .0
            .lock()
            .map_err(|e| e.to_string())?
            .insert(key, lookup.clone());
    }
    Ok(lookup)
}

/// Where to look.
///
/// Anywhere, in the usual order, unless somebody has said which. A record can
/// be timed wrongly — Metallica's "Turn the Page" on LRCLIB starts its words
/// nine seconds after the singing does, in all twenty copies of it — and
/// nothing here can hear that. The listener can, and can ask the other source
/// instead. Asked by name, only that source is asked, so what comes back is
/// that source's answer, including that it has none.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Source {
    Any,
    Lrclib,
    Netease,
}

impl Source {
    fn named(name: Option<&str>) -> Self {
        match name {
            Some("lrclib") => Source::Lrclib,
            Some("netease") if NETEASE_ENABLED => Source::Netease,
            _ => Source::Any,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Source::Any => "any",
            Source::Lrclib => "lrclib",
            Source::Netease => "netease",
        }
    }
}

async fn look_up(q: &Query) -> Result<(LyricsLookup, bool), String> {
    let mut w = Waterfall::default();
    if let Some(done) = ask_lrclib(q, &mut w).await {
        return Ok((done, true));
    }
    if NETEASE_ENABLED {
        if let Some(done) = w.offer(netease::find(q).await) {
            return Ok((done, true));
        }
    }
    w.finish()
}

/// Every way LRCLIB is asked, in order, until one of them settles it.
async fn ask_lrclib(q: &Query, w: &mut Waterfall) -> Option<LyricsLookup> {
    if let Some(done) = w.offer(lrclib::exact(q, &q.title, "lrclib:get").await) {
        return Some(done);
    }
    if q.clean_title != q.title {
        if let Some(done) = w.offer(lrclib::exact(q, &q.clean_title, "lrclib:get-clean").await) {
            return Some(done);
        }
    }
    // Given its syllables from the results it chose among, where some record
    // there times them. Nothing else is asked for them: another request on
    // every song for the rare one that has them is not worth the wait.
    w.offer(lrclib::search(q).await)
}

/// LRCLIB alone.
async fn from_lrclib(q: &Query) -> Result<(LyricsLookup, bool), String> {
    let mut w = Waterfall::default();
    match ask_lrclib(q, &mut w).await {
        Some(done) => Ok((done, true)),
        None => w.finish(),
    }
}

/// NetEase alone.
async fn from_netease(q: &Query) -> Result<(LyricsLookup, bool), String> {
    let mut w = Waterfall::default();
    if let Some(done) = w.offer(netease::find(q).await) {
        return Ok((done, true));
    }
    w.finish()
}

/// The search so far: the best answers that did not end it, and whether a
/// source failed.
#[derive(Default)]
struct Waterfall {
    /// Synced lyrics with a flaw — a romanization, or a syllable to a line —
    /// and how bad it is. Kept, the least flawed, and used if no place has
    /// them clean.
    flawed: Option<(u8, Found)>,
    plain: Option<Found>,
    failed: Option<String>,
}

impl Waterfall {
    /// One source's answer. `Some` when it settles the search: synced lyrics,
    /// or a piece known to have no words.
    fn offer(&mut self, answer: Result<Option<Found>, String>) -> Option<LyricsLookup> {
        match answer {
            Ok(Some(found)) => match &found.result {
                LyricsResult::Synced(lines) if flaw(lines) > 0 => {
                    let how_bad = flaw(lines);
                    if self
                        .flawed
                        .as_ref()
                        .map_or(true, |(worst, _)| how_bad < *worst)
                    {
                        self.flawed = Some((how_bad, found));
                    }
                    None
                }
                LyricsResult::Synced(_) | LyricsResult::Instrumental => Some(found.into()),
                LyricsResult::Plain(_) => {
                    if self.plain.is_none() {
                        self.plain = Some(found);
                    }
                    None
                }
                LyricsResult::NotFound => None,
            },
            Ok(None) => None,
            Err(e) => {
                log::warn!("a lyrics source failed: {e}");
                self.failed.get_or_insert(e);
                None
            }
        }
    }

    /// Nothing synced and clean anywhere: the least flawed synced lyrics if
    /// there were any, else the words if some place had them, and whether the
    /// answer may be kept.
    fn finish(self) -> Result<(LyricsLookup, bool), String> {
        let settled = self.failed.is_none();
        let best = self.flawed.map(|(_, found)| found).or(self.plain);
        match (best, self.failed) {
            (Some(plain), _) => Ok((plain.into(), settled)),
            (None, Some(e)) => Err(e),
            (None, None) => Ok((
                LyricsLookup {
                    result: LyricsResult::NotFound,
                    matched: None,
                    timing: None,
                },
                true,
            )),
        }
    }
}

/// What is wrong with synced lyrics, lower better: nothing, a romanization
/// of the song (`script.rs`), or a syllable to a line (`lrc::fragmented`).
/// The last is worst: a romanization can at least be read along with.
pub fn flaw(lines: &[LyricLine]) -> u8 {
    if lrc::fragmented(lines) {
        2
    } else if script::lines_romanized(lines) {
        1
    } else {
        0
    }
}

/// A field a source may send as `null`: read as its empty value. `default`
/// alone covers a field that is missing, not one that is there and null — and
/// one null among fifty search results failed the whole search.
pub fn or_default<'de, D, T>(d: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}

/// The candidate nearest in length, within `PLAIN_GAP_MS`.
///
/// Those close enough for their timings to hold come first, and among them
/// the best by `rank` — lower is better; after them, those that are only close
/// enough to read. Within each, the nearest.
pub fn pick_nearest<'a, T>(
    items: &[&'a T],
    duration_ms: u32,
    length: impl Fn(&T) -> u32,
    rank: impl Fn(&T) -> u8,
) -> Option<&'a T> {
    items
        .iter()
        .copied()
        .filter(|item| length(item).abs_diff(duration_ms) <= PLAIN_GAP_MS)
        .min_by_key(|item| {
            let gap = length(item).abs_diff(duration_ms);
            (gap > SYNCED_GAP_MS, rank(item), gap)
        })
}

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .build()
            .unwrap_or_default()
    })
}

/// How long to wait before asking again a source that said it was busy, once
/// for each try after the first.
///
/// LRCLIB answers 503 "The server is busy, please retry in a moment" often
/// enough that the lyrics view said it could not load them several times an
/// evening, for songs it had. Kept short: a lookup asks LRCLIB up to three
/// times, and someone is waiting for the words.
const BUSY_RETRIES: [Duration; 2] = [Duration::from_millis(700), Duration::from_millis(1_500)];

/// Whether an answer says to ask again shortly rather than that something is wrong.
fn busy(status: reqwest::StatusCode) -> bool {
    status == reqwest::StatusCode::SERVICE_UNAVAILABLE || status == reqwest::StatusCode::TOO_MANY_REQUESTS
}

/// One GET. `None` for a 404, which is "no such track" to both sources.
/// Asked again, a little later, while the source says it is busy.
async fn fetch(url: reqwest::Url, referer: Option<&str>) -> Result<Option<String>, String> {
    let host = url.host_str().unwrap_or("?").to_string();
    let mut waits = BUSY_RETRIES.iter();
    let response = loop {
        let mut request = client().get(url.clone()).header("User-Agent", USER_AGENT);
        if let Some(referer) = referer {
            request = request.header("Referer", referer);
        }
        let response = request
            .send()
            .await
            .map_err(|e| format!("Could not reach {host}: {e}"))?;
        match waits.next() {
            Some(wait) if busy(response.status()) => tokio::time::sleep(*wait).await,
            _ => break response,
        }
    };
    let status = response.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !status.is_success() {
        return Err(format!("{host} returned {status}."));
    }
    response
        .text()
        .await
        .map(Some)
        .map_err(|e| format!("Could not read the answer from {host}: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_busy_source_is_asked_again_and_a_missing_record_is_not() {
        assert!(busy(reqwest::StatusCode::SERVICE_UNAVAILABLE));
        assert!(busy(reqwest::StatusCode::TOO_MANY_REQUESTS));
        assert!(!busy(reqwest::StatusCode::NOT_FOUND));
        assert!(!busy(reqwest::StatusCode::INTERNAL_SERVER_ERROR));
        assert!(!busy(reqwest::StatusCode::OK));
    }

    fn found(result: LyricsResult, via: &'static str) -> Found {
        Found {
            result,
            track_name: "Song".into(),
            artist_name: "Band".into(),
            album_name: String::new(),
            duration_ms: 180_000,
            via,
        }
    }

    fn synced() -> LyricsResult {
        LyricsResult::Synced(vec![LyricLine {
            time_ms: 0,
            text: "x".into(),
            ..Default::default()
        }])
    }

    #[test]
    fn a_source_is_asked_by_name_and_anything_else_is_the_usual_order() {
        assert_eq!(Source::named(Some("lrclib")), Source::Lrclib);
        assert_eq!(Source::named(Some("netease")), Source::Netease);
        assert_eq!(Source::named(None), Source::Any);
        assert_eq!(Source::named(Some("somewhere")), Source::Any);
        // Each is its own answer in the cache: asking NetEase must not hand
        // back what LRCLIB said.
        assert_ne!(Source::Lrclib.name(), Source::Netease.name());
        assert_ne!(Source::Any.name(), Source::Lrclib.name());
    }

    #[test]
    fn stops_at_the_first_synced_answer() {
        let mut w = Waterfall::default();
        assert!(w.offer(Ok(None)).is_none());
        let done = w.offer(Ok(Some(found(synced(), "lrclib:search"))));
        assert_eq!(
            done.and_then(|d| d.matched).map(|m| m.via),
            Some("lrclib:search")
        );
    }

    #[test]
    fn words_from_lrclib_do_not_stop_netease_being_asked_for_timings() {
        // Timings come first: LRCLIB having only the words is not an answer,
        // and NetEase's synced lyrics win over them.
        let mut w = Waterfall::default();
        assert!(w
            .offer(Ok(Some(found(
                LyricsResult::Plain("words".into()),
                "lrclib:get"
            ))))
            .is_none());
        let done = w.offer(Ok(Some(found(synced(), "netease"))));
        let done = done.expect("synced lyrics settle it");
        assert!(matches!(done.result, LyricsResult::Synced(_)));
        assert_eq!(done.matched.map(|m| m.via), Some("netease"));
    }

    fn romaji(via: &'static str) -> Found {
        let text = "kimi no koe ga kikoeru zutto mae kara shitteita sora no iro mo kaze no oto mo subete ga kagayaite ita namida wo fuite";
        found(
            LyricsResult::Synced(vec![LyricLine {
                time_ms: 0,
                text: text.into(),
                ..Default::default()
            }]),
            via,
        )
    }

    #[test]
    fn a_romanization_waits_for_the_song_s_own_script() {
        let mut w = Waterfall::default();
        assert!(w.offer(Ok(Some(romaji("lrclib:get")))).is_none());
        let native = found(
            LyricsResult::Synced(vec![LyricLine {
                time_ms: 0,
                text: "君の声が聞こえる".into(),
                ..Default::default()
            }]),
            "netease",
        );
        let done = w
            .offer(Ok(Some(native)))
            .expect("its own script settles it");
        assert_eq!(done.matched.map(|m| m.via), Some("netease"));
    }

    #[test]
    fn a_romanization_is_still_better_than_no_timings() {
        let mut w = Waterfall::default();
        w.offer(Ok(Some(found(
            LyricsResult::Plain("words".into()),
            "lrclib:get",
        ))));
        w.offer(Ok(Some(romaji("lrclib:search"))));
        let (lookup, _) = w.finish().unwrap();
        assert!(matches!(lookup.result, LyricsResult::Synced(_)));
    }

    fn syllables(via: &'static str) -> Found {
        let lines = (0..30)
            .map(|i| LyricLine {
                time_ms: i * 100,
                text: "문".into(),
                ..Default::default()
            })
            .collect();
        found(LyricsResult::Synced(lines), via)
    }

    #[test]
    fn a_syllable_to_a_line_waits_for_whole_lines() {
        let mut w = Waterfall::default();
        assert!(w.offer(Ok(Some(syllables("lrclib:get")))).is_none());
        let done = w.offer(Ok(Some(found(synced(), "lrclib:search"))));
        assert_eq!(
            done.and_then(|d| d.matched).map(|m| m.via),
            Some("lrclib:search")
        );
    }

    #[test]
    fn the_least_flawed_is_kept_whatever_order_they_come_in() {
        let mut w = Waterfall::default();
        w.offer(Ok(Some(syllables("lrclib:get"))));
        w.offer(Ok(Some(romaji("lrclib:search"))));
        w.offer(Ok(Some(syllables("netease"))));
        let (lookup, _) = w.finish().unwrap();
        assert_eq!(lookup.matched.map(|m| m.via), Some("lrclib:search"));
    }

    #[test]
    fn keeps_the_first_words_while_it_looks_for_timings() {
        let mut w = Waterfall::default();
        assert!(w
            .offer(Ok(Some(found(
                LyricsResult::Plain("first".into()),
                "lrclib:get"
            ))))
            .is_none());
        assert!(w
            .offer(Ok(Some(found(
                LyricsResult::Plain("second".into()),
                "netease"
            ))))
            .is_none());
        let (lookup, settled) = w.finish().unwrap();
        assert_eq!(lookup.result, LyricsResult::Plain("first".into()));
        assert!(settled);
    }

    #[test]
    fn a_piece_without_words_settles_it() {
        let mut w = Waterfall::default();
        assert!(w
            .offer(Ok(Some(found(LyricsResult::Instrumental, "lrclib:get"))))
            .is_some());
    }

    #[test]
    fn does_not_keep_an_answer_reached_past_a_failure() {
        let mut w = Waterfall::default();
        w.offer(Ok(Some(found(
            LyricsResult::Plain("words".into()),
            "lrclib:get",
        ))));
        w.offer(Err("netease timed out".into()));
        let (_, settled) = w.finish().unwrap();
        assert!(!settled);
    }

    #[test]
    fn fails_only_when_nothing_was_found_and_something_failed() {
        let mut w = Waterfall::default();
        w.offer(Err("lrclib is down".into()));
        assert!(w.finish().is_err());

        let (lookup, settled) = Waterfall::default().finish().unwrap();
        assert_eq!(lookup.result, LyricsResult::NotFound);
        assert!(settled);
    }

    #[test]
    fn nearest_prefers_timings_that_hold() {
        let lengths = [
            (180_000u32, false),
            (183_000, true),
            (186_000, true),
            (191_000, true),
        ];
        let items: Vec<&(u32, bool)> = lengths.iter().collect();
        let pick = |d| pick_nearest(&items, d, |i| i.0, |i| u8::from(!i.1)).map(|i| i.0);
        // In step and synced beats in step and nearer but unsynced.
        assert_eq!(pick(180_000), Some(183_000));
        // In step without timings beats timings from another take, which
        // could only be read anyway.
        let other = [(180_000u32, false), (186_000, true)];
        let other: Vec<&(u32, bool)> = other.iter().collect();
        assert_eq!(
            pick_nearest(&other, 180_000, |i| i.0, |i| u8::from(!i.1)).map(|i| i.0),
            Some(180_000)
        );
        // Nothing in step: the nearest readable one.
        assert_eq!(pick(195_500), Some(191_000));
        // Nothing within reach at all.
        assert_eq!(pick(250_000), None);
        assert_eq!(pick(191_000 + PLAIN_GAP_MS), Some(191_000));
        assert_eq!(pick(191_000 + PLAIN_GAP_MS + 1), None);
    }

    /// Asks the real sources about real songs and prints what came back. Not
    /// run with the rest, since it needs the network: `cargo test lyrics::tests::live -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn live() {
        let songs = [
            (
                "Get Lucky (feat. Pharrell Williams & Nile Rodgers) - Radio Edit",
                "Daft Punk, Pharrell Williams, Nile Rodgers",
                "Get Lucky",
                248_413,
            ),
            (
                "Bohemian Rhapsody - Remastered 2011",
                "Queen",
                "A Night At The Opera (2011 Remaster)",
                354_947,
            ),
            ("Şımarık", "Tarkan", "Ölürüm Sana", 234_000),
            ("Blinding Lights", "The Weeknd", "After Hours", 200_040),
            (
                "Cry For Me - Slowed + Reverb",
                "Camila Cabello",
                "",
                170_000,
            ),
            ("Flying Theme", "John Williams", "E.T.", 240_000),
            ("iffy iffy", "LE SSERAFIM", "PUREFLOW pt.1", 129_500),
            // LRCLIB's exact match for this one is a romanization.
            (
                "Wonderland Trickery",
                "Sān-Z, HOYO-MiX",
                "Wonderland Trickery",
                199_316,
            ),
            // LRCLIB holds this one a syllable to a line as well as a line at a time.
            ("Biggest Fan", "IRENE", "Like A Flower", 168_000),
        ];
        tauri::async_runtime::block_on(async {
            for (title, artist, album, ms) in songs {
                let q = Query::new(title, artist, album, ms);
                let started = std::time::Instant::now();
                let answer = look_up(&q).await;
                let took = started.elapsed().as_millis();
                match answer {
                    Ok((lookup, settled)) => {
                        let kind = match &lookup.result {
                            LyricsResult::Synced(l) => format!(
                                "Synced ({} lines, {} with syllables)",
                                l.len(),
                                l.iter().filter(|x| !x.words.is_empty()).count()
                            ),
                            LyricsResult::Plain(_) => "Plain".into(),
                            LyricsResult::Instrumental => "Instrumental".into(),
                            LyricsResult::NotFound => "NotFound".into(),
                        };
                        let via = lookup
                            .matched
                            .map(|m| {
                                format!(
                                    "{} — {} [{}] {:.1}s",
                                    m.track_name, m.artist_name, m.via, m.duration_s
                                )
                            })
                            .unwrap_or_default();
                        println!("{took:>5} ms  {title} | clean: {} | {kind} | {via} | settled {settled}", q.clean_title);
                    }
                    Err(e) => println!("{took:>5} ms  {title} | error {e}"),
                }
            }
        });
    }

    /// NetEase on its own, so it is known to work even when LRCLIB answers
    /// first: `cargo test lyrics::tests::live_netease -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn live_translated() {
        // Most of LRCLIB's records for this one carry an English translation
        // after a caret on every line. What comes back has to be the song alone.
        let q = Query::new("POP!", "NAYEON", "POP!", 169_000);
        tauri::async_runtime::block_on(async {
            let (lookup, _) = look_up(&q).await.expect("a lookup");
            let LyricsResult::Synced(lines) = lookup.result else {
                panic!("expected synced lyrics");
            };
            for line in lines.iter().take(12) {
                println!("{:>6} {}", line.time_ms, line.text);
            }
            let left = lines.iter().filter(|l| l.text.contains('^')).count();
            assert_eq!(left, 0, "{left} lines still carry a translation");
        });
    }

    #[test]
    #[ignore]
    fn live_netease() {
        let q = Query::new(
            "Get Lucky (feat. Pharrell Williams & Nile Rodgers)",
            "Daft Punk, Pharrell Williams, Nile Rodgers",
            "",
            369_626,
        );
        let found = tauri::async_runtime::block_on(netease::find(&q));
        match found {
            Ok(Some(f)) => {
                let kind = match &f.result {
                    LyricsResult::Synced(l) => {
                        format!("Synced ({} lines), first: {:?}", l.len(), l.first())
                    }
                    other => format!("{other:?}"),
                };
                println!(
                    "{} — {} {}ms | {kind}",
                    f.track_name, f.artist_name, f.duration_ms
                );
            }
            other => println!("{other:?}"),
        }
    }
}
