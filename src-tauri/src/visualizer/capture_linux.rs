//! Listening to this app's own streams through PulseAudio's interface.
//!
//! PipeWire speaks the same interface, so one client covers both. A recording
//! stream can be pointed at a single playback stream rather than at a sound
//! card, which is the same narrowing Windows does per process: this app's
//! sound, and no other window's.
//!
//! There can be two such streams, coming and going as songs do: the webview's,
//! for local music, and the Spotify helper's. Both are told by the process they
//! belong to being this one's descendant.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use libpulse_binding::callbacks::ListResult;
use libpulse_binding::context::subscribe::InterestMaskSet;
use libpulse_binding::context::{self, Context};
use libpulse_binding::def::BufferAttr;
use libpulse_binding::mainloop::standard::{IterateResult, Mainloop};
use libpulse_binding::proplist::{properties::APPLICATION_PROCESS_ID, Proplist};
use libpulse_binding::sample::{Format, Spec};
use libpulse_binding::stream::{self, PeekResult, Stream};

use super::RATE;

pub const CHANNELS: u16 = 2;

/// How much sound comes at a time: 1024 frames, some 21 ms, which is how much
/// PipeWire moves at a time by itself. Asking for less makes it, and the music
/// with it, work in shorter steps, with less time to spare in each.
const CHUNK_BYTES: u32 = 1024 * CHANNELS as u32 * 4;

/// How long the sound server may take to let this app in.
const CONNECT_PATIENCE: Duration = Duration::from_secs(5);

/// How long the stream being drawn may be silent before the other is heard.
const HAND_OVER: Duration = Duration::from_millis(200);

/// How often the streams are gone over without being told of a change: a new one
/// can be announced before it says whose it is.
const LOOK_AGAIN: Duration = Duration::from_secs(2);

static ATTACHED: AtomicBool = AtomicBool::new(false);

/// Whether there is a stream being listened to.
///
/// With none, nothing can be said about the sound, and saying "silence" would
/// be wrong: the player takes silence in the middle of a song for a fault.
pub fn attached() -> bool {
    ATTACHED.load(Ordering::SeqCst)
}

/// Whose sound to listen to: this process and all it started.
pub fn target() -> Result<u32, String> {
    Ok(std::process::id())
}

/// The parent of a process, from the fourth field of its `stat`. The second is
/// its name in brackets, which can hold spaces and brackets of its own.
fn parent_in(stat: &str) -> Option<u32> {
    stat.rsplit_once(')')?.1.split_whitespace().nth(1)?.parse().ok()
}

fn parent_of(pid: u32) -> Option<u32> {
    parent_in(&std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?)
}

/// Whether `pid` is `root` or was started by it, however far down.
fn under(root: u32, pid: u32) -> bool {
    let mut at = pid;
    // Bounded, as a list read while it changes could lead in a circle.
    for _ in 0..32 {
        if at == root {
            return true;
        }
        match parent_of(at) {
            Some(parent) if parent > 1 => at = parent,
            _ => return false,
        }
    }
    false
}

/// Whether something at the sound server says it belongs to `root`.
fn ours(root: u32, about: &Proplist) -> bool {
    let pid = about.get_str(APPLICATION_PROCESS_ID).and_then(|pid| pid.parse().ok());
    pid.is_some_and(|pid| under(root, pid))
}

fn turn(mainloop: &mut Mainloop) -> Result<(), String> {
    match mainloop.iterate(false) {
        IterateResult::Success(_) => Ok(()),
        IterateResult::Quit(_) => Err("the sound server ended the conversation".into()),
        IterateResult::Err(e) => Err(format!("the sound server stopped answering: {e}")),
    }
}

/// Listen to what `root` and its descendants play, handing every buffer to
/// `on_samples`, until `keep_going` says otherwise.
pub fn listen(
    root: u32,
    keep_going: &dyn Fn() -> bool,
    on_samples: &mut dyn FnMut(&[f32]),
) -> Result<(), String> {
    let result = follow(root, keep_going, on_samples);
    ATTACHED.store(false, Ordering::SeqCst);
    result
}

fn follow(
    root: u32,
    keep_going: &dyn Fn() -> bool,
    on_samples: &mut dyn FnMut(&[f32]),
) -> Result<(), String> {
    let mut mainloop = Mainloop::new().ok_or("no main loop for the sound server")?;
    let mut context = Context::new(&mainloop, "Groovium").ok_or("no context for the sound server")?;
    context
        .connect(None, context::FlagSet::NOAUTOSPAWN, None)
        .map_err(|e| format!("could not reach the sound server: {e}"))?;

    let asked = Instant::now();
    loop {
        turn(&mut mainloop)?;
        match context.get_state() {
            context::State::Ready => break,
            context::State::Failed | context::State::Terminated => {
                return Err(format!("the sound server refused: {}", context.errno()));
            }
            _ if asked.elapsed() > CONNECT_PATIENCE => return Err("the sound server never answered".into()),
            _ if !keep_going() => return Ok(()),
            _ => std::thread::sleep(Duration::from_millis(4)),
        }
    }

    let spec = Spec { format: Format::FLOAT32NE, rate: RATE, channels: CHANNELS as u8 };
    let attr = BufferAttr {
        maxlength: u32::MAX,
        tlength: u32::MAX,
        prebuf: u32::MAX,
        minreq: u32::MAX,
        fragsize: CHUNK_BYTES,
    };

    let changed = Rc::new(RefCell::new(true));
    {
        let changed = changed.clone();
        context.set_subscribe_callback(Some(Box::new(move |_, _, _| *changed.borrow_mut() = true)));
    }
    context.subscribe(InterestMaskSet::SINK_INPUT, |_| {});

    // What the list being read has come to so far, and once it is whole.
    let found: Rc<RefCell<Vec<u32>>> = Rc::default();
    let whole: Rc<RefCell<Option<Vec<u32>>>> = Rc::default();
    let clients: Rc<RefCell<Vec<u32>>> = Rc::default();
    let mut heard: HashMap<u32, Stream> = HashMap::new();
    let mut asking = false;
    let mut looked = Instant::now();
    // The stream being drawn, and when it last made a sound.
    let mut drawn: Option<(u32, Instant)> = None;
    let mut samples: Vec<f32> = Vec::new();

    while keep_going() {
        turn(&mut mainloop)?;
        if context.get_state() != context::State::Ready {
            return Err("the sound server went away".into());
        }

        if !asking && (*changed.borrow() || looked.elapsed() > LOOK_AGAIN) {
            *changed.borrow_mut() = false;
            asking = true;
            looked = Instant::now();
            found.borrow_mut().clear();
            clients.borrow_mut().clear();
            // The connections first, and answered first: a program speaking to
            // PipeWire in its own tongue says which process it is only there,
            // and not on the streams it plays.
            {
                let clients = clients.clone();
                context.introspect().get_client_info_list(move |item| {
                    if let ListResult::Item(client) = item {
                        if ours(root, &client.proplist) {
                            clients.borrow_mut().push(client.index);
                        }
                    }
                });
            }
            let (found, whole, clients) = (found.clone(), whole.clone(), clients.clone());
            context.introspect().get_sink_input_info_list(move |item| match item {
                ListResult::Item(input) => {
                    let client = input.client.is_some_and(|client| clients.borrow().contains(&client));
                    if client || ours(root, &input.proplist) {
                        found.borrow_mut().push(input.index);
                    }
                }
                ListResult::End | ListResult::Error => *whole.borrow_mut() = Some(found.take()),
            });
        }

        let list = whole.borrow_mut().take();
        if let Some(list) = list {
            asking = false;
            heard.retain(|index, stream| {
                let keep = list.contains(index) && stream.get_state() != stream::State::Failed;
                if !keep {
                    let _ = stream.disconnect();
                }
                keep
            });
            for index in list {
                if heard.contains_key(&index) {
                    continue;
                }
                let Some(mut stream) = Stream::new(&mut context, "Visualiser", &spec, None) else { continue };
                let flags = stream::FlagSet::ADJUST_LATENCY
                    | stream::FlagSet::DONT_MOVE
                    | stream::FlagSet::DONT_INHIBIT_AUTO_SUSPEND;
                let begun = stream
                    .set_monitor_stream(index)
                    .and_then(|()| stream.connect_record(None, Some(&attr), flags));
                match begun {
                    Ok(()) => {
                        heard.insert(index, stream);
                    }
                    Err(e) => log::warn!("[visualizer] could not listen to a stream: {e}"),
                }
            }
            ATTACHED.store(!heard.is_empty(), Ordering::SeqCst);
        }

        for (&index, stream) in &mut heard {
            if stream.get_state() != stream::State::Ready {
                continue;
            }
            loop {
                samples.clear();
                match stream.peek() {
                    Ok(PeekResult::Data(bytes)) => samples.extend(
                        bytes.chunks_exact(4).map(|b| f32::from_ne_bytes([b[0], b[1], b[2], b[3]])),
                    ),
                    Ok(PeekResult::Hole(_)) => {}
                    Ok(PeekResult::Empty) | Err(_) => break,
                }
                let _ = stream.discard();

                // One at a time: the two in turn in one window are neither.
                let now = Instant::now();
                let sounding = samples.iter().any(|s| *s != 0.0);
                let mine = match drawn {
                    Some((at, last)) if at != index => sounding && now - last > HAND_OVER,
                    _ => true,
                };
                if !mine {
                    continue;
                }
                let last = if sounding { now } else { drawn.filter(|d| d.0 == index).map_or(now, |d| d.1) };
                drawn = Some((index, last));
                on_samples(&samples);
            }
        }
        std::thread::sleep(Duration::from_millis(4));
    }

    for stream in heard.values_mut() {
        let _ = stream.disconnect();
    }
    context.disconnect();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_parent_past_a_name_with_brackets_in_it() {
        assert_eq!(parent_in("42 (a (odd) name) S 7 42 42 0"), Some(7));
        assert_eq!(parent_in("not a stat"), None);
    }

    #[test]
    fn knows_its_own_from_others() {
        let me = std::process::id();
        assert!(under(me, me));
        assert!(!under(me, 1));
        let mut child = std::process::Command::new("sleep").arg("5").spawn().expect("sleep");
        assert!(under(me, child.id()));
        let _ = child.kill();
        let _ = child.wait();
    }
}
