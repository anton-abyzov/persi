//! T-14 on a real Windows desktop: drag, hitTest, the confirmation, the hand-off panel, the typing
//! field and the text window, through the helper session as the desktop drives it (protocol lines
//! in, records out). A drag moves a scratch window's marker and lets go, and an Alt drag leaves
//! no menu open; a cancel mid-drag releases the button; hitTest names the scratch button and
//! looks through the helper's own panels; the confirmation is served: it refuses an injected and
//! a tagged click that reached Approve, times out without approving and cancels on Esc and on
//! `cancel`, and an approval runs its step, an inline click and a module's drag alike; with the
//! buttons as they come and swapped, an injected or tagged primary click on Approve is refused
//! and a secondary click never answers; the text
//! window asked for before `start` shows with the session; the panels and the text window stay
//! out of a capture taken while they show; the typing field takes the keyboard and gives it back.
//!
//! It needs an interactive desktop, so it is ignored by a plain `cargo test`. The CI step runs it
//! with `PERSI_JARVIS_DESKTOP_E2E=1`, `--ignored` and `--test-threads=1`, and it fails, never
//! passes, when the flag, the interactive session or the input desktop is missing (increment
//! 1954, D-14). Every event it posts lands on its own topmost window or on the helper's own
//! panels. The text window's remembered frame goes to a private folder, never the person's.
//!
//! A physical click on Approve or Send cannot be made from a test: that acceptance stays with a
//! person at the PC, with the buttons as they come and swapped.
#![cfg(windows)]

use persi_live_control::displays::{self, Display, Rect};
use persi_live_control::overlay::{Kind, panels, text_window};
use persi_live_control::protocol::{Platform, encode};
use persi_live_control::runtime::{Options, Runtime, Sink};
use persi_live_control::{capture, hooks, input, keys};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard, Once};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, ClientToScreen, CreateSolidBrush, DeleteObject, EndPaint, FillRect, InvalidateRect,
    PAINTSTRUCT,
};
use windows::Win32::Graphics::Imaging::{
    CLSID_WICImagingFactory, GUID_WICPixelFormat32bppBGRA, IWICImagingFactory,
    WICBitmapDitherTypeNone, WICBitmapPaletteTypeCustom, WICDecodeMetadataCacheOnDemand,
};
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::RemoteDesktop::{ProcessIdToSessionId, WTSGetActiveConsoleSessionId};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, GetUserObjectInformationW,
    OpenInputDesktop, UOI_NAME,
};
use windows::Win32::System::Threading::{GetCurrentProcessId, GetCurrentThreadId};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBD_EVENT_FLAGS, KEYBDINPUT,
    KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSE_EVENT_FLAGS, MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE,
    MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEINPUT,
    ReleaseCapture, SendInput, SetCapture, SwapMouseButton, VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, CreateWindowExW, DefWindowProcW, DispatchMessageW, FindWindowW, GA_ROOT,
    GUI_INMENUMODE, GUI_POPUPMENUMODE, GUI_SYSTEMMENUMODE, GUITHREADINFO, GetAncestor,
    GetClientRect, GetForegroundWindow, GetGUIThreadInfo, GetMessageW, GetSystemMetrics,
    GetWindowThreadProcessId, IsWindowVisible, MSG, MSLLHOOKSTRUCT, PM_NOREMOVE, PeekMessageW,
    PostMessageW, PostQuitMessage, PostThreadMessageW, RegisterClassW, SM_SWAPBUTTON, SendMessageW,
    SetForegroundWindow, SetWindowsHookExW, TranslateMessage, UnhookWindowsHookEx, WH_MOUSE_LL,
    WINDOW_EX_STYLE, WINDOW_STYLE, WM_CAPTURECHANGED, WM_CLOSE, WM_DESTROY, WM_LBUTTONDOWN,
    WM_LBUTTONUP, WM_MOUSEMOVE, WM_PAINT, WM_QUIT, WM_RBUTTONDOWN, WM_RBUTTONUP, WNDCLASSW,
    WS_CHILD, WS_EX_TOPMOST, WS_OVERLAPPEDWINDOW, WS_POPUP, WS_VISIBLE, WindowFromPoint,
};
use windows::core::{PCWSTR, w};

const FLAG: &str = "PERSI_JARVIS_DESKTOP_E2E";
/// The scratch window's background: magenta, `RGB(255, 0, 255)`.
const MAGENTA: u32 = 0x00FF_00FF;
const TITLE: &str = "Persi Jarvis gesture test";
const BUTTON: &str = "Persi Jarvis target";
/// The draggable marker: a black square, in client pixels.
const MARK: i32 = 48;
const MARK_HOME: (i32, i32) = (40, 200);
/// The button, in client pixels.
const BUTTON_AT: (i32, i32, i32, i32) = (360, 40, 200, 40);

/// Fails the test, never skips it, when this run cannot prove anything on a desktop.
fn require_desktop() {
    assert_eq!(
        std::env::var(FLAG).as_deref(),
        Ok("1"),
        "{FLAG}=1 is required: this test drives a real desktop and must not pass without one"
    );
    let mut session = 0u32;
    // SAFETY: plain reads of this process's session and the input desktop's name.
    unsafe {
        ProcessIdToSessionId(GetCurrentProcessId(), &mut session).expect("read the session id");
        let console = WTSGetActiveConsoleSessionId();
        println!("desktop: session {session}, active console session {console}");
        assert_ne!(session, 0, "session 0 has no interactive desktop");
        let desk = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS)
            .expect("the input desktop must open: no interactive desktop");
        let mut name = [0u16; 64];
        let mut needed = 0u32;
        let read = GetUserObjectInformationW(
            windows::Win32::Foundation::HANDLE(desk.0),
            UOI_NAME,
            Some(name.as_mut_ptr() as *mut _),
            (name.len() * 2) as u32,
            Some(&mut needed),
        );
        let _ = CloseDesktop(desk);
        read.expect("read the input desktop's name");
        let end = name.iter().position(|&c| c == 0).unwrap_or(name.len());
        let name = String::from_utf16_lossy(&name[..end]);
        println!("desktop: input desktop {name}");
        assert_eq!(name, "Default", "input must go to the Default desktop");
        // The helper's manifest declares Per-Monitor V2; the test binary has no manifest.
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    private_home();
}

/// The text window remembers its frame under `%LOCALAPPDATA%`: this test binary points that at
/// a new private folder, so no run reads or writes the person's.
fn private_home() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let dir = std::env::temp_dir().join(format!(
            "persi-jarvis-gestures-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_nanos())
        ));
        std::fs::create_dir_all(&dir).expect("a private folder");
        // SAFETY: set once, first thing in the first test, before this binary starts any helper
        // thread; tests run with --test-threads=1.
        unsafe { std::env::set_var("LOCALAPPDATA", &dir) };
    });
}

// ---------------------------------------------------------------------------------------------
// The wire

/// The pipe writer's place: every record the session writes, in order.
struct Wire(Mutex<Sender<Vec<u8>>>);

impl Sink for Wire {
    fn send(&self, record: Vec<u8>) {
        let _ = self.0.lock().unwrap().send(record);
    }

    fn flush(&self, _: Duration) -> bool {
        true
    }
}

/// The session as the desktop sees it: request lines in, records out.
struct Helper {
    runtime: Runtime,
    records: Receiver<Vec<u8>>,
    kept: VecDeque<Value>,
    next: i64,
}

impl Helper {
    fn new() -> Helper {
        let (tx, records) = mpsc::channel();
        let runtime = Runtime::new(
            Arc::new(Wire(Mutex::new(tx))),
            Box::new(|| {}),
            Options {
                parent_pid: None,
                own_windows_ordinary: true,
            },
        );
        Helper {
            runtime,
            records,
            kept: VecDeque::new(),
            next: 0,
        }
    }

    /// Sends one request line with the next id; returns the id.
    fn send(&mut self, mut request: Value) -> i64 {
        self.next += 1;
        request["id"] = self.next.into();
        let line = serde_json::to_vec(&request).unwrap();
        self.runtime.receive(&line);
        self.next
    }

    /// One record, checked as the desktop reads it.
    fn pull(&mut self, within: Duration) -> bool {
        let Ok(record) = self.records.recv_timeout(within) else {
            return false;
        };
        assert_eq!(record.last(), Some(&b'\n'), "a record ends its line");
        let v: Value = serde_json::from_slice(&record).expect("a record is JSON");
        assert!(
            encode(&v, Platform::Windows).is_some(),
            "the desktop would refuse {v}"
        );
        assert_ne!(v["error"], "internal", "the helper failed inside: {v}");
        let mut shown = v.clone();
        if shown["frame"]["jpeg"].is_string() {
            shown["frame"]["jpeg"] = "...".into();
        }
        println!("record: {shown}");
        self.kept.push_back(v);
        true
    }

    /// The first record `pick` accepts within `within`, or `None`.
    fn find(&mut self, within: Duration, pick: impl Fn(&Value) -> bool) -> Option<Value> {
        let deadline = Instant::now() + within;
        loop {
            if let Some(i) = self.kept.iter().position(&pick) {
                return self.kept.remove(i);
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() || !self.pull(left) {
                return self
                    .kept
                    .iter()
                    .position(&pick)
                    .and_then(|i| self.kept.remove(i));
            }
        }
    }

    fn reply(&mut self, id: i64, within: Duration) -> Value {
        self.find(within, |v| v["id"] == id)
            .unwrap_or_else(|| panic!("no reply to request {id} within {within:?}"))
    }

    fn event(&mut self, name: &str, within: Duration) -> Value {
        self.find(within, |v| v["event"] == name)
            .unwrap_or_else(|| panic!("no {name} event within {within:?}"))
    }

    fn call(&mut self, request: Value) -> Value {
        let id = self.send(request);
        self.reply(id, Duration::from_secs(10))
    }

    /// Hello; returns what it says this build serves.
    fn hello(&mut self) -> Vec<String> {
        let hello = self.call(json!({"op": "hello", "version": 7, "mode": "act"}));
        assert_eq!(hello["platform"], "windows", "{hello}");
        hello["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect()
    }

    /// Start, then the desktop's first `state`.
    fn start(&mut self, state: &str) {
        let started = self.call(json!({
            "op": "start", "mode": "act", "speak": false, "recipients": ["Persi"],
            "share": {"kind": "screen"}
        }));
        assert_eq!(started["started"], true, "{started}");
        self.send(json!({"op": "state", "state": state}));
    }

    /// Hello and start; returns what hello says this build serves.
    fn hello_and_start(&mut self, state: &str) -> Vec<String> {
        let caps = self.hello();
        self.start(state);
        caps
    }

    fn observe(&mut self) -> Value {
        let v = self.call(json!({"op": "observe", "elements": true}));
        assert!(v["obs"].is_string(), "the frame was withheld: {v}");
        v
    }

    fn act(&mut self, obs: &Value, command: Value) -> Value {
        self.call(json!({"op": "act", "obs": obs, "command": command, "dryRun": false}))
    }

    fn pill(&self) -> Option<Rect> {
        self.runtime
            .overlay_windows()
            .into_iter()
            .find(|w| w.kind == Kind::Pill && w.visible)
            .map(|w| w.rect)
    }

    fn wait_for_pill(&self) {
        wait_until("the pill on screen", Duration::from_secs(3), || {
            self.pill().is_some()
        });
    }

    /// The end of the pipe: one stop event with everything released, and the session torn
    /// down before the next test installs its own hooks.
    fn finish(mut self) {
        self.runtime.stopper().stop("pipe_closed");
        let stop = self.event("stop", Duration::from_secs(2));
        assert_eq!(stop["released"], true, "{stop}");
        let deadline = Instant::now() + Duration::from_secs(3);
        while self.runtime.running() {
            assert!(
                Instant::now() < deadline,
                "the session torn down never happened: the teardown waits for {}",
                self.runtime
                    .tearing_down()
                    .unwrap_or_else(|| "nothing it names (it has not begun)".into())
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_nothing_down();
    }
}

// ---------------------------------------------------------------------------------------------
// The scratch window

/// The marker's place in client pixels, and where the button went down on it.
struct Marker {
    x: i32,
    y: i32,
    grab: Option<(i32, i32)>,
}

static MARKER: Mutex<Marker> = Mutex::new(Marker {
    x: MARK_HOME.0,
    y: MARK_HOME.1,
    grab: None,
});

fn marker() -> MutexGuard<'static, Marker> {
    MARKER.lock().unwrap_or_else(|p| p.into_inner())
}

/// Closed when dropped, so a failing test never leaves a topmost window over the next one.
struct Board {
    window: HWND,
    button: HWND,
    /// Asked to close once: a handle Windows may have given to a new window since is never
    /// sent a second `WM_CLOSE`.
    closed: std::cell::Cell<bool>,
}

// SAFETY: window handles are plain identifiers, usable from any thread for these calls.
unsafe impl Send for Board {}

fn client_xy(l: LPARAM) -> (i32, i32) {
    (
        (l.0 & 0xFFFF) as u16 as i16 as i32,
        ((l.0 >> 16) & 0xFFFF) as u16 as i16 as i32,
    )
}

/// The marker follows the left button from a press on it to its release, as a list item or a
/// slider thumb does.
unsafe extern "system" fn board_proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match msg {
        WM_LBUTTONDOWN => {
            let (x, y) = client_xy(l);
            let hit = {
                let mut m = marker();
                let on = x >= m.x && x < m.x + MARK && y >= m.y && y < m.y + MARK;
                if on {
                    m.grab = Some((x - m.x, y - m.y));
                }
                on
            };
            if hit {
                // SAFETY: a window of this thread.
                unsafe { SetCapture(hwnd) };
            }
            return LRESULT(0);
        }
        WM_MOUSEMOVE | WM_LBUTTONUP => {
            let (x, y) = client_xy(l);
            let moved = {
                let mut m = marker();
                match m.grab {
                    Some((gx, gy)) => {
                        m.x = x - gx;
                        m.y = y - gy;
                        if msg == WM_LBUTTONUP {
                            m.grab = None;
                        }
                        true
                    }
                    None => false,
                }
            };
            if moved {
                // SAFETY: a window of this thread; the marker lock is not held.
                unsafe {
                    let _ = InvalidateRect(Some(hwnd), None, true);
                    if msg == WM_LBUTTONUP {
                        let _ = ReleaseCapture();
                    }
                }
            }
            return LRESULT(0);
        }
        WM_CAPTURECHANGED => {
            marker().grab = None;
        }
        WM_PAINT => {
            let mut ps = PAINTSTRUCT::default();
            let r = {
                let m = marker();
                RECT {
                    left: m.x,
                    top: m.y,
                    right: m.x + MARK,
                    bottom: m.y + MARK,
                }
            };
            // SAFETY: painting a window of this thread; the brush is deleted after use.
            unsafe {
                let dc = BeginPaint(hwnd, &mut ps);
                let black = CreateSolidBrush(COLORREF(0));
                FillRect(dc, &r, black);
                let _ = DeleteObject(black.into());
                let _ = EndPaint(hwnd, &ps);
            }
            return LRESULT(0);
        }
        WM_DESTROY => {
            // SAFETY: ends this thread's message loop.
            unsafe { PostQuitMessage(0) };
            return LRESULT(0);
        }
        _ => {}
    }
    // SAFETY: default handling.
    unsafe { DefWindowProcW(hwnd, msg, w, l) }
}

/// A topmost magenta window with the marker and a button, on its own thread: a 640 by 420
/// window, or with `cover`, a popup over the display's whole work area.
fn board(cover: Option<Rect>) -> Board {
    static COUNT: AtomicU32 = AtomicU32::new(0);
    let n = COUNT.fetch_add(1, Ordering::SeqCst);
    {
        let mut m = marker();
        (m.x, m.y, m.grab) = (MARK_HOME.0, MARK_HOME.1, None);
    }
    let (send, recv) = mpsc::channel();
    std::thread::spawn(move || {
        // SAFETY: window creation and the message loop on this thread; the strings outlive the
        // calls.
        unsafe {
            let module = GetModuleHandleW(None).unwrap();
            let class: Vec<u16> = format!("PersiJarvisGestureScratch{n}\0")
                .encode_utf16()
                .collect();
            let title: Vec<u16> = format!("{TITLE}\0").encode_utf16().collect();
            let label: Vec<u16> = format!("{BUTTON}\0").encode_utf16().collect();
            let wc = WNDCLASSW {
                lpfnWndProc: Some(board_proc),
                hInstance: module.into(),
                lpszClassName: PCWSTR(class.as_ptr()),
                hbrBackground: CreateSolidBrush(COLORREF(MAGENTA)),
                ..Default::default()
            };
            assert_ne!(RegisterClassW(&wc), 0, "register the scratch class");
            let (style, (x, y, cx, cy)) = match cover {
                Some(r) => (WS_POPUP, (r.left, r.top, r.width(), r.height())),
                None => (WS_OVERLAPPEDWINDOW, (120, 120, 640, 420)),
            };
            let window = CreateWindowExW(
                WS_EX_TOPMOST,
                PCWSTR(class.as_ptr()),
                PCWSTR(title.as_ptr()),
                style | WS_VISIBLE,
                x,
                y,
                cx,
                cy,
                None,
                None,
                Some(module.into()),
                None,
            )
            .unwrap();
            let (bx, by, bw, bh) = BUTTON_AT;
            let button = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("BUTTON"),
                PCWSTR(label.as_ptr()),
                WS_CHILD | WS_VISIBLE | WINDOW_STYLE(0),
                bx,
                by,
                bw,
                bh,
                Some(window),
                None,
                Some(module.into()),
                None,
            )
            .unwrap();
            let _ = SetForegroundWindow(window);
            send.send(Board {
                window,
                button,
                closed: std::cell::Cell::new(false),
            })
            .unwrap();
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    });
    let b: Board = recv.recv_timeout(Duration::from_secs(10)).unwrap();
    // SAFETY: a plain read.
    wait_until(
        "the scratch window in front",
        Duration::from_secs(3),
        || unsafe { GetForegroundWindow() == b.window },
    );
    b
}

impl Board {
    fn screen_point(&self, x: i32, y: i32) -> (i32, i32) {
        let mut origin = POINT { x, y };
        // SAFETY: a plain geometry read.
        let _ = unsafe { ClientToScreen(self.window, &mut origin) };
        (origin.x, origin.y)
    }

    /// The marker's centre, in physical screen pixels.
    fn marker_center(&self) -> (i32, i32) {
        let (x, y) = {
            let m = marker();
            (m.x, m.y)
        };
        self.screen_point(x + MARK / 2, y + MARK / 2)
    }

    /// The window saw the button go down on the marker and not yet come up.
    fn grabbed(&self) -> bool {
        marker().grab.is_some()
    }

    /// The scratch window's thread shows no menu: no lone Alt release opened one.
    fn in_menu_mode(&self) -> bool {
        // SAFETY: plain reads of the scratch window's thread.
        unsafe {
            let thread = GetWindowThreadProcessId(self.window, None);
            let mut info = GUITHREADINFO {
                cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
                ..Default::default()
            };
            GetGUIThreadInfo(thread, &mut info).expect("read the scratch thread");
            let menu = GUI_INMENUMODE.0 | GUI_SYSTEMMENUMODE.0 | GUI_POPUPMENUMODE.0;
            info.flags.0 & menu != 0
        }
    }

    fn button_center(&self) -> (i32, i32) {
        let (bx, by, bw, bh) = BUTTON_AT;
        self.screen_point(bx + bw / 2, by + bh / 2)
    }

    /// Every step the session posts must land in this window.
    fn assert_owns(&self, p: (i32, i32)) {
        // SAFETY: plain reads.
        let (at, front) = unsafe {
            (
                WindowFromPoint(POINT { x: p.0, y: p.1 }),
                GetForegroundWindow(),
            )
        };
        assert!(
            at == self.window || at == self.button,
            "{p:?} is not in the scratch window"
        );
        assert_eq!(front, self.window, "the scratch window must be in front");
    }

    fn close(&self) {
        if self.closed.replace(true) {
            return;
        }
        // SAFETY: asks the scratch thread to close its window, which ends its loop.
        unsafe {
            let _ = PostMessageW(Some(self.window), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
    }
}

impl Drop for Board {
    fn drop(&mut self) {
        self.close();
    }
}

// ---------------------------------------------------------------------------------------------
// Helpers

fn wait_until(what: &str, within: Duration, check: impl Fn() -> bool) {
    let deadline = Instant::now() + within;
    while !check() {
        assert!(Instant::now() < deadline, "{what} never happened");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn display() -> Display {
    displays::current().expect("a display")
}

fn frame_point(d: &Display, p: (i32, i32)) -> (u32, u32) {
    d.frame_map()
        .to_frame(p.0, p.1)
        .expect("the point is on the display")
}

fn untagged(events: &[INPUT]) {
    // SAFETY: fully built INPUT records.
    let sent = unsafe { SendInput(events, std::mem::size_of::<INPUT>() as i32) };
    assert_eq!(sent as usize, events.len(), "SendInput was blocked");
}

fn mouse(flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32, extra: usize) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                dwFlags: flags,
                dwExtraInfo: extra,
                ..Default::default()
            },
        },
    }
}

/// The primary click at a physical point, posted by this test: Windows marks it injected. With
/// `extra`, it also carries that tag. SendInput's buttons are physical, so with the buttons
/// swapped (`swap`) the primary click is the right button.
fn click(p: (i32, i32), extra: usize, swap: bool) {
    let s = input::screen();
    let (x, y) = (
        input::normalized(p.0, s.left, s.width),
        input::normalized(p.1, s.top, s.height),
    );
    let (down, up) = if swap {
        (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)
    } else {
        (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)
    };
    untagged(&[
        mouse(
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
            x,
            y,
            extra,
        ),
        mouse(down, 0, 0, extra),
        mouse(up, 0, 0, extra),
    ]);
}

/// The secondary click at a physical point, posted by this test: the right button with the
/// buttons as they come, the left one while they are swapped (`swap`).
fn secondary_click(p: (i32, i32), swap: bool) {
    click(p, 0, !swap);
}

fn key(vk: u16, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: scan,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

fn untagged_key(vk: u16) {
    untagged(&[
        key(vk, 0, KEYBD_EVENT_FLAGS(0)),
        key(vk, 0, KEYEVENTF_KEYUP),
    ]);
}

/// Text as characters, whatever the keyboard layout.
fn untagged_text(text: &str) {
    for unit in text.encode_utf16() {
        untagged(&[
            key(0, unit, KEYEVENTF_UNICODE),
            key(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP),
        ]);
    }
}

/// Nothing the session pressed still reads down.
fn assert_nothing_down() {
    for (vk, name) in [
        (keys::VK_SHIFT, "Shift"),
        (keys::VK_CONTROL, "Ctrl"),
        (keys::VK_MENU, "Alt"),
        (0x01, "left button"),
        (0x02, "right button"),
        (0x04, "middle button"),
    ] {
        // SAFETY: a plain state read.
        let down = (unsafe { GetAsyncKeyState(i32::from(vk)) } as u16 & 0x8000) != 0;
        assert!(!down, "{name} still reads down");
    }
}

fn foreground() -> HWND {
    // SAFETY: no arguments.
    unsafe { GetForegroundWindow() }
}

/// The one panel on screen now: its handle and its client area in screen pixels.
fn panel() -> (HWND, Rect) {
    // SAFETY: plain window queries.
    unsafe {
        let hwnd = FindWindowW(w!("PersiJarvisPanel"), PCWSTR::null()).expect("a panel");
        assert!(IsWindowVisible(hwnd).as_bool(), "the panel is hidden");
        let mut client = RECT::default();
        GetClientRect(hwnd, &mut client).unwrap();
        let mut origin = POINT::default();
        let _ = ClientToScreen(hwnd, &mut origin);
        (
            hwnd,
            Rect::new(origin.x, origin.y, client.right, client.bottom),
        )
    }
}

/// Approve's centre on the open confirmation, in physical screen pixels, checked to be on the
/// panel: a click there reaches the button, never another window.
fn approve_center(scale: f64) -> (i32, i32) {
    let (hwnd, client) = panel();
    let [(l, t, r, b), _] = panels::confirm_buttons(client.width(), client.height(), scale);
    let p = (client.left + (l + r) / 2, client.top + (t + b) / 2);
    // SAFETY: plain window queries.
    let at = unsafe { GetAncestor(WindowFromPoint(POINT { x: p.0, y: p.1 }), GA_ROOT) };
    assert_eq!(at, hwnd, "Approve at {p:?} is not on the panel");
    p
}

/// Clicks Approve as a program and proves the panel took the press and refused it.
/// Waits until the panel's arm delay, counted from `since`, is over with a margin: a press
/// before it is refused for being early, which would prove nothing about the press itself.
fn past_the_arm(since: Instant) {
    let armed = since + Duration::from_millis(panels::ARM_MS as u64 + 150);
    wait_until("the arm delay over", Duration::from_secs(2), || {
        Instant::now() >= armed
    });
}

fn refused_click(approve: (i32, i32), extra: usize, swap: bool, what: &str) {
    let before = panels::refused_presses();
    click(approve, extra, swap);
    wait_until(
        &format!("the panel refusing the {what} click on Approve"),
        Duration::from_secs(1),
        || panels::refused_presses() > before,
    );
}

fn unbase64(s: &str) -> Vec<u8> {
    let value = |c: u8| -> u32 {
        match c {
            b'A'..=b'Z' => u32::from(c - b'A'),
            b'a'..=b'z' => u32::from(c - b'a') + 26,
            b'0'..=b'9' => u32::from(c - b'0') + 52,
            b'+' => 62,
            b'/' => 63,
            _ => panic!("not base64: {c}"),
        }
    };
    let (mut out, mut acc, mut bits) = (Vec::new(), 0u32, 0u32);
    for &c in s.as_bytes().iter().take_while(|&&c| c != b'=') {
        acc = (acc << 6) | value(c);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    out
}

struct Decoded {
    width: u32,
    height: u32,
    bgra: Vec<u8>,
}

impl Decoded {
    fn near(&self, x: u32, y: u32, rgb: u32, tolerance: i32) -> bool {
        let i = ((y * self.width + x) * 4) as usize;
        let (b, g, r) = (self.bgra[i], self.bgra[i + 1], self.bgra[i + 2]);
        let want = [(rgb >> 16) & 0xff, (rgb >> 8) & 0xff, rgb & 0xff];
        [r, g, b]
            .iter()
            .zip(want)
            .all(|(&have, want)| (i32::from(have) - want as i32).abs() <= tolerance)
    }
}

fn decode(jpeg: &[u8]) -> Decoded {
    assert_eq!(&jpeg[..2], &[0xff, 0xd8], "a JPEG starts with SOI");
    capture::com_init();
    // SAFETY: WIC calls on objects created here; buffers outlive the calls.
    unsafe {
        let factory: IWICImagingFactory =
            CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)
                .expect("WIC factory");
        let stream = factory.CreateStream().expect("stream");
        stream.InitializeFromMemory(jpeg).expect("stream memory");
        let decoder = factory
            .CreateDecoderFromStream(&stream, std::ptr::null(), WICDecodeMetadataCacheOnDemand)
            .expect("decoder");
        let frame = decoder.GetFrame(0).expect("frame");
        let (mut w, mut h) = (0, 0);
        frame.GetSize(&mut w, &mut h).expect("size");
        let converter = factory.CreateFormatConverter().expect("converter");
        converter
            .Initialize(
                &frame,
                &GUID_WICPixelFormat32bppBGRA,
                WICBitmapDitherTypeNone,
                None,
                0.0,
                WICBitmapPaletteTypeCustom,
            )
            .expect("convert");
        let mut bgra = vec![0u8; (w * h * 4) as usize];
        converter
            .CopyPixels(std::ptr::null(), w * 4, &mut bgra)
            .expect("pixels");
        Decoded {
            width: w,
            height: h,
            bgra,
        }
    }
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

// ---------------------------------------------------------------------------------------------
// The button mapping

/// Whether the primary and secondary buttons are swapped now.
fn swapped() -> bool {
    // SAFETY: a plain metric read.
    (unsafe { GetSystemMetrics(SM_SWAPBUTTON) }) != 0
}

/// Sets the button mapping for this test, and puts it back as it was when dropped, also when the
/// test fails.
struct Mapping(bool);

impl Mapping {
    fn set(swap: bool) -> Mapping {
        // SAFETY: changes the session's button setting; `drop` restores it.
        let before = unsafe { SwapMouseButton(swap) }.as_bool();
        Mapping(before)
    }
}

impl Drop for Mapping {
    fn drop(&mut self) {
        // SAFETY: restores the setting read when the test set it.
        let _ = unsafe { SwapMouseButton(self.0) };
    }
}

/// Lets every physical button up as a person would if the test ends with one still down. It is
/// declared after [`Mapping`], so it drops first. SendInput's buttons are physical, so the
/// mapping does not change which button each up lets go of.
struct ButtonsUp;

impl Drop for ButtonsUp {
    fn drop(&mut self) {
        for (vk, flags) in [
            (0x01, MOUSEEVENTF_LEFTUP),
            (0x02, MOUSEEVENTF_RIGHTUP),
            (0x04, MOUSEEVENTF_MIDDLEUP),
        ] {
            // SAFETY: a plain state read.
            if (unsafe { GetAsyncKeyState(vk) } as u16 & 0x8000) != 0 {
                // SAFETY: a fully built INPUT record.
                let _ = unsafe {
                    SendInput(
                        &[mouse(flags, 0, 0, 0)],
                        std::mem::size_of::<INPUT>() as i32,
                    )
                };
            }
        }
    }
}

/// Every button message the test's own low level mouse hook saw, with its flags.
static HOOK_SAW: Mutex<Vec<(u32, u32)>> = Mutex::new(Vec::new());

fn hook_saw() -> MutexGuard<'static, Vec<(u32, u32)>> {
    HOOK_SAW.lock().unwrap_or_else(|p| p.into_inner())
}

unsafe extern "system" fn watch_proc(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    let message = w.0 as u32;
    if code >= 0
        && matches!(
            message,
            WM_LBUTTONDOWN | WM_LBUTTONUP | WM_RBUTTONDOWN | WM_RBUTTONUP
        )
    {
        // SAFETY: Windows passes an MSLLHOOKSTRUCT to a low level mouse hook.
        if let Some(m) = unsafe { (l.0 as *const MSLLHOOKSTRUCT).as_ref() } {
            hook_saw().push((message, m.flags));
        }
    }
    // SAFETY: passes the event on unchanged.
    unsafe { CallNextHookEx(None, code, w, l) }
}

/// A low level mouse hook of the test's own that only watches, on its own thread with a message
/// loop; removed when dropped. It names the button Windows gives the hooks for a press.
struct Watch {
    thread: u32,
    join: Option<std::thread::JoinHandle<()>>,
}

impl Watch {
    fn install() -> Watch {
        let (send, recv) = mpsc::channel();
        let join = std::thread::spawn(move || {
            // SAFETY: one hook and its message loop on this thread; removed before it ends.
            unsafe {
                let mut msg = MSG::default();
                let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE);
                let module = GetModuleHandleW(None).ok();
                let hook =
                    SetWindowsHookExW(WH_MOUSE_LL, Some(watch_proc), module.map(Into::into), 0);
                send.send((GetCurrentThreadId(), hook.is_ok())).unwrap();
                while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                    DispatchMessageW(&msg);
                }
                if let Ok(hook) = hook {
                    let _ = UnhookWindowsHookEx(hook);
                }
            }
        });
        let (thread, installed) = recv.recv().unwrap();
        assert!(installed, "the watching mouse hook must install");
        Watch {
            thread,
            join: Some(join),
        }
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        // SAFETY: ends the hook thread's loop; it removes its hook before it returns.
        unsafe {
            let _ = PostThreadMessageW(self.thread, WM_QUIT, WPARAM(0), LPARAM(0));
        }
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

fn button_message(message: u32) -> &'static str {
    match message {
        WM_LBUTTONDOWN => "WM_LBUTTONDOWN",
        WM_RBUTTONDOWN => "WM_RBUTTONDOWN",
        WM_LBUTTONUP => "WM_LBUTTONUP",
        WM_RBUTTONUP => "WM_RBUTTONUP",
        _ => "another message",
    }
}

// ---------------------------------------------------------------------------------------------
// Tests

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn a_drag_moves_the_marker_and_ends_with_nothing_down_and_hit_test_names_the_button() {
    require_desktop();
    let b = board(None);
    let mut h = Helper::new();
    let caps = h.hello_and_start("working");
    for cap in [
        "drag",
        "draw",
        "hitTest",
        "handoff",
        "showInput",
        "textWindow",
    ] {
        assert!(
            caps.iter().any(|c| c == cap),
            "hello must list {cap}: {caps:?}"
        );
    }
    // Not served end to end yet: the region and element waits.
    assert!(
        !caps.iter().any(|c| c == "waitTarget"),
        "hello must not list waitTarget: {caps:?}"
    );
    // A cancel keeps marks that stay (the runtime's cancel clears only fading ink).
    assert!(
        caps.iter().any(|c| c == "inkStay"),
        "hello must list inkStay: {caps:?}"
    );

    let d = display();
    let seen = h.observe();
    let obs = seen["obs"].clone();
    let start = b.marker_center();
    let end = (start.0 + 240, start.1 + 30);
    b.assert_owns(start);
    b.assert_owns(end);
    let (x1, y1) = frame_point(&d, start);
    let (x2, y2) = frame_point(&d, end);
    let asked = Instant::now();
    // `ms` is a required key, as the desktop sends it (protocol.ts): null paces at 1200 px/s. A
    // drag without it is `bad_request`.
    let reply = h.act(
        &obs,
        json!({
            "verb": "drag", "x1": x1, "y1": y1, "x2": x2, "y2": y2, "via": [],
            "button": "left", "holdMs": 0, "ms": null, "mods": []
        }),
    );
    println!("timing: drag {:.1} ms", ms(asked.elapsed()));
    assert_eq!(reply["outcome"], "done", "{reply}");
    assert!(
        reply["postT"].is_number() && reply["ackT"].is_number(),
        "{reply}"
    );
    // The window saw the press on the marker, the moves and the release at the drop. Its thread
    // reads the release from its own queue after the helper posted it, so this waits for it.
    wait_until(
        "the window saw the button come up",
        Duration::from_secs(1),
        || !b.grabbed(),
    );
    let got = b.marker_center();
    println!("drag: marker at {got:?}, drop at {end:?}");
    let slack = (2.0 / d.frame_map().sx).ceil() as i32 + 2;
    assert!(
        (got.0 - end.0).abs() <= slack && (got.1 - end.1).abs() <= slack,
        "the marker is at {got:?}, the drop was {end:?} (slack {slack} px)"
    );
    assert!(h.runtime.held().is_empty(), "{:?}", h.runtime.held());
    assert_nothing_down();

    // hitTest: the scratch button by role and name, in the observed window; posts nothing.
    let seen = h.observe();
    let obs = seen["obs"].clone();
    let at = b.button_center();
    b.assert_owns(at);
    let (bx, by) = frame_point(&d, at);
    let hit = h.call(json!({"op": "hitTest", "obs": obs, "x": bx, "y": by}));
    assert_eq!(hit["role"], "AXButton", "{hit}");
    assert_eq!(hit["name"], BUTTON, "{hit}");
    assert_eq!(hit["inWindow"], true, "{hit}");
    if let Some(id) = seen["app"]["bundleId"].as_str() {
        assert_eq!(hit["bundleId"], id, "{hit}");
    }
    // The marker is no control: the window itself, still in it.
    let (mx, my) = frame_point(&d, b.marker_center());
    let hit = h.call(json!({"op": "hitTest", "obs": obs, "x": mx, "y": my}));
    assert_eq!(hit["inWindow"], true, "{hit}");
    assert_ne!(hit["role"], "AXButton", "{hit}");

    // An Alt drag: the marker moves, Alt comes up last, and no menu opens on the lone release.
    let seen = h.observe();
    let obs = seen["obs"].clone();
    let from = b.marker_center();
    let to = (from.0 - 160, from.1 + 20);
    b.assert_owns(from);
    b.assert_owns(to);
    let (x1, y1) = frame_point(&d, from);
    let (x2, y2) = frame_point(&d, to);
    let reply = h.act(
        &obs,
        json!({
            "verb": "drag", "x1": x1, "y1": y1, "x2": x2, "y2": y2, "via": [],
            "button": "left", "holdMs": 0, "ms": null, "mods": ["alt"]
        }),
    );
    assert_eq!(reply["outcome"], "done", "{reply}");
    wait_until(
        "the window saw the button come up after the Alt drag",
        Duration::from_secs(1),
        || !b.grabbed(),
    );
    let got = b.marker_center();
    println!("drag: Alt drag marker at {got:?}, drop at {to:?}");
    assert!(
        (got.0 - to.0).abs() <= slack && (got.1 - to.1).abs() <= slack,
        "the marker is at {got:?}, the Alt drop was {to:?}"
    );
    // A menu opened by Alt's release would show within a few messages; none may.
    let watched = Instant::now();
    while watched.elapsed() < Duration::from_millis(400) {
        assert!(!b.in_menu_mode(), "the Alt drag opened the window's menu");
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        foreground(),
        b.window,
        "the scratch window keeps the keyboard"
    );
    assert!(h.runtime.held().is_empty(), "{:?}", h.runtime.held());
    assert_nothing_down();
    h.finish();
    b.close();
}

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn a_cancel_mid_drag_releases_the_button_where_the_pointer_is() {
    require_desktop();
    let b = board(None);
    let mut h = Helper::new();
    h.hello_and_start("working");
    let d = display();
    let seen = h.observe();
    let obs = seen["obs"].clone();
    let start = b.marker_center();
    let end = (start.0 + 300, start.1);
    b.assert_owns(start);
    b.assert_owns(end);
    let (x1, y1) = frame_point(&d, start);
    let (x2, y2) = frame_point(&d, end);
    // A slow drag: three seconds of travel.
    let act = h.send(json!({
        "op": "act", "obs": obs, "dryRun": false,
        "command": {
            "verb": "drag", "x1": x1, "y1": y1, "x2": x2, "y2": y2, "via": [],
            "button": "left", "holdMs": 0, "ms": 3000, "mods": []
        }
    }));
    wait_until(
        "the button down on the marker",
        Duration::from_secs(3),
        || b.grabbed(),
    );
    wait_until("the marker on its way", Duration::from_secs(2), || {
        b.marker_center().0 > start.0 + 20
    });
    assert!(
        !h.runtime.held().is_empty(),
        "the ledger must hold the button mid-drag"
    );
    let asked = Instant::now();
    let cancel = h.send(json!({"op": "cancel", "generation": 1}));
    let acted = h.reply(act, Duration::from_secs(2));
    let cancelled = h.reply(cancel, Duration::from_secs(2));
    println!("timing: cancel mid-drag {:.1} ms", ms(asked.elapsed()));
    assert_eq!(
        (acted["outcome"].as_str(), acted["reason"].as_str()),
        (Some("unknown_effect"), Some("released_mid_drag")),
        "{acted}"
    );
    assert_eq!(
        (
            cancelled["stopped"].as_bool(),
            cancelled["released"].as_bool()
        ),
        (Some(true), Some(true)),
        "{cancelled}"
    );
    wait_until(
        "the window saw the button come up",
        Duration::from_secs(1),
        || !b.grabbed(),
    );
    assert!(h.runtime.held().is_empty(), "{:?}", h.runtime.held());
    assert_nothing_down();
    // Released where the pointer was: short of the drop.
    let got = b.marker_center();
    assert!(got.0 < end.0 - 20, "the drag went on to {got:?}");
    h.finish();
    b.close();
}

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn the_confirmation_refuses_injected_and_tagged_clicks_and_never_times_out_to_yes() {
    require_desktop();
    let b = board(None);
    let mut h = Helper::new();
    // Not "working": the test's own clicks must not pause the session.
    h.hello_and_start("thinking");
    h.wait_for_pill();
    let d = display();
    let at = b.button_center();
    let (bx, by) = frame_point(&d, at);
    let step = json!({"verb": "click", "x": bx, "y": by, "button": "left", "count": 1});
    let confirm = |obs: &Value, seconds: u64| {
        json!({
            "op": "confirm", "obs": obs, "text": "Press the target", "seconds": seconds,
            "x": bx, "y": by, "action": step
        })
    };

    // Served by default: an approval binds its act (runtime.rs `admit_person`).
    assert!(panels::confirm_served());

    // A click posted by a program, untagged or with the helper's own tag, reaches Approve and is
    // refused there, and the timeout answers `timeout`, never yes. Six seconds leave both clicks
    // well inside the confirmation on a slow runner.
    let seen = h.observe();
    let asked = Instant::now();
    let id = h.send(confirm(&seen["obs"], 6));
    wait_until("the confirmation on screen", Duration::from_secs(2), || {
        panels::clickable().len() == 1
    });
    let shown = Instant::now();
    let (hwnd, _) = panel();
    assert!(
        panels::is_panel(hwnd.0 as isize),
        "the panel is the helper's"
    );
    let approve = approve_center(d.scale());
    // Past the arm delay, so only the injection can refuse the click.
    past_the_arm(shown);
    refused_click(approve, 0, false, "injected");
    let refused = Instant::now();
    assert!(
        h.find(Duration::from_millis(200), |v| v["id"] == id)
            .is_none(),
        "an injected click answered the confirmation"
    );
    // Past the new arm delay a refused press sets, so only the tag can refuse this one.
    past_the_arm(refused);
    refused_click(approve, hooks::tag(0xBEEF), false, "tagged");
    assert!(
        h.find(Duration::from_millis(200), |v| v["id"] == id)
            .is_none(),
        "a tagged click answered the confirmation"
    );
    assert!(
        asked.elapsed() < Duration::from_millis(5500),
        "the clicks came too late to prove anything: {:?}",
        asked.elapsed()
    );
    let answered = h.reply(id, Duration::from_secs(7));
    let took = asked.elapsed();
    println!("timing: confirmation timeout {:.1} ms", ms(took));
    assert_eq!(answered["answer"], "timeout", "{answered}");
    assert!(
        took >= Duration::from_millis(5900),
        "timed out early: {took:?}"
    );
    wait_until("the confirmation closed", Duration::from_secs(1), || {
        panels::clickable().is_empty()
    });

    // Esc cancels.
    let seen = h.observe();
    let id = h.send(confirm(&seen["obs"], 30));
    wait_until("the confirmation on screen", Duration::from_secs(2), || {
        panels::clickable().len() == 1
    });
    untagged_key(keys::VK_ESCAPE);
    let answered = h.reply(id, Duration::from_secs(1));
    assert_eq!(answered["answer"], "cancel", "{answered}");
    wait_until("the confirmation closed", Duration::from_secs(1), || {
        panels::clickable().is_empty()
    });

    // A `cancel` request cancels, before its own reply.
    let seen = h.observe();
    let id = h.send(confirm(&seen["obs"], 30));
    wait_until("the confirmation on screen", Duration::from_secs(2), || {
        panels::clickable().len() == 1
    });
    let cancel = h.send(json!({"op": "cancel", "generation": 1}));
    let answered = h.reply(id, Duration::from_secs(1));
    assert_eq!(answered["answer"], "cancel", "{answered}");
    let cancelled = h.reply(cancel, Duration::from_secs(1));
    assert_eq!(cancelled["released"], true, "{cancelled}");
    wait_until("the confirmation closed", Duration::from_secs(1), || {
        panels::clickable().is_empty()
    });

    // An approval runs its act. This runner can post no physical click, so the test calls what
    // Approve calls (`Events::approve`); the rest is the session's own path. The person's way to
    // the panel and back does not refuse the approved step, any other step is `not_approved`,
    // and a press since the approval refuses it.
    let to_panel_and_back = || {
        untagged(&[mouse(MOUSEEVENTF_MOVE, 80, 0, 0)]);
        untagged(&[mouse(MOUSEEVENTF_MOVE, -80, 0, 0)]);
    };
    let seen = h.observe();
    let obs = seen["obs"].as_str().expect("obs").to_string();
    h.runtime.events().approve(&obs, &step);
    to_panel_and_back();
    let other = h.act(&seen["obs"], json!({"verb": "move", "x": bx, "y": by}));
    assert_eq!(
        (other["outcome"].as_str(), other["reason"].as_str()),
        (Some("refused"), Some("not_approved")),
        "{other}"
    );
    h.runtime.events().approve(&obs, &step);
    to_panel_and_back();
    let approved = h.act(&seen["obs"], step.clone());
    assert_eq!(approved["outcome"], "done", "{approved}");
    // A module's verb runs on its approval too: gestures.rs reads the approval through the
    // session, so the way to the panel and back does not refuse the approved drag.
    let seen = h.observe();
    let obs = seen["obs"].as_str().expect("obs").to_string();
    let start = b.marker_center();
    let end = (start.0 + 240, start.1 + 30);
    b.assert_owns(start);
    b.assert_owns(end);
    let (x1, y1) = frame_point(&d, start);
    let (x2, y2) = frame_point(&d, end);
    let drag = json!({
        "verb": "drag", "x1": x1, "y1": y1, "x2": x2, "y2": y2, "via": [],
        "button": "left", "holdMs": 0, "ms": null, "mods": []
    });
    h.runtime.events().approve(&obs, &drag);
    to_panel_and_back();
    let dragged = h.act(&seen["obs"], drag);
    assert_eq!(dragged["outcome"], "done", "{dragged}");
    wait_until(
        "the window saw the button come up after the approved drag",
        Duration::from_secs(1),
        || !b.grabbed(),
    );
    println!(
        "drag: approved drag marker at {:?}, drop at {end:?}",
        b.marker_center()
    );
    assert!(h.runtime.held().is_empty(), "{:?}", h.runtime.held());
    let seen = h.observe();
    let obs = seen["obs"].as_str().expect("obs").to_string();
    h.runtime.events().approve(&obs, &step);
    untagged_key(keys::VK_SHIFT);
    let pressed = h.act(&seen["obs"], step.clone());
    assert_eq!(
        (pressed["outcome"].as_str(), pressed["reason"].as_str()),
        (Some("refused"), Some("person_input")),
        "{pressed}"
    );
    assert!(h.runtime.held().is_empty(), "{:?}", h.runtime.held());
    assert_nothing_down();
    h.finish();
    b.close();
}

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn an_injected_primary_click_on_approve_is_refused_whichever_button_is_primary() {
    require_desktop();
    let before = swapped();
    let b = board(None);
    let mut h = Helper::new();
    // Not "working": the test's own clicks must not pause the session.
    h.hello_and_start("thinking");
    h.wait_for_pill();
    let d = display();
    let (bx, by) = frame_point(&d, b.button_center());
    let step = json!({"verb": "click", "x": bx, "y": by, "button": "left", "count": 1});
    let watch = Watch::install();

    // The panel's message is logical: the primary click reaches Approve as WM_LBUTTONDOWN under
    // either mapping, and the panel matches it against its hook's records of the left button,
    // or of either button while they are swapped. An injected or tagged primary click is
    // refused there under both, and never answers the confirmation.
    for swap in [false, true] {
        let _mapping = Mapping::set(swap);
        let _up = ButtonsUp;
        assert_eq!(swapped(), swap, "SwapMouseButton did not set the mapping");
        let seen = h.observe();
        let id = h.send(json!({
            "op": "confirm", "obs": seen["obs"], "text": "Press the target", "seconds": 30,
            "x": bx, "y": by, "action": step
        }));
        wait_until("the confirmation on screen", Duration::from_secs(2), || {
            panels::clickable().len() == 1
        });
        let shown = Instant::now();
        let approve = approve_center(d.scale());
        // Past the arm delay, so only the injection can refuse the click.
        past_the_arm(shown);
        hook_saw().clear();
        refused_click(approve, 0, swap, "injected primary");
        // The press reached the low level hooks marked injected; the panel refused it as the
        // primary press it is (the refusal counts only a press on Approve).
        let downs: Vec<(u32, u32)> = hook_saw()
            .iter()
            .copied()
            .filter(|&(m, _)| m == WM_LBUTTONDOWN || m == WM_RBUTTONDOWN)
            .collect();
        let named: Vec<&str> = downs.iter().map(|&(m, _)| button_message(m)).collect();
        println!(
            "hook: buttons {}, an injected primary press reached WH_MOUSE_LL as {named:?}",
            if swap { "swapped" } else { "as they come" }
        );
        assert!(
            !downs.is_empty()
                && downs
                    .iter()
                    .all(|&(_, flags)| flags & panels::LLMHF_INJECTED != 0),
            "the injected press never reached the hooks marked injected: {downs:?}"
        );
        if !swap {
            assert!(downs.iter().all(|&(m, _)| m == WM_LBUTTONDOWN), "{named:?}");
        }
        assert!(
            h.find(Duration::from_millis(200), |v| v["id"] == id)
                .is_none(),
            "an injected primary click answered the confirmation"
        );
        // Past the new arm delay a refused press sets, so only the tag can refuse this one.
        past_the_arm(Instant::now());
        refused_click(approve, hooks::tag(0xBEEF), swap, "tagged primary");
        assert!(
            h.find(Duration::from_millis(200), |v| v["id"] == id)
                .is_none(),
            "a tagged primary click answered the confirmation"
        );
        // An inter-thread `SendMessageW` of `WM_LBUTTONDOWN`/`WM_LBUTTONUP` onto Approve is
        // refused (`InSendMessageEx(None) != ISMEX_NOSEND`) and never answers.
        past_the_arm(Instant::now());
        let (panel_hwnd, panel_client) = panel();
        let client_x = (approve.0 - panel_client.left) as u16 as isize;
        let client_y = (approve.1 - panel_client.top) as u16 as isize;
        let sent_lparam = LPARAM((client_y << 16) | (client_x & 0xFFFF));
        let refused_before_send = panels::refused_presses();
        // SAFETY: sending messages to this process's own panel window on the panel thread.
        unsafe {
            SendMessageW(
                panel_hwnd,
                WM_LBUTTONDOWN,
                Some(WPARAM(0)),
                Some(sent_lparam),
            );
            SendMessageW(panel_hwnd, WM_LBUTTONUP, Some(WPARAM(0)), Some(sent_lparam));
        }
        assert!(
            panels::refused_presses() > refused_before_send,
            "a SendMessageW click on Approve was not refused"
        );
        assert!(
            h.find(Duration::from_millis(200), |v| v["id"] == id)
                .is_none(),
            "a SendMessageW click answered the confirmation"
        );
        // A secondary click on Approve reaches the panel as the secondary press it is: it
        // marks its records used and never answers. No press was in progress, so it drops
        // none and counts no refusal.
        past_the_arm(Instant::now());
        let refused = panels::refused_presses();
        secondary_click(approve, swap);
        assert!(
            h.find(Duration::from_millis(300), |v| v["id"] == id)
                .is_none(),
            "a secondary click answered the confirmation"
        );
        assert_eq!(
            panels::refused_presses(),
            refused,
            "a secondary click was read as a primary press"
        );
        assert_eq!(
            panels::clickable().len(),
            1,
            "a secondary click closed the confirmation"
        );
        // Esc answers it: cancel, never yes.
        untagged_key(keys::VK_ESCAPE);
        let answered = h.reply(id, Duration::from_secs(1));
        assert_eq!(answered["answer"], "cancel", "{answered}");
        wait_until("the confirmation closed", Duration::from_secs(1), || {
            panels::clickable().is_empty()
        });
    }
    assert_eq!(swapped(), before, "the mapping was not put back");
    drop(watch);
    assert!(h.runtime.held().is_empty(), "{:?}", h.runtime.held());
    h.finish();
    b.close();
}

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn the_panels_and_the_text_window_stay_out_of_a_capture_taken_while_they_show() {
    require_desktop();
    let d = display();
    let b = board(Some(d.work));
    let mut h = Helper::new();
    // The desktop's order: the text window's settings come between hello and start.
    h.hello();
    let shown = h.call(json!({
        "op": "textWindow", "visible": true, "font": "system", "size": 22, "reset": 0
    }));
    assert_eq!(shown["visible"], true, "{shown}");
    assert!(
        text_window::clickable().is_empty(),
        "the text window showed before the session"
    );
    h.start("thinking");
    h.wait_for_pill();
    wait_until(
        "the text window on screen with the session",
        Duration::from_secs(2),
        || !text_window::clickable().is_empty(),
    );

    let seen = h.observe();
    let center = (
        d.work.left + d.work.width() / 2,
        d.work.top + d.work.height() / 2,
    );
    b.assert_owns(center);
    let (cx, cy) = frame_point(&d, center);
    let confirm = h.send(json!({
        "op": "confirm", "obs": seen["obs"], "text": "Press here", "seconds": 30,
        "x": cx, "y": cy,
        "action": {"verb": "click", "x": cx, "y": cy, "button": "left", "count": 1}
    }));
    let handoff = h.send(json!({
        "op": "handoff", "text": "Persi Jarvis hands this over.", "destination": "Persi"
    }));
    wait_until("both panels on screen", Duration::from_secs(2), || {
        panels::clickable().len() == 2
    });
    let mut rects = panels::clickable();
    rects.extend(text_window::clickable());
    assert_eq!(rects.len(), 3, "{rects:?}");

    // The frame shows the magenta window wherever a panel or the text window is.
    let seen = h.observe();
    let image = decode(&unbase64(seen["frame"]["jpeg"].as_str().unwrap()));
    assert_eq!(
        (image.width, image.height),
        d.frame_size(),
        "the frame's size"
    );
    for r in &rects {
        assert!(
            d.bounds.contains(r.left, r.top) && d.bounds.contains(r.right - 1, r.bottom - 1),
            "{r:?} is not on the observed display"
        );
        let samples = [
            (0.5, 0.5),
            (0.25, 0.3),
            (0.75, 0.3),
            (0.25, 0.7),
            (0.75, 0.7),
        ];
        let magenta = samples
            .iter()
            .filter(|&&(fx, fy)| {
                let p = (
                    r.left + (f64::from(r.width()) * fx) as i32,
                    r.top + (f64::from(r.height()) * fy) as i32,
                );
                let (x, y) = frame_point(&d, p);
                image.near(x, y, MAGENTA, 48)
            })
            .count();
        // The pointer may hide one sample; a captured panel would hide them all.
        assert!(
            magenta >= samples.len() - 1,
            "the capture shows a helper window at {r:?} ({magenta} of {} samples magenta)",
            samples.len()
        );
    }

    // hitTest looks through the helper's own panel to the window under it.
    let (_, client) = panel();
    let on_panel = (
        client.left + client.width() / 2,
        client.top + client.height() / 2,
    );
    let (px, py) = frame_point(&d, on_panel);
    let hit = h.call(json!({"op": "hitTest", "obs": seen["obs"], "x": px, "y": py}));
    assert_eq!(hit["inWindow"], true, "{hit}");
    assert_eq!(hit["role"], "AXWindow", "{hit}");

    // A cancel answers both panels and closes them; the text window is display only and stays.
    let cancel = h.send(json!({"op": "cancel", "generation": 1}));
    let answered = h.reply(confirm, Duration::from_secs(1));
    assert_eq!(answered["answer"], "cancel", "{answered}");
    let answered = h.reply(handoff, Duration::from_secs(1));
    assert_eq!(
        (answered["answer"].as_str(), answered["text"].as_str()),
        (Some("cancel"), Some("")),
        "{answered}"
    );
    let cancelled = h.reply(cancel, Duration::from_secs(1));
    assert_eq!(cancelled["released"], true, "{cancelled}");
    wait_until("the panels closed", Duration::from_secs(1), || {
        panels::clickable().is_empty()
    });
    assert!(
        !text_window::clickable().is_empty(),
        "a cancel hid the text window"
    );

    // Hidden again, so no later session shows it.
    let hidden = h.call(json!({
        "op": "textWindow", "visible": false, "font": "system", "size": 22, "reset": 0
    }));
    assert_eq!(hidden["visible"], false, "{hidden}");
    wait_until("the text window hidden", Duration::from_secs(1), || {
        text_window::clickable().is_empty()
    });
    h.finish();
    b.close();
}

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn the_typing_field_takes_the_keyboard_and_gives_it_back() {
    require_desktop();
    let b = board(None);
    let mut h = Helper::new();
    h.hello_and_start("thinking");
    h.wait_for_pill();
    assert_eq!(
        foreground(),
        b.window,
        "the scratch window must start in front"
    );

    // Typed and sent with Return: one `typed` event, and the keyboard back where it was.
    let shown = h.call(json!({"op": "showInput", "hold": false}));
    assert_eq!(shown["shown"], true, "{shown}");
    wait_until("the field has the keyboard", Duration::from_secs(2), || {
        panels::is_panel(foreground().0 as isize)
    });
    untagged_text("hi there");
    untagged_key(keys::VK_RETURN);
    let typed = h.event("typed", Duration::from_secs(2));
    assert_eq!(typed["text"], "hi there", "{typed}");
    wait_until(
        "the scratch window has the keyboard back",
        Duration::from_secs(2),
        || foreground() == b.window,
    );

    // Closed with Esc: nothing typed, and the keyboard back.
    let shown = h.call(json!({"op": "showInput", "hold": false}));
    assert_eq!(shown["shown"], true, "{shown}");
    wait_until("the field has the keyboard", Duration::from_secs(2), || {
        panels::is_panel(foreground().0 as isize)
    });
    untagged_text("not sent");
    untagged_key(keys::VK_ESCAPE);
    wait_until(
        "the scratch window has the keyboard back",
        Duration::from_secs(2),
        || foreground() == b.window,
    );
    assert!(
        h.find(Duration::from_millis(300), |v| v["event"] == "typed")
            .is_none(),
        "Esc sent the field"
    );
    wait_until("the field closed", Duration::from_secs(1), || {
        panels::clickable().is_empty()
    });
    h.finish();
    b.close();
}
