//! T-13 on a real Windows desktop: `arrange`, `window`, `place`, `windowTargets` and
//! `selectWindow` through the protocol, on scratch windows this test creates.
//!
//! The windows belong to two scratch apps, `scratch-layout-a.exe` and `scratch-layout-b.exe`:
//! copies of this test binary, started in host mode (`PERSI_LAYOUT_HOST`), each opening the
//! windows the test asks for over its stdin and closing them when stdin ends. Two apps, because a
//! listing offers one window per app and a pair names two apps. Their names do not start with
//! "Persi": the desktop treats such a name as Persi's, so a listing never offers it. The session
//! runs in this process with `runtime::Runtime`, as desktop_session.rs does; this process's own
//! windows (the overlays) count as the helper's, so they are never listed or moved.
//!
//! It proves: a split reads back visible frames within 1 px of the work area's halves (and
//! prints its time as a `timing:` line); maximize and restore; four windows placed in quarters
//! within 1 px; a listing names both scratch apps by name (their executables give none, so the
//! file name stands in) and never a title; an executable's own name (`FileDescription`) is read
//! from explorer.exe on disk; `selectWindow` brings the back app forward; a used ticket and a
//! ticket older than its life (the ticket clock moved on) select nothing; a minimized window is
//! never placed; a window of the console class in a process that is no terminal is never listed
//! and `place` refuses it `terminal`.
//!
//! It needs an interactive desktop, so it is ignored by a plain `cargo test`. The CI step runs it
//! with `PERSI_JARVIS_DESKTOP_E2E=1` and `--ignored`, and it fails, never passes, when the flag,
//! the interactive session or the input desktop is missing (increment 1954, D-14). It moves,
//! sizes, raises and clicks only the windows it creates.
#![cfg(windows)]

use persi_live_control::displays;
use persi_live_control::layout;
use persi_live_control::protocol::{Platform, encode};
use persi_live_control::runtime::{Options, Runtime, Sink};
use persi_live_control::winlist;
use persi_live_control::{displays::Rect, input};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Write};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::{DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute};
use windows::Win32::Graphics::Gdi::{
    CreateSolidBrush, MONITOR_DEFAULTTONEAREST, MonitorFromWindow,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::RemoteDesktop::{ProcessIdToSessionId, WTSGetActiveConsoleSessionId};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, GetUserObjectInformationW,
    OpenInputDesktop, UOI_NAME,
};
use windows::Win32::System::Threading::GetCurrentProcessId;
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    INPUT, INPUT_0, INPUT_MOUSE, MOUSE_EVENT_FLAGS, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_VIRTUALDESK, MOUSEINPUT, SendInput,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GA_ROOT, GetAncestor, GetForegroundWindow,
    GetMessageW, IsIconic, IsZoomed, MSG, PostMessageW, PostQuitMessage, RegisterClassW,
    SW_SHOWMINNOACTIVE, SW_SHOWNOACTIVATE, SetForegroundWindow, ShowWindow, ShowWindowAsync,
    TranslateMessage, WINDOW_EX_STYLE, WM_CLOSE, WM_DESTROY, WNDCLASSW, WS_OVERLAPPEDWINDOW,
    WS_VISIBLE, WindowFromPoint,
};
use windows::core::PCWSTR;

const FLAG: &str = "PERSI_JARVIS_DESKTOP_E2E";
/// Set in a scratch app's environment to the test's pid: the process is a window host.
const HOST: &str = "PERSI_LAYOUT_HOST";
/// The one test of this file; a host runs it too, in host mode.
const TEST: &str = "layout_arranges_places_and_picks_scratch_windows";
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// What a host prints for each window it opened: this, the handle and the title.
const OPENED: &str = "scratch-layout-window ";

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
                own_windows_ordinary: false,
            },
        );
        Helper {
            runtime,
            records,
            kept: VecDeque::new(),
            next: 0,
        }
    }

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
        if shown["elements"].is_array() {
            shown["elements"] = "...".into();
        }
        println!("record: {shown}");
        self.kept.push_back(v);
        true
    }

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

    fn call(&mut self, request: Value) -> Value {
        let id = self.send(request);
        self.find(Duration::from_secs(10), |v| v["id"] == id)
            .unwrap_or_else(|| panic!("no reply to request {id}"))
    }

    fn observe(&mut self) -> Value {
        let v = self.call(json!({"op": "observe", "elements": false}));
        assert!(v["obs"].is_string(), "the frame was withheld: {v}");
        v
    }

    fn act(&mut self, obs: &Value, command: Value) -> Value {
        self.call(json!({"op": "act", "obs": obs, "command": command, "dryRun": false}))
    }
}

// ---------------------------------------------------------------------------------------------
// Scratch apps

/// One scratch app: a copy of this binary in host mode.
struct App {
    child: Child,
    stdin: Option<ChildStdin>,
    lines: Receiver<String>,
    /// Its app id, as the helper names it.
    id: &'static str,
}

impl App {
    fn start(exe: &Path, id: &'static str) -> App {
        let mut child = Command::new(exe)
            .args([
                TEST,
                "--exact",
                "--ignored",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(HOST, std::process::id().to_string())
            .env(FLAG, "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .expect("start a scratch app");
        let out = child.stdout.take().unwrap();
        let (tx, lines) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        App {
            stdin: child.stdin.take(),
            child,
            lines,
            id,
        }
    }

    fn tell(&mut self, line: &str) {
        let stdin = self.stdin.as_mut().expect("the app is running");
        writeln!(stdin, "{line}").unwrap();
        stdin.flush().unwrap();
    }

    /// Opens a window with this title at this visible place; returns its handle.
    fn open(&mut self, title: &str, r: Rect) -> HWND {
        self.open_as("open", title, r)
    }

    /// Opens a window of the console class (`ConsoleWindowClass`, as `python.exe` or `ssh.exe`
    /// own in a console) without activating it; returns its handle.
    fn console(&mut self, title: &str, r: Rect) -> HWND {
        self.open_as("console", title, r)
    }

    fn open_as(&mut self, kind: &str, title: &str, r: Rect) -> HWND {
        self.tell(&format!(
            "{kind} {} {} {} {} {title}",
            r.left,
            r.top,
            r.width(),
            r.height()
        ));
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let line = self
                .lines
                .recv_timeout(left)
                .unwrap_or_else(|_| panic!("{} opened no window {title}", self.id));
            // libtest may print its own `test ... ` before the first line on the same line.
            if let Some((_, rest)) = line.split_once(OPENED)
                && let Some((h, t)) = rest.split_once(' ')
                && t == title
            {
                let h: isize = h.parse().unwrap();
                println!("scratch: {} opened {title}", self.id);
                return HWND(h as *mut _);
            }
        }
    }
}

impl Drop for App {
    fn drop(&mut self) {
        // The end of stdin closes its windows and ends it; a stuck one is ended.
        drop(self.stdin.take());
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Copies of this binary under the two scratch app names, in a folder of their own.
struct Copies {
    folder: PathBuf,
}

impl Copies {
    fn make() -> Copies {
        let me = std::env::current_exe().expect("this test's path");
        let folder = std::env::temp_dir().join(format!("scratch-layout-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        for name in ["scratch-layout-a.exe", "scratch-layout-b.exe"] {
            std::fs::copy(&me, folder.join(name)).expect("copy the scratch app");
        }
        Copies { folder }
    }

    fn exe(&self, name: &str) -> PathBuf {
        self.folder.join(name)
    }
}

impl Drop for Copies {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

// ---------------------------------------------------------------------------------------------
// Host mode: the scratch app itself

unsafe extern "system" fn host_proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    if msg == WM_DESTROY {
        // SAFETY: ends this window thread's message loop.
        unsafe { PostQuitMessage(0) };
        return LRESULT(0);
    }
    // SAFETY: default handling, the caption hit test included.
    unsafe { DefWindowProcW(hwnd, msg, w, l) }
}

/// One plain overlapped window on its own thread, its window rectangle at `r` (its visible
/// frame is a little smaller: the invisible resize border). A `console` window has the console
/// class (one per host: a class registers once) and is shown without being activated, so the
/// front stays where it is.
fn host_window(title: &str, r: Rect, console: bool) -> isize {
    static COUNT: AtomicU32 = AtomicU32::new(0);
    let n = COUNT.fetch_add(1, Ordering::SeqCst);
    let title = title.to_string();
    let (send, recv) = mpsc::channel();
    std::thread::spawn(move || {
        // SAFETY: window creation and the message loop on this thread; the strings outlive the
        // calls.
        unsafe {
            let module = GetModuleHandleW(None).unwrap();
            let name = if console {
                "ConsoleWindowClass".to_string()
            } else {
                format!("PersiLayoutScratch{n}")
            };
            let class: Vec<u16> = format!("{name}\0").encode_utf16().collect();
            let text: Vec<u16> = format!("{title}\0").encode_utf16().collect();
            let wc = WNDCLASSW {
                lpfnWndProc: Some(host_proc),
                hInstance: module.into(),
                lpszClassName: PCWSTR(class.as_ptr()),
                hbrBackground: CreateSolidBrush(COLORREF(0x0030_6090 + n * 0x0010_1010)),
                ..Default::default()
            };
            assert_ne!(RegisterClassW(&wc), 0, "register the scratch class {name}");
            let shown = if console {
                WS_OVERLAPPEDWINDOW
            } else {
                WS_OVERLAPPEDWINDOW | WS_VISIBLE
            };
            let window = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                PCWSTR(class.as_ptr()),
                PCWSTR(text.as_ptr()),
                shown,
                r.left,
                r.top,
                r.width(),
                r.height(),
                None,
                None,
                Some(module.into()),
                None,
            )
            .unwrap();
            if console {
                let _ = ShowWindow(window, SW_SHOWNOACTIVATE);
            } else {
                let _ = SetForegroundWindow(window);
            }
            send.send(window.0 as isize).unwrap();
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    });
    recv.recv_timeout(Duration::from_secs(10)).unwrap()
}

/// Host mode: opens and closes windows as the test says on stdin, until stdin ends.
fn host(parent: &str) {
    let parent: u32 = parent.parse().expect("the test's pid");
    assert_ne!(parent, std::process::id(), "a host is a process of its own");
    // SAFETY: a plain process setting, as real apps declare in their manifests.
    let _ = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    let mut opened: Vec<isize> = Vec::new();
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        let mut parts = line.splitn(6, ' ');
        match parts.next() {
            Some(kind @ ("open" | "console")) => {
                let mut n = || parts.next().and_then(|s| s.parse::<i32>().ok()).unwrap();
                let r = Rect::new(n(), n(), n(), n());
                let title = parts.next().unwrap_or("Layout window").to_string();
                let h = host_window(&title, r, kind == "console");
                opened.push(h);
                println!("\n{OPENED}{h} {title}");
            }
            Some("close") => {
                if let Some(h) = parts.next().and_then(|s| s.parse::<isize>().ok()) {
                    // SAFETY: asks the window's thread to close it.
                    let _ = unsafe {
                        PostMessageW(Some(HWND(h as *mut _)), WM_CLOSE, WPARAM(0), LPARAM(0))
                    };
                }
            }
            _ => {}
        }
    }
    for h in opened {
        // SAFETY: asks each window's thread to close it.
        let _ = unsafe { PostMessageW(Some(HWND(h as *mut _)), WM_CLOSE, WPARAM(0), LPARAM(0)) };
    }
}

// ---------------------------------------------------------------------------------------------
// Reading the desktop, independently of the helper

fn wait_until(what: &str, within: Duration, check: impl Fn() -> bool) {
    let deadline = Instant::now() + within;
    while !check() {
        assert!(Instant::now() < deadline, "{what} never happened");
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// A window's visible frame, read from DWM.
fn visible(h: HWND) -> Rect {
    let mut r = RECT::default();
    // SAFETY: `r` is a RECT and the size passed is its size.
    unsafe {
        DwmGetWindowAttribute(
            h,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut r as *mut RECT as *mut _,
            size_of::<RECT>() as u32,
        )
    }
    .expect("read the visible frame");
    Rect {
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
    }
}

/// The work area of the display that holds the window.
fn work(h: HWND) -> Rect {
    // SAFETY: a plain query.
    let monitor = unsafe { MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST) };
    displays::describe(monitor)
        .expect("the window's display")
        .work
}

fn front() -> HWND {
    // SAFETY: no arguments.
    unsafe { GetForegroundWindow() }
}

fn assert_frame(what: &str, h: HWND, goal: Rect) {
    let got = visible(h);
    println!("frame: {what} {got:?}, goal {goal:?}");
    assert!(
        layout::matches(&got, &goal, 1),
        "{what}: the visible frame {got:?} is not within 1 px of {goal:?}"
    );
}

/// A person's click: before the session starts only, so no hook counts it.
fn person_click(p: (i32, i32)) {
    let s = input::screen();
    let (x, y) = (
        input::normalized(p.0, s.left, s.width),
        input::normalized(p.1, s.top, s.height),
    );
    let mouse = |flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32| INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                dwFlags: flags,
                ..Default::default()
            },
        },
    };
    let events = [
        mouse(
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
            x,
            y,
        ),
        mouse(MOUSEEVENTF_LEFTDOWN, 0, 0),
        mouse(MOUSEEVENTF_LEFTUP, 0, 0),
    ];
    // SAFETY: fully built INPUT records.
    let sent = unsafe { SendInput(&events, size_of::<INPUT>() as i32) };
    assert_eq!(sent as usize, events.len(), "SendInput was blocked");
}

/// Brings a scratch window forward before the session starts: its own app asked already, and
/// Windows may refuse that, so a person's click on its caption does it then.
fn bring_front_before_start(h: HWND) {
    let deadline = Instant::now() + Duration::from_secs(1);
    while Instant::now() < deadline && front() != h {
        std::thread::sleep(Duration::from_millis(10));
    }
    if front() == h {
        return;
    }
    let f = visible(h);
    let p = (f.left + f.width() / 2, f.top + 10);
    // SAFETY: plain window queries.
    let root = unsafe { GetAncestor(WindowFromPoint(POINT { x: p.0, y: p.1 }), GA_ROOT) };
    assert_eq!(root, h, "the scratch window's caption is covered at {p:?}");
    person_click(p);
    wait_until(
        "the scratch window in front",
        Duration::from_secs(3),
        || front() == h,
    );
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

// ---------------------------------------------------------------------------------------------
// The test

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn layout_arranges_places_and_picks_scratch_windows() {
    if let Ok(parent) = std::env::var(HOST) {
        // A host runs only under a test that passed the desktop guard and set the flag for it.
        assert_eq!(
            std::env::var(FLAG).as_deref(),
            Ok("1"),
            "{FLAG}=1 is required"
        );
        return host(&parent);
    }
    require_desktop();
    let copies = Copies::make();
    let mut a = App::start(&copies.exe("scratch-layout-a.exe"), "scratch-layout-a.exe");
    let mut b = App::start(&copies.exe("scratch-layout-b.exe"), "scratch-layout-b.exe");
    let b1 = b.open("Layout window B1", Rect::new(560, 80, 400, 300));
    let a1 = a.open("Layout window A1", Rect::new(80, 80, 400, 300));
    bring_front_before_start(a1);
    let area = work(a1);
    println!("display: work area {area:?}");
    // The name an executable gives itself, as listings carry it, read from one on disk.
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    let shell = winlist::file_description(&format!(r"{root}\explorer.exe"));
    println!("names: explorer.exe gives itself {shell:?}");
    assert!(
        shell.as_deref().is_some_and(|s| !s.trim().is_empty()),
        "no FileDescription was read from explorer.exe"
    );

    let mut h = Helper::new();
    let hello = h.call(json!({"op": "hello", "version": 7, "mode": "act"}));
    assert_eq!(hello["platform"], "windows", "{hello}");
    let caps = hello["capabilities"].to_string();
    for cap in ["\"place\"", "\"windowTargets\""] {
        assert!(caps.contains(cap), "hello must list {cap}: {caps}");
    }
    let started = h.call(json!({
        "op": "start", "mode": "act", "speak": false, "recipients": ["Persi"],
        "share": {"kind": "screen"}
    }));
    assert_eq!(started["started"], true, "{started}");

    // Split: the front app on the left, the other on the right, read back within 1 px.
    let seen = h.observe();
    assert_eq!(seen["app"]["bundleId"], a.id, "{}", seen["app"]);
    let asked = Instant::now();
    let split = h.act(
        &seen["obs"],
        json!({"verb": "arrange", "layout": "pair", "apps": ["Scratch-layout-a", "Scratch layout b"]}),
    );
    let took = asked.elapsed();
    assert_eq!(split["outcome"], "done", "{split}");
    println!("timing: split {:.1} ms (target 190 ms)", ms(took));
    let (left, right) = layout::halves(area);
    assert_frame("A1 left half", a1, left);
    assert_frame("B1 right half", b1, right);

    // Maximize, then put it back.
    let seen = h.observe();
    let full = h.act(&seen["obs"], json!({"verb": "window", "action": "full"}));
    assert_eq!(full["outcome"], "done", "{full}");
    // SAFETY: a plain query.
    assert!(unsafe { IsZoomed(a1) }.as_bool(), "A1 is maximized");
    assert!(layout::covers(&visible(a1), &area), "{:?}", visible(a1));
    let seen = h.observe();
    let back = h.act(&seen["obs"], json!({"verb": "window", "action": "restore"}));
    assert_eq!(back["outcome"], "done", "{back}");
    // SAFETY: a plain query.
    assert!(!unsafe { IsZoomed(a1) }.as_bool(), "A1 is restored");
    assert_frame("A1 restored", a1, left);

    // The listing: both scratch apps, the front one first, never a title.
    let listed = h.call(json!({"op": "windowTargets"}));
    let ticket = listed["id"].as_i64().unwrap();
    let text = listed.to_string();
    assert!(
        !text.contains("Layout window") && !text.contains("title"),
        "{listed}"
    );
    let windows = listed["windows"].as_array().expect("a listing");
    let entry = |app: &str| {
        windows
            .iter()
            .find(|w| w["app"]["bundleId"] == app)
            .unwrap_or_else(|| panic!("{app} is not listed: {listed}"))
    };
    assert_eq!(windows[0]["app"]["bundleId"], a.id, "the front app leads");
    assert_eq!(entry(a.id)["windowId"], winlist::window_id(a1.0 as isize));
    assert_eq!(entry(b.id)["windowId"], winlist::window_id(b1.0 as isize));
    assert_eq!(entry(b.id)["more"], false);
    assert_eq!(listed["persi"], false);
    // The scratch apps' executables give themselves no name: their file names stand in.
    assert_eq!(entry(a.id)["app"]["name"], "Scratch-layout-a", "{listed}");
    assert_eq!(entry(b.id)["app"]["name"], "Scratch-layout-b", "{listed}");

    // Pick the back app: it comes forward.
    let picked = h.call(json!({
        "op": "selectWindow", "ticket": ticket, "target": winlist::window_id(b1.0 as isize)
    }));
    assert_eq!(picked["selected"], true, "{picked}");
    assert_eq!(front(), b1, "B1 is in front");
    // A ticket is one pick.
    let again = h.call(json!({
        "op": "selectWindow", "ticket": ticket, "target": winlist::window_id(a1.0 as isize)
    }));
    assert_eq!(again["selected"], false, "{again}");
    // A ticket older than its life selects nothing.
    let listed = h.call(json!({"op": "windowTargets"}));
    assert_eq!(listed["windows"][0]["app"]["bundleId"], b.id, "{listed}");
    winlist::advance_ticket_clock(winlist::TICKET_LIFE + Duration::from_secs(1));
    let late = h.call(json!({
        "op": "selectWindow", "ticket": listed["id"], "target": winlist::window_id(a1.0 as isize)
    }));
    assert_eq!(late["selected"], false, "{late}");
    assert_eq!(front(), b1, "nothing moved forward");

    // Four windows in quarters, two of each app, each picked by its title.
    let a2 = a.open("Layout window A2", Rect::new(200, 200, 360, 260));
    let b2 = b.open("Layout window B2", Rect::new(300, 260, 360, 260));
    let seen = h.observe();
    let quarter = |name: &str| {
        let layout::Slot::Part(f) = layout::Slot::parse(&json!(name)).unwrap() else {
            panic!("{name}")
        };
        layout::slot_rect(f, area)
    };
    let target = |app: &str, title: &str, slot: &str| json!({"bundleId": app, "title": title, "slot": slot, "display": "same"});
    let targets = json!([
        target(a.id, "Layout window A1", "top-left"),
        target(a.id, "Layout window A2", "top-right"),
        target(b.id, "Layout window B1", "bottom-left"),
        target(b.id, "Layout window B2", "bottom-right"),
    ]);
    let dry = h.call(json!({
        "op": "act", "obs": seen["obs"], "command": {"verb": "place", "targets": targets}, "dryRun": true
    }));
    assert_eq!(
        (dry["outcome"].as_str(), dry["reason"].as_str()),
        (Some("done"), Some("would_place")),
        "{dry}"
    );
    let seen = h.observe();
    let asked = Instant::now();
    let placed = h.act(&seen["obs"], json!({"verb": "place", "targets": targets}));
    println!("timing: place 4 windows {:.1} ms", ms(asked.elapsed()));
    assert_eq!(placed["outcome"], "done", "{placed}");
    assert!(
        placed.get("reason").is_none(),
        "nothing was clamped: {placed}"
    );
    assert_frame("A1 top left", a1, quarter("top-left"));
    assert_frame("A2 top right", a2, quarter("top-right"));
    assert_frame("B1 bottom left", b1, quarter("bottom-left"));
    assert_frame("B2 bottom right", b2, quarter("bottom-right"));

    // A minimized window is never placed. One not in front, so the front stays put.
    let (hidden, app, title) = if front() == b2 {
        (a2, a.id, "Layout window A2")
    } else {
        (b2, b.id, "Layout window B2")
    };
    // SAFETY: an asynchronous request on a scratch window; it activates nothing else.
    let _ = unsafe { ShowWindowAsync(hidden, SW_SHOWMINNOACTIVE) };
    // SAFETY: a plain query.
    wait_until("the window minimized", Duration::from_secs(3), || {
        unsafe { IsIconic(hidden) }.as_bool()
    });
    let seen = h.observe();
    let refused = h.act(
        &seen["obs"],
        json!({"verb": "place", "targets": [target(app, title, "fill")]}),
    );
    assert_eq!(
        (refused["outcome"].as_str(), refused["reason"].as_str()),
        (Some("refused"), Some("layout_windows")),
        "{refused}"
    );

    // A console window is a terminal whatever process owns it (`python.exe` in a console owns
    // one under its own name): never listed, never moved. Shown without activation, so the
    // front stays put.
    let held = front();
    let console = a.console("Layout console", Rect::new(140, 140, 360, 260));
    assert_eq!(front(), held, "the console window took the front");
    let resting = visible(console);
    let listed = h.call(json!({"op": "windowTargets"}));
    let console_id = winlist::window_id(console.0 as isize);
    assert!(
        listed["windows"]
            .as_array()
            .expect("a listing")
            .iter()
            .all(|w| w["windowId"] != console_id),
        "a console window was listed: {listed}"
    );
    let seen = h.observe();
    let refused = h.act(
        &seen["obs"],
        json!({"verb": "place", "targets": [target(a.id, "Layout console", "fill")]}),
    );
    assert_eq!(
        (refused["outcome"].as_str(), refused["reason"].as_str()),
        (Some("refused"), Some("terminal")),
        "{refused}"
    );
    assert_eq!(visible(console), resting, "the console window moved");
    assert_eq!(front(), held, "the front moved");

    // The stop releases everything.
    h.runtime.stopper().stop("pipe_closed");
    let stop = h
        .find(Duration::from_secs(3), |v| v["event"] == "stop")
        .expect("a stop event");
    assert_eq!(stop["released"], true, "{stop}");
    drop(a);
    drop(b);
    drop(copies);
}
