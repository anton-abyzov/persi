//! T-11 on a real Windows desktop: the safety rules of a running session. A focused password
//! field withholds the frame and refuses every key (`secure_input`); Persi's own windows are never
//! seen or driven; a terminal may be seen but never clicked or typed into; the integrity level
//! check fails closed; the input desktop, the session and the permission report read as this
//! desktop is; a lock, sleep or user switch message ends the session through the one stop; and
//! the Windows build reads as Windows records it, with an older build refused (parity row 1).
//!
//! It needs an interactive desktop, so it is ignored by a plain `cargo test`. The CI step runs it
//! with `PERSI_JARVIS_DESKTOP_E2E=1` and `--ignored`, and it fails, never passes, when the flag,
//! the interactive session or the input desktop is missing (increment 1954, D-14).
//!
//! Not provable on CI, so not here: an administrator window above this process (CI runs as
//! administrator with UAC off), the UAC secure desktop, a real lock, sleep or user switch,
//! mixed DPI, and a physical Escape.
#![cfg(windows)]

use persi_live_control::displays::{self, Display};
use persi_live_control::mask::{self, Policy};
use persi_live_control::protocol::{self, Platform, encode};
use persi_live_control::runtime::{Options, Runtime, Sink};
use persi_live_control::session::{self, Signal};
use persi_live_control::{access, input, integrity, os};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::os::windows::process::CommandExt;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::ClientToScreen;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Registry::{HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RegGetValueW};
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
use windows::Win32::UI::Input::KeyboardAndMouse::{
    INPUT, INPUT_0, INPUT_MOUSE, MOUSE_EVENT_FLAGS, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_VIRTUALDESK, MOUSEINPUT, SendInput,
};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, CreateWindowExW, DefWindowProcW, DispatchMessageW, ES_AUTOHSCROLL,
    EnumWindows, FindWindowW, GUITHREADINFO, GetClientRect, GetForegroundWindow, GetGUIThreadInfo,
    GetMessageW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible, MSG,
    PostMessageW, PostQuitMessage, RegisterClassW, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER,
    SendMessageW, SetForegroundWindow, SetWindowPos, TranslateMessage, WINDOW_EX_STYLE,
    WINDOW_STYLE, WM_CLOSE, WM_DESTROY, WM_GETTEXTLENGTH, WNDCLASSW, WS_BORDER, WS_CHILD,
    WS_EX_TOPMOST, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
};
use windows::core::{BOOL, PCWSTR, w};

const FLAG: &str = "PERSI_JARVIS_DESKTOP_E2E";
/// `ES_PASSWORD`: the edit shows dots and UI Automation reads it as a password field.
const ES_PASSWORD: u32 = 0x0020;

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

struct Wire(Mutex<Sender<Vec<u8>>>);

impl Sink for Wire {
    fn send(&self, record: Vec<u8>) {
        let _ = self.0.lock().unwrap().send(record);
    }

    fn flush(&self, _: Duration) -> bool {
        true
    }
}

struct Helper {
    runtime: Runtime,
    records: Receiver<Vec<u8>>,
    kept: VecDeque<Value>,
    exits: Arc<Mutex<Vec<Instant>>>,
    next: i64,
}

impl Helper {
    /// `own_windows_ordinary`: this process's windows count as an ordinary app's. Off, they are
    /// Persi's own, as the helper's are.
    fn new(own_windows_ordinary: bool) -> Helper {
        let (tx, records) = mpsc::channel();
        let exits = Arc::new(Mutex::new(Vec::new()));
        let seen = exits.clone();
        let runtime = Runtime::new(
            Arc::new(Wire(Mutex::new(tx))),
            Box::new(move || seen.lock().unwrap().push(Instant::now())),
            Options {
                parent_pid: None,
                own_windows_ordinary,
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

    fn send(&mut self, mut request: Value) -> i64 {
        self.next += 1;
        request["id"] = self.next.into();
        let line = serde_json::to_vec(&request).unwrap();
        self.runtime.receive(&line);
        self.next
    }

    fn find(&mut self, within: Duration, pick: impl Fn(&Value) -> bool) -> Option<Value> {
        let deadline = Instant::now() + within;
        loop {
            if let Some(i) = self.kept.iter().position(&pick) {
                return self.kept.remove(i);
            }
            let left = deadline.saturating_duration_since(Instant::now());
            let Ok(record) = self.records.recv_timeout(left) else {
                return None;
            };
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
        }
    }

    fn call(&mut self, request: Value) -> Value {
        let id = self.send(request);
        self.find(Duration::from_secs(10), |v| v["id"] == id)
            .unwrap_or_else(|| panic!("no reply to request {id}"))
    }

    fn event(&mut self, name: &str, within: Duration) -> Value {
        self.find(within, |v| v["event"] == name)
            .unwrap_or_else(|| panic!("no {name} event within {within:?}"))
    }

    fn hello_and_start(&mut self) {
        let hello = self.call(json!({"op": "hello", "version": 7, "mode": "act"}));
        assert_eq!(hello["platform"], "windows", "{hello}");
        let started = self.call(json!({
            "op": "start", "mode": "act", "speak": false, "recipients": ["Persi"],
            "share": {"kind": "screen"}
        }));
        assert_eq!(started["started"], true, "{started}");
    }

    fn act(&mut self, obs: &Value, command: Value) -> Value {
        self.call(json!({"op": "act", "obs": obs, "command": command, "dryRun": false}))
    }

    /// Stops through the one stop path and waits until hooks, input and overlays are gone.
    fn stop(&mut self) {
        self.runtime.stopper().stop("pipe_closed");
        let stop = self.event("stop", Duration::from_secs(2));
        assert_eq!(stop["released"], true, "{stop}");
        assert!(!self.runtime.running());
    }
}

// ---------------------------------------------------------------------------------------------
// Windows of this test

/// A topmost window with a plain edit over its top half and a password edit below it, closed
/// when dropped, so a failing test never leaves it over the next one.
struct Scratch {
    window: HWND,
    plain: HWND,
    secret: HWND,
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

fn scratch() -> Scratch {
    static COUNT: AtomicU32 = AtomicU32::new(0);
    let n = COUNT.fetch_add(1, Ordering::SeqCst);
    let (send, recv) = mpsc::channel();
    std::thread::spawn(move || {
        // SAFETY: window creation and the message loop on this thread; the strings outlive the
        // calls.
        unsafe {
            let module = GetModuleHandleW(None).unwrap();
            let class: Vec<u16> = format!("PersiJarvisSafetyScratch{n}\0")
                .encode_utf16()
                .collect();
            let wc = WNDCLASSW {
                lpfnWndProc: Some(scratch_proc),
                hInstance: module.into(),
                lpszClassName: PCWSTR(class.as_ptr()),
                ..Default::default()
            };
            assert_ne!(RegisterClassW(&wc), 0, "register the scratch class");
            let window = CreateWindowExW(
                WS_EX_TOPMOST,
                PCWSTR(class.as_ptr()),
                w!("Persi Jarvis safety test"),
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
            let edit = |style: u32, top: i32| {
                CreateWindowExW(
                    WINDOW_EX_STYLE(0),
                    w!("EDIT"),
                    w!(""),
                    WS_CHILD | WS_VISIBLE | WS_BORDER | WINDOW_STYLE(style),
                    20,
                    top,
                    client.right - 40,
                    40,
                    Some(window),
                    None,
                    Some(module.into()),
                    None,
                )
                .unwrap()
            };
            let plain = edit(ES_AUTOHSCROLL as u32, 40);
            let secret = edit(ES_AUTOHSCROLL as u32 | ES_PASSWORD, 200);
            let _ = SetForegroundWindow(window);
            send.send(Scratch {
                window,
                plain,
                secret,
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
    front(s.window, s.title_bar());
    s
}

impl Scratch {
    fn focus(&self) -> HWND {
        let mut info = GUITHREADINFO {
            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        // SAFETY: reads the scratch thread's focus.
        unsafe { GetGUIThreadInfo(self.thread, &mut info) }.unwrap();
        info.hwndFocus
    }

    /// The centre of a child window, in physical screen pixels.
    fn centre(&self, child: HWND) -> (i32, i32) {
        let mut client = RECT::default();
        let mut origin = POINT::default();
        // SAFETY: plain geometry reads.
        unsafe {
            GetClientRect(child, &mut client).unwrap();
            let _ = ClientToScreen(child, &mut origin);
        }
        (origin.x + client.right / 2, origin.y + client.bottom / 2)
    }

    fn title_bar(&self) -> (i32, i32) {
        title_bar(self.window)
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

/// A console window of its own whose title holds a marker, ended with everything it started
/// when dropped, so a failing test never leaves it behind.
struct Console {
    child: std::process::Child,
    window: HWND,
}

impl Console {
    fn open(marker: &str) -> Console {
        const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
        // The test's own stdin is not a console on CI, so a `cmd /k` would read its end and
        // close at once. This one names its window and then stays open without reading
        // anything.
        let child = std::process::Command::new("cmd.exe")
            .raw_arg(format!("/c \"title {marker} & ping -n 60 127.0.0.1 >nul\""))
            .creation_flags(CREATE_NEW_CONSOLE)
            .spawn()
            .expect("start a console");
        let mut console = Console {
            child,
            window: HWND::default(),
        };
        wait_until("the console window", Duration::from_secs(10), || {
            window_titled(marker).is_some()
        });
        console.window = window_titled(marker).expect("the console window");
        console
    }

    /// Still running: nothing typed into it ended it.
    fn running(&mut self) -> bool {
        self.child.try_wait().expect("read the console").is_none()
    }
}

impl Drop for Console {
    fn drop(&mut self) {
        // The whole tree: the `ping` it runs keeps the window open after `cmd` alone ends.
        let _ = std::process::Command::new("taskkill")
            .args(["/T", "/F", "/PID", &self.child.id().to_string()])
            .output();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Brings `window` in front with no input at all, as the helper's typing field does: the
/// calling thread borrows the input of the thread in front for the call. A click would count
/// as the person's and end every later act with `person_input`.
fn front_without_input(window: HWND) {
    // SAFETY: plain window and thread calls; the input attachment is undone before return.
    unsafe {
        let ahead = GetForegroundWindow();
        let theirs = GetWindowThreadProcessId(ahead, None);
        let mine = GetCurrentThreadId();
        let attached =
            theirs != 0 && theirs != mine && AttachThreadInput(mine, theirs, true).as_bool();
        let _ = BringWindowToTop(window);
        let _ = SetForegroundWindow(window);
        if attached {
            let _ = AttachThreadInput(mine, theirs, false);
        }
    }
    let ahead = || {
        // SAFETY: a plain read.
        unsafe { GetForegroundWindow() == window }
    };
    wait_until(
        "the window in front, with no input",
        Duration::from_secs(3),
        ahead,
    );
}

fn text_len(edit: HWND) -> usize {
    // SAFETY: a cross-thread read of a window in this process.
    unsafe { SendMessageW(edit, WM_GETTEXTLENGTH, None, None).0 as usize }
}

fn title_bar(window: HWND) -> (i32, i32) {
    let mut rect = RECT::default();
    // SAFETY: a plain geometry read.
    unsafe { GetWindowRect(window, &mut rect) }.unwrap();
    ((rect.left + rect.right) / 2, rect.top + 12)
}

/// Brings `window` in front; when Windows refuses the request, with a person's click on its
/// title bar.
fn front(window: HWND, title: (i32, i32)) {
    // SAFETY: plain reads.
    let ahead = || unsafe { GetForegroundWindow() == window };
    let deadline = Instant::now() + Duration::from_secs(1);
    while !ahead() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    if !ahead() {
        untagged_click(title);
    }
    wait_until("the window in front", Duration::from_secs(3), ahead);
}

fn wait_until(what: &str, within: Duration, check: impl Fn() -> bool) {
    let deadline = Instant::now() + within;
    while !check() {
        assert!(Instant::now() < deadline, "{what} never happened");
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Waits up to 3 s for the stop's teardown to drop hooks, input and overlays, and prints how
/// long it took from `since`; when it never ends, says what the teardown still waits for.
fn wait_torn_down(runtime: &Runtime, since: Instant) {
    let deadline = Instant::now() + Duration::from_secs(3);
    while runtime.running() {
        if Instant::now() >= deadline {
            panic!(
                "the session torn down never happened: the teardown waits for {}",
                runtime
                    .tearing_down()
                    .unwrap_or_else(|| "nothing it names (it has not begun)".into())
            );
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    println!(
        "timing: stop to teardown {:.1} ms",
        since.elapsed().as_secs_f64() * 1000.0
    );
}

fn display() -> Display {
    displays::current().expect("a display")
}

fn frame_point(d: &Display, p: (i32, i32)) -> (u32, u32) {
    d.frame_map()
        .to_frame(p.0, p.1)
        .expect("the point is on the display")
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

/// A person's click: not tagged.
fn untagged_click(p: (i32, i32)) {
    let s = input::screen();
    let (x, y) = (
        input::normalized(p.0, s.left, s.width),
        input::normalized(p.1, s.top, s.height),
    );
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
    let sent = unsafe { SendInput(&events, std::mem::size_of::<INPUT>() as i32) };
    assert_eq!(sent as usize, events.len(), "SendInput was blocked");
}

fn window_text(hwnd: HWND) -> String {
    let mut buf = [0u16; 256];
    // SAFETY: the buffer outlives the call.
    let n = unsafe { GetWindowTextW(hwnd, &mut buf) };
    String::from_utf16_lossy(&buf[..n.clamp(0, 256) as usize])
}

/// The visible top-level window whose title holds `marker`.
fn window_titled(marker: &str) -> Option<HWND> {
    struct Search<'a> {
        marker: &'a str,
        found: Option<HWND>,
    }
    unsafe extern "system" fn visit(hwnd: HWND, l: LPARAM) -> BOOL {
        // SAFETY: `l` is the address of the `Search` below, alive for the whole enumeration.
        let search = unsafe { &mut *(l.0 as *mut Search) };
        // SAFETY: a plain read.
        if unsafe { IsWindowVisible(hwnd) }.as_bool() && window_text(hwnd).contains(search.marker) {
            search.found = Some(hwnd);
            return BOOL(0);
        }
        BOOL(1)
    }
    let mut search = Search {
        marker,
        found: None,
    };
    // SAFETY: the callback reads `search` only during the call.
    let _ = unsafe { EnumWindows(Some(visit), LPARAM(&mut search as *mut Search as isize)) };
    search.found
}

// ---------------------------------------------------------------------------------------------
// Tests

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn a_password_field_withholds_the_frame_and_refuses_every_key() {
    require_desktop();
    let s = scratch();
    let mut h = Helper::new(true);
    h.hello_and_start();
    let d = display();
    let seen = h.call(json!({"op": "observe", "elements": false}));
    let obs = seen["obs"].clone();
    assert!(obs.is_string(), "{seen}");

    // A click may move focus into the password field: a pointer step types nothing.
    let (sx, sy) = frame_point(&d, s.centre(s.secret));
    let reply = h.act(
        &obs,
        json!({"verb": "click", "x": sx, "y": sy, "button": "left", "count": 1}),
    );
    assert_eq!(reply["outcome"], "done", "{reply}");
    wait_until(
        "focus in the password field",
        Duration::from_secs(1),
        || s.focus() == s.secret,
    );

    // While it has focus: no frame, no facts, and every key refused `secure_input`. The field
    // is the front app's own, so no background holder is named (`secure_input_held`).
    let withheld = h.call(json!({"op": "observe", "elements": true}));
    assert_eq!(withheld["withheld"], "secure_input", "{withheld}");
    let facts = h.call(json!({"op": "facts"}));
    assert_eq!(facts["withheld"], "secure_input", "{facts}");
    for command in [
        json!({"verb": "type", "text": "hunter2"}),
        json!({"verb": "press", "keys": ["enter"]}),
    ] {
        let reply = h.act(&obs, command);
        assert_eq!(
            (reply["outcome"].as_str(), reply["reason"].as_str()),
            (Some("refused"), Some("secure_input")),
            "{reply}"
        );
        assert!(reply.get("holder").is_none(), "{reply}");
    }
    assert_eq!(text_len(s.secret), 0, "a key reached the password field");

    // A click out of it is allowed; the frame comes back.
    let (px, py) = frame_point(&d, s.centre(s.plain));
    let reply = h.act(
        &obs,
        json!({"verb": "click", "x": px, "y": py, "button": "left", "count": 1}),
    );
    assert_eq!(reply["outcome"], "done", "{reply}");
    wait_until("focus in the plain field", Duration::from_secs(1), || {
        s.focus() == s.plain
    });
    let again = h.call(json!({"op": "observe", "elements": false}));
    assert!(again["obs"].is_string(), "{again}");
    h.stop();
    s.close();
}

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn persi_and_its_helper_are_never_seen_or_driven() {
    require_desktop();
    // Persi's window (this process's, topmost) and another app's console in front, set up
    // before the session starts so no click of the setup counts as the person's.
    let s = scratch();
    let mut console = Console::open("PersiJarvisOwnWindowsTest");
    // Its title bar clear of Persi's window, for `front`'s click when Windows refuses the call.
    // SAFETY: a plain move of a window on this desktop.
    let _ = unsafe {
        SetWindowPos(
            console.window,
            None,
            0,
            0,
            0,
            0,
            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
        )
    };
    front(console.window, title_bar(console.window));
    // As in the helper: this process's windows are Persi's own.
    let mut h = Helper::new(false);
    h.hello_and_start();
    let seen = h.call(json!({"op": "observe", "elements": false}));
    let obs = seen["obs"].clone();
    assert!(obs.is_string(), "another app in front may be seen: {seen}");
    let d = display();

    // Another app in front: a pointer step over Persi's window is refused, a move included.
    let (px, py) = frame_point(&d, s.centre(s.plain));
    for command in [
        json!({"verb": "click", "x": px, "y": py, "button": "left", "count": 1}),
        json!({"verb": "click", "x": px, "y": py, "button": "right", "count": 2}),
        json!({"verb": "scroll", "x": px, "y": py, "dx": 0, "dy": 120}),
        json!({"verb": "move", "x": px, "y": py}),
    ] {
        let reply = h.act(&obs, command.clone());
        assert_eq!(
            (reply["outcome"].as_str(), reply["reason"].as_str()),
            (Some("refused"), Some("persi_target")),
            "{command}: {reply}"
        );
    }

    // Persi in front: every act on that look is refused before it posts, keys, pointer steps
    // anywhere and window moves alike.
    front_without_input(s.window);
    let mut rect = RECT::default();
    // SAFETY: a plain geometry read.
    unsafe { GetWindowRect(console.window, &mut rect) }.unwrap();
    // Inside the console and clear of Persi's window, which starts at (120, 120).
    let (cx, cy) = frame_point(&d, (rect.left.max(0) + 40, rect.top.max(0) + 60));
    for command in [
        json!({"verb": "type", "text": "hunter2"}),
        json!({"verb": "press", "keys": ["enter"]}),
        json!({"verb": "press", "keys": ["ctrl", "w"]}),
        json!({"verb": "click", "x": px, "y": py, "button": "left", "count": 1}),
        json!({"verb": "click", "x": cx, "y": cy, "button": "left", "count": 1}),
        json!({"verb": "scroll", "x": cx, "y": cy, "dx": 0, "dy": -120}),
        json!({"verb": "window", "action": "bigger"}),
        json!({"verb": "window", "action": "exit"}),
        json!({"verb": "place", "targets": [
            {"bundleId": "notepad.exe", "title": null, "slot": "left", "display": "same"}
        ]}),
    ] {
        let reply = h.act(&obs, command.clone());
        assert_eq!(
            (reply["outcome"].as_str(), reply["reason"].as_str()),
            (Some("refused"), Some("persi_front")),
            "{command}: {reply}"
        );
    }
    assert_eq!(text_len(s.plain), 0, "a key reached Persi's window");
    assert_eq!(text_len(s.secret), 0, "a key reached Persi's window");
    // SAFETY: a plain read.
    let ahead = unsafe { GetForegroundWindow() };
    assert_eq!(ahead, s.window, "an act moved the front");
    assert!(console.running(), "the console ended: an act reached it");

    // Persi in front is never seen either: no frame and no facts.
    let seen = h.call(json!({"op": "observe", "elements": true}));
    assert_eq!(seen["withheld"], "persi_front", "{seen}");
    let facts = h.call(json!({"op": "facts"}));
    assert_eq!(facts["withheld"], "persi_front", "{facts}");
    // Its windows are masked from every frame by process, and by app id for Persi's apps.
    let own = std::process::id();
    let policy = Policy::helper(own, None);
    assert!(policy.masks(s.window.0 as isize, own, mask::app_id(own).as_deref()));
    for app in protocol::WINDOWS_PERSI_APP_IDS {
        assert!(policy.masks(0, 0, Some(app)), "{app} is not masked");
    }
    h.stop();
}

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn a_terminal_may_be_seen_but_never_clicked_or_typed_into() {
    require_desktop();
    let mut terminal = Console::open("PersiJarvisTerminalTest");
    let console = terminal.window;
    front(console, title_bar(console));
    let pid = integrity::window_pid(console).expect("the console's process");
    let app = mask::app_id(pid).unwrap_or_default();
    println!("terminal: the console window belongs to {app}");
    assert!(
        protocol::is_windows_terminal_app(&app),
        "{app} must count as a terminal"
    );

    let mut h = Helper::new(true);
    h.hello_and_start();
    let seen = h.call(json!({"op": "observe", "elements": false}));
    assert!(seen["obs"].is_string(), "a terminal may be seen: {seen}");
    assert_eq!(seen["app"]["bundleId"], app.as_str());
    let d = display();
    let mut rect = RECT::default();
    // SAFETY: a plain geometry read.
    unsafe { GetWindowRect(console, &mut rect) }.unwrap();
    let inside = ((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2);
    let (x, y) = frame_point(&d, inside);
    let obs = seen["obs"].clone();
    for command in [
        json!({"verb": "click", "x": x, "y": y, "button": "left", "count": 1}),
        json!({"verb": "type", "text": "exit"}),
        json!({"verb": "press", "keys": ["enter"]}),
    ] {
        let reply = h.act(&obs, command);
        assert_eq!(
            (reply["outcome"].as_str(), reply["reason"].as_str()),
            (Some("refused"), Some("terminal")),
            "{reply}"
        );
    }
    let moved = h.act(&obs, json!({"verb": "move", "x": x, "y": y}));
    assert_eq!(
        moved["outcome"], "done",
        "a move may go over a terminal: {moved}"
    );
    assert!(terminal.running(), "the console ended: a key reached it");
    h.stop();
}

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn integrity_desktop_session_and_permissions_read_as_this_desktop() {
    require_desktop();
    let own = integrity::own_level();
    println!(
        "integrity: this process {}",
        own.map(integrity::name).unwrap_or("unreadable")
    );
    assert!(own.is_some_and(|l| l >= integrity::MEDIUM), "{own:?}");
    assert_eq!(integrity::process_level(std::process::id()), own);
    assert!(
        !integrity::blocks(own, own),
        "an equal level must not block"
    );
    // The System process is above any user process, or unreadable: either way it blocks.
    let system = integrity::process_level(4);
    println!(
        "integrity: the System process {}",
        system.map(integrity::name).unwrap_or("unreadable")
    );
    assert!(integrity::blocks(own, system));
    let s = scratch();
    assert!(
        !integrity::blocks_window(s.window),
        "a window of this process"
    );
    s.close();

    assert_eq!(session::input_desktop().as_deref(), Some("Default"));
    assert!(session::on_default_desktop());
    assert!(session::session_id().is_some_and(|id| id != 0));

    let facts = access::facts();
    println!("permissions: {facts:?}");
    assert!(facts.capture_supported && facts.default_desktop);
    assert!(facts.automation_root, "UI Automation's root must read");
    assert!(facts.hooks, "both low level hooks must install");
    assert_eq!(
        access::report(),
        json!({
            "microphone": "missing", "speech": "notRequired", "screen": "granted",
            "accessibility": "granted", "inputMonitoring": "granted"
        })
    );
}

/// `CurrentBuildNumber` under `HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion`: the build
/// Windows records, which no compatibility shim changes.
fn registry_build() -> Option<u32> {
    let mut text = [0u16; 32];
    let mut size = std::mem::size_of_val(&text) as u32;
    // SAFETY: reads one string value into a local buffer of the size given.
    let read = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            w!("SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion"),
            w!("CurrentBuildNumber"),
            RRF_RT_REG_SZ,
            None,
            Some(text.as_mut_ptr().cast()),
            Some(&mut size),
        )
    };
    if read.0 != 0 {
        return None;
    }
    let units = (size as usize / 2).min(text.len());
    String::from_utf16_lossy(&text[..units])
        .trim_end_matches('\0')
        .parse()
        .ok()
}

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn the_real_windows_build_runs_the_helper_and_an_older_one_is_refused() {
    require_desktop();
    let build = os::build();
    let recorded = registry_build();
    println!("desktop: windows build {build:?}, registry CurrentBuildNumber {recorded:?}");
    // This test executable has no manifest, so a shimmed reader would say 9200 here.
    assert!(
        recorded.is_some(),
        "the registry must name this Windows build"
    );
    assert_eq!(
        build, recorded,
        "the helper must read the build Windows records"
    );
    let real = build.expect("RtlGetVersion must answer");
    assert!(real >= os::MIN_BUILD, "this runner is build {real}");
    assert_eq!(
        os::check(os::build),
        Ok(real),
        "the runner's own build passes"
    );
    // What main.rs checks, with the build a test may inject: lower only.
    let injected = |n: u32| os::check(|| os::effective(os::build(), Some(n)));
    assert_eq!(injected(19040), Err(Some(19040)), "build 19040 is refused");
    assert_eq!(
        injected(os::MIN_BUILD),
        Ok(os::MIN_BUILD),
        "build 19041 passes"
    );
    assert_eq!(
        injected(u32::MAX),
        Ok(real),
        "an injected build never raises the real one"
    );
}

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn session_messages_reach_the_watcher_and_a_lock_stops_the_session() {
    require_desktop();
    let watcher_window = || {
        // SAFETY: a plain lookup by class; hidden windows are found too.
        unsafe { FindWindowW(w!("PersiJarvisSession"), PCWSTR::null()) }.ok()
    };
    let post = |hwnd: HWND, message: u32, code: usize| {
        // SAFETY: a synchronous message to a window of this process.
        unsafe { SendMessageW(hwnd, message, Some(WPARAM(code)), Some(LPARAM(0))) }
    };

    // The watcher alone: each message becomes its signal on the watcher's thread.
    let (tx, rx) = mpsc::channel();
    let watcher = session::Watcher::start(move |s| {
        let _ = tx.send(s);
    })
    .expect("start the session watcher");
    let hwnd = watcher_window().expect("the watcher's window");
    for (message, code, want) in [
        (
            session::WM_WTSSESSION_CHANGE,
            session::WTS_SESSION_LOCK,
            Signal::Stop("lock"),
        ),
        (
            session::WM_WTSSESSION_CHANGE,
            session::WTS_SESSION_LOGOFF,
            Signal::Stop("user_switch"),
        ),
        (
            session::WM_POWERBROADCAST,
            session::PBT_APMSUSPEND,
            Signal::Stop("sleep"),
        ),
        (session::WM_DISPLAYCHANGE, 32, Signal::DisplayChanged),
    ] {
        let answer = post(hwnd, message, code);
        assert_eq!(rx.recv_timeout(Duration::from_secs(1)), Ok(want));
        if message == session::WM_POWERBROADCAST {
            assert_eq!(answer.0, 1, "a suspend is never refused");
        }
    }
    drop(watcher);
    wait_until("the watcher's window gone", Duration::from_secs(2), || {
        watcher_window().is_none()
    });

    // A running session: a lock ends it through the one stop, released from the ledger.
    let mut h = Helper::new(true);
    h.hello_and_start();
    let hwnd = watcher_window().expect("the session's watcher window");
    let locked = Instant::now();
    post(
        hwnd,
        session::WM_WTSSESSION_CHANGE,
        session::WTS_SESSION_LOCK,
    );
    let stop = h.event("stop", Duration::from_secs(2));
    assert_eq!(stop["reason"], "lock", "{stop}");
    assert_eq!(stop["released"], true, "{stop}");
    let exits = h.exits.lock().unwrap().clone();
    assert_eq!(exits.len(), 1, "one exit");
    assert!(
        exits[0] - locked < Duration::from_secs(2),
        "the exit came late"
    );
    // The stop ran on the session's events thread (the watcher's signal), so its teardown did
    // too: it joins every other session thread, the pill's among them, then drops the parts.
    wait_torn_down(&h.runtime, locked);
    let after = h.call(json!({"op": "observe", "elements": false}));
    assert_eq!(after["error"], "stopped", "{after}");
}
