//! The separate Persi Jarvis text window (`textWindow`, design 5.1 row textWindow), the Windows
//! twin of `LiveTextWindow` in native/live-control/LiveTextWindow.swift.
//!
//! - **Display only.** The latest reply in the person's font and size (12 to 160), the request
//!   being made in a smaller muted line above it. It never takes the keyboard: it is never
//!   activated (`WS_EX_NOACTIVATE`, `MA_NOACTIVATE`), so the app in front keeps its focus.
//! - **Where the person puts it.** A drag anywhere moves it, the corner grip resizes it, never
//!   below 240 by 120 (at 96 DPI). The frame is remembered in
//!   `%LOCALAPPDATA%\Persi\Jarvis\text-window.json`: geometry and the reset counter only, never
//!   words. A new reset counter puts it back to the default. A frame the person cannot reach any
//!   more comes back fully on the main display.
//! - **Shown only while a session runs**, when Settings asked for it. Its close button hides it
//!   and emits `textWindow` with `visible: false`. Settings usually arrive before `start`: the
//!   window then appears with the session's first `state`, the first notice of a running session
//!   (the runtime has no start notice). The reply's `visible` is the setting, as on the Mac.
//! - **Click-through while acting** (`state` `working`), so no posted click lands on it.
//! - **Hidden from capture** (`WDA_EXCLUDEFROMCAPTURE`, read back before it ever shows); a
//!   Windows that cannot keep it out of capture never shows it.
//!
//! The frame, font and text rules are pure and tested on every OS; the window is Windows only.

use serde_json::{Value, json};

/// The hello capabilities this module serves on Windows: `textWindow` through runtime.rs, on the
/// companion. dispatch.rs lists only what a module names here.
pub const CAPABILITIES: &[&str] = &["textWindow"];

/// Sizes at 96 DPI.
pub const MIN_W: f64 = 240.0;
pub const MIN_H: f64 = 120.0;
pub const STANDARD_W: f64 = 640.0;
pub const STANDARD_H: f64 = 220.0;
/// The strip along the top that carries the title and the close button.
pub const STRIP: f64 = 30.0;
/// How much of the strip must be on a visible area for the person to grab it.
pub const REACH_W: f64 = 80.0;
pub const REACH_H: f64 = 20.0;
/// The resize grip in the bottom-right corner.
pub const GRIP: f64 = 16.0;

pub const MIN_SIZE: f64 = 12.0;
pub const MAX_SIZE: f64 = 160.0;
pub const STANDARD_SIZE: f64 = 22.0;
pub const LONGEST_FONT_NAME: usize = 64;
/// The longest reply and request shown, in characters.
pub const MAX_TEXT: usize = 2000;

pub const TITLE: &str = "Persi Jarvis";
pub const PLACEHOLDER: &str = "Replies from Persi Jarvis appear here.";
pub const CLOSE_TIP: &str = "Hide text window";

/// A window frame in screen pixels, y down.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Frame {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Frame {
    pub fn new(x: f64, y: f64, w: f64, h: f64) -> Frame {
        Frame { x, y, w, h }
    }

    pub fn right(&self) -> f64 {
        self.x + self.w
    }

    pub fn bottom(&self) -> f64 {
        self.y + self.h
    }

    /// The common part, `None` when it has no area.
    pub fn intersection(&self, o: &Frame) -> Option<Frame> {
        let (x, y) = (self.x.max(o.x), self.y.max(o.y));
        let (r, b) = (self.right().min(o.right()), self.bottom().min(o.bottom()));
        (r > x && b > y).then(|| Frame::new(x, y, r - x, b - y))
    }
}

/// The strip along the top.
pub fn strip(f: &Frame, scale: f64) -> Frame {
    Frame::new(f.x, f.y, f.w, (STRIP * scale).min(f.h))
}

/// Centred, a little below the middle of the visible area, never larger than it.
pub fn standard(visible: &Frame, scale: f64) -> Frame {
    let w = (STANDARD_W * scale).min(visible.w);
    let h = (STANDARD_H * scale).min(visible.h);
    let lift = (visible.h * 0.18).round().min(visible.h - h).max(0.0);
    Frame::new(
        (visible.x + visible.w / 2.0 - w / 2.0).round(),
        visible.bottom() - lift - h,
        w,
        h,
    )
}

/// The size between the minimum and the visible area, the top-left corner where it is.
pub fn size(f: &Frame, visible: &Frame, scale: f64) -> Frame {
    let (mw, mh) = (MIN_W * scale, MIN_H * scale);
    let w = mw.max(visible.w).min(mw.max(f.w));
    let h = mh.max(visible.h).min(mh.max(f.h));
    Frame::new(f.x, f.y, w, h)
}

/// The frame after a corner drag to `w` by `h`: the top-left corner held still, never below the
/// minimum, never above `visible`.
pub fn resized(current: &Frame, w: f64, h: f64, visible: &Frame, scale: f64) -> Frame {
    let w = if w.is_finite() {
        (MIN_W * scale).max(w)
    } else {
        current.w
    };
    let h = if h.is_finite() {
        (MIN_H * scale).max(h)
    } else {
        current.h
    };
    size(&Frame::new(current.x, current.y, w, h), visible, scale)
}

/// Fully inside `visible`, sized to fit it.
pub fn clamp(f: &Frame, visible: &Frame, scale: f64) -> Frame {
    let s = size(f, visible, scale);
    let (w, h) = (s.w.min(visible.w), s.h.min(visible.h));
    Frame::new(
        visible.x.max(s.x.min(visible.right() - w)),
        visible.y.max(s.y.min(visible.bottom() - h)),
        w,
        h,
    )
}

/// The person can reach the strip on one of these visible areas.
pub fn reachable(f: &Frame, visible: &[Frame], scale: f64) -> bool {
    let s = strip(f, scale);
    visible.iter().any(|area| {
        s.intersection(area)
            .is_some_and(|c| c.w >= (REACH_W * scale).min(s.w) && c.h >= (REACH_H * scale).min(s.h))
    })
}

/// The visible area holding most of the strip, if any.
pub fn home(f: &Frame, visible: &[Frame], scale: f64) -> Option<Frame> {
    let s = strip(f, scale);
    visible
        .iter()
        .filter_map(|a| s.intersection(a).map(|c| (c.w * c.h, *a)))
        .max_by(|x, y| x.0.total_cmp(&y.0))
        .map(|(_, a)| a)
}

/// Where a saved frame goes now. Nothing saved: the default on the main display. A strip the
/// person can still reach: kept, no larger than its display. Otherwise fully on the main display.
pub fn restore(saved: Option<Frame>, visible: &[Frame], main: &Frame, scale: f64) -> Frame {
    let Some(saved) = saved else {
        return standard(main, scale);
    };
    if reachable(&saved, visible, scale)
        && let Some(home) = home(&saved, visible, scale)
    {
        let sized = size(&saved, &home, scale);
        if reachable(&sized, visible, scale) {
            return sized;
        }
    }
    clamp(&saved, main, scale)
}

/// The font the person chose: a system design or an installed family, by name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Font {
    System,
    Serif,
    Rounded,
    Monospaced,
    Family(String),
}

impl Font {
    /// A family name is one printable line of at most 64 characters, with no space at either
    /// end. Anything else is the system font.
    pub fn valid(name: &str) -> bool {
        let trimmed = name.trim();
        !trimmed.is_empty()
            && name.chars().count() <= LONGEST_FONT_NAME
            && trimmed == name
            && !name
                .chars()
                .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}' | '\u{85}'))
    }

    pub fn parse(name: &str) -> Font {
        match name {
            "system" => Font::System,
            "serif" => Font::Serif,
            "rounded" => Font::Rounded,
            "monospaced" => Font::Monospaced,
            _ if Font::valid(name) => Font::Family(name.to_string()),
            _ => Font::System,
        }
    }

    pub fn name(&self) -> &str {
        match self {
            Font::System => "system",
            Font::Serif => "serif",
            Font::Rounded => "rounded",
            Font::Monospaced => "monospaced",
            Font::Family(n) => n,
        }
    }

    /// The face Windows draws it with. Windows has no rounded system design: Segoe UI.
    pub fn face(&self) -> &str {
        match self {
            Font::System | Font::Rounded => "Segoe UI",
            Font::Serif => "Georgia",
            Font::Monospaced => "Consolas",
            Font::Family(n) => n,
        }
    }
}

/// A size between 12 and 160; anything not a number is the standard 22.
pub fn font_size(v: f64) -> f64 {
    if v.is_finite() {
        v.clamp(MIN_SIZE, MAX_SIZE)
    } else {
        STANDARD_SIZE
    }
}

/// What is remembered: geometry and the reset counter only. Values are checked on read, so a
/// damaged file cannot place the window off screen.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Saved {
    pub frame: Option<Frame>,
    pub reset: u64,
}

impl Saved {
    pub fn parse(text: &str) -> Saved {
        let Ok(v) = serde_json::from_str::<Value>(text) else {
            return Saved::default();
        };
        let n = |k: &str| v.get(k).and_then(Value::as_f64);
        let limit = 100_000.0;
        let frame = match (n("x"), n("y"), n("w"), n("h")) {
            (Some(x), Some(y), Some(w), Some(h))
                if [x, y, w, h]
                    .iter()
                    .all(|a| a.is_finite() && a.abs() <= limit)
                    && w > 0.0
                    && h > 0.0 =>
            {
                Some(Frame::new(x, y, w, h))
            }
            _ => None,
        };
        let reset = n("reset")
            .filter(|r| r.is_finite() && *r >= 0.0 && *r <= f64::from(i32::MAX))
            .map(|r| r as u64)
            .unwrap_or(0);
        Saved { frame, reset }
    }

    pub fn to_json(&self) -> String {
        let mut v = json!({"reset": self.reset});
        if let Some(f) = self.frame {
            v["x"] = json!(f.x);
            v["y"] = json!(f.y);
            v["w"] = json!(f.w);
            v["h"] = json!(f.h);
        }
        v.to_string()
    }
}

/// What Settings decides: shown or not, the font and its size, and the reset counter.
#[derive(Clone, Debug, PartialEq)]
pub struct Settings {
    pub visible: bool,
    pub font: Font,
    pub size: f64,
    pub reset: u64,
}

impl Default for Settings {
    fn default() -> Settings {
        Settings {
            visible: false,
            font: Font::System,
            size: STANDARD_SIZE,
            reset: 0,
        }
    }
}

impl Settings {
    /// A `textWindow` request as protocol.rs already read it.
    pub fn from_request(v: &serde_json::Map<String, Value>) -> Option<Settings> {
        Some(Settings {
            visible: v.get("visible")?.as_bool()?,
            font: Font::parse(v.get("font")?.as_str()?),
            size: font_size(v.get("size")?.as_f64()?),
            reset: v.get("reset")?.as_u64()?,
        })
    }
}

fn first_chars(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// The window's state, apart from the window.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Model {
    pub settings: Settings,
    pub saved: Saved,
    pub running: bool,
    pub request: String,
    pub reply: String,
    /// Clicks pass through while Persi acts.
    pub pass_through: bool,
    /// The frame goes back to the default the next time the window syncs.
    pub replace: bool,
}

impl Model {
    /// Applies Settings. True when the remembered state changed and must be written: a new
    /// reset counter forgets the frame.
    pub fn apply(&mut self, next: Settings) -> bool {
        let mut next = next;
        next.size = font_size(next.size);
        let mut write = false;
        if next.reset != self.saved.reset {
            self.saved = Saved {
                frame: None,
                reset: next.reset,
            };
            self.replace = true;
            write = true;
        }
        self.settings = next;
        write
    }

    pub fn shown(&self) -> bool {
        self.running && self.settings.visible
    }

    /// The person showed or hid it: the `textWindow` event to emit, or `None` for no change.
    pub fn set_visible_by_person(&mut self, on: bool) -> Option<Value> {
        if on == self.settings.visible {
            return None;
        }
        self.settings.visible = on;
        Some(json!({"event": "textWindow", "visible": on}))
    }

    pub fn start(&mut self) {
        self.running = true;
    }

    /// The session ended: hidden, and nothing of it stays shown.
    pub fn stop(&mut self) {
        self.running = false;
        self.pass_through = false;
        self.reply.clear();
        self.request.clear();
    }

    pub fn set_reply(&mut self, text: &str) {
        self.reply = first_chars(text, MAX_TEXT);
    }

    /// Partial speech, the final transcript or a typed request. Empty keeps the last one shown.
    pub fn set_request(&mut self, text: &str) {
        let trimmed = text.trim();
        if !trimmed.is_empty() && trimmed != self.request {
            self.request = first_chars(trimmed, MAX_TEXT);
        }
    }

    /// A `state` while the session runs: its transcript, and click-through while working.
    pub fn state(&mut self, state: &Value) {
        self.running = true;
        if let Some(t) = state.get("transcript").and_then(Value::as_str) {
            self.set_request(t);
        }
        self.pass_through = state.get("state").and_then(Value::as_str) == Some("working");
    }

    /// The request line and the reply as drawn: the placeholder until a reply arrives.
    pub fn lines(&self) -> (String, String, bool) {
        if self.reply.is_empty() {
            (self.request.clone(), PLACEHOLDER.to_string(), true)
        } else {
            (self.request.clone(), self.reply.clone(), false)
        }
    }
}

/// Shows a reply in the text window while it shows. For speech/voice.rs (`say`).
pub fn set_reply(text: &str) {
    #[cfg(windows)]
    win::update(|m| {
        m.running = true;
        m.set_reply(text);
    });
    #[cfg(not(windows))]
    let _ = text;
}

/// Shows the request being made (a transcript or a typed request).
pub fn set_request(text: &str) {
    #[cfg(windows)]
    win::update(|m| m.set_request(text));
    #[cfg(not(windows))]
    let _ = text;
}

/// runtime.rs routes here: `textWindow`, on the companion, in every phase after `hello`. Display
/// only: it answers at once with the setting now.
#[cfg(windows)]
pub fn handle(
    session: &mut crate::runtime::Session,
    request: &crate::protocol::Request,
) -> crate::runtime::Reply {
    let Some(next) = Settings::from_request(&request.value) else {
        return Some(crate::runtime::error(
            request.id,
            "textWindow",
            "bad_request",
        ));
    };
    let events = session.events();
    let running = session.live().is_some() && !events.stopping();
    let visible = win::apply(next, running, events);
    Some(json!({"id": request.id, "op": "textWindow", "visible": visible}))
}

/// The text window's frame in screen pixels while it shows and takes clicks, for the gestures'
/// companion check.
#[cfg(windows)]
pub fn clickable() -> Vec<crate::displays::Rect> {
    win::clickable()
}

#[cfg(windows)]
mod win {
    use super::*;
    use crate::displays::{self, Rect};
    use crate::overlay::pill;
    use crate::runtime::{Events, Notice};
    use std::path::PathBuf;
    use std::sync::{LazyLock, Mutex, MutexGuard};
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        BeginPaint, CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, CreateFontW, CreatePen,
        CreateSolidBrush, DEFAULT_CHARSET, DT_END_ELLIPSIS, DT_NOPREFIX, DT_SINGLELINE, DT_VCENTER,
        DT_WORDBREAK, DeleteObject, DrawTextW, EndPaint, FW_NORMAL, FW_SEMIBOLD, FillRect,
        GetTextFaceW, HDC, HFONT, InvalidateRect, LineTo, MoveToEx, OUT_DEFAULT_PRECIS,
        PAINTSTRUCT, PS_SOLID, SelectObject, SetBkMode, SetTextColor, TRANSPARENT,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GWL_EXSTYLE,
        GetClientRect, GetMessageW, GetWindowLongPtrW, GetWindowRect, HTBOTTOMRIGHT, HTCAPTION,
        HTCLIENT, HWND_TOPMOST, IDC_ARROW, IsWindowVisible, LWA_ALPHA, LoadCursorW, MA_NOACTIVATE,
        MINMAXINFO, MSG, PostMessageW, RegisterClassW, SW_HIDE, SW_SHOWNOACTIVATE,
        SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
        SetLayeredWindowAttributes, SetWindowLongPtrW, SetWindowPos, ShowWindow, TranslateMessage,
        WM_APP, WM_DESTROY, WM_EXITSIZEMOVE, WM_GETMINMAXINFO, WM_LBUTTONUP, WM_MOUSEACTIVATE,
        WM_NCCALCSIZE, WM_NCHITTEST, WM_PAINT, WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE,
        WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP, WS_THICKFRAME,
    };
    use windows::core::{PCWSTR, w};

    const CLASS: PCWSTR = w!("PersiJarvisTextWindow");
    const WM_SYNC: u32 = WM_APP + 21;
    /// The constant alpha it shows at: readable, the screen a little visible through it.
    const ALPHA: u8 = 245;
    const EDGE: u32 = 0x3A3150;
    const MUTED: u32 = 0xB9B3CC;
    const HOOK: &str = "textWindow";

    #[derive(Default)]
    struct Shared {
        model: Model,
        events: Option<Events>,
        hwnd: isize,
        /// The window thread is making its window.
        starting: bool,
        /// The window thread could not make a window Windows keeps out of capture.
        unavailable: bool,
        loaded: bool,
    }

    impl Shared {
        /// The model wants the window and none is made or being made: the caller starts the
        /// window thread, once.
        fn claim_start(&mut self) -> bool {
            let need = self.hwnd == 0 && !self.starting && !self.unavailable && self.model.shown();
            if need {
                self.starting = true;
            }
            need
        }
    }

    static STATE: LazyLock<Mutex<Shared>> = LazyLock::new(|| Mutex::new(Shared::default()));

    fn state() -> MutexGuard<'static, Shared> {
        STATE.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn path() -> Option<PathBuf> {
        let base = std::env::var_os("LOCALAPPDATA")?;
        Some(
            PathBuf::from(base)
                .join("Persi")
                .join("Jarvis")
                .join("text-window.json"),
        )
    }

    fn load(s: &mut Shared) {
        if s.loaded {
            return;
        }
        s.loaded = true;
        if let Some(text) = path().and_then(|p| std::fs::read_to_string(p).ok()) {
            s.model.saved = Saved::parse(&text);
            s.model.settings.reset = s.model.saved.reset;
        }
    }

    fn write(saved: &Saved) {
        if let Some(p) = path() {
            if let Some(dir) = p.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            let _ = std::fs::write(p, saved.to_json());
        }
    }

    fn post(hwnd: isize) {
        if hwnd != 0 {
            // SAFETY: posting to a window of this process; a destroyed one fails harmlessly.
            let _ =
                unsafe { PostMessageW(Some(HWND(hwnd as *mut _)), WM_SYNC, WPARAM(0), LPARAM(0)) };
        }
    }

    /// Changes the model and lets the window follow: the window thread starts the first time
    /// the model wants the window (a session's first `state` after Settings asked for it).
    pub fn update(change: impl FnOnce(&mut Model)) {
        let (hwnd, start_now) = {
            let mut s = state();
            load(&mut s);
            change(&mut s.model);
            (s.hwnd, s.claim_start())
        };
        if start_now {
            start();
        }
        post(hwnd);
    }

    fn hear(notice: &Notice) {
        match notice {
            Notice::Stop => {
                // The stopped session's handle goes: a click after the stop writes nothing into
                // it, and its state is not kept alive by the window. A later session's own
                // `apply` sets its handle; one that is not stopping is never dropped here.
                {
                    let mut s = state();
                    if s.events.as_ref().is_some_and(Events::stopping) {
                        s.events = None;
                    }
                }
                update(Model::stop);
            }
            Notice::State(v) => update(|m| m.state(v)),
            Notice::Cancel | Notice::Microphone => {}
        }
    }

    /// Applies Settings; the window shows when the session runs and Settings asks for it.
    /// Before `start` they are kept, and the window comes with the session's first `state`.
    pub fn apply(next: Settings, running: bool, events: Events) -> bool {
        events.on(HOOK, hear);
        let (visible, write_now, start_now, saved, hwnd) = {
            let mut s = state();
            load(&mut s);
            s.events = Some(events);
            let write_now = s.model.apply(next);
            if running {
                s.model.start();
            }
            (
                s.model.settings.visible,
                write_now,
                s.claim_start(),
                s.model.saved.clone(),
                s.hwnd,
            )
        };
        if write_now {
            write(&saved);
        }
        if start_now {
            start();
        }
        post(hwnd);
        visible
    }

    pub fn clickable() -> Vec<Rect> {
        let s = state();
        if s.hwnd == 0 || s.model.pass_through || !s.model.shown() {
            return Vec::new();
        }
        let hwnd = HWND(s.hwnd as *mut _);
        let mut r = RECT::default();
        // SAFETY: plain window queries on a window of this process.
        let shown =
            unsafe { IsWindowVisible(hwnd).as_bool() && GetWindowRect(hwnd, &mut r).is_ok() };
        if !shown {
            return Vec::new();
        }
        vec![Rect {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
        }]
    }

    /// The window thread: one window, made hidden and out of capture before it ever shows. It
    /// never waits here, so a notice hook may start it: the thread syncs the window with the
    /// model itself once the window is made, and every later change posts to it.
    fn start() {
        let spawned = std::thread::Builder::new()
            .name("persi-text-window".into())
            .spawn(move || {
                // SAFETY: the window lives and dies on this thread, with its message loop.
                unsafe {
                    let Some(hwnd) = create() else {
                        let mut s = state();
                        s.unavailable = true;
                        s.starting = false;
                        return;
                    };
                    {
                        let mut s = state();
                        s.hwnd = hwnd.0 as isize;
                        s.starting = false;
                    }
                    // Whatever the model became while the window was made.
                    sync(hwnd);
                    let mut msg = MSG::default();
                    while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                        let _ = TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                }
            });
        if spawned.is_err() {
            let mut s = state();
            s.starting = false;
            s.unavailable = true;
        }
    }

    unsafe fn create() -> Option<HWND> {
        // SAFETY: a class with a static name and procedure; the window is destroyed here when
        // its affinity does not hold.
        unsafe {
            let instance = GetModuleHandleW(None).ok()?;
            let class = WNDCLASSW {
                lpfnWndProc: Some(proc),
                hInstance: instance.into(),
                lpszClassName: CLASS,
                hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
                ..Default::default()
            };
            RegisterClassW(&class);
            let hwnd = CreateWindowExW(
                WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                CLASS,
                w!("Persi Jarvis text"),
                WS_POPUP | WS_THICKFRAME,
                0,
                0,
                1,
                1,
                None,
                None,
                Some(instance.into()),
                None,
            )
            .ok()?;
            let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), ALPHA, LWA_ALPHA);
            if !crate::overlay::exclude_from_capture(hwnd.0 as isize) {
                let _ = DestroyWindow(hwnd);
                return None;
            }
            Some(hwnd)
        }
    }

    /// `0xRRGGBB` as GDI's `0x00BBGGRR`.
    fn rgb(c: u32) -> COLORREF {
        COLORREF(((c & 0xFF) << 16) | (c & 0xFF00) | ((c >> 16) & 0xFF))
    }

    fn rect_of(hwnd: HWND) -> Option<RECT> {
        let mut r = RECT::default();
        // SAFETY: an out pointer to a local.
        unsafe { GetWindowRect(hwnd, &mut r) }.ok()?;
        Some(r)
    }

    fn frame_of(r: &RECT) -> Frame {
        Frame::new(
            f64::from(r.left),
            f64::from(r.top),
            f64::from(r.right - r.left),
            f64::from(r.bottom - r.top),
        )
    }

    fn to_frame(r: &Rect) -> Frame {
        Frame::new(
            f64::from(r.left),
            f64::from(r.top),
            f64::from(r.width()),
            f64::from(r.height()),
        )
    }

    /// The displays' work areas, the main one (holding the origin) and the scale to use.
    fn areas(near: Option<&Frame>) -> (Vec<Frame>, Frame, f64) {
        let list = displays::list();
        let areas: Vec<Frame> = list.iter().map(|d| to_frame(&d.work)).collect();
        let main = list
            .iter()
            .find(|d| d.bounds.contains(0, 0))
            .or(list.first());
        let main_area = main
            .map(|d| to_frame(&d.work))
            .unwrap_or(Frame::new(0.0, 0.0, 1280.0, 720.0));
        let at = near.and_then(|f| {
            let (cx, cy) = ((f.x + f.w / 2.0) as i32, (f.y + f.h / 2.0) as i32);
            list.iter().find(|d| d.bounds.contains(cx, cy))
        });
        let scale = at.or(main).map(|d| d.scale()).unwrap_or(1.0).max(0.5);
        (areas, main_area, scale)
    }

    fn scale_of(hwnd: HWND) -> f64 {
        let near = rect_of(hwnd).map(|r| frame_of(&r));
        areas(near.as_ref()).2
    }

    fn place(hwnd: HWND, saved: Option<Frame>) {
        let (visible, main, scale) = areas(saved.as_ref());
        let f = restore(saved, &visible, &main, scale);
        // SAFETY: a window of this thread.
        let _ = unsafe {
            SetWindowPos(
                hwnd,
                Some(HWND_TOPMOST),
                f.x.round() as i32,
                f.y.round() as i32,
                f.w.round() as i32,
                f.h.round() as i32,
                SWP_NOACTIVATE,
            )
        };
    }

    fn set_pass_through(hwnd: HWND, on: bool) {
        // SAFETY: style reads and writes on a window of this thread.
        unsafe {
            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let t = WS_EX_TRANSPARENT.0 as isize;
            let next = if on { ex | t } else { ex & !t };
            if next != ex {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next);
                let _ = SetWindowPos(
                    hwnd,
                    None,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
            }
        }
    }

    /// Makes the window match the model.
    fn sync(hwnd: HWND) {
        let (shown, pass, replace, saved) = {
            let mut s = state();
            let replace = std::mem::take(&mut s.model.replace);
            (
                s.model.shown(),
                s.model.pass_through,
                replace,
                s.model.saved.frame,
            )
        };
        set_pass_through(hwnd, pass);
        // SAFETY: plain window calls on a window of this thread.
        unsafe {
            let visible = IsWindowVisible(hwnd).as_bool();
            if shown && !visible {
                place(hwnd, saved);
                let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            } else if !shown && visible {
                let _ = ShowWindow(hwnd, SW_HIDE);
            } else if shown && replace {
                place(hwnd, None);
            }
            let _ = InvalidateRect(Some(hwnd), None, true);
        }
    }

    /// After the person moved or resized it: kept where they can reach it, and remembered.
    fn settle(hwnd: HWND) {
        let Some(r) = rect_of(hwnd) else { return };
        let now = frame_of(&r);
        let (visible, main, scale) = areas(Some(&now));
        let f = restore(Some(now), &visible, &main, scale);
        if f != now {
            // SAFETY: a window of this thread.
            let _ = unsafe {
                SetWindowPos(
                    hwnd,
                    None,
                    f.x.round() as i32,
                    f.y.round() as i32,
                    f.w.round() as i32,
                    f.h.round() as i32,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                )
            };
        }
        let saved = {
            let mut s = state();
            s.model.saved.frame = Some(f);
            s.model.saved.clone()
        };
        write(&saved);
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    unsafe fn font(face: &str, px: i32, bold: bool) -> HFONT {
        let name: Vec<u16> = face.encode_utf16().chain(Some(0)).collect();
        let weight = if bold { FW_SEMIBOLD } else { FW_NORMAL };
        // SAFETY: `name` outlives the call.
        unsafe {
            CreateFontW(
                -px.max(1),
                0,
                0,
                0,
                weight.0 as i32,
                0,
                0,
                0,
                DEFAULT_CHARSET,
                OUT_DEFAULT_PRECIS,
                CLIP_DEFAULT_PRECIS,
                CLEARTYPE_QUALITY,
                0,
                PCWSTR(name.as_ptr()),
            )
        }
    }

    /// The face GDI picked for the family, or Segoe UI when the family is missing.
    unsafe fn reply_font(dc: HDC, face: &str, px: i32) -> HFONT {
        // SAFETY: GDI objects selected out before they are deleted.
        unsafe {
            let f = font(face, px, false);
            let old = SelectObject(dc, f.into());
            let mut got = [0u16; 64];
            let n = GetTextFaceW(dc, Some(&mut got));
            SelectObject(dc, old);
            let picked = String::from_utf16_lossy(&got[..n.clamp(0, 64) as usize]);
            if picked.trim_end_matches('\0').eq_ignore_ascii_case(face) {
                f
            } else {
                let _ = DeleteObject(f.into());
                font("Segoe UI", px, false)
            }
        }
    }

    /// The close button and the grip, in client pixels.
    fn close_rect(width: i32, scale: f64) -> RECT {
        let s = (STRIP * scale).round() as i32;
        RECT {
            left: width - s,
            top: 0,
            right: width,
            bottom: s,
        }
    }

    fn inside(r: &RECT, x: i32, y: i32) -> bool {
        x >= r.left && x < r.right && y >= r.top && y < r.bottom
    }

    unsafe fn paint(hwnd: HWND) {
        let (request, reply, placeholder, face, size) = {
            let s = state();
            let (request, reply, placeholder) = s.model.lines();
            (
                request,
                reply,
                placeholder,
                s.model.settings.font.face().to_string(),
                s.model.settings.size,
            )
        };
        let scale = scale_of(hwnd);
        let px = |v: f64| (v * scale).round() as i32;
        let mut ps = PAINTSTRUCT::default();
        // SAFETY: painting between BeginPaint and EndPaint; every GDI object made here is
        // selected out and deleted before return.
        unsafe {
            let dc = BeginPaint(hwnd, &mut ps);
            let mut client = RECT::default();
            let _ = GetClientRect(hwnd, &mut client);
            let back = CreateSolidBrush(rgb(pill::SURFACE));
            FillRect(dc, &client, back);
            let _ = DeleteObject(back.into());
            let edge = CreatePen(PS_SOLID, 1, rgb(EDGE));
            let old_pen = SelectObject(dc, edge.into());
            let (w, h) = (client.right, client.bottom);
            let _ = MoveToEx(dc, 0, 0, None);
            let _ = LineTo(dc, w - 1, 0);
            let _ = LineTo(dc, w - 1, h - 1);
            let _ = LineTo(dc, 0, h - 1);
            let _ = LineTo(dc, 0, 0);
            SetBkMode(dc, TRANSPARENT);
            // The title in the strip.
            let title_font = font("Segoe UI", px(12.0), true);
            let old_font = SelectObject(dc, title_font.into());
            SetTextColor(dc, rgb(MUTED));
            let strip_h = px(STRIP);
            let mut title = RECT {
                left: px(12.0),
                top: 0,
                right: w - strip_h,
                bottom: strip_h,
            };
            let mut t = wide(TITLE);
            DrawTextW(
                dc,
                &mut t,
                &mut title,
                DT_SINGLELINE | DT_NOPREFIX | DT_END_ELLIPSIS | DT_VCENTER,
            );
            // The close button: an X.
            let c = close_rect(w, scale);
            let m = px(10.0);
            let x_pen = CreatePen(PS_SOLID, px(1.5).max(1), rgb(MUTED));
            SelectObject(dc, x_pen.into());
            let _ = MoveToEx(dc, c.left + m, c.top + m, None);
            let _ = LineTo(dc, c.right - m, c.bottom - m);
            let _ = MoveToEx(dc, c.right - m, c.top + m, None);
            let _ = LineTo(dc, c.left + m, c.bottom - m);
            // The grip: three short diagonals in the corner.
            for inset in [4.0, 8.0, 12.0] {
                let _ = MoveToEx(dc, w - px(4.0), h - px(inset), None);
                let _ = LineTo(dc, w - px(inset), h - px(4.0));
            }
            SelectObject(dc, old_pen);
            let _ = DeleteObject(edge.into());
            let _ = DeleteObject(x_pen.into());
            // The request, smaller and muted, then the reply.
            let pad = px(14.0);
            let mut top = strip_h;
            if !request.is_empty() {
                let small = font(&face, px((size * 0.6).max(MIN_SIZE)), false);
                SelectObject(dc, small.into());
                let mut r = RECT {
                    left: pad,
                    top,
                    right: w - pad,
                    bottom: h - pad,
                };
                let mut text = wide(&request);
                let used = DrawTextW(
                    dc,
                    &mut text,
                    &mut r,
                    DT_SINGLELINE | DT_NOPREFIX | DT_END_ELLIPSIS,
                );
                top += used + px(6.0);
                SelectObject(dc, title_font.into());
                let _ = DeleteObject(small.into());
            }
            let big = reply_font(dc, &face, px(size));
            SelectObject(dc, big.into());
            SetTextColor(dc, rgb(if placeholder { MUTED } else { pill::INK }));
            let mut r = RECT {
                left: pad,
                top,
                right: w - pad,
                bottom: h - px(GRIP),
            };
            let mut text = wide(&reply);
            DrawTextW(
                dc,
                &mut text,
                &mut r,
                DT_WORDBREAK | DT_NOPREFIX | DT_END_ELLIPSIS,
            );
            SelectObject(dc, old_font);
            let _ = DeleteObject(big.into());
            let _ = DeleteObject(title_font.into());
            let _ = EndPaint(hwnd, &ps);
        }
    }

    fn hide_by_person() {
        let (event, events, hwnd) = {
            let mut s = state();
            let event = s.model.set_visible_by_person(false);
            (event, s.events.clone(), s.hwnd)
        };
        if let (Some(e), Some(events)) = (event, events) {
            events.emit(e);
        }
        post(hwnd);
    }

    unsafe extern "system" fn proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        let point = || {
            (
                (lparam.0 & 0xFFFF) as u16 as i16 as i32,
                ((lparam.0 >> 16) & 0xFFFF) as u16 as i16 as i32,
            )
        };
        match msg {
            WM_SYNC => {
                sync(hwnd);
                LRESULT(0)
            }
            // The app in front keeps the keyboard.
            WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
            // The whole window is client: no frame is drawn, the thick frame only lets it size.
            WM_NCCALCSIZE if wparam.0 != 0 => LRESULT(0),
            WM_NCHITTEST => {
                let Some(r) = rect_of(hwnd) else {
                    return LRESULT(HTCLIENT as isize);
                };
                let (sx, sy) = point();
                let (x, y) = (sx - r.left, sy - r.top);
                let (w, h) = (r.right - r.left, r.bottom - r.top);
                let scale = scale_of(hwnd);
                let grip = (GRIP * scale).round() as i32;
                if inside(&close_rect(w, scale), x, y) {
                    LRESULT(HTCLIENT as isize)
                } else if x >= w - grip && y >= h - grip {
                    LRESULT(HTBOTTOMRIGHT as isize)
                } else {
                    LRESULT(HTCAPTION as isize)
                }
            }
            WM_GETMINMAXINFO => {
                let scale = scale_of(hwnd);
                // SAFETY: Windows passes a MINMAXINFO for this message.
                if let Some(info) = unsafe { (lparam.0 as *mut MINMAXINFO).as_mut() } {
                    info.ptMinTrackSize = POINT {
                        x: (MIN_W * scale).round() as i32,
                        y: (MIN_H * scale).round() as i32,
                    };
                }
                LRESULT(0)
            }
            WM_EXITSIZEMOVE => {
                settle(hwnd);
                LRESULT(0)
            }
            WM_LBUTTONUP => {
                let (x, y) = point();
                let mut client = RECT::default();
                // SAFETY: an out pointer to a local.
                let _ = unsafe { GetClientRect(hwnd, &mut client) };
                if inside(&close_rect(client.right, scale_of(hwnd)), x, y) {
                    hide_by_person();
                }
                LRESULT(0)
            }
            WM_PAINT => {
                // SAFETY: the paint of this window, on its thread.
                unsafe { paint(hwnd) };
                LRESULT(0)
            }
            WM_DESTROY => {
                let mut s = state();
                if s.hwnd == hwnd.0 as isize {
                    s.hwnd = 0;
                }
                LRESULT(0)
            }
            // SAFETY: the default procedure for every other message.
            _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const AREA: Frame = Frame {
        x: 0.0,
        y: 0.0,
        w: 1920.0,
        h: 1040.0,
    };

    #[test]
    fn the_default_sits_centred_a_little_below_the_middle() {
        let f = standard(&AREA, 1.0);
        assert_eq!((f.w, f.h), (STANDARD_W, STANDARD_H));
        assert_eq!(f.x, 640.0);
        assert_eq!(f.bottom(), AREA.bottom() - (1040.0f64 * 0.18).round());
        // A small display: never larger than it.
        let small = Frame::new(0.0, 0.0, 400.0, 150.0);
        let f = standard(&small, 1.0);
        assert_eq!((f.w, f.h, f.y), (400.0, 150.0, 0.0));
        // At 150 %, the size scales.
        assert_eq!(standard(&AREA, 1.5).w, STANDARD_W * 1.5);
    }

    #[test]
    fn frames_never_go_below_240_by_120_or_above_the_display() {
        let tiny = Frame::new(100.0, 100.0, 50.0, 20.0);
        let f = size(&tiny, &AREA, 1.0);
        assert_eq!((f.x, f.y, f.w, f.h), (100.0, 100.0, MIN_W, MIN_H));
        let f = size(&tiny, &AREA, 2.0);
        assert_eq!((f.w, f.h), (MIN_W * 2.0, MIN_H * 2.0));
        let huge = Frame::new(0.0, 0.0, 5000.0, 5000.0);
        let f = size(&huge, &AREA, 1.0);
        assert_eq!((f.w, f.h), (AREA.w, AREA.h));
        // A corner drag past the top-left corner gives a negative size: the minimum.
        let now = Frame::new(300.0, 300.0, 500.0, 200.0);
        let f = resized(&now, -40.0, -10.0, &AREA, 1.0);
        assert_eq!((f.x, f.y, f.w, f.h), (300.0, 300.0, MIN_W, MIN_H));
        let f = resized(&now, f64::NAN, 260.0, &AREA, 1.0);
        assert_eq!((f.w, f.h), (500.0, 260.0));
    }

    #[test]
    fn clamping_puts_it_fully_inside() {
        let off = Frame::new(1800.0, 1000.0, 640.0, 220.0);
        let f = clamp(&off, &AREA, 1.0);
        assert_eq!((f.x, f.y), (1280.0, 820.0));
        let left = Frame::new(-500.0, -50.0, 640.0, 220.0);
        let f = clamp(&left, &AREA, 1.0);
        assert_eq!((f.x, f.y), (0.0, 0.0));
    }

    #[test]
    fn a_reachable_frame_is_kept_and_a_lost_one_comes_back_on_the_main_display() {
        let second = Frame::new(1920.0, 0.0, 1280.0, 1000.0);
        let areas = [AREA, second];
        // Mostly on the second display: kept.
        let f = Frame::new(2000.0, 100.0, 640.0, 220.0);
        assert_eq!(restore(Some(f), &areas, &AREA, 1.0), f);
        // 40 px of its strip on the only display: out of reach, back fully inside.
        let edge = Frame::new(1880.0, 100.0, 640.0, 220.0);
        assert!(reachable(&edge, &areas, 1.0));
        assert!(!reachable(&edge, &[AREA], 1.0));
        assert_eq!(restore(Some(edge), &[AREA], &AREA, 1.0).x, 1280.0);
        let lost = Frame::new(5000.0, 5000.0, 640.0, 220.0);
        let f = restore(Some(lost), &areas, &AREA, 1.0);
        assert!(f.x >= 0.0 && f.right() <= AREA.right() && f.bottom() <= AREA.bottom());
        // Strip above the top of every display: lost.
        let above = Frame::new(100.0, -25.0, 640.0, 220.0);
        assert!(!reachable(&above, &areas, 1.0));
        assert_eq!(restore(Some(above), &areas, &AREA, 1.0).y, 0.0);
        // Nothing saved: the default.
        assert_eq!(restore(None, &areas, &AREA, 1.0), standard(&AREA, 1.0));
        // Larger than its display: sized down, top-left kept.
        let big = Frame::new(2000.0, 10.0, 3000.0, 3000.0);
        let f = restore(Some(big), &areas, &AREA, 1.0);
        assert_eq!((f.x, f.y, f.w, f.h), (2000.0, 10.0, 1280.0, 1000.0));
    }

    #[test]
    fn fonts_and_sizes_follow_settings() {
        assert_eq!(Font::parse("serif").face(), "Georgia");
        assert_eq!(Font::parse("monospaced").face(), "Consolas");
        assert_eq!(Font::parse("rounded").face(), "Segoe UI");
        assert_eq!(Font::parse("Cascadia Code").face(), "Cascadia Code");
        assert_eq!(Font::parse(" padded"), Font::System);
        assert_eq!(Font::parse(""), Font::System);
        assert_eq!(Font::parse("a\u{0007}b"), Font::System);
        assert_eq!(Font::parse(&"x".repeat(65)), Font::System);
        assert_eq!(font_size(8.0), 12.0);
        assert_eq!(font_size(400.0), 160.0);
        assert_eq!(font_size(f64::NAN), 22.0);
        assert_eq!(font_size(48.0), 48.0);
    }

    #[test]
    fn only_geometry_is_remembered_and_checked_on_read() {
        let s = Saved {
            frame: Some(Frame::new(10.0, 20.0, 300.0, 200.0)),
            reset: 3,
        };
        assert_eq!(Saved::parse(&s.to_json()), s);
        let damaged = r#"{"x":1e9,"y":0,"w":10,"h":10,"reset":-2}"#;
        assert_eq!(Saved::parse(damaged), Saved::default());
        assert_eq!(Saved::parse("not json"), Saved::default());
        let zero = r#"{"x":0,"y":0,"w":0,"h":10,"reset":1}"#;
        assert_eq!(Saved::parse(zero).frame, None);
        assert!(!s.to_json().contains("text"));
    }

    #[test]
    fn it_shows_only_in_a_session_and_tells_the_desktop_when_the_person_hides_it() {
        let mut m = Model::default();
        let on = Settings {
            visible: true,
            ..Settings::default()
        };
        assert!(!m.apply(on.clone()));
        assert!(!m.shown(), "no session yet");
        m.start();
        assert!(m.shown());
        let event = m.set_visible_by_person(false).unwrap();
        assert_eq!(event, json!({"event": "textWindow", "visible": false}));
        assert!(
            crate::protocol::encode(&event, crate::protocol::Platform::Windows).is_some(),
            "{event}"
        );
        assert!(
            m.set_visible_by_person(false).is_none(),
            "no change, no event"
        );
        assert!(!m.shown());
        m.apply(on);
        assert!(m.shown());
        m.stop();
        assert!(!m.shown());
    }

    #[test]
    fn settings_sent_before_start_show_it_with_the_first_state() {
        // The desktop's order: hello, textWindow, start, then state.
        let mut m = Model::default();
        m.apply(Settings {
            visible: true,
            ..Settings::default()
        });
        assert!(!m.shown(), "no session yet");
        m.state(&json!({"state": "idle"}));
        assert!(m.shown(), "the first state of the session shows it");
        m.stop();
        m.state(&json!({"state": "idle"}));
        m.apply(Settings::default());
        assert!(!m.shown(), "hidden by Settings");
    }

    #[test]
    fn a_new_reset_counter_forgets_the_frame() {
        let mut m = Model::default();
        m.saved.frame = Some(Frame::new(1.0, 2.0, 300.0, 200.0));
        assert!(!m.apply(Settings::default()), "same counter keeps it");
        assert!(m.saved.frame.is_some());
        let reset = Settings {
            reset: 1,
            ..Settings::default()
        };
        assert!(m.apply(reset));
        assert_eq!(
            m.saved,
            Saved {
                frame: None,
                reset: 1
            }
        );
        assert!(m.replace);
    }

    #[test]
    fn replies_and_requests_show_as_said_and_working_passes_clicks_through() {
        let mut m = Model::default();
        assert_eq!(m.lines(), (String::new(), PLACEHOLDER.to_string(), true));
        m.set_reply(&"a".repeat(2500));
        assert_eq!(m.reply.chars().count(), MAX_TEXT);
        m.state(&json!({"state": "working", "transcript": "  open the report  "}));
        assert!(m.pass_through && m.running);
        assert_eq!(m.request, "open the report");
        m.state(&json!({"state": "listening", "transcript": ""}));
        assert!(!m.pass_through);
        assert_eq!(m.request, "open the report", "empty keeps the last request");
        m.stop();
        assert!(m.reply.is_empty() && m.request.is_empty() && !m.pass_through);
    }

    #[test]
    fn requests_read_as_settings() {
        let v = json!({"id": 3, "op": "textWindow", "visible": true, "font": "serif", "size": 200, "reset": 2});
        let s = Settings::from_request(v.as_object().unwrap()).unwrap();
        assert_eq!(
            s,
            Settings {
                visible: true,
                font: Font::Serif,
                size: 160.0,
                reset: 2
            }
        );
        let reply = json!({"id": 3, "op": "textWindow", "visible": s.visible});
        assert!(crate::protocol::encode(&reply, crate::protocol::Platform::Windows).is_some());
    }
}
