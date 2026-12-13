//! Spotify's player in a process of its own, where the webview cannot host it.
//!
//! Spotify's SDK needs Widevine. WebView2 has it and WebKitGTK does not, so on
//! Linux the SDK runs in a hidden Electron window (`spotify-helper/`) and the
//! page drives it from here: lines of JSON, one way on the helper's standard
//! input and the other on its standard output. No port is opened, and the
//! helper ends with its input, so it cannot outlive this app.
//!
//! What is said is passed on and never read or logged: access tokens go by.

use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

/// What the helper says, as the page hears it.
const EVENT: &str = "spotify:helper";

/// Set to an Electron to use instead of the one packed with the app.
const ELECTRON: &str = "GROOVIUM_ELECTRON";

struct Running {
    child: Child,
    input: ChildStdin,
    run: u64,
}

#[derive(Default)]
struct Inner {
    running: Option<Running>,
    runs: u64,
}

/// The one helper, if there is one.
#[derive(Default)]
pub struct Helper(Arc<Mutex<Inner>>);

/// A word from the helper, and which run of it said so: the last words of one
/// that was replaced must not be taken for its successor's.
#[derive(Serialize, Clone)]
struct Said {
    run: u64,
    message: Value,
}

fn held(inner: &Mutex<Inner>) -> MutexGuard<'_, Inner> {
    inner.lock().unwrap_or_else(PoisonError::into_inner)
}

fn end(mut running: Running) {
    let _ = running.child.kill();
    let _ = running.child.wait();
}

/// The Electron and the folder it is to run.
fn whereabouts(app: &AppHandle) -> Result<(PathBuf, PathBuf), String> {
    let packed = app.path().resource_dir().map_err(|e| e.to_string())?.join("spotify-helper");
    let electron =
        std::env::var_os(ELECTRON).map_or_else(|| packed.join("electron/electron"), PathBuf::from);
    let page = if cfg!(debug_assertions) {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("spotify-helper")
    } else {
        packed.join("app")
    };
    if !electron.is_file() {
        log::warn!("[spotify] no helper at {}", electron.display());
        return Err("The part of Groovium that plays Spotify on Linux is missing.".into());
    }
    Ok((electron, page))
}

/// Start the helper, in place of any that is running.
///
/// Answers with the number of the run, or with nothing where the webview can
/// host the player itself.
#[tauri::command(async)]
pub fn spotify_helper_start(app: AppHandle, helper: State<'_, Helper>) -> Result<Option<u64>, String> {
    if !cfg!(target_os = "linux") {
        return Ok(None);
    }
    let (electron, page) = whereabouts(&app)?;
    let data = app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("spotify-helper");

    let mut inner = held(&helper.0);
    if let Some(old) = inner.running.take() {
        end(old);
    }
    let mut child = Command::new(&electron)
        .arg(&page)
        .arg(format!("--groovium-data={}", data.display()))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| {
            log::warn!("[spotify] the helper did not start: {e}");
            format!("The part of Groovium that plays Spotify did not start: {e}")
        })?;
    let (Some(input), Some(output)) = (child.stdin.take(), child.stdout.take()) else {
        let _ = child.kill();
        return Err("The part of Groovium that plays Spotify cannot be spoken to.".into());
    };
    inner.runs += 1;
    let run = inner.runs;
    inner.running = Some(Running { child, input, run });
    drop(inner);
    log::info!("[spotify] helper started (run {run})");

    let shared = helper.0.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(output).lines() {
            let Ok(line) = line else { break };
            // Chromium has a line or two of its own to say now and then.
            let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
            let _ = app.emit(EVENT, Said { run, message });
        }
        // Its output closing is the helper ending. Not news when it was ended
        // from here: whoever did that has already taken it out.
        let mut inner = held(&shared);
        if inner.running.as_ref().map(|now| now.run) != Some(run) {
            return;
        }
        let code = inner.running.take().and_then(|mut gone| gone.child.wait().ok()).and_then(|s| s.code());
        drop(inner);
        log::warn!("[spotify] the helper ended by itself (run {run}, code {code:?})");
        let _ = app.emit(EVENT, Said { run, message: json!({ "type": "gone" }) });
    });
    Ok(Some(run))
}

/// Say something to the helper.
#[tauri::command(async)]
pub fn spotify_helper_say(helper: State<'_, Helper>, message: Value) -> Result<(), String> {
    let mut inner = held(&helper.0);
    let running = inner.running.as_mut().ok_or("The Spotify helper is not running.")?;
    // One line whatever is in it: JSON escapes its own line breaks.
    writeln!(running.input, "{message}").map_err(|e| format!("The Spotify helper is not listening: {e}"))
}

/// The app is closing.
pub fn finish(helper: &Helper) {
    if let Some(running) = held(&helper.0).running.take() {
        end(running);
    }
}
