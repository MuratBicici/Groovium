//! Groovium on the taskbar: the preview drawn for it, and the buttons under
//! that preview — like, previous, play or pause, and next.
//!
//! The preview, if the person chose it (Settings, "Cover"), is the song: its
//! cover, its name and how far it has got, or a plain square with a note when
//! nothing is on; otherwise it is Windows' own live picture of the window. Left to Windows it would be a
//! picture of the window, which is mostly transparent, and on the left with the
//! drawer shut is a page reaching past its own edge. Windows asks for it at the
//! size it wants (`WM_DWMSENDICONICTHUMBNAIL`); this asks the frontend, which
//! draws it with everything it already knows (`taskbarPreview.ts`) and hands it
//! back (`taskbar_thumbnail`).
//!
//! Like the tray and the media keys (`media.rs`), they know nothing about
//! playback: a press is a command for the frontend, which already knows what
//! each one means. What they show — playing or paused, liked or not, and their
//! names in the app's language — is told to them by the frontend
//! (`taskbar_state`), which is where all of that is known.

use serde::{Deserialize, Serialize};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter};

use crate::media::{self, MediaCommand};

/// What the buttons show.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TaskbarState {
    pub playing: bool,
    pub has_track: bool,
    /// Whether the song is liked; `None` when it is not one that can be — a
    /// local file — and the heart is not shown.
    pub liked: Option<bool>,
    pub tips: Tips,
}

/// The buttons' names, in the app's language.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
pub struct Tips {
    pub like: String,
    pub unlike: String,
    pub previous: String,
    pub play: String,
    pub pause: String,
    pub next: String,
}

/// The button ids, which come back with a press.
const LIKE: u32 = 1;
const PREVIOUS: u32 = 2;
const PLAY_PAUSE: u32 = 3;
const NEXT: u32 = 4;

/// What a press of the button `id` asks for.
pub(crate) fn command_for(id: u32) -> Option<MediaCommand> {
    match id {
        LIKE => Some(MediaCommand::Like),
        PREVIOUS => Some(MediaCommand::Previous),
        PLAY_PAUSE => Some(MediaCommand::PlayPause),
        NEXT => Some(MediaCommand::Next),
        _ => None,
    }
}

static APP: OnceLock<AppHandle> = OnceLock::new();
static STATE: Mutex<Option<TaskbarState>> = Mutex::new(None);

/// Event the frontend draws the preview on. Must match `PREVIEW_EVENT` in
/// `src/platform/taskbarPreview.ts`.
pub const PREVIEW_EVENT: &str = "taskbar:preview";

/// The size Windows asked for the preview at, in physical pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct PreviewSize {
    pub width: u32,
    pub height: u32,
}

/// The last preview handed over, RGBA, kept to answer Windows with at once.
static LAST_PREVIEW: Mutex<Option<(u32, u32, Vec<u8>)>> = Mutex::new(None);

/// The size Windows last asked for the preview at.
static LAST_ASK: Mutex<Option<PreviewSize>> = Mutex::new(None);

/// Whether the preview and the peek are drawn here (the setting's "Cover"),
/// rather than Windows' own live picture of the window ("Window").
static DRAWN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Which preview the taskbar shows: drawn here, or Windows' own.
///
/// Windows' own is live and there the moment the taskbar is pointed at, peek
/// included. Drawn here, it is the song's cover, name and progress, but
/// Windows then takes the peek from here too, and that can only be a picture
/// of the window as it was, not the window moving. Windows does not let the
/// two be split, so it is the person's choice which they would rather have.
#[tauri::command]
pub fn taskbar_preview_mode(drawn: bool) {
    let was = DRAWN.swap(drawn, std::sync::atomic::Ordering::SeqCst);
    #[cfg(windows)]
    if was != drawn || drawn {
        imp::set_drawn(drawn);
    }
    #[cfg(not(windows))]
    let _ = was;
}

/// Windows wants the preview at `size`.
///
/// Answered at once with the last one drawn, if it fits, and the frontend
/// draws a fresh one, which replaces it where it stands. Waiting for the
/// drawing before answering kept a spinner on the taskbar for as long as the
/// round trip to the page took, every time. And the peek is likely next: the
/// window's picture is taken now, so that it is ready when Windows asks.
fn preview_asked(size: PreviewSize) {
    if !DRAWN.load(std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    *LAST_ASK.lock().unwrap_or_else(|e| e.into_inner()) = Some(size);
    #[cfg(windows)]
    {
        let held = LAST_PREVIEW.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((width, height, rgba)) = held.as_ref() {
            if *width <= size.width && *height <= size.height {
                imp::show_preview(rgba, *width, *height);
            }
        }
        drop(held);
        imp::prepare_peek();
    }
    if let Some(app) = APP.get() {
        if let Err(e) = app.emit(PREVIEW_EVENT, size) {
            log::warn!("[taskbar] could not ask for the preview: {e}");
        }
    }
}

/// The preview, drawn: RGBA, `width` by `height`, in the request's body.
#[tauri::command]
pub fn taskbar_thumbnail(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(rgba) = request.body() else {
        return Err("the preview comes as raw bytes".into());
    };
    let number = |name: &str| -> Result<u32, String> {
        request
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse().ok())
            .ok_or_else(|| format!("no {name} for the preview"))
    };
    let (width, height) = (number("width")?, number("height")?);
    if width == 0 || height == 0 || rgba.len() != (width * height * 4) as usize {
        return Err("the preview is not the size it says".into());
    }
    #[cfg(windows)]
    imp::show_preview(rgba, width, height);
    *LAST_PREVIEW.lock().unwrap_or_else(|e| e.into_inner()) = Some((width, height, rgba.clone()));
    Ok(())
}

/// The size Windows last asked for the preview at, if it has asked.
///
/// For the page to answer the moment it starts listening. Windows asks as soon
/// as the taskbar button is pointed at, which right after a start can be
/// before the page is listening; the ask went nowhere, and Windows, waiting
/// for its answer, did not ask again until it was pointed at again — half a
/// minute of spinner in one report. Telling Windows to ask again did not help:
/// it does not while it is still waiting.
#[tauri::command]
pub fn taskbar_preview_asked() -> Option<PreviewSize> {
    *LAST_ASK.lock().unwrap_or_else(|e| e.into_inner())
}

fn current() -> TaskbarState {
    STATE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
        .unwrap_or_else(|| TaskbarState {
            tips: Tips {
                like: "Like".into(),
                unlike: "Unlike".into(),
                previous: "Previous".into(),
                play: "Play".into(),
                pause: "Pause".into(),
                next: "Next".into(),
            },
            ..TaskbarState::default()
        })
}

fn pressed(id: u32) {
    if let (Some(app), Some(command)) = (APP.get(), command_for(id)) {
        media::emit(app, command);
    }
}

/// Put the buttons under the main window's preview. Once, at startup.
pub fn attach(app: &AppHandle, window: &tauri::WebviewWindow) {
    let _ = APP.set(app.clone());
    #[cfg(windows)]
    {
        let _ = imp::PEEK_PAGE.set(window.clone());
        match window.hwnd() {
            Ok(hwnd) => imp::attach(windows::Win32::Foundation::HWND(hwnd.0)),
            Err(e) => log::warn!("[taskbar] no window to put buttons under: {e}"),
        }
    }
    #[cfg(not(windows))]
    let _ = window;
}

/// The part of a capture of the page that the window shows, `width` by
/// `height`, from a capture `from_width` by `from_height` (RGBA).
///
/// The page is the window's height, and as wide as the window or wider: with
/// the drawer on the left it reaches past the window's left edge
/// (`shell::place_window`), so the window shows its right-hand end. A capture
/// at another scale than the window's is brought to it, nearest pixel.
pub(crate) fn visible_part(
    rgba: &[u8],
    from_width: u32,
    from_height: u32,
    width: u32,
    height: u32,
) -> Vec<u8> {
    let mut out = vec![0u8; (width * height * 4) as usize];
    if from_width == 0 || from_height == 0 || width == 0 || height == 0 {
        return out;
    }
    let scale = f64::from(from_height) / f64::from(height);
    let shown = (f64::from(width) * scale)
        .round()
        .min(f64::from(from_width));
    let left = f64::from(from_width) - shown;
    for y in 0..height {
        let sy = (((f64::from(y) + 0.5) * scale) as u32).min(from_height - 1);
        for x in 0..width {
            let sx = ((left + (f64::from(x) + 0.5) * scale) as u32).min(from_width - 1);
            let from = ((sy * from_width + sx) * 4) as usize;
            let to = ((y * width + x) * 4) as usize;
            out[to..to + 4].copy_from_slice(&rgba[from..from + 4]);
        }
    }
    out
}

/// What the buttons show now.
#[tauri::command]
pub fn taskbar_state(state: TaskbarState) {
    let changed = {
        let mut held = STATE.lock().unwrap_or_else(|e| e.into_inner());
        let changed = held.as_ref() != Some(&state);
        *held = Some(state);
        changed
    };
    #[cfg(windows)]
    if changed {
        imp::refresh();
    }
    #[cfg(not(windows))]
    let _ = changed;
}

#[cfg(windows)]
mod imp {
    use super::{current, pressed, TaskbarState, LIKE, NEXT, PLAY_PAUSE, PREVIOUS};
    use std::cell::RefCell;
    use std::sync::atomic::{AtomicIsize, Ordering};
    use std::sync::Mutex;
    use std::sync::OnceLock;
    use webview2_com::CapturePreviewCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG;
    use windows::core::w;
    use windows::core::BOOL;
    use windows::Win32::Foundation::{HGLOBAL, RECT};
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::Graphics::Dwm::{
        DwmSetIconicLivePreviewBitmap, DwmSetIconicThumbnail, DwmSetWindowAttribute,
        DWMWA_FORCE_ICONIC_REPRESENTATION, DWMWA_HAS_ICONIC_BITMAP,
    };
    use windows::Win32::Graphics::Gdi::HBITMAP;
    use windows::Win32::Graphics::Gdi::{
        CreateDIBSection, DeleteObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
    };
    use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
    use windows::Win32::System::Com::{IStream, STREAM_SEEK_SET};
    use windows::Win32::UI::HiDpi::GetDpiForWindow;
    use windows::Win32::UI::Shell::{
        DefSubclassProc, ITaskbarList3, SetWindowSubclass, TaskbarList, THBF_DISABLED,
        THBF_ENABLED, THBF_HIDDEN, THBN_CLICKED, THB_FLAGS, THB_ICON, THB_TOOLTIP, THUMBBUTTON,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateIconFromResourceEx, DestroyIcon, IsWindowVisible, RegisterWindowMessageW, HICON,
        LR_DEFAULTCOLOR, WM_COMMAND, WM_DPICHANGED,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetClientRect, GetWindowPlacement, IsIconic, WINDOWPLACEMENT,
    };

    const WM_DWMSENDICONICTHUMBNAIL: u32 = 0x0323;
    const WM_DWMSENDICONICLIVEPREVIEWBITMAP: u32 = 0x0326;

    /// The main window, for the preview's calls, which come from a command.
    static WINDOW: AtomicIsize = AtomicIsize::new(0);

    fn window() -> Option<HWND> {
        let raw = WINDOW.load(Ordering::SeqCst);
        (raw != 0).then_some(HWND(raw as *mut _))
    }

    const SUBCLASS_ID: usize = 0x6772_7476; // "grtv"

    /// The sizes the glyphs are drawn at: 16 px at 100 %, and each scale up to 200 %.
    const SIZES: [i32; 4] = [16, 20, 24, 32];

    macro_rules! glyphs {
        ($name:literal) => {
            [
                include_bytes!(concat!("../icons/taskbar/", $name, "-16.png")).as_slice(),
                include_bytes!(concat!("../icons/taskbar/", $name, "-20.png")).as_slice(),
                include_bytes!(concat!("../icons/taskbar/", $name, "-24.png")).as_slice(),
                include_bytes!(concat!("../icons/taskbar/", $name, "-32.png")).as_slice(),
            ]
        };
    }

    struct Icons {
        heart: HICON,
        heart_filled: HICON,
        previous: HICON,
        play: HICON,
        pause: HICON,
        next: HICON,
    }

    impl Icons {
        fn load(dpi: u32) -> Option<Icons> {
            let want = (16 * dpi.max(96) as i32 + 48) / 96;
            let at = SIZES
                .iter()
                .position(|&s| s >= want)
                .unwrap_or(SIZES.len() - 1);
            let size = SIZES[at];
            let icon = |set: [&[u8]; 4]| -> Option<HICON> {
                // A PNG is a valid icon image since Vista: no conversion needed.
                unsafe {
                    CreateIconFromResourceEx(
                        set[at],
                        true,
                        0x0003_0000,
                        size,
                        size,
                        LR_DEFAULTCOLOR,
                    )
                }
                .ok()
            };
            Some(Icons {
                heart: icon(glyphs!("heart"))?,
                heart_filled: icon(glyphs!("heart-filled"))?,
                previous: icon(glyphs!("previous"))?,
                play: icon(glyphs!("play"))?,
                pause: icon(glyphs!("pause"))?,
                next: icon(glyphs!("next"))?,
            })
        }
    }

    impl Drop for Icons {
        fn drop(&mut self) {
            for icon in [
                self.heart,
                self.heart_filled,
                self.previous,
                self.play,
                self.pause,
                self.next,
            ] {
                let _ = unsafe { DestroyIcon(icon) };
            }
        }
    }

    struct Bar {
        hwnd: HWND,
        list: Option<ITaskbarList3>,
        icons: Option<Icons>,
        /// Whether the buttons are on the taskbar button that exists now.
        added: bool,
    }

    thread_local! {
        /// The main thread's: the taskbar is asked from the thread that owns the window.
        static BAR: RefCell<Option<Bar>> = const { RefCell::new(None) };
    }

    fn button_created() -> u32 {
        static ID: OnceLock<u32> = OnceLock::new();
        *ID.get_or_init(|| unsafe { RegisterWindowMessageW(w!("TaskbarButtonCreated")) })
    }

    pub fn attach(hwnd: HWND) {
        BAR.with(|bar| {
            *bar.borrow_mut() = Some(Bar {
                hwnd,
                list: None,
                icons: Icons::load(unsafe { GetDpiForWindow(hwnd) }),
                added: false,
            })
        });
        let _ = button_created();
        WINDOW.store(hwnd.0 as isize, Ordering::SeqCst);
        if !unsafe { SetWindowSubclass(hwnd, Some(listen), SUBCLASS_ID, 0) }.as_bool() {
            log::warn!("[taskbar] could not listen for presses on the preview's buttons");
        }
        // The buttons themselves wait for the first word from the frontend.
        // Windows wants them added once the window's taskbar button exists, and
        // the announcement of that came before anything here was listening; by
        // the time the page speaks, the window is up and has one.
    }

    /// The buttons on the taskbar, once per taskbar button: after Explorer
    /// restarts there is a new one, and they go on again.
    fn add() {
        // Only onto a window that is showing: one that is not has no taskbar
        // button for them to go on, and they would be taken and lost.
        let showing = BAR.with(|bar| {
            bar.borrow()
                .as_ref()
                .is_some_and(|bar| unsafe { IsWindowVisible(bar.hwnd) }.as_bool())
        });
        if !showing {
            return;
        }
        let Some((hwnd, list)) = BAR.with(|bar| {
            let mut held = bar.borrow_mut();
            let bar = held.as_mut()?;
            if bar.list.is_none() {
                bar.list = match unsafe {
                    CoCreateInstance::<_, ITaskbarList3>(&TaskbarList, None, CLSCTX_INPROC_SERVER)
                } {
                    Ok(list) => unsafe { list.HrInit() }.ok().map(|()| list),
                    Err(e) => {
                        log::warn!("[taskbar] no taskbar to talk to: {e}");
                        None
                    }
                };
            }
            Some((bar.hwnd, bar.list.clone()?))
        }) else {
            return;
        };
        let Some(buttons) = buttons(&current()) else {
            return;
        };
        // Outside the borrow: a call to Explorer can bring a message here first.
        match unsafe { list.ThumbBarAddButtons(hwnd, &buttons) } {
            Ok(()) => {
                log::info!("[taskbar] buttons under the preview");
                BAR.with(|bar| {
                    if let Some(bar) = bar.borrow_mut().as_mut() {
                        bar.added = true;
                    }
                });
            }
            // Before the taskbar button exists; its arrival brings us back.
            Err(e) => log::info!("[taskbar] buttons not added yet: {e}"),
        }
    }

    pub fn refresh() {
        match BAR.with(|bar| bar.borrow().as_ref().map(|bar| bar.added)) {
            None => return,
            Some(false) => {
                add();
                return;
            }
            Some(true) => {}
        }
        let Some((hwnd, list)) = BAR.with(|bar| {
            let held = bar.borrow();
            let bar = held.as_ref()?;
            Some((bar.hwnd, bar.list.clone()?))
        }) else {
            return;
        };
        let Some(buttons) = buttons(&current()) else {
            return;
        };
        if let Err(e) = unsafe { list.ThumbBarUpdateButtons(hwnd, &buttons) } {
            log::warn!("[taskbar] could not update the preview's buttons: {e}");
        }
    }

    fn buttons(state: &TaskbarState) -> Option<[THUMBBUTTON; 4]> {
        BAR.with(|bar| {
            let held = bar.borrow();
            let icons = held.as_ref()?.icons.as_ref()?;
            let tips = &state.tips;
            let on = if state.has_track {
                THBF_ENABLED
            } else {
                THBF_DISABLED
            };
            let heart = match state.liked {
                Some(true) => (icons.heart_filled, tips.unlike.as_str(), THBF_ENABLED),
                Some(false) => (icons.heart, tips.like.as_str(), THBF_ENABLED),
                None => (icons.heart, tips.like.as_str(), THBF_HIDDEN),
            };
            let play = if state.playing {
                (icons.pause, tips.pause.as_str())
            } else {
                (icons.play, tips.play.as_str())
            };
            Some([
                button(LIKE, heart.0, heart.1, heart.2),
                button(PREVIOUS, icons.previous, &tips.previous, on),
                button(PLAY_PAUSE, play.0, play.1, on),
                button(NEXT, icons.next, &tips.next, on),
            ])
        })
    }

    fn button(
        id: u32,
        icon: HICON,
        tip: &str,
        flags: windows::Win32::UI::Shell::THUMBBUTTONFLAGS,
    ) -> THUMBBUTTON {
        let mut sz_tip = [0u16; 260];
        for (slot, unit) in sz_tip.iter_mut().take(259).zip(tip.encode_utf16()) {
            *slot = unit;
        }
        THUMBBUTTON {
            dwMask: THB_ICON | THB_TOOLTIP | THB_FLAGS,
            iId: id,
            iBitmap: 0,
            hIcon: icon,
            szTip: sz_tip,
            dwFlags: flags,
        }
    }

    /// A bitmap Windows can take, from RGBA: premultiplied BGRA, top row first.
    fn bitmap_of(rgba: &[u8], width: u32, height: u32) -> Option<HBITMAP> {
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width as i32,
                // Negative: top row first, as the canvas has it.
                biHeight: -(height as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut std::ffi::c_void = std::ptr::null_mut();
        let bitmap =
            match unsafe { CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0) } {
                Ok(bitmap) if !bits.is_null() => bitmap,
                Ok(bitmap) => {
                    let _ = unsafe { DeleteObject(bitmap.into()) };
                    return None;
                }
                Err(e) => {
                    log::warn!("[taskbar] no bitmap for the preview: {e}");
                    return None;
                }
            };
        // RGBA to the premultiplied BGRA Windows reads.
        let out = unsafe { std::slice::from_raw_parts_mut(bits as *mut u8, rgba.len()) };
        for (to, from) in out.chunks_exact_mut(4).zip(rgba.chunks_exact(4)) {
            let a = u16::from(from[3]);
            let pre = |c: u8| ((u16::from(c) * a + 127) / 255) as u8;
            to[0] = pre(from[2]);
            to[1] = pre(from[1]);
            to[2] = pre(from[0]);
            to[3] = from[3];
        }
        Some(bitmap)
    }

    /// Hand Windows the preview the frontend drew. It keeps a copy.
    pub fn show_preview(rgba: &[u8], width: u32, height: u32) {
        let Some(hwnd) = window() else { return };
        let Some(bitmap) = bitmap_of(rgba, width, height) else {
            return;
        };
        match unsafe { DwmSetIconicThumbnail(hwnd, bitmap, 0) } {
            Ok(()) => {
                static SAID: std::sync::atomic::AtomicBool =
                    std::sync::atomic::AtomicBool::new(false);
                if !SAID.swap(true, Ordering::SeqCst) {
                    log::info!(
                        "[taskbar] the preview is drawn here, {width}x{height} the first time"
                    );
                }
            }
            Err(e) => log::warn!("[taskbar] Windows did not take the preview: {e}"),
        }
        let _ = unsafe { DeleteObject(bitmap.into()) };
    }

    /// Tell Windows whether it takes the preview and the peek from here.
    pub fn set_drawn(drawn: bool) {
        let Some(hwnd) = window() else { return };
        let on = BOOL::from(drawn);
        for attribute in [DWMWA_FORCE_ICONIC_REPRESENTATION, DWMWA_HAS_ICONIC_BITMAP] {
            let set = unsafe {
                DwmSetWindowAttribute(
                    hwnd,
                    attribute,
                    &on as *const BOOL as *const _,
                    size_of::<BOOL>() as u32,
                )
            };
            if let Err(e) = set {
                log::warn!("[taskbar] could not change which preview Windows shows: {e}");
            }
        }
    }

    /// The page, for the peek: what the window looks like.
    pub(super) static PEEK_PAGE: OnceLock<tauri::WebviewWindow> = OnceLock::new();

    /// The window's picture as last taken: RGBA, the size the peek shows it.
    static PEEK_READY: Mutex<Option<(u32, u32, Vec<u8>)>> = Mutex::new(None);

    /// Take the window's picture ahead of the peek, and hand it over.
    pub fn prepare_peek() {
        peek();
    }

    /// Windows wants the peek now: the picture taken last, at once, and a
    /// fresh one after it.
    fn peek_now() {
        if let Some(hwnd) = window() {
            let held = PEEK_READY.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((width, height, rgba)) = held.as_ref() {
                set_peek(hwnd, rgba, *width, *height);
            }
        }
        peek();
    }

    fn set_peek(hwnd: HWND, rgba: &[u8], width: u32, height: u32) {
        let Some(bitmap) = bitmap_of(rgba, width, height) else {
            return;
        };
        if let Err(e) = unsafe { DwmSetIconicLivePreviewBitmap(hwnd, bitmap, None, 0) } {
            log::warn!("[taskbar] Windows did not take the peek: {e}");
        }
        let _ = unsafe { DeleteObject(bitmap.into()) };
    }

    /// Windows wants the window as it looks, for the peek over the preview.
    ///
    /// Drawing the preview ourselves means drawing the peek too: Windows no
    /// longer takes either from the window, and left without one it showed an
    /// empty frame with a spinner (issue #3). A capture of the window from
    /// outside comes back black — the page is drawn by the webview's own
    /// process — so the webview captures its page, and the part the window
    /// shows is handed over when the capture is done.
    fn peek() {
        let Some(page) = PEEK_PAGE.get() else { return };
        let asked = page.with_webview(|platform| {
            let controller = platform.controller();
            let capture = || -> windows::core::Result<()> {
                let core = unsafe { controller.CoreWebView2() }?;
                let stream: IStream = unsafe { CreateStreamOnHGlobal(HGLOBAL::default(), true) }?;
                let reading = stream.clone();
                let done = CapturePreviewCompletedHandler::create(Box::new(move |result| {
                    if let Err(e) = result {
                        log::warn!("[taskbar] the page could not be captured for the peek: {e}");
                        return Ok(());
                    }
                    match read_all(&reading) {
                        Some(png) => give_peek(&png),
                        None => log::warn!("[taskbar] the page's capture could not be read"),
                    }
                    Ok(())
                }));
                unsafe {
                    core.CapturePreview(
                        COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                        &stream,
                        &done,
                    )
                }
            };
            if let Err(e) = capture() {
                log::warn!("[taskbar] could not capture the page for the peek: {e}");
            }
        });
        if let Err(e) = asked {
            log::warn!("[taskbar] no page to capture for the peek: {e}");
        }
    }

    /// Everything in a stream, from the top.
    fn read_all(stream: &IStream) -> Option<Vec<u8>> {
        unsafe { stream.Seek(0, STREAM_SEEK_SET, None) }.ok()?;
        let mut out = Vec::new();
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            let mut read = 0u32;
            let hr = unsafe {
                stream.Read(
                    chunk.as_mut_ptr().cast(),
                    chunk.len() as u32,
                    Some(&mut read),
                )
            };
            if hr.is_err() {
                return None;
            }
            if read == 0 {
                break;
            }
            out.extend_from_slice(&chunk[..read as usize]);
        }
        Some(out)
    }

    /// The size the peek shows the window at: the window's own, or, minimised,
    /// the size it comes back at. Minimised, a window is a parked caption of a
    /// couple of hundred pixels by a few dozen, and the peek of one was a page
    /// cut down to that: a sliver over the desktop.
    fn peek_size(hwnd: HWND) -> Option<(u32, u32)> {
        let rect = if unsafe { IsIconic(hwnd) }.as_bool() {
            let mut placement = WINDOWPLACEMENT {
                length: size_of::<WINDOWPLACEMENT>() as u32,
                ..Default::default()
            };
            unsafe { GetWindowPlacement(hwnd, &mut placement) }.ok()?;
            placement.rcNormalPosition
        } else {
            let mut client = RECT::default();
            unsafe { GetClientRect(hwnd, &mut client) }.ok()?;
            client
        };
        let width = (rect.right - rect.left).max(0) as u32;
        let height = (rect.bottom - rect.top).max(0) as u32;
        (width > 0 && height > 0).then_some((width, height))
    }

    /// The captured page, cut to what the window shows, to Windows.
    fn give_peek(png_bytes: &[u8]) {
        let Some(hwnd) = window() else { return };
        let mut decoder = png::Decoder::new(std::io::Cursor::new(png_bytes));
        decoder.set_transformations(
            png::Transformations::normalize_to_color8() | png::Transformations::ALPHA,
        );
        let Ok(mut reader) = decoder.read_info() else {
            return;
        };
        let Some(size) = reader.output_buffer_size() else {
            return;
        };
        let mut buf = vec![0u8; size];
        let Ok(info) = reader.next_frame(&mut buf) else {
            return;
        };
        if info.color_type != png::ColorType::Rgba {
            log::warn!("[taskbar] the page's capture came as {:?}", info.color_type);
            return;
        }
        let Some((width, height)) = peek_size(hwnd) else {
            return;
        };
        let shown = super::visible_part(
            &buf[..info.buffer_size()],
            info.width,
            info.height,
            width,
            height,
        );
        set_peek(hwnd, &shown, width, height);
        static SAID: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        if !SAID.swap(true, Ordering::SeqCst) {
            log::info!(
                "[taskbar] the peek is the page, {width}x{height} of a {}x{} capture, the first time",
                info.width,
                info.height
            );
        }
        *PEEK_READY.lock().unwrap_or_else(|e| e.into_inner()) = Some((width, height, shown));
    }

    unsafe extern "system" fn listen(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        _data: usize,
    ) -> LRESULT {
        if msg == button_created() {
            log::info!("[taskbar] the taskbar button is there");
            BAR.with(|bar| {
                if let Some(bar) = bar.borrow_mut().as_mut() {
                    bar.added = false;
                }
            });
            add();
        } else if msg == WM_COMMAND && ((wparam.0 >> 16) & 0xffff) as u32 == THBN_CLICKED {
            pressed((wparam.0 & 0xffff) as u32);
            return LRESULT(0);
        } else if msg == WM_DWMSENDICONICLIVEPREVIEWBITMAP {
            peek_now();
            return LRESULT(0);
        } else if msg == WM_DWMSENDICONICTHUMBNAIL {
            let size = super::PreviewSize {
                width: ((lparam.0 >> 16) & 0xffff) as u32,
                height: (lparam.0 & 0xffff) as u32,
            };
            super::preview_asked(size);
            return LRESULT(0);
        } else if msg == WM_DPICHANGED {
            // Sharp at the new scale: drawn again at the size that matches it.
            let dpi = (wparam.0 & 0xffff) as u32;
            BAR.with(|bar| {
                if let Some(bar) = bar.borrow_mut().as_mut() {
                    bar.icons = Icons::load(dpi);
                }
            });
            refresh();
        }
        unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A capture `w` by `h` whose pixels hold their own column in red.
    fn columns(w: u32, h: u32) -> Vec<u8> {
        (0..h)
            .flat_map(|_| (0..w).flat_map(|x| [x as u8, 0, 0, 255]))
            .collect()
    }

    #[test]
    fn the_window_shows_all_of_a_page_its_own_size() {
        let page = columns(4, 2);
        assert_eq!(visible_part(&page, 4, 2, 4, 2), page);
    }

    #[test]
    fn the_window_shows_the_right_hand_end_of_a_page_reaching_past_it() {
        // A page 6 wide behind a window 2 wide: columns 4 and 5.
        let shown = visible_part(&columns(6, 2), 6, 2, 2, 2);
        let reds: Vec<u8> = shown.chunks(4).map(|p| p[0]).collect();
        assert_eq!(reds, vec![4, 5, 4, 5]);
    }

    #[test]
    fn a_capture_at_twice_the_scale_is_brought_to_the_window() {
        // 8 by 4 behind a window 2 by 2: its right half, every other pixel.
        let shown = visible_part(&columns(8, 4), 8, 4, 2, 2);
        let reds: Vec<u8> = shown.chunks(4).map(|p| p[0]).collect();
        assert_eq!(reds, vec![5, 7, 5, 7]);
    }

    #[test]
    fn each_button_asks_for_its_own_command() {
        assert_eq!(command_for(LIKE), Some(MediaCommand::Like));
        assert_eq!(command_for(PREVIOUS), Some(MediaCommand::Previous));
        assert_eq!(command_for(PLAY_PAUSE), Some(MediaCommand::PlayPause));
        assert_eq!(command_for(NEXT), Some(MediaCommand::Next));
        assert_eq!(command_for(0), None);
        assert_eq!(command_for(5), None);
    }

    #[test]
    fn reads_the_state_the_frontend_sends() {
        let state: TaskbarState = serde_json::from_str(
            r#"{"playing":true,"hasTrack":true,"liked":null,
                "tips":{"like":"Beğen","unlike":"Vazgeç","previous":"Önceki","play":"Oynat","pause":"Duraklat","next":"Sonraki"}}"#,
        )
        .expect("parses");
        assert!(state.playing && state.has_track);
        assert_eq!(state.liked, None);
        assert_eq!(state.tips.pause, "Duraklat");
    }
}
