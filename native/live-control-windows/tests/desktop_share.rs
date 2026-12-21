//! T-15 on a real Windows desktop: one-app sharing through the session, with protocol lines in
//! and protocol records out (increment 1954 AC-07, design section 11).
//!
//! The shared app is this test binary: its magenta scratch window, captured on its own and drawn
//! on black. The other app is a Notepad (or Character Map) window the test starts and closes. It
//! proves that the frame shows the shared window's pixels and black where the other app's window
//! and the desktop are, that the element list holds only the shared window's elements, that the
//! shared window's part under the other app's window is drawn from its own capture while a click
//! there is refused, that the other app in front withholds `other_app`, that a minimized shared
//! window answers `shared_app_away` and shows again from new frames once restored, that a click
//! outside the shared app is refused, that launch, files, folders, visit, handoff and chords that
//! leave the app are refused, and that a step inside it still lands and a change wait sees the
//! shared window change. Letting go mid-drag is gestures.rs's (it reads `share::holds`, checked
//! here).
//!
//! It needs an interactive desktop, so it is ignored by a plain `cargo test`. The CI step runs it
//! with `PERSI_JARVIS_DESKTOP_E2E=1` and `--ignored`, and it fails, never passes, when the flag,
//! the interactive session or a frame is missing (increment 1954, D-14). Every event it posts
//! lands inside its own scratch window; the refused steps post nothing. It moves only the other
//! app's window it started.
//!
//! The scratch window belongs to this process, which the helper treats as Persi's own; the test
//! sets `own_windows_ordinary` so it counts as an ordinary app's, the shared one.
#![cfg(windows)]

use persi_live_control::displays::{self, Display, Rect};
use persi_live_control::protocol::{self, Platform, encode};
use persi_live_control::runtime::{Options, Runtime, Sink};
use persi_live_control::{capture, integrity, mask, share};
use serde_json::{Value, json};
use std::collections::{HashSet, VecDeque};
use std::process::{Child, Command};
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
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentProcessId, GetCurrentThreadId,
};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext,
};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, CreateWindowExW, DefWindowProcW, DispatchMessageW, ES_AUTOVSCROLL,
    ES_MULTILINE, GA_ROOT, GUITHREADINFO, GetAncestor, GetClientRect, GetForegroundWindow,
    GetGUIThreadInfo, GetMessageW, GetWindowThreadProcessId, HWND_NOTOPMOST, HWND_TOPMOST,
    IsIconic, MSG, PostMessageW, PostQuitMessage, RegisterClassW, SW_MINIMIZE, SW_RESTORE,
    SWP_NOACTIVATE, SWP_NOZORDER, SetForegroundWindow, SetWindowPos, ShowWindow, TranslateMessage,
    WINDOW_EX_STYLE, WINDOW_STYLE, WM_CLOSE, WM_DESTROY, WNDCLASSW, WS_CHILD, WS_EX_TOPMOST,
    WS_OVERLAPPEDWINDOW, WS_VISIBLE, WindowFromPoint,
};
use windows::core::PCWSTR;

const FLAG: &str = "PERSI_JARVIS_DESKTOP_E2E";
/// The scratch window's background: magenta, `RGB(255, 0, 255)`.
const MAGENTA: u32 = 0x00FF_00FF;
/// The scratch window's edit control: white.
const WHITE: u32 = 0x00FF_FFFF;
const TITLE: &str = "Persi Jarvis share test";
/// Where the two windows go on the runner's 1024 by 768 display, side by side.
const SCRATCH: (i32, i32, i32, i32) = (20, 60, 440, 340);
const OTHER: (i32, i32, i32, i32) = (540, 60, 440, 340);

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

    fn reply(&mut self, id: i64, within: Duration) -> Value {
        let deadline = Instant::now() + within;
        loop {
            if let Some(i) = self.kept.iter().position(|v| v["id"] == id) {
                return self.kept.remove(i).unwrap();
            }
            let left = deadline.saturating_duration_since(Instant::now());
            assert!(
                !left.is_zero() && self.pull(left),
                "no reply to request {id} within {within:?}"
            );
        }
    }

    fn call(&mut self, request: Value) -> Value {
        let id = self.send(request);
        self.reply(id, Duration::from_secs(10))
    }

    fn observe(&mut self) -> Value {
        let v = self.call(json!({"op": "observe", "elements": true}));
        assert!(v["obs"].is_string(), "the frame was withheld: {v}");
        v
    }

    /// Observes until a frame passes `check`, waiting for each change in between (a frame read
    /// before a change landed is never taken for it). Fails after `within`.
    fn observe_until(
        &mut self,
        what: &str,
        within: Duration,
        check: impl Fn(&Decoded) -> bool,
    ) -> (Value, Decoded) {
        let deadline = Instant::now() + within;
        loop {
            let seen = self.observe();
            let image = decode(&unbase64(seen["frame"]["jpeg"].as_str().unwrap()));
            if check(&image) {
                return (seen, image);
            }
            assert!(
                Instant::now() < deadline,
                "{what} never showed in the frame"
            );
            let wait =
                self.call(json!({"op": "waitChange", "after": seen["t"], "timeoutMs": 1000}));
            assert!(wait["changed"].is_boolean(), "{wait}");
        }
    }

    fn withheld(&mut self) -> String {
        let v = self.call(json!({"op": "observe", "elements": true}));
        v["withheld"]
            .as_str()
            .unwrap_or_else(|| panic!("the frame was not withheld: {v}"))
            .to_string()
    }

    fn act(&mut self, obs: &Value, command: Value) -> Value {
        self.call(json!({"op": "act", "obs": obs, "command": command, "dryRun": false}))
    }

    fn start(&mut self, share: Value) -> Value {
        self.call(json!({
            "op": "start", "mode": "act", "speak": false, "recipients": ["Persi"], "share": share
        }))
    }
}

// ---------------------------------------------------------------------------------------------
// The shared app: this process's scratch window

struct Scratch {
    window: HWND,
    edit: HWND,
    thread: u32,
    /// Asked to close once, by the test or when dropped: a handle Windows may have given to a
    /// new window since is never sent a second `WM_CLOSE`, and a failing test never leaves the
    /// topmost window over the next one.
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

/// A topmost magenta window with a multi-line edit over its top third, on its own thread.
fn scratch() -> Scratch {
    let (send, recv) = mpsc::channel();
    std::thread::spawn(move || {
        // SAFETY: window creation and the message loop on this thread; the strings outlive the
        // calls.
        unsafe {
            let module = GetModuleHandleW(None).unwrap();
            let class = windows::core::w!("PersiJarvisShareScratch");
            let title: Vec<u16> = format!("{TITLE}\0").encode_utf16().collect();
            let wc = WNDCLASSW {
                lpfnWndProc: Some(scratch_proc),
                hInstance: module.into(),
                lpszClassName: class,
                hbrBackground: CreateSolidBrush(COLORREF(MAGENTA)),
                ..Default::default()
            };
            assert_ne!(RegisterClassW(&wc), 0, "register the scratch class");
            let (x, y, w, h) = SCRATCH;
            let window = CreateWindowExW(
                WS_EX_TOPMOST,
                class,
                PCWSTR(title.as_ptr()),
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                x,
                y,
                w,
                h,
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
                client.bottom / 3,
                Some(window),
                None,
                Some(module.into()),
                None,
            )
            .unwrap();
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
    bring_forward(s.window);
    s
}

impl Scratch {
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

    fn focus(&self) -> HWND {
        let mut info = GUITHREADINFO {
            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        // SAFETY: reads the scratch thread's focus.
        unsafe { GetGUIThreadInfo(self.thread, &mut info) }.unwrap();
        info.hwndFocus
    }

    /// Sizes the white edit to this share of the client area's height, from its top: from a
    /// third to all of it is a large change of the shared window.
    fn edit_height(&self, share: f64) {
        let mut client = RECT::default();
        // SAFETY: plain geometry calls on this process's windows; the scratch thread pumps.
        unsafe {
            GetClientRect(self.window, &mut client).unwrap();
            SetWindowPos(
                self.edit,
                None,
                0,
                0,
                client.right,
                (f64::from(client.bottom) * share) as i32,
                SWP_NOZORDER | SWP_NOACTIVATE,
            )
            .unwrap();
        }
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
// The other app: a window of another process that this test starts and closes

struct Other {
    child: Child,
    window: HWND,
    app: String,
}

impl Other {
    /// Starts Notepad, or Character Map where Notepad gives no window, and waits for its new
    /// window; puts it beside the scratch window.
    fn spawn() -> Other {
        for exe in ["notepad.exe", "charmap.exe"] {
            let before: HashSet<isize> = mask::windows().iter().map(|w| w.hwnd).collect();
            let Ok(mut child) = Command::new(exe).spawn() else {
                println!("other app: {exe} did not start");
                continue;
            };
            let deadline = Instant::now() + Duration::from_secs(10);
            let found = loop {
                let found = mask::windows().into_iter().find(|w| {
                    !before.contains(&w.hwnd)
                        && w.pid != std::process::id()
                        && mask::app_id(w.pid).as_deref() == Some(exe)
                });
                if found.is_some() || Instant::now() >= deadline {
                    break found;
                }
                std::thread::sleep(Duration::from_millis(50));
            };
            let Some(w) = found else {
                println!("other app: {exe} showed no window");
                let _ = child.kill();
                let _ = child.wait();
                continue;
            };
            let window = HWND(w.hwnd as *mut _);
            let (x, y, width, height) = OTHER;
            // SAFETY: plain window calls on a window this test started.
            unsafe {
                let _ = ShowWindow(window, SW_RESTORE);
                SetWindowPos(
                    window,
                    None,
                    x,
                    y,
                    width,
                    height,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                )
                .expect("place the other app's window");
            }
            println!("other app: {exe}, pid {}", w.pid);
            return Other {
                child,
                window,
                app: exe.to_string(),
            };
        }
        panic!("neither Notepad nor Character Map gave a window: no other app to test with");
    }

    fn bounds(&self) -> Rect {
        mask::frame_bounds(self.window).expect("the other app's window has a frame")
    }

    /// Moves the window to `(x, y)` at its own size, into the topmost band or out of it, and
    /// leaves the front window where it is.
    fn place(&self, x: i32, y: i32, topmost: bool) {
        let (_, _, width, height) = OTHER;
        let after = if topmost {
            HWND_TOPMOST
        } else {
            HWND_NOTOPMOST
        };
        // SAFETY: a plain window call on a window this test started.
        unsafe {
            SetWindowPos(
                self.window,
                Some(after),
                x,
                y,
                width,
                height,
                SWP_NOACTIVATE,
            )
        }
        .expect("move the other app's window");
    }
}

impl Drop for Other {
    fn drop(&mut self) {
        // SAFETY: asks the window this test started to close.
        unsafe {
            let _ = PostMessageW(Some(self.window), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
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

/// Brings a window to the front without any input event, so the session's hooks see no person.
fn bring_forward(window: HWND) {
    // SAFETY: plain window calls; the attachment is undone before the block ends.
    unsafe {
        if IsIconic(window).as_bool() {
            let _ = ShowWindow(window, SW_RESTORE);
        }
        let front = GetForegroundWindow();
        let theirs = GetWindowThreadProcessId(front, None);
        let mine = GetCurrentThreadId();
        let attached =
            theirs != 0 && theirs != mine && AttachThreadInput(mine, theirs, true).as_bool();
        let _ = BringWindowToTop(window);
        let _ = SetForegroundWindow(window);
        if attached {
            let _ = AttachThreadInput(mine, theirs, false);
        }
    }
    // SAFETY: a plain read.
    wait_until("the window in front", Duration::from_secs(3), || unsafe {
        GetForegroundWindow() == window
    });
}

/// The top-level window at a physical point.
fn root_at(p: (i32, i32)) -> HWND {
    // SAFETY: plain window reads.
    unsafe {
        let at = WindowFromPoint(POINT { x: p.0, y: p.1 });
        GetAncestor(at, GA_ROOT)
    }
}

fn center(r: &Rect) -> (i32, i32) {
    ((r.left + r.right) / 2, (r.top + r.bottom) / 2)
}

fn frame_point(d: &Display, p: (i32, i32)) -> (u32, u32) {
    d.frame_map()
        .to_frame(p.0, p.1)
        .expect("the point is on the display")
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

/// This test binary as a one-app share.
fn own_share() -> Value {
    let exe = std::env::current_exe().expect("this test binary's path");
    let path = exe.to_str().expect("a readable path");
    let path = path.strip_prefix(r"\\?\").unwrap_or(path).to_string();
    let file = path.rsplit('\\').next().unwrap();
    let id = protocol::windows_app_id(file).expect("an app id for this binary");
    let share = json!({"kind": "app", "bundleId": id, "name": "Persi share test", "path": path});
    assert!(
        protocol::is_share(Some(&share), Platform::Windows),
        "this binary is not a valid Windows share: {share}"
    );
    share
}

// ---------------------------------------------------------------------------------------------
// The test

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn a_one_app_share_shows_and_admits_only_the_shared_app() {
    require_desktop();
    // The other app first, so its launch cannot take the front from the scratch window later.
    let other = Other::spawn();
    let s = scratch();
    let mut h = Helper::new();
    let hello = h.call(json!({"op": "hello", "version": 7, "mode": "act"}));
    assert_eq!(hello["platform"], "windows", "{hello}");
    assert!(
        !hello["capabilities"]
            .to_string()
            .contains(persi_live_control::dispatch::ONE_APP_SHARE),
        "hello lists only protocol capabilities: {hello}"
    );

    // A share whose file is not there is refused, and so is one under the Windows folder.
    let mut missing = own_share();
    let gone = missing["path"]
        .as_str()
        .unwrap()
        .rsplit_once('\\')
        .map(|(dir, _)| format!(r"{dir}\persi-share-missing.exe"))
        .unwrap();
    missing["path"] = gone.into();
    missing["bundleId"] = "persi-share-missing.exe".into();
    let refused = h.start(missing);
    assert_eq!(refused["error"], "bad_request", "{refused}");
    let windows = h.start(json!({
        "kind": "app", "bundleId": "notepad.exe", "name": "Notepad",
        "path": r"C:\Windows\System32\notepad.exe"
    }));
    assert_eq!(windows["error"], "bad_request", "{windows}");

    // This binary as the shared app.
    let started_at = Instant::now();
    let started = h.start(own_share());
    assert_eq!(started["started"], true, "{started}");
    println!(
        "timing: one-app start {:.1} ms",
        started_at.elapsed().as_secs_f64() * 1000.0
    );
    assert!(share::holds(), "the shared app is in front");

    // The frame: the shared window's magenta, black where the other app and the desktop are.
    let d = displays::current().expect("a display");
    let (fw, fh) = d.frame_size();
    let seen = h.observe();
    assert_eq!(
        (
            seen["frame"]["width"].as_u64(),
            seen["frame"]["height"].as_u64()
        ),
        (Some(u64::from(fw)), Some(u64::from(fh)))
    );
    let image = decode(&unbase64(seen["frame"]["jpeg"].as_str().unwrap()));
    assert_eq!((image.width, image.height), (fw, fh));
    let (mx, my) = frame_point(&d, s.point(0.5, 0.8));
    assert!(
        image.near(mx, my, MAGENTA, 48),
        "the shared window's magenta is not in the frame at {mx},{my}"
    );
    let theirs = other.bounds();
    let scratch_bounds = mask::frame_bounds(s.window).expect("the scratch window's frame");
    assert!(
        theirs.intersect(&scratch_bounds).is_empty(),
        "the two windows must not overlap: {theirs:?} {scratch_bounds:?}"
    );
    let inside_other = center(&theirs.intersect(&d.bounds));
    assert_eq!(
        root_at(inside_other),
        other.window,
        "the other app's window is not at {inside_other:?}"
    );
    let (ox, oy) = frame_point(&d, inside_other);
    assert!(
        image.near(ox, oy, 0x000000, 24),
        "the other app ({}) shows in the shared frame at {ox},{oy}",
        other.app
    );
    let gap = ((scratch_bounds.right + theirs.left) / 2, d.bounds.top + 30);
    let mut gap_pid = 0u32;
    // SAFETY: a plain read of the window's process.
    unsafe { GetWindowThreadProcessId(root_at(gap), Some(&mut gap_pid)) };
    assert!(
        gap_pid != 0 && gap_pid != std::process::id(),
        "the desktop at {gap:?} is not another process's window"
    );
    let (gx, gy) = frame_point(&d, gap);
    assert!(
        image.near(gx, gy, 0x000000, 24),
        "the desktop shows in the shared frame at {gx},{gy}"
    );
    // A window whose owner's level cannot be read, or is above this process's, is refused
    // `elevated_target` before the share's rule (a bare desktop with no shell); any other is
    // refused `other_app`.
    let gap_level = integrity::process_level(gap_pid);
    let gap_reason = if integrity::blocks(integrity::own_level(), gap_level) {
        "elevated_target"
    } else {
        "other_app"
    };
    println!("desktop gap: pid {gap_pid}, level {gap_level:?}, expected refusal {gap_reason}");
    assert_eq!(seen["app"]["pid"], u64::from(std::process::id()));
    assert_eq!(seen["window"]["title"], TITLE);
    // Every element listed is the shared window's own: inside its frame, with room for the
    // invisible resize border, and far from the other app's window.
    let elements = seen["elements"].as_array().unwrap();
    assert!(!elements.is_empty(), "no element of the shared window");
    let map = d.frame_map();
    let (l, t, w, hgt) = map
        .rect_to_frame(&scratch_bounds)
        .expect("the scratch window is on the display");
    let (l, t, r, b) = (
        i64::from(l) - 8,
        i64::from(t) - 8,
        i64::from(l + w) + 8,
        i64::from(t + hgt) + 8,
    );
    for e in elements {
        let (x, y) = (e["x"].as_i64().unwrap(), e["y"].as_i64().unwrap());
        let (ew, eh) = (e["w"].as_i64().unwrap(), e["h"].as_i64().unwrap());
        assert!(
            x >= l && y >= t && x + ew <= r && y + eh <= b,
            "an element outside the shared window: {e}"
        );
    }
    let obs = seen["obs"].clone();

    // A click outside the shared app is refused, on the other app and on the desktop alike.
    for (fx, fy, reason) in [(ox, oy, "other_app"), (gx, gy, gap_reason)] {
        let reply = h.act(
            &obs,
            json!({"verb": "click", "x": fx, "y": fy, "button": "left", "count": 1}),
        );
        assert_eq!(
            (reply["outcome"].as_str(), reply["reason"].as_str()),
            (Some("refused"), Some(reason)),
            "{reply}"
        );
    }

    // The other app over the right half of the shared window, which stays in front: the shared
    // window's covered half is drawn from its own capture, the other app nowhere, and a click on
    // the covered half lands on the other app's window, so it is refused.
    let half = (scratch_bounds.left + scratch_bounds.right) / 2;
    other.place(half, scratch_bounds.top, true);
    let covered = s.point(0.8, 0.8);
    let open = s.point(0.15, 0.8);
    assert_eq!(
        root_at(covered),
        other.window,
        "the other app's window does not cover the shared one at {covered:?}"
    );
    assert_eq!(
        root_at(open),
        s.window,
        "the shared window is covered at {open:?}"
    );
    // SAFETY: a plain read.
    assert_eq!(
        unsafe { GetForegroundWindow() },
        s.window,
        "moving the other app changed the front window"
    );
    // A change of the shared window while it is covered: the edit grows over all of it.
    s.edit_height(1.0);
    let (over, image) = h.observe_until(
        "the shared window's change",
        Duration::from_secs(5),
        |image| {
            let (x, y) = frame_point(&d, open);
            image.near(x, y, WHITE, 48)
        },
    );
    let (cx, cy) = frame_point(&d, covered);
    assert!(
        image.near(cx, cy, WHITE, 48),
        "the covered half of the shared window is not drawn from its own capture at {cx},{cy}"
    );
    let moved = other.bounds();
    let beside = ((scratch_bounds.right + moved.right) / 2, center(&moved).1);
    assert_eq!(root_at(beside), other.window);
    let (bx, by) = frame_point(&d, beside);
    assert!(
        image.near(bx, by, 0x000000, 24),
        "the other app ({}) shows in the shared frame at {bx},{by}",
        other.app
    );
    let reply = h.act(
        &over["obs"],
        json!({"verb": "click", "x": cx, "y": cy, "button": "left", "count": 1}),
    );
    assert_eq!(
        (reply["outcome"].as_str(), reply["reason"].as_str()),
        (Some("refused"), Some("other_app")),
        "a click on the other app's window over the shared one: {reply}"
    );
    // Back beside it, out of the topmost band.
    other.place(OTHER.0, OTHER.1, false);
    assert_eq!(root_at(inside_other), other.window);
    assert_eq!(root_at(covered), s.window);
    let obs = h.observe()["obs"].clone();

    // Leaving the app is refused before anything runs: nothing opens, nothing is pressed.
    for command in [
        json!({"verb": "press", "keys": ["alt", "tab"]}),
        json!({"verb": "press", "keys": ["ctrl", "escape"]}),
        json!({"verb": "press", "keys": ["ctrl", "shift", "escape"]}),
        json!({"verb": "press", "keys": ["alt", "f4"]}),
        json!({"verb": "open", "name": "Notepad"}),
        json!({"verb": "visit", "url": "https://www.example.com/", "app": null}),
        json!({"verb": "openFolder", "path": r"C:\Users\Ada\code\persi", "app": null}),
        json!({"verb": "openFile", "path": r"C:\Users\Ada\code\persi\src\main.ts", "app": null}),
    ] {
        let reply = h.act(&obs, command.clone());
        assert_eq!(
            (reply["outcome"].as_str(), reply["reason"].as_str()),
            (Some("refused"), Some("other_app")),
            "{command}: {reply}"
        );
    }
    // SAFETY: a plain read.
    assert_eq!(
        unsafe { GetForegroundWindow() },
        s.window,
        "a refused step changed the front window"
    );
    let apps = h.call(json!({"op": "apps"}));
    assert_eq!(apps["apps"], json!([]), "{apps}");
    let folders = h.call(json!({"op": "folders", "query": "persi", "limit": 5}));
    assert_eq!(folders["folders"], json!([]), "{folders}");
    let facts = h.call(json!({"op": "facts", "openBundle": "notepad.exe"}));
    assert_eq!(facts["withheld"], "other_app", "{facts}");
    let handoff = h.call(json!({
        "op": "handoff", "text": "Find my tax documents", "destination": "Persi assistant"
    }));
    assert_eq!(handoff["error"], "unsupported", "{handoff}");

    // A step inside the shared app still lands, and a change wait sees the shared window change.
    let edit = s.point(0.5, 0.15);
    let (ex, ey) = frame_point(&d, edit);
    let reply = h.act(
        &obs,
        json!({"verb": "click", "x": ex, "y": ey, "button": "left", "count": 1}),
    );
    assert_eq!(reply["outcome"], "done", "{reply}");
    wait_until("focus in the edit", Duration::from_secs(1), || {
        s.focus() == s.edit
    });
    let before = h.observe();
    let wait = h.send(json!({"op": "waitChange", "after": before["t"], "timeoutMs": 5000}));
    // The edit back to the top third: the magenta below it shows again.
    s.edit_height(1.0 / 3.0);
    let changed = h.reply(wait, Duration::from_secs(7));
    assert_eq!(changed["changed"], true, "{changed}");

    // The other app in front: the frame is withheld and every step refused.
    bring_forward(other.window);
    assert!(!share::holds(), "a gesture must let go now");
    assert_eq!(h.withheld(), "other_app");
    let reply = h.act(
        &before["obs"],
        json!({"verb": "click", "x": ex, "y": ey, "button": "left", "count": 1}),
    );
    assert_eq!(
        (reply["outcome"].as_str(), reply["reason"].as_str()),
        (Some("refused"), Some("other_app")),
        "{reply}"
    );

    // The shared window minimized: the shared app is away.
    // SAFETY: a plain window call on this process's window; its thread pumps.
    unsafe {
        let _ = ShowWindow(s.window, SW_MINIMIZE);
    }
    // SAFETY: a plain read.
    wait_until(
        "the shared window minimized",
        Duration::from_secs(3),
        || unsafe { IsIconic(s.window).as_bool() },
    );
    bring_forward(other.window);
    assert_eq!(h.withheld(), "shared_app_away");

    // Back again: the frame shows it, from frames delivered after the restore. Before the
    // minimize the window was magenta below the edit; now the edit grows over all of it, so a
    // frame kept from before the minimize cannot pass.
    bring_forward(s.window);
    assert!(share::holds());
    s.edit_height(1.0);
    let (mx, my) = frame_point(&d, s.point(0.5, 0.8));
    let (_, image) = h.observe_until(
        "the restored shared window",
        Duration::from_secs(5),
        |image| image.near(mx, my, WHITE, 48),
    );
    assert!(image.near(ox, oy, 0x000000, 24), "the other app shows");

    // The end of the pipe stops the session.
    h.runtime.stopper().stop("pipe_closed");
    let deadline = Instant::now() + Duration::from_secs(2);
    let stop = loop {
        if let Some(i) = h.kept.iter().position(|v| v["event"] == "stop") {
            break h.kept.remove(i).unwrap();
        }
        let left = deadline.saturating_duration_since(Instant::now());
        assert!(!left.is_zero() && h.pull(left), "no stop event within 2 s");
    };
    assert_eq!(stop["released"], true, "{stop}");
    wait_until("the session torn down", Duration::from_secs(3), || {
        !h.runtime.running()
    });
    s.close();
    drop(other);
}
