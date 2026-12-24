//! T-08 on a real Windows desktop: the whole helper session behind the pipe protocol. The test
//! drives `runtime::Runtime` in this process, the same session `main.rs` runs behind the pipe,
//! with protocol lines in and protocol records out: hello, start, observe, act, waitChange, ink,
//! fly, facts, takeover and idle (every verb refused `paused` meanwhile, the element verbs too),
//! cancel in three phases, and the stop through the pill's Stop button and through the end of
//! the pipe, each with `released` from the ledger. The end of stdin in a started session of the
//! built helper is proven by apps/desktop/src/liveAgent/windowsPipe.test.ts.
//!
//! It needs an interactive desktop, so it is ignored by a plain `cargo test`. The CI step runs it
//! with `PERSI_JARVIS_DESKTOP_E2E=1` and `--ignored`, and it fails, never passes, when the flag,
//! the interactive session or the input desktop is missing (increment 1954, D-14). Every event it
//! posts lands inside its own topmost window or on the helper's own pill.
//!
//! The scratch windows belong to this process, which the helper treats as Persi's own; the test
//! sets `own_windows_ordinary` so they count as an ordinary app's. desktop_safety.rs proves the
//! rule itself with the flag off.
#![cfg(windows)]

use persi_live_control::displays::{self, Display};
use persi_live_control::overlay::{self, Kind, pill};
use persi_live_control::protocol::{Platform, encode};
use persi_live_control::runtime::{Options, Runtime, Sink};
use persi_live_control::{capture, input, keys};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{ClientToScreen, CreateSolidBrush};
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
    KEYEVENTF_KEYUP, MOUSE_EVENT_FLAGS, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_VIRTUALDESK, MOUSEINPUT, SendInput,
    VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, ES_AUTOVSCROLL, ES_MULTILINE, GUITHREADINFO,
    GetClientRect, GetForegroundWindow, GetGUIThreadInfo, GetMessageW, MSG, PostMessageW,
    PostQuitMessage, RegisterClassW, SendMessageW, SetForegroundWindow, TranslateMessage,
    WINDOW_EX_STYLE, WINDOW_STYLE, WM_CLOSE, WM_DESTROY, WM_GETTEXT, WM_GETTEXTLENGTH, WM_SETTEXT,
    WNDCLASSW, WS_CHILD, WS_EX_TOPMOST, WS_OVERLAPPEDWINDOW, WS_VISIBLE, WindowFromPoint,
};
use windows::core::PCWSTR;

const FLAG: &str = "PERSI_JARVIS_DESKTOP_E2E";
/// The scratch window's background: magenta, `RGB(255, 0, 255)`.
const MAGENTA: u32 = 0x00FF_00FF;
const TITLE: &str = "Persi Jarvis session test";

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
    exits: Arc<Mutex<Vec<Instant>>>,
    next: i64,
}

impl Helper {
    fn new() -> Helper {
        let (tx, records) = mpsc::channel();
        let exits = Arc::new(Mutex::new(Vec::new()));
        let seen = exits.clone();
        let runtime = Runtime::new(
            Arc::new(Wire(Mutex::new(tx))),
            Box::new(move || seen.lock().unwrap().push(Instant::now())),
            Options {
                parent_pid: None,
                own_windows_ordinary: true,
            },
        );
        Helper {
            runtime,
            records,
            kept: VecDeque::new(),
            exits,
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

    fn hello_and_start(&mut self) -> Value {
        let hello = self.call(json!({"op": "hello", "version": 7, "mode": "act"}));
        assert_eq!(hello["platform"], "windows", "{hello}");
        let started = self.call(json!({
            "op": "start", "mode": "act", "speak": false, "recipients": ["Persi"],
            "share": {"kind": "screen"}
        }));
        assert_eq!(started["started"], true, "{started}");
        hello
    }

    fn observe(&mut self) -> Value {
        let v = self.call(json!({"op": "observe", "elements": true}));
        assert!(v["obs"].is_string(), "the frame was withheld: {v}");
        v
    }

    fn act(&mut self, obs: &Value, command: Value) -> Value {
        self.call(json!({"op": "act", "obs": obs, "command": command, "dryRun": false}))
    }
}

// ---------------------------------------------------------------------------------------------
// The scratch window

/// Closed when dropped, so a failing test never leaves a topmost window over the next one.
struct Scratch {
    window: HWND,
    edit: HWND,
    thread: u32,
    /// Asked to close once: a handle Windows may have given to a new window since is never
    /// sent a second `WM_CLOSE`.
    closed: std::cell::Cell<bool>,
}

// SAFETY: window handles are plain identifiers, usable from any thread for these calls.
unsafe impl Send for Scratch {}

unsafe extern "system" fn scratch_proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    if msg == WM_DESTROY {
        // SAFETY: ends this thread's message loop.
        unsafe { PostQuitMessage(0) };
        return LRESULT(0);
    }
    // SAFETY: default handling.
    unsafe { DefWindowProcW(hwnd, msg, w, l) }
}

/// A topmost magenta window with a multi-line edit over its top half, on its own thread.
fn scratch() -> Scratch {
    static COUNT: AtomicU32 = AtomicU32::new(0);
    let n = COUNT.fetch_add(1, Ordering::SeqCst);
    let (send, recv) = mpsc::channel();
    std::thread::spawn(move || {
        // SAFETY: window creation and the message loop on this thread; the strings outlive the
        // calls.
        unsafe {
            let module = GetModuleHandleW(None).unwrap();
            let class: Vec<u16> = format!("PersiJarvisSessionScratch{n}\0")
                .encode_utf16()
                .collect();
            let title: Vec<u16> = format!("{TITLE}\0").encode_utf16().collect();
            let wc = WNDCLASSW {
                lpfnWndProc: Some(scratch_proc),
                hInstance: module.into(),
                lpszClassName: PCWSTR(class.as_ptr()),
                hbrBackground: CreateSolidBrush(COLORREF(MAGENTA)),
                ..Default::default()
            };
            assert_ne!(RegisterClassW(&wc), 0, "register the scratch class");
            let window = CreateWindowExW(
                WS_EX_TOPMOST,
                PCWSTR(class.as_ptr()),
                PCWSTR(title.as_ptr()),
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                120,
                120,
                640,
                420,
                None,
                None,
                Some(module.into()),
                None,
            )
            .unwrap();
            let mut client = RECT::default();
            GetClientRect(window, &mut client).unwrap();
            let edit = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                windows::core::w!("EDIT"),
                windows::core::w!(""),
                WS_CHILD | WS_VISIBLE | WINDOW_STYLE((ES_MULTILINE | ES_AUTOVSCROLL) as u32),
                0,
                0,
                client.right,
                client.bottom / 2,
                Some(window),
                None,
                Some(module.into()),
                None,
            )
            .unwrap();
            let _ = SetForegroundWindow(window);
            send.send(Scratch {
                window,
                edit,
                thread: GetCurrentThreadId(),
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
    let s: Scratch = recv.recv_timeout(Duration::from_secs(10)).unwrap();
    // SAFETY: a plain read.
    wait_until(
        "the scratch window in front",
        Duration::from_secs(3),
        || unsafe { GetForegroundWindow() == s.window },
    );
    s
}

impl Scratch {
    fn text(&self) -> String {
        // SAFETY: cross-thread text reads from a window whose thread pumps messages.
        unsafe {
            let len = SendMessageW(self.edit, WM_GETTEXTLENGTH, None, None).0 as usize;
            let mut buf = vec![0u16; len + 1];
            let got = SendMessageW(
                self.edit,
                WM_GETTEXT,
                Some(WPARAM(buf.len())),
                Some(LPARAM(buf.as_mut_ptr() as isize)),
            )
            .0 as usize;
            String::from_utf16_lossy(&buf[..got])
        }
    }

    fn set_text(&self, text: &str) {
        let wide: Vec<u16> = text.encode_utf16().chain([0]).collect();
        // SAFETY: the buffer outlives the synchronous send.
        unsafe {
            SendMessageW(
                self.edit,
                WM_SETTEXT,
                None,
                Some(LPARAM(PCWSTR(wide.as_ptr()).0 as isize)),
            );
        }
    }

    fn focus(&self) -> HWND {
        let mut info = GUITHREADINFO {
            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        // SAFETY: reads the scratch thread's focus.
        unsafe { GetGUIThreadInfo(self.thread, &mut info) }.unwrap();
        info.hwndFocus
    }

    /// A point of the window's client area, in physical screen pixels.
    fn point(&self, fx: f64, fy: f64) -> (i32, i32) {
        let mut client = RECT::default();
        let mut origin = POINT::default();
        // SAFETY: plain geometry reads.
        unsafe {
            GetClientRect(self.window, &mut client).unwrap();
            let _ = ClientToScreen(self.window, &mut origin);
        }
        (
            origin.x + (f64::from(client.right) * fx) as i32,
            origin.y + (f64::from(client.bottom) * fy) as i32,
        )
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
            at == self.window || at == self.edit,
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

impl Drop for Scratch {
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

/// The display the session observes, and a physical point in its frame pixels.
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

fn mouse(flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

fn untagged_move(dx: i32, dy: i32) {
    untagged(&[mouse(MOUSEEVENTF_MOVE, dx, dy)]);
}

/// A person's click: not tagged, so the hooks count it as the person's.
fn untagged_click(p: (i32, i32)) {
    let s = input::screen();
    let (x, y) = (
        input::normalized(p.0, s.left, s.width),
        input::normalized(p.1, s.top, s.height),
    );
    untagged(&[
        mouse(
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
            x,
            y,
        ),
        mouse(MOUSEEVENTF_LEFTDOWN, 0, 0),
        mouse(MOUSEEVENTF_LEFTUP, 0, 0),
    ]);
}

/// A person's tiny moves inside the takeover's 12 px circle, every 300 ms from a thread of
/// their own until dropped: a pause goes on (its 1.5 s idle timer starts again) and no new input
/// is counted, so checks made while paused never race the idle event on a slow runner.
struct KeepPaused {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl KeepPaused {
    fn start() -> KeepPaused {
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let thread = std::thread::spawn(move || {
            while !flag.load(Ordering::SeqCst) {
                untagged_move(1, 0);
                untagged_move(-1, 0);
                std::thread::sleep(Duration::from_millis(300));
            }
        });
        KeepPaused {
            stop,
            thread: Some(thread),
        }
    }
}

impl Drop for KeepPaused {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn untagged_key(vk: u16) {
    let key = |flags| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                dwFlags: flags,
                ..Default::default()
            },
        },
    };
    untagged(&[key(KEYBD_EVENT_FLAGS(0)), key(KEYEVENTF_KEYUP)]);
}

/// Nothing the session pressed still reads down.
fn assert_nothing_down() {
    for (vk, name) in [
        (keys::VK_SHIFT, "Shift"),
        (keys::VK_CONTROL, "Ctrl"),
        (keys::VK_MENU, "Alt"),
        (keys::VK_RETURN, "Enter"),
        (0x01, "left button"),
        (0x02, "right button"),
        (0x04, "middle button"),
    ] {
        // SAFETY: a plain state read.
        let down = (unsafe { GetAsyncKeyState(i32::from(vk)) } as u16 & 0x8000) != 0;
        assert!(!down, "{name} still reads down");
    }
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
// Tests

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn a_session_observes_acts_and_cancels_through_the_protocol() {
    require_desktop();
    let s = scratch();
    let mut h = Helper::new();

    // Hello names what this build serves; start opens the session.
    let hello = h.hello_and_start();
    let caps: Vec<&str> = hello["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    for cap in ["capture", "input", "takeover", "elements", "facts", "ink"] {
        assert!(caps.contains(&cap), "hello must list {cap}: {caps:?}");
    }
    for cap in ["capture", "input", "takeover", "inkStay"] {
        assert!(caps.contains(&cap), "hello must list {cap}: {caps:?}");
    }
    for cap in ["chords", "labels", "focusFrame", "waitTarget", "speech"] {
        assert!(!caps.contains(&cap), "hello must not list {cap}: {caps:?}");
    }
    let permissions = &hello["permissions"];
    assert_eq!(permissions["screen"], "granted", "{permissions}");
    assert_eq!(permissions["accessibility"], "granted", "{permissions}");
    assert_eq!(permissions["inputMonitoring"], "granted", "{permissions}");

    // Observe: the frame shows the scratch window at its pixels, with its app and title.
    let d = display();
    let looked = Instant::now();
    let seen = h.observe();
    println!("timing: observe {:.1} ms", ms(looked.elapsed()));
    let (fw, fh) = d.frame_size();
    assert_eq!(
        (
            seen["frame"]["width"].as_u64(),
            seen["frame"]["height"].as_u64()
        ),
        (Some(u64::from(fw)), Some(u64::from(fh)))
    );
    assert!(fw.max(fh) <= 1280, "the long edge is at most 1280 px");
    let image = decode(&unbase64(seen["frame"]["jpeg"].as_str().unwrap()));
    assert_eq!((image.width, image.height), (fw, fh));
    let (mx, my) = frame_point(&d, s.point(0.5, 0.8));
    assert!(
        image.near(mx, my, MAGENTA, 48),
        "the scratch window's magenta is not in the frame at {mx},{my}"
    );
    assert_eq!(seen["app"]["pid"], u64::from(std::process::id()));
    assert_eq!(seen["window"]["title"], TITLE);
    assert!(
        !seen["elements"].as_array().unwrap().is_empty(),
        "UI Automation listed no element of the scratch window"
    );

    let edit = s.point(0.5, 0.25);
    s.assert_owns(edit);
    let (ex, ey) = frame_point(&d, edit);
    let obs = seen["obs"].clone();

    // Cancel while a change wait blocks and an act waits behind it: both answered at once.
    // The edit has no focus yet, so no caret blinks in the frame.
    let wait = h.send(json!({"op": "waitChange", "after": seen["t"], "timeoutMs": 10000}));
    assert!(
        h.find(Duration::from_millis(300), |v| v["id"] == wait)
            .is_none(),
        "the screen did not change, so the wait must still block"
    );
    let queued = h.send(json!({
        "op": "act", "obs": obs, "dryRun": false,
        "command": {"verb": "click", "x": ex, "y": ey, "button": "left", "count": 1}
    }));
    let busy = h.call(json!({
        "op": "act", "obs": obs, "dryRun": false,
        "command": {"verb": "move", "x": ex, "y": ey}
    }));
    assert_eq!(busy["error"], "busy", "{busy}");
    let asked = Instant::now();
    let cancel = h.send(json!({"op": "cancel", "generation": 2}));
    let waited = h.reply(wait, Duration::from_secs(2));
    assert_eq!(waited["error"], "stopped", "{waited}");
    let behind = h.reply(queued, Duration::from_secs(2));
    assert_eq!(behind["outcome"], "stopped", "{behind}");
    let cancelled = h.reply(cancel, Duration::from_secs(2));
    println!(
        "timing: cancel with a blocked wait {:.1} ms",
        ms(asked.elapsed())
    );
    assert_eq!(
        (
            cancelled["stopped"].as_bool(),
            cancelled["released"].as_bool()
        ),
        (Some(true), Some(true)),
        "{cancelled}"
    );

    // Click and type land, each acknowledged by the hooks.
    let reply = h.act(
        &obs,
        json!({"verb": "click", "x": ex, "y": ey, "button": "left", "count": 1}),
    );
    assert_eq!(reply["outcome"], "done", "{reply}");
    assert!(
        reply["postT"].is_number() && reply["ackT"].is_number(),
        "{reply}"
    );
    wait_until("focus in the edit", Duration::from_secs(1), || {
        s.focus() == s.edit
    });
    s.set_text("");
    let reply = h.act(
        &obs,
        json!({"verb": "type", "text": "Persi Jarvis on a PC"}),
    );
    assert_eq!(reply["outcome"], "done", "{reply}");
    wait_until("the typed text", Duration::from_secs(1), || {
        s.text() == "Persi Jarvis on a PC"
    });
    // A dry run answers without posting.
    let dry = h.call(json!({
        "op": "act", "obs": obs, "dryRun": true,
        "command": {"verb": "type", "text": "not typed"}
    }));
    assert_eq!(dry["outcome"], "done", "{dry}");
    assert_eq!(s.text(), "Persi Jarvis on a PC");
    // An observation id never seen is unknown.
    let unknown = h.act(&json!("o999"), json!({"verb": "move", "x": ex, "y": ey}));
    assert_eq!(unknown["error"], "unknown_observation", "{unknown}");

    // Facts: no frame, and it never authorizes an effect.
    let facts = h.call(json!({"op": "facts"}));
    assert_eq!(
        facts["app"]["pid"],
        u64::from(std::process::id()),
        "{facts}"
    );
    let refused = h.act(&facts["obs"], json!({"verb": "move", "x": ex, "y": ey}));
    assert_eq!(refused["error"], "unknown_observation", "{refused}");

    // Ink and the mark draw on the helper's own overlays.
    let drawn = h.call(json!({
        "op": "ink", "obs": obs, "shape": "point", "geometry": {"x": ex, "y": ey},
        "label": "This field"
    }));
    assert_eq!(drawn["drawn"], true, "{drawn}");
    let cleared = h.call(json!({"op": "ink", "obs": obs, "shape": "clear", "geometry": {}}));
    assert_eq!(cleared["drawn"], true, "{cleared}");
    let flown = h.call(json!({"op": "fly", "obs": obs, "x": ex, "y": ey}));
    assert_eq!(flown["landed"], true, "{flown}");

    // A cancel clears the marks that fade before it answers; a mark that stays remains until
    // an ink `clear` (`inkStay`).
    let inks = |h: &Helper| {
        h.runtime
            .overlay_windows()
            .into_iter()
            .filter(|w| w.kind == Kind::Ink && w.visible)
            .count()
    };
    let brief = h.call(json!({
        "op": "ink", "obs": obs, "shape": "point", "geometry": {"x": ex, "y": ey}
    }));
    assert_eq!(brief["drawn"], true, "{brief}");
    let kept = h.call(json!({
        "op": "ink", "obs": obs, "shape": "path", "colour": "green", "width": 4, "stay": true,
        "geometry": {"strokes": [[{"x": ex, "y": ey},
            {"x": ex.saturating_sub(40), "y": ey.saturating_sub(10)}]]}
    }));
    assert_eq!(kept["drawn"], true, "{kept}");
    assert_eq!(inks(&h), 2);
    let cancel = h.call(json!({"op": "cancel", "generation": 1}));
    assert_eq!(cancel["released"], true, "{cancel}");
    assert_eq!(
        inks(&h),
        1,
        "the fading mark goes, the mark that stays remains"
    );
    let cleared = h.call(json!({"op": "ink", "obs": obs, "shape": "clear", "geometry": {}}));
    assert_eq!(cleared["drawn"], true, "{cleared}");
    wait_until("the ink cleared", Duration::from_secs(1), || inks(&h) == 0);

    // Takeover: the person's input while Persi works pauses it, and 1.5 s of quiet resumes it.
    h.send(json!({"op": "state", "state": "working"}));
    let moved = Instant::now();
    untagged_move(40, 0);
    h.event("takeover", Duration::from_millis(500));
    // A frame from before the person's input is out of date first.
    let stale = h.act(&obs, json!({"verb": "move", "x": ex, "y": ey}));
    assert_eq!(
        (stale["outcome"].as_str(), stale["reason"].as_str()),
        (Some("refused"), Some("person_input")),
        "{stale}"
    );
    h.event("idle", Duration::from_millis(2500));
    let idle_ms = ms(moved.elapsed());
    println!("timing: takeover to idle {idle_ms:.1} ms (rule 1500 ms of quiet)");
    assert!(
        (1400.0..2500.0).contains(&idle_ms),
        "idle after {idle_ms} ms"
    );

    // While paused, every verb is refused `paused`, the element verbs too, even on a frame taken
    // after the person's input; a wait posts nothing and still answers `done`.
    h.send(json!({"op": "state", "state": "working"}));
    untagged_move(-40, 0);
    h.event("takeover", Duration::from_millis(500));
    let pause = KeepPaused::start();
    let fresh = h.observe();
    let fresh_obs = fresh["obs"].clone();
    let n = fresh["elements"]
        .as_array()
        .and_then(|a| a.first())
        .and_then(|e| e["n"].as_u64())
        .expect("an element of the scratch window");
    for command in [
        json!({"verb": "move", "x": ex, "y": ey}),
        json!({"verb": "pressElement", "n": n}),
        json!({"verb": "focusElement", "n": n}),
    ] {
        let reply = h.act(&fresh_obs, command);
        assert_eq!(
            (reply["outcome"].as_str(), reply["reason"].as_str()),
            (Some("refused"), Some("paused")),
            "{reply}"
        );
    }
    let waited = h.act(&fresh_obs, json!({"verb": "wait", "ms": 50}));
    assert_eq!(waited["outcome"], "done", "{waited}");
    assert!(
        h.find(Duration::from_millis(10), |v| v["event"] == "idle")
            .is_none(),
        "the pause ended while the person was still moving"
    );
    drop(pause);
    h.event("idle", Duration::from_millis(2500));

    // Two injected Escapes pause work and never stop the session: only a physical one counts.
    untagged_key(keys::VK_ESCAPE);
    untagged_key(keys::VK_ESCAPE);
    h.event("takeover", Duration::from_millis(500));
    h.event("idle", Duration::from_millis(2500));
    assert!(
        h.find(Duration::from_millis(100), |v| v["event"] == "stop")
            .is_none(),
        "an injected Escape stopped the session"
    );
    h.send(json!({"op": "state", "state": "thinking"}));

    // Cancel with nothing in flight: stopped, and nothing held.
    let cancel = h.call(json!({"op": "cancel", "generation": 1}));
    assert_eq!(
        (cancel["stopped"].as_bool(), cancel["released"].as_bool()),
        (Some(true), Some(true)),
        "{cancel}"
    );

    // Cancel mid-text: typing stops between runs, its effect is uncertain, nothing stays down.
    s.set_text("");
    let seen = h.observe();
    let obs = seen["obs"].clone();
    s.assert_owns(edit);
    let long = "0123456789abcdef".repeat(30);
    let typing = h.send(json!({
        "op": "act", "obs": obs, "dryRun": false, "command": {"verb": "type", "text": long}
    }));
    wait_until("the first run typed", Duration::from_secs(2), || {
        !s.text().is_empty()
    });
    let asked = Instant::now();
    let cancel = h.send(json!({"op": "cancel", "generation": 3}));
    let typed = h.reply(typing, Duration::from_secs(2));
    let cancelled = h.reply(cancel, Duration::from_secs(2));
    println!("timing: cancel during type {:.1} ms", ms(asked.elapsed()));
    assert_eq!(
        (typed["outcome"].as_str(), typed["reason"].as_str()),
        (Some("unknown_effect"), Some("cancelled")),
        "{typed}"
    );
    assert_eq!(
        (
            cancelled["stopped"].as_bool(),
            cancelled["released"].as_bool()
        ),
        (Some(true), Some(true)),
        "{cancelled}"
    );
    assert!(h.runtime.held().is_empty());
    assert_nothing_down();
    let landed = s.text().len();
    assert!(
        landed > 0 && landed < long.len(),
        "typed {landed} of {}",
        long.len()
    );

    // The end of the pipe stops the session: one stop event, released, then the exit.
    let asked = Instant::now();
    h.runtime.stopper().stop("pipe_closed");
    let stop = h.event("stop", Duration::from_secs(2));
    assert_eq!(stop["reason"], "pipe_closed");
    assert_eq!(stop["released"], true, "{stop}");
    let exits = h.exits.lock().unwrap().clone();
    assert_eq!(exits.len(), 1, "one exit");
    assert!(
        exits[0] - asked < Duration::from_secs(2),
        "the exit came late"
    );
    let after = h.call(json!({"op": "observe", "elements": false}));
    assert_eq!(after["error"], "stopped", "{after}");
    s.close();
}

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn the_pill_stop_button_ends_the_session_with_everything_released() {
    require_desktop();
    let mut h = Helper::new();
    h.hello_and_start();
    // Not "working": the click below is the person's and must not pause first.
    h.send(json!({"op": "state", "state": "thinking"}));
    let pill_window = || {
        h.runtime
            .overlay_windows()
            .into_iter()
            .find(|w| w.kind == Kind::Pill && w.visible)
    };
    wait_until("the pill on screen", Duration::from_secs(3), || {
        pill_window().is_some()
    });
    let shown = pill_window().unwrap();
    let d = display();
    let (_, layout) = pill::render(
        "thinking",
        None,
        d.scale(),
        pill::room(d.work.width(), d.scale()),
        &overlay::gdi_text,
    );
    assert_eq!(
        (shown.rect.width() as u32, shown.rect.height() as u32),
        (layout.width, layout.height),
        "the pill is not the size its layout says"
    );
    let (sl, st, sw, sh) = layout.stop;
    let stop_button = (
        shown.rect.left + (sl + sw / 2.0) as i32,
        shown.rect.top + (st + sh / 2.0) as i32,
    );
    // A real click, as a person makes it.
    let clicked = Instant::now();
    untagged_click(stop_button);
    let stop = h.event("stop", Duration::from_secs(2));
    println!(
        "timing: Stop click to stop event {:.1} ms",
        ms(clicked.elapsed())
    );
    assert_eq!(stop["reason"], "stop_button", "{stop}");
    assert_eq!(stop["released"], true, "{stop}");
    assert!(stop.get("held").is_none(), "{stop}");
    let exits = h.exits.lock().unwrap().clone();
    assert_eq!(exits.len(), 1, "one exit");
    assert!(
        exits[0] - clicked < Duration::from_secs(2),
        "the exit came late"
    );
    assert_nothing_down();
    // The stop ran on the helper's own events thread, and so did its teardown: it joins every
    // other session thread, the pill's among them, and its hooks and overlays are gone before
    // the next test installs its own.
    let deadline = Instant::now() + Duration::from_secs(3);
    while h.runtime.running() {
        assert!(
            Instant::now() < deadline,
            "the session torn down never happened: the teardown waits for {}",
            h.runtime
                .tearing_down()
                .unwrap_or_else(|| "nothing it names (it has not begun)".into())
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    println!(
        "timing: Stop click to teardown {:.1} ms",
        ms(clicked.elapsed())
    );
}

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn the_pill_mic_button_turns_the_mic_on_before_any_listen() {
    require_desktop();
    let mut h = Helper::new();
    // OpenAI speech with no secret yet: something can hear, nothing goes to the network, and
    // no request below starts the speech thread before the click (no `listen`, no `speechKey`).
    let hello = h.call(json!({
        "op": "hello", "version": 7, "mode": "act", "speechBackend": "openai-realtime"
    }));
    assert_eq!(hello["platform"], "windows", "{hello}");
    let capabilities = hello["capabilities"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    for cap in ["listen", "speech"] {
        assert!(
            capabilities.contains(&json!(cap)),
            "{cap} not served: {hello}"
        );
    }
    let started = h.call(json!({
        "op": "start", "mode": "act", "speak": false, "recipients": ["Persi"],
        "share": {"kind": "screen"}
    }));
    assert_eq!(started["started"], true, "{started}");
    assert!(
        h.kept.iter().all(|v| v["event"] != "mute"),
        "the mic moved before the click: {:?}",
        h.kept
    );
    // Not "working": the click below is the person's and must not pause first.
    h.send(json!({"op": "state", "state": "thinking"}));
    let pill_window = || {
        h.runtime
            .overlay_windows()
            .into_iter()
            .find(|w| w.kind == Kind::Pill && w.visible)
    };
    wait_until("the pill on screen", Duration::from_secs(3), || {
        pill_window().is_some()
    });
    let shown = pill_window().unwrap();
    let d = display();
    let (_, layout) = pill::render(
        "thinking",
        None,
        d.scale(),
        pill::room(d.work.width(), d.scale()),
        &overlay::gdi_text,
    );
    let (mx, my, _) = layout.mic;
    // A real click on the mic button, as a person makes it.
    untagged_click((shown.rect.left + mx as i32, shown.rect.top + my as i32));
    // The click reached speech: the mic opened (`on: false`, where the runner has one) or
    // tried to and closed again (`on: true`, the CI runner has none). Before the speech hook
    // was registered at hello, the click was lost and neither came.
    let mute = h.event("mute", Duration::from_secs(10));
    assert!(mute["on"].is_boolean(), "{mute}");
    println!("mic after the pill click: {mute}");
    // Nothing the click did keeps the session from ending clean.
    let cancel = h.call(json!({"op": "cancel", "generation": 1}));
    assert_eq!(cancel["released"], true, "{cancel}");
    assert_nothing_down();
}

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn a_stop_mid_type_runs_once_and_exits_within_two_seconds() {
    require_desktop();
    let s = scratch();
    let mut h = Helper::new();
    h.hello_and_start();
    let d = display();
    let seen = h.observe();
    let obs = seen["obs"].clone();
    let edit = s.point(0.5, 0.25);
    s.assert_owns(edit);
    let (ex, ey) = frame_point(&d, edit);
    let reply = h.act(
        &obs,
        json!({"verb": "click", "x": ex, "y": ey, "button": "left", "count": 1}),
    );
    assert_eq!(reply["outcome"], "done", "{reply}");
    wait_until("focus in the edit", Duration::from_secs(1), || {
        s.focus() == s.edit
    });
    s.set_text("");
    let long = "0123456789abcdef".repeat(30);
    let typing = h.send(json!({
        "op": "act", "obs": obs, "dryRun": false, "command": {"verb": "type", "text": long}
    }));
    wait_until("the first run typed", Duration::from_secs(2), || {
        !s.text().is_empty()
    });
    // The end of the pipe, the parent's exit and a lost hook at once: one stop runs.
    let asked = Instant::now();
    let triggers: Vec<_> = ["pipe_closed", "quit", "tap_lost"]
        .into_iter()
        .map(|reason| {
            let stopper = h.runtime.stopper();
            std::thread::spawn(move || stopper.stop(reason))
        })
        .collect();
    for t in triggers {
        t.join().unwrap();
    }
    let all_done = asked.elapsed();
    println!(
        "timing: three concurrent stops mid-type {:.1} ms",
        ms(all_done)
    );
    assert!(
        all_done < Duration::from_secs(2),
        "the stop took {all_done:?}"
    );
    // One stop event, the last record, and the act answered before it.
    let mut all = Vec::new();
    while let Some(v) = h.find(Duration::from_millis(300), |_| true) {
        all.push(v);
    }
    let stops = all.iter().filter(|v| v["event"] == "stop").count();
    assert_eq!(stops, 1, "one stop event: {all:?}");
    let stop = all.last().unwrap();
    assert_eq!(
        stop["event"], "stop",
        "a record came after the stop event: {all:?}"
    );
    assert_eq!(stop["released"], true, "{stop}");
    assert!(
        ["pipe_closed", "quit", "tap_lost"].contains(&stop["reason"].as_str().unwrap()),
        "{stop}"
    );
    let typed = all
        .iter()
        .find(|v| v["id"] == typing)
        .expect("the act was answered before the stop event");
    assert!(
        matches!(
            typed["outcome"].as_str(),
            Some("stopped" | "unknown_effect")
        ),
        "{typed}"
    );
    let exits = h.exits.lock().unwrap().clone();
    assert_eq!(exits.len(), 1, "one exit for three triggers");
    assert!(
        exits[0] - asked < Duration::from_secs(2),
        "the exit came late"
    );
    assert_nothing_down();
    let landed = s.text().len();
    assert!(landed < long.len(), "typing went on after the stop");
    s.close();
}
