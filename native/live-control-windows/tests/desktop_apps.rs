//! T-12 on a real Windows desktop: the app index, `folders`, the launch look and the `open`,
//! `openFolder` and `visit` refusals, through the same session `main.rs` runs behind the pipe
//! (`runtime::Runtime` in this process, protocol lines in, protocol records out).
//!
//! It needs an interactive desktop, so it is ignored by a plain `cargo test`. The CI step runs it
//! with `PERSI_JARVIS_DESKTOP_E2E=1` and `--ignored --test-threads=1`, and it fails, never
//! passes, when the flag, the interactive session, the input desktop or a frame is missing
//! (increment 1954, D-14). It acts only on what it makes: its own scratch window, a folder it
//! creates under the profile and removes, a Start menu shortcut it makes and removes, and the
//! Notepad it opens and closes (only the process the helper reported). It fails when Notepad
//! already runs, so it never closes a window it did not open. Its teardown (the session's stop,
//! the scratch window, the shortcut, the folder, the Notepad) runs in drop guards, so a failed
//! assertion leaves nothing behind for the next test.
//!
//! The scratch window belongs to this process, which the helper treats as Persi's own; the test
//! sets `own_windows_ordinary` so it counts as an ordinary app's, as desktop_session.rs does.
#![cfg(windows)]

use persi_live_control::apps;
use persi_live_control::protocol::{self, Platform, encode};
use persi_live_control::runtime::{Options, Runtime, Sink};
use serde_json::{Value, json};
use std::collections::{HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{
    COLORREF, CloseHandle, HANDLE, HWND, LPARAM, LRESULT, WAIT_OBJECT_0, WPARAM,
};
use windows::Win32::Graphics::Gdi::CreateSolidBrush;
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
    CoTaskMemFree, IPersistFile,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::RemoteDesktop::{ProcessIdToSessionId, WTSGetActiveConsoleSessionId};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, GetUserObjectInformationW,
    OpenInputDesktop, UOI_NAME,
};
use windows::Win32::System::Threading::{
    GetCurrentProcessId, OpenProcess, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE, TerminateProcess,
    WaitForSingleObject,
};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext,
};
use windows::Win32::UI::Shell::{
    FOLDERID_Programs, IShellLinkW, KF_FLAG_DEFAULT, SHGetKnownFolderPath, ShellLink,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, EnumWindows, GetForegroundWindow,
    GetMessageW, GetWindowThreadProcessId, IsWindowVisible, MSG, PostMessageW, PostQuitMessage,
    RegisterClassW, SetForegroundWindow, TranslateMessage, WM_CLOSE, WM_DESTROY, WNDCLASSW,
    WS_EX_TOPMOST, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
};
use windows::core::{BOOL, Interface, PCWSTR};

const FLAG: &str = "PERSI_JARVIS_DESKTOP_E2E";
/// The scratch window's background: magenta, `RGB(255, 0, 255)`.
const MAGENTA: u32 = 0x00FF_00FF;
const TITLE: &str = "Persi Jarvis apps test";
const NOTEPAD: &str = "notepad.exe";
/// The desktop's deadline for an `act` that opens something (LiveAgentPipe.ts `replyTimeoutMs`).
const ACT_DEADLINE: Duration = Duration::from_secs(10);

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
            HANDLE(desk.0),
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

/// The session as the desktop sees it: request lines in, records out. Dropped before its stop
/// (a failed assertion), it stops the session, so no hook or overlay outlives the test.
struct Helper {
    runtime: Runtime,
    records: Receiver<Vec<u8>>,
    kept: VecDeque<Value>,
    next: i64,
    stopped: bool,
}

impl Drop for Helper {
    fn drop(&mut self) {
        if !self.stopped {
            self.stopped = true;
            self.runtime.stopper().stop("pipe_closed");
        }
    }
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
            stopped: false,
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
        if let Some(rows) = shown["apps"].as_array()
            && rows.len() > 8
        {
            shown["apps"] = format!("{} rows", rows.len()).into();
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

    fn call_within(&mut self, request: Value, within: Duration) -> Value {
        let id = self.send(request);
        self.find(within, |v| v["id"] == id)
            .unwrap_or_else(|| panic!("no reply to request {id} within {within:?}"))
    }

    fn call(&mut self, request: Value) -> Value {
        self.call_within(request, Duration::from_secs(10))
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

    /// A frame: the run fails, never passes, without one.
    fn observe(&mut self) -> Value {
        let v = self.call(json!({"op": "observe", "elements": false}));
        assert!(v["obs"].is_string(), "the frame was withheld: {v}");
        v
    }

    /// An act, answered within the desktop's own deadline or the run fails.
    fn act(&mut self, obs: &Value, command: Value) -> Value {
        self.call_within(
            json!({"op": "act", "obs": obs, "command": command, "dryRun": false}),
            ACT_DEADLINE,
        )
    }

    /// `apps` until the index is built, as the desktop asks after a start: a built index answers
    /// the generation it just gave `unchanged`, unless a window came or went meanwhile.
    fn built_index(&mut self) {
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut since: Option<Value> = None;
        loop {
            let mut request = json!({"op": "apps"});
            if let Some(generation) = &since {
                request["since"] = generation.clone();
            }
            let reply = self.call(request);
            if reply["unchanged"] == true {
                return;
            }
            assert_no_path(&reply);
            assert!(
                Instant::now() < deadline,
                "the app index was not built within 20 s"
            );
            since = Some(reply["generation"].clone());
            std::thread::sleep(Duration::from_millis(250));
        }
    }

    fn stop(&mut self) {
        self.stopped = true;
        self.runtime.stopper().stop("pipe_closed");
        let stop = self
            .find(Duration::from_secs(3), |v| v["event"] == "stop")
            .expect("a stop event");
        assert_eq!(stop["released"], true, "{stop}");
    }
}

// ---------------------------------------------------------------------------------------------
// The scratch window

/// The scratch window, closed when dropped.
struct Scratch {
    window: HWND,
}

impl Drop for Scratch {
    fn drop(&mut self) {
        // SAFETY: asks the scratch thread to close its window, which ends its loop; a window
        // already gone ignores it.
        unsafe {
            let _ = PostMessageW(Some(self.window), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
    }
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

/// A topmost magenta window in front, on its own thread: the app in front when a launch look is
/// taken.
fn scratch() -> Scratch {
    static COUNT: AtomicU32 = AtomicU32::new(0);
    let n = COUNT.fetch_add(1, Ordering::SeqCst);
    let (send, recv) = mpsc::channel();
    std::thread::spawn(move || {
        // SAFETY: window creation and the message loop on this thread; the strings outlive the
        // calls.
        unsafe {
            let module = GetModuleHandleW(None).unwrap();
            let class: Vec<u16> = format!("PersiJarvisAppsScratch{n}\0")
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
                80,
                80,
                420,
                300,
                None,
                None,
                Some(module.into()),
                None,
            )
            .unwrap();
            let _ = SetForegroundWindow(window);
            send.send(Scratch { window }).unwrap();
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
    fn front(&self) {
        // SAFETY: this process owns the window; a refusal shows in the wait.
        let _ = unsafe { SetForegroundWindow(self.window) };
        wait_until(
            "the scratch window in front",
            Duration::from_secs(3),
            // SAFETY: a plain read.
            || unsafe { GetForegroundWindow() == self.window },
        );
    }

    /// Asks for the front once, without requiring it: whether Windows gave it. A front given is
    /// waited for; a refusal leaves the front where it is.
    fn ask_front(&self) -> bool {
        // SAFETY: this process owns the window.
        let given = unsafe { SetForegroundWindow(self.window) }.as_bool();
        if given {
            wait_until(
                "the scratch window in front",
                Duration::from_secs(3),
                // SAFETY: a plain read.
                || unsafe { GetForegroundWindow() == self.window },
            );
        }
        given
    }
}

/// The process of the window in front, or 0.
fn front_pid() -> u32 {
    let mut pid = 0u32;
    // SAFETY: plain reads; no window in front reads as process 0.
    unsafe {
        GetWindowThreadProcessId(GetForegroundWindow(), Some(&mut pid));
    }
    pid
}

// ---------------------------------------------------------------------------------------------
// Helpers

fn wait_until(what: &str, within: Duration, check: impl Fn() -> bool) {
    let deadline = Instant::now() + within;
    while !check() {
        assert!(Instant::now() < deadline, "{what} never happened");
        std::thread::sleep(Duration::from_millis(20));
    }
}

unsafe extern "system" fn collect(hwnd: HWND, data: LPARAM) -> BOOL {
    // SAFETY: `data` is the Vec `visible_windows` passed in, alive across the call.
    let list = unsafe { &mut *(data.0 as *mut Vec<HWND>) };
    list.push(hwnd);
    BOOL(1)
}

/// Every visible top-level window with its process.
fn visible_windows() -> Vec<(HWND, u32)> {
    let mut all: Vec<HWND> = Vec::new();
    // SAFETY: the callback only pushes into `all`, which lives across the call.
    unsafe {
        let _ = EnumWindows(Some(collect), LPARAM(&mut all as *mut Vec<HWND> as isize));
    }
    all.into_iter()
        .filter_map(|h| {
            // SAFETY: plain reads on a window handle.
            unsafe {
                if !IsWindowVisible(h).as_bool() {
                    return None;
                }
                let mut pid = 0u32;
                GetWindowThreadProcessId(h, Some(&mut pid));
                (pid != 0).then_some((h, pid))
            }
        })
        .collect()
}

/// Processes with a visible window of this app id.
fn app_pids(id: &str) -> HashSet<u32> {
    visible_windows()
        .into_iter()
        .filter(|(_, pid)| persi_live_control::mask::app_id(*pid).as_deref() == Some(id))
        .map(|(_, pid)| pid)
        .collect()
}

/// Closes the windows of a process this test opened and waits for it to end; ends it otherwise.
fn close_process(pid: u32) {
    for (hwnd, owner) in visible_windows() {
        if owner == pid {
            // SAFETY: a posted close to a window of the process this test started.
            unsafe {
                let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
            }
        }
    }
    // SAFETY: the handle is closed below.
    unsafe {
        let Ok(process) = OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_TERMINATE, false, pid) else {
            return;
        };
        if WaitForSingleObject(process, 5000) != WAIT_OBJECT_0 {
            println!("close: process {pid} did not close in 5 s, ending it");
            let _ = TerminateProcess(process, 1);
        }
        let _ = CloseHandle(process);
    }
}

/// Closes, when dropped, the one process the helper reported it opened, also when an assertion
/// failed first. No other process is closed, even one of the same app that started meanwhile.
struct CloseOpened {
    id: &'static str,
    pid: Option<u32>,
    before: HashSet<u32>,
}

impl CloseOpened {
    fn new(id: &'static str) -> CloseOpened {
        CloseOpened {
            id,
            pid: None,
            before: app_pids(id),
        }
    }
}

impl Drop for CloseOpened {
    fn drop(&mut self) {
        match self.pid {
            Some(pid) => close_process(pid),
            None => {
                let new: Vec<u32> = app_pids(self.id)
                    .difference(&self.before)
                    .copied()
                    .collect();
                if !new.is_empty() {
                    println!("close: no pid was reported; left {} {new:?} open", self.id);
                }
            }
        }
    }
}

/// A Start menu shortcut this test made in the user's Programs folder, removed when dropped.
struct Shortcut(PathBuf);

impl Shortcut {
    /// A shortcut named `name` to the executable `target`, made on a thread of its own so the
    /// test thread's COM apartment stays as the runtime found it.
    fn new(name: &str, target: &str) -> Shortcut {
        let (name, target) = (name.to_string(), target.to_string());
        let file = std::thread::spawn(move || {
            let wide = |s: &str| -> Vec<u16> { s.encode_utf16().chain(Some(0)).collect() };
            // SAFETY: COM calls on objects this thread creates; the strings outlive the calls
            // and the folder path is freed once.
            unsafe {
                let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
                let folder = SHGetKnownFolderPath(&FOLDERID_Programs, KF_FLAG_DEFAULT, None)
                    .expect("the user's Programs folder");
                let dir = folder.to_string().expect("a folder path");
                CoTaskMemFree(Some(folder.0 as *const _));
                let file = std::path::Path::new(&dir).join(format!("{name}.lnk"));
                let link: IShellLinkW =
                    CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).expect("a shell link");
                let target = wide(&target);
                link.SetPath(PCWSTR(target.as_ptr()))
                    .expect("the shortcut's target");
                let persist: IPersistFile = link.cast().expect("a shortcut file");
                let path = wide(file.to_str().expect("a shortcut path"));
                persist
                    .Save(PCWSTR(path.as_ptr()), true)
                    .expect("save the shortcut");
                file
            }
        })
        .join()
        .expect("make the shortcut");
        Shortcut(file)
    }
}

impl Drop for Shortcut {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Visible windows of terminals and protected apps, by handle.
fn guarded_windows() -> HashSet<isize> {
    visible_windows()
        .into_iter()
        .filter(|(_, pid)| {
            persi_live_control::mask::app_id(*pid).is_some_and(|id| {
                protocol::is_windows_terminal_app(&id) || protocol::is_denied_windows_app(&id)
            })
        })
        .map(|(h, _)| h.0 as isize)
        .collect()
}

/// No value of a record reads as a path: no backslash, no drive, no URL scheme.
fn assert_no_path(v: &Value) {
    match v {
        Value::String(s) => {
            let b = s.as_bytes();
            let drive = b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':';
            assert!(
                !s.contains('\\') && !s.contains(":/") && !drive,
                "a path crossed the pipe: {s}"
            );
        }
        Value::Array(items) => items.iter().for_each(assert_no_path),
        Value::Object(map) => map.values().for_each(assert_no_path),
        _ => {}
    }
}

/// A folder this test made under the profile, removed when dropped.
struct TempFolder(std::path::PathBuf);

impl Drop for TempFolder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

// ---------------------------------------------------------------------------------------------
// The tests

#[test]
#[ignore = "drives a real desktop: run with PERSI_JARVIS_DESKTOP_E2E=1 --ignored"]
fn the_index_lists_known_apps_by_id_and_never_a_path() {
    require_desktop();
    let _scratch = scratch();
    let mut h = Helper::new();
    let hello = h.hello_and_start();
    let caps: Vec<&str> = hello["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    for cap in ["apps", "folders", "openContext", "files"] {
        assert!(caps.contains(&cap), "hello must list {cap}: {caps:?}");
    }
    h.observe();

    // A Start menu shortcut under a name no other source gives File Explorer: only the scan of
    // the Programs folders (reading the link, resolving its target, keeping its name) can put
    // that name in the index.
    let windir = std::env::var("WINDIR").expect("WINDIR");
    let name = format!("Jarvis Index Test {}", std::process::id());
    let shortcut = Shortcut::new(&name, &format!(r"{windir}\explorer.exe"));
    apps::refresh_index();
    let named = |rows: &[Value]| {
        rows.iter().any(|r| {
            r["bundleId"] == "explorer.exe"
                && r["names"]
                    .as_array()
                    .is_some_and(|n| n.iter().any(|x| x.as_str() == Some(name.as_str())))
        })
    };
    let deadline = Instant::now() + Duration::from_secs(20);
    let index = loop {
        let index = h.call(json!({"op": "apps"}));
        if index["apps"].as_array().is_some_and(|rows| named(rows)) {
            break index;
        }
        assert!(
            Instant::now() < deadline,
            "the shortcut {name} never reached the index: {index}"
        );
        std::thread::sleep(Duration::from_millis(250));
    };
    let rows = index["apps"].as_array().expect("an index");
    println!(
        "apps: {} rows, generation {}",
        rows.len(),
        index["generation"]
    );
    assert_no_path(&index);
    let ids: Vec<&str> = rows
        .iter()
        .map(|r| r["bundleId"].as_str().unwrap())
        .collect();
    for id in &ids {
        assert!(protocol::is_windows_app_id(id), "not an app id: {id}");
    }
    for known in ["explorer.exe", NOTEPAD] {
        assert!(ids.contains(&known), "the index must list {known}: {ids:?}");
    }
    let explorer = rows
        .iter()
        .find(|r| r["bundleId"] == "explorer.exe")
        .unwrap();
    assert_eq!(explorer["place"], "system", "{explorer}");

    // A built index answers a known generation `unchanged`.
    h.built_index();
    drop(shortcut);
    apps::refresh_index();
    h.stop();
}

#[test]
#[ignore = "drives a real desktop: run with PERSI_JARVIS_DESKTOP_E2E=1 --ignored"]
fn folders_finds_a_folder_made_under_the_profile() {
    require_desktop();
    let profile = std::env::var("USERPROFILE").expect("USERPROFILE");
    let name = format!("PersiJarvisAppsTest-{}", std::process::id());
    let made = TempFolder(std::path::Path::new(&profile).join(&name));
    std::fs::create_dir_all(&made.0).expect("make the test folder");
    let s = scratch();
    let mut h = Helper::new();
    h.hello_and_start();
    h.observe();

    let found = h.call(json!({"op": "folders", "query": name, "limit": 5}));
    let rows = found["folders"].as_array().expect("folders");
    let want = made.0.to_str().unwrap().to_lowercase();
    let row = rows
        .iter()
        .find(|r| r["path"].as_str().map(str::to_lowercase) == Some(want.clone()))
        .unwrap_or_else(|| panic!("{want} not found: {found}"));
    assert_eq!(
        row["name"].as_str().map(str::to_lowercase),
        Some(name.to_lowercase())
    );

    // A name no folder has: nothing, and a search that ends.
    let none = h.call(json!({"op": "folders", "query": format!("{name}-none"), "limit": 5}));
    assert_eq!(none["folders"], json!([]), "{none}");
    h.stop();
    drop(s);
}

#[test]
#[ignore = "drives a real desktop: run with PERSI_JARVIS_DESKTOP_E2E=1 --ignored"]
fn open_starts_notepad_sees_its_window_and_the_front_proves_it() {
    require_desktop();
    assert!(
        app_pids(NOTEPAD).is_empty(),
        "close Notepad first: this test opens its own and closes only that one"
    );
    let mut notepad = CloseOpened::new(NOTEPAD);
    let s = scratch();
    let mut h = Helper::new();
    h.hello_and_start();
    // As the desktop does after a start: the index, until it is built.
    h.built_index();
    h.observe();
    s.front();

    // The launch look: frameless, nothing of the app in front.
    let look = h.call(json!({"op": "facts", "openBundle": NOTEPAD}));
    assert!(
        look["obs"].is_string(),
        "the launch look was refused: {look}"
    );
    assert_eq!(look["app"], json!({"name": "", "bundleId": "", "pid": 0}));
    let opened = h.act(&look["obs"], json!({"verb": "open", "name": NOTEPAD}));
    notepad.pid = opened["opened"]["pid"].as_u64().map(|p| p as u32);
    assert_eq!(opened["outcome"], "done", "{opened}");
    assert_eq!(opened["opened"]["bundleId"], NOTEPAD, "{opened}");
    let pid = notepad.pid.expect("a pid");
    assert!(pid > 0);

    wait_until("a Notepad window", Duration::from_secs(5), || {
        visible_windows().iter().any(|(_, p)| *p == pid)
    });
    // The look was used once: a second open with it is refused (or it is stale by now).
    let again = h.act(&look["obs"], json!({"verb": "open", "name": NOTEPAD}));
    assert!(
        again["error"] == "unknown_observation" || again["error"] == "stale_observation",
        "{again}"
    );

    // The desktop's proof: a later identity read shows that process in front.
    let deadline = Instant::now() + Duration::from_secs(3);
    let front = loop {
        let seen = h.call(json!({"op": "facts", "frontOnly": true}));
        if seen["app"]["pid"] == pid || Instant::now() >= deadline {
            break seen;
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    assert_eq!(front["app"]["bundleId"], NOTEPAD, "{front}");
    assert_eq!(front["app"]["pid"], pid, "{front}");

    // Notepad runs now with a window: `open` brings that one forward and never starts a second
    // copy. The scratch window asks for the front first, which Windows may refuse this process
    // now that Notepad has it; what is in front then decides the one answer `open` may give.
    let scratch_front = s.ask_front();
    let notepad_front = || front_pid() == pid;
    let was_front = notepad_front();
    assert!(
        scratch_front != was_front,
        "neither the scratch window nor Notepad is in front"
    );
    let seen = h.observe();
    let again = h.act(&seen["obs"], json!({"verb": "open", "name": "Notepad"}));
    match again["outcome"].as_str() {
        Some("done") => {
            assert_eq!(again["opened"]["pid"], pid, "{again}");
            assert!(
                notepad_front(),
                "open answered done with Notepad behind: {again}"
            );
        }
        // Windows may keep a background process from taking the front, and only then: with
        // Notepad in front already, `open` has nothing to bring forward.
        Some("unknown_effect") if !was_front => {
            assert_eq!(again["reason"], "not_front", "{again}");
            assert!(
                !notepad_front(),
                "open answered not_front with Notepad in front: {again}"
            );
        }
        _ => {
            panic!("a running Notepad must be brought forward (was in front: {was_front}): {again}")
        }
    }
    let copies = app_pids(NOTEPAD);
    assert_eq!(copies, HashSet::from([pid]), "a second Notepad started");

    // Closed again: the Notepad this test opened, and only that one.
    drop(notepad);
    assert!(
        visible_windows().iter().all(|(_, p)| *p != pid),
        "the Notepad this test opened is still open"
    );
    h.stop();
    drop(s);
}

#[test]
#[ignore = "drives a real desktop: run with PERSI_JARVIS_DESKTOP_E2E=1 --ignored"]
fn protected_apps_and_system_roots_are_refused() {
    require_desktop();
    let s = scratch();
    let mut h = Helper::new();
    h.hello_and_start();
    h.observe();
    s.front();
    let before = guarded_windows();

    // Through a launch look, the way the desktop opens an app.
    let look = h.call(json!({"op": "facts", "openBundle": "cmd.exe"}));
    assert!(look["obs"].is_string(), "{look}");
    let refused = h.act(&look["obs"], json!({"verb": "open", "name": "cmd.exe"}));
    assert_eq!(
        (&refused["outcome"], &refused["reason"]),
        (&json!("refused"), &json!("denied_app")),
        "{refused}"
    );
    // Through a frame, by the names Windows shows.
    for name in [
        "Windows PowerShell",
        "Command Prompt",
        "Settings",
        "1Password",
    ] {
        let seen = h.observe();
        let refused = h.act(&seen["obs"], json!({"verb": "open", "name": name}));
        assert_eq!(
            (&refused["outcome"], &refused["reason"]),
            (&json!("refused"), &json!("denied_app")),
            "{name}: {refused}"
        );
    }
    // A folder in a terminal is a shell.
    let profile = std::env::var("USERPROFILE").expect("USERPROFILE");
    let seen = h.observe();
    let refused = h.act(
        &seen["obs"],
        json!({"verb": "openFolder", "path": profile, "app": "cmd.exe"}),
    );
    assert_eq!(
        (&refused["outcome"], &refused["reason"]),
        (&json!("refused"), &json!("terminal")),
        "{refused}"
    );
    // A system root never reaches the session.
    let refused = h.act(
        &seen["obs"],
        json!({"verb": "openFolder", "path": r"C:\Windows\System32", "app": null}),
    );
    assert_eq!(refused["error"], "bad_request", "{refused}");
    // System consoles that run what they are handed are no app to open: the index never names
    // them, and `open` refuses them by the executable named, before any index is read, as what
    // they are (`denied_app`, never `app_not_found`).
    let consoles: HashSet<u32> = ["mmc.exe", "control.exe"]
        .into_iter()
        .flat_map(app_pids)
        .collect();
    for name in ["mmc.exe", "control.exe", r"C:\Windows\System32\control.exe"] {
        let seen = h.observe();
        let refused = h.act(&seen["obs"], json!({"verb": "open", "name": name}));
        assert_eq!(
            (&refused["outcome"], &refused["reason"]),
            (&json!("refused"), &json!("denied_app")),
            "{name}: {refused}"
        );
    }
    let now: HashSet<u32> = ["mmc.exe", "control.exe"]
        .into_iter()
        .flat_map(app_pids)
        .collect();
    assert!(now.is_subset(&consoles), "a system console opened: {now:?}");
    let opened: Vec<isize> = guarded_windows().difference(&before).copied().collect();
    assert!(
        opened.is_empty(),
        "a terminal or protected app opened: {opened:?}"
    );
    h.stop();
    drop(s);
}

#[test]
#[ignore = "drives a real desktop: run with PERSI_JARVIS_DESKTOP_E2E=1 --ignored"]
fn visit_refuses_every_scheme_but_https() {
    require_desktop();
    let s = scratch();
    let mut h = Helper::new();
    h.hello_and_start();
    let seen = h.observe();
    s.front();
    for url in [
        "file:///C:/Windows/System32",
        "http://example.com/",
        "javascript:alert(1)",
        "ms-settings:privacy",
    ] {
        let refused = h.act(
            &seen["obs"],
            json!({"verb": "visit", "url": url, "app": null}),
        );
        assert_eq!(refused["error"], "bad_request", "{url}: {refused}");
    }
    // The reader takes a quote in a path; the helper never puts it on a command line.
    let seen = h.observe();
    let refused = h.act(
        &seen["obs"],
        json!({"verb": "visit", "url": "https://example.com/a\"--x", "app": null}),
    );
    assert_eq!(
        (&refused["outcome"], &refused["reason"]),
        (&json!("refused"), &json!("bad_request")),
        "{refused}"
    );
    // A page never opens in a terminal.
    let seen = h.observe();
    let refused = h.act(
        &seen["obs"],
        json!({"verb": "visit", "url": "https://example.com/", "app": "cmd.exe"}),
    );
    assert_eq!(
        (&refused["outcome"], &refused["reason"]),
        (&json!("refused"), &json!("denied_app")),
        "{refused}"
    );
    assert!(!apps::visit_url_allowed("file:///C:/Windows"));
    h.stop();
    drop(s);
}
