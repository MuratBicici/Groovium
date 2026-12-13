//! Local songs, over HTTP, for the webview that can play them no other way.
//!
//! WebKitGTK's media player does not know the app's own `asset:` scheme. Given
//! a song from memory instead, as a blob, it plays with holes: an MP3 loses a
//! frame at every 64 KB it reads and a FLAC falls silent within seconds. The
//! same files over HTTP come out whole, so on Linux they are served from here,
//! to this computer alone.
//!
//! Any program on the computer can knock on a port, so the address has a secret
//! in it, new with each start, and what may be read is what `asset:` may read:
//! the library and the songs linked into it.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use tauri::{AppHandle, Manager, State};
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

/// Where the songs are served, once something has asked.
#[derive(Default)]
pub struct Songs(Mutex<Option<String>>);

type Allowed = Arc<dyn Fn(&Path) -> bool + Send + Sync>;

/// The address songs are found under, each by its path, or nothing where the
/// webview plays them from `asset:`.
#[tauri::command(async)]
pub fn songs_address(app: AppHandle, songs: State<'_, Songs>) -> Result<Option<String>, String> {
    if !cfg!(target_os = "linux") {
        return Ok(None);
    }
    let mut at = songs.0.lock().unwrap_or_else(PoisonError::into_inner);
    if at.is_none() {
        let scope = app.asset_protocol_scope();
        let address = serve(Arc::new(move |path| scope.is_allowed(path))).map_err(|e| {
            log::warn!("[songs] could not be served: {e}");
            format!("Local songs cannot be played: {e}")
        })?;
        *at = Some(address);
    }
    Ok(at.clone())
}

fn serve(allowed: Allowed) -> Result<String, String> {
    let mut secret = [0u8; 24];
    getrandom::fill(&mut secret).map_err(|e| e.to_string())?;
    let secret = URL_SAFE_NO_PAD.encode(secret);
    let server = Server::http(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
    let port = server.server_addr().to_ip().ok_or("no port")?.port();

    let prefix = format!("/{secret}/");
    std::thread::spawn(move || {
        for request in server.incoming_requests() {
            // One each: a song is read as slowly as it plays.
            let (prefix, allowed) = (prefix.clone(), allowed.clone());
            std::thread::spawn(move || answer(request, &prefix, &allowed));
        }
        log::warn!("[songs] no longer served");
    });
    Ok(format!("http://127.0.0.1:{port}/{secret}"))
}

fn answer(request: Request, prefix: &str, allowed: &Allowed) {
    let song = request.url().strip_prefix(prefix).and_then(unescaped).map(PathBuf::from);
    let Some(song) = song.filter(|song| *request.method() == Method::Get && allowed(song)) else {
        let _ = request.respond(Response::empty(404));
        return;
    };
    let opened = File::open(&song).and_then(|file| Ok((file.metadata()?, file)));
    let (size, mut file) = match opened {
        Ok((about, file)) if about.is_file() => (about.len(), file),
        Ok(_) => {
            let _ = request.respond(Response::empty(404));
            return;
        }
        Err(e) => {
            log::warn!("[songs] could not be read: {e}");
            let _ = request.respond(Response::empty(404));
            return;
        }
    };

    let asked = request.headers().iter().find(|h| h.field.equiv("Range")).map(|h| h.value.as_str());
    let part = match asked.map(|asked| part_of(asked, size)) {
        Some(Some(part)) => Some(part),
        Some(None) => {
            let refused = Response::empty(416).with_header(header("Content-Range", &format!("bytes */{size}")));
            let _ = request.respond(refused);
            return;
        }
        None => None,
    };
    let (from, length) = part.unwrap_or((0, size));
    if let Err(e) = file.seek(SeekFrom::Start(from)) {
        log::warn!("[songs] could not be read from the middle: {e}");
        let _ = request.respond(Response::empty(500));
        return;
    }

    let mut headers = vec![header("Content-Type", kind_of(&song)), header("Accept-Ranges", "bytes")];
    if part.is_some() {
        headers.push(header("Content-Range", &format!("bytes {from}-{}/{size}", from + length - 1)));
    }
    let status = StatusCode(if part.is_some() { 206 } else { 200 });
    // Never in chunks: the player asks for the length to know where to seek.
    let response = Response::new(status, headers, file.take(length), usize::try_from(length).ok(), None)
        .with_chunked_threshold(usize::MAX);
    // Fails whenever the player has heard enough, which is not worth a word.
    let _ = request.respond(response);
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("a plain header")
}

/// `bytes=from-to`, `bytes=from-` or `bytes=-last`, as where to start and how
/// much to read. Nothing for what lies outside the file or asks for several.
fn part_of(asked: &str, size: u64) -> Option<(u64, u64)> {
    let (from, to) = asked.trim().strip_prefix("bytes=")?.split_once('-')?;
    if from.is_empty() {
        let length = to.parse::<u64>().ok()?.min(size);
        return (length > 0).then(|| (size - length, length));
    }
    let from: u64 = from.parse().ok()?;
    let to = if to.is_empty() { size.checked_sub(1)? } else { to.parse::<u64>().ok()?.min(size.checked_sub(1)?) };
    (from <= to).then(|| (from, to - from + 1))
}

/// `encodeURIComponent` undone.
fn unescaped(text: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(text.len());
    let mut rest = text.bytes();
    while let Some(byte) = rest.next() {
        if byte == b'%' {
            let digits = [rest.next()?, rest.next()?];
            bytes.push(u8::from_str_radix(std::str::from_utf8(&digits).ok()?, 16).ok()?);
        } else {
            bytes.push(byte);
        }
    }
    String::from_utf8(bytes).ok()
}

fn kind_of(song: &Path) -> &'static str {
    let ending = song.extension().and_then(|e| e.to_str()).unwrap_or_default().to_ascii_lowercase();
    match ending.as_str() {
        "mp3" => "audio/mpeg",
        "flac" => "audio/flac",
        "wav" => "audio/wav",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "m4a" | "m4b" | "mp4" => "audio/mp4",
        "aac" => "audio/aac",
        "weba" | "webm" => "audio/webm",
        "mka" => "audio/x-matroska",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpStream;

    fn ask(address: &str, path: &str, extra: &str) -> (String, Vec<u8>) {
        let (host, secret) = address.strip_prefix("http://").unwrap().split_once('/').unwrap();
        let mut stream = TcpStream::connect(host).unwrap();
        write!(stream, "GET /{secret}{path} HTTP/1.1\r\nHost: {host}\r\n{extra}Connection: close\r\n\r\n").unwrap();
        let mut answer = Vec::new();
        stream.read_to_end(&mut answer).unwrap();
        let end = answer.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        (String::from_utf8_lossy(&answer[..end]).to_ascii_lowercase(), answer[end + 4..].to_vec())
    }

    #[test]
    fn serves_a_song_whole_and_in_parts_and_nothing_else() {
        let dir = std::env::temp_dir().join(format!("groovium-songs-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (song, other) = (dir.join("a ş%.flac"), dir.join("secret.txt"));
        let bytes: Vec<u8> = (0..200_000u32).map(|n| n as u8).collect();
        std::fs::write(&song, &bytes).unwrap();
        std::fs::write(&other, b"private").unwrap();
        let only = song.clone();
        let address = serve(Arc::new(move |path| path == only)).unwrap();
        let escaped = |path: &Path| {
            path.to_str().unwrap().bytes().fold(String::from("/"), |all, b| all + &format!("%{b:02X}"))
        };

        let (head, body) = ask(&address, &escaped(&song), "");
        assert!(head.contains(" 200 ") && head.contains("content-length: 200000"), "{head}");
        assert!(head.contains("audio/flac") && !head.contains("chunked"));
        assert_eq!(body, bytes);

        let (head, body) = ask(&address, &escaped(&song), "Range: bytes=65536-\r\n");
        assert!(head.contains(" 206 ") && head.contains("bytes 65536-199999/200000"), "{head}");
        assert_eq!(body, &bytes[65536..]);

        assert!(ask(&address, &escaped(&song), "Range: bytes=200000-\r\n").0.contains(" 416 "));
        assert!(ask(&address, &escaped(&other), "").0.contains(" 404 "));
        let guessed = format!("{}/guess", address.rsplit_once('/').unwrap().0);
        assert!(ask(&guessed, &escaped(&song), "").0.contains(" 404 "));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_the_parts_a_player_asks_for() {
        assert_eq!(part_of("bytes=0-", 10), Some((0, 10)));
        assert_eq!(part_of("bytes=2-4", 10), Some((2, 3)));
        assert_eq!(part_of("bytes=8-99", 10), Some((8, 2)));
        assert_eq!(part_of("bytes=-3", 10), Some((7, 3)));
        for wrong in ["bytes=10-", "bytes=5-2", "bytes=0-1,4-5", "lines=1-2", "bytes=-", "bytes=0-"] {
            assert_eq!(part_of(wrong, if wrong == "bytes=0-" { 0 } else { 10 }), None, "{wrong}");
        }
    }

    #[test]
    fn undoes_the_escaping() {
        assert_eq!(unescaped("%2Fhome%2Fa%20%C5%9F.mp3").as_deref(), Some("/home/a ş.mp3"));
        assert_eq!(unescaped("%2"), None);
        assert_eq!(unescaped("%FF"), None);
    }
}
