//! T-05 on a real Windows desktop: move, click, scroll, type and press in a scratch window this
//! test creates, the hook acknowledgement of every step, takeover and idle, the talk chord's
//! takeover (parity row 7), cancel mid-text, and the release of every held key and button.
//!
//! It needs an interactive desktop, so it is ignored by a plain `cargo test`. The CI step runs it
//! with `PERSI_JARVIS_DESKTOP_E2E=1` and `--ignored`, and it fails, never passes, when the flag,
//! the interactive session or the input desktop is missing (increment 1954, D-14). Every event it
//! posts lands inside its own topmost window, which it checks before each step.
//!
//! A physical Escape cannot be made on CI: every SendInput event is injected, and only a
//! physical Escape counts toward a stop. The test proves the other half: injected Escape pauses
//! work and never stops it. The double Escape rule itself is covered by the unit tests of
//! hooks.rs.
#![cfg(windows)]

use persi_live_control::hooks::{self, Event, Hooks};
use persi_live_control::input::{Button, Held, Input};
use persi_live_control::keys;
use persi_live_control::protocol::{Platform, encode};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::ClientToScreen;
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
    KEYEVENTF_KEYUP, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE,
    MOUSEEVENTF_RIGHTUP, MOUSEINPUT, SendInput, SwapMouseButton, VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, CreateWindowExW, DefWindowProcW, DispatchMessageW, ES_AUTOVSCROLL,
    ES_MULTILINE, GUITHREADINFO, GetClientRect, GetForegroundWindow, GetGUIThreadInfo, GetMessageW,
    GetSystemMetrics, GetWindowRect, KBDLLHOOKSTRUCT, MSG, PM_NOREMOVE, PeekMessageW, PostMessageW,
    PostQuitMessage, PostThreadMessageW, RegisterClassW, SM_SWAPBUTTON, SendMessageW,
    SetForegroundWindow, SetWindowsHookExW, TranslateMessage, UnhookWindowsHookEx, WH_KEYBOARD_LL,
    WINDOW_EX_STYLE, WINDOW_STYLE, WM_CLOSE, WM_DESTROY, WM_GETTEXT, WM_GETTEXTLENGTH, WM_KEYUP,
    WM_LBUTTONDBLCLK, WM_LBUTTONDOWN, WM_QUIT, WM_RBUTTONDBLCLK, WM_RBUTTONDOWN, WM_SETTEXT,
    WM_SYSKEYUP, WNDCLASSW, WS_CHILD, WS_EX_TOPMOST, WS_OVERLAPPEDWINDOW, WS_VISIBLE, WS_VSCROLL,
    WindowFromPoint,
};
use windows::core::{PCWSTR, w};

const FLAG: &str = "PERSI_JARVIS_DESKTOP_E2E";
/// The edit control message that reads its first visible line (Win32_UI_Controls is not a
/// feature of this crate).
const EM_GETFIRSTVISIBLELINE: u32 = 0x00CE;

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

/// Closed when dropped, so a failing test never leaves a topmost window over the next one.
struct Scratch {
    window: HWND,
    edit: HWND,
    thread: u32,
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

/// A topmost window with one multi-line edit filling it, on its own thread with a message loop.
fn scratch() -> Scratch {
    let (send, recv) = mpsc::channel();
    std::thread::spawn(move || {
        // SAFETY: window creation and the message loop on this thread.
        unsafe {
            let module = GetModuleHandleW(None).unwrap();
            let class = WNDCLASSW {
                lpfnWndProc: Some(scratch_proc),
                hInstance: module.into(),
                lpszClassName: w!("PersiJarvisInputScratch"),
                ..Default::default()
            };
            RegisterClassW(&class);
            let window = CreateWindowExW(
                WS_EX_TOPMOST,
                w!("PersiJarvisInputScratch"),
                w!("Persi Jarvis input test"),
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
                w!("EDIT"),
                w!(""),
                WS_CHILD
                    | WS_VISIBLE
                    | WS_VSCROLL
                    | WINDOW_STYLE((ES_MULTILINE | ES_AUTOVSCROLL) as u32),
                0,
                0,
                client.right,
                client.bottom,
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
            })
            .unwrap();
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    });
    recv.recv_timeout(Duration::from_secs(10)).unwrap()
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

    fn first_line(&self) -> isize {
        // SAFETY: a cross-thread read.
        unsafe { SendMessageW(self.edit, EM_GETFIRSTVISIBLELINE, None, None).0 }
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

    /// A point of the edit's client area, in physical screen pixels, `fx` and `fy` of the way in.
    fn point(&self, fx: f64, fy: f64) -> (i32, i32) {
        let mut client = RECT::default();
        let mut origin = POINT::default();
        // SAFETY: plain geometry reads.
        unsafe {
            GetClientRect(self.edit, &mut client).unwrap();
            let _ = ClientToScreen(self.edit, &mut origin);
        }
        (
            origin.x + (f64::from(client.right) * fx) as i32,
            origin.y + (f64::from(client.bottom) * fy) as i32,
        )
    }

    fn caption(&self) -> (i32, i32) {
        let mut rect = RECT::default();
        // SAFETY: a plain geometry read.
        unsafe { GetWindowRect(self.window, &mut rect) }.unwrap();
        ((rect.left + rect.right) / 2, rect.top + 12)
    }

    /// Every event the test posts must land in this window.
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

/// The physical pixel is the frame pixel in this test: no capture, no scale.
fn identity(x: f64, y: f64) -> Option<(i32, i32)> {
    Some((x.floor() as i32, y.floor() as i32))
}

fn at(p: (i32, i32)) -> (i64, i64) {
    (i64::from(p.0), i64::from(p.1))
}

struct Timings {
    name: &'static str,
    ack_ms: Vec<f64>,
    act_ms: Vec<f64>,
}

impl Timings {
    fn new(name: &'static str) -> Self {
        Timings {
            name,
            ack_ms: Vec::new(),
            act_ms: Vec::new(),
        }
    }

    fn print(&self) {
        let stats = |v: &[f64]| {
            let mut v = v.to_vec();
            v.sort_by(f64::total_cmp);
            let median = v.get(v.len() / 2).copied().unwrap_or(f64::NAN);
            let max = v.last().copied().unwrap_or(f64::NAN);
            (v.len(), median, max)
        };
        let (n, ack_median, ack_max) = stats(&self.ack_ms);
        let (_, act_median, act_max) = stats(&self.act_ms);
        println!(
            "timing: {} n={n} hook ack (post to ack) median {ack_median:.1} ms max {ack_max:.1} ms; act to done median {act_median:.1} ms max {act_max:.1} ms",
            self.name
        );
    }
}

/// Runs one act, checks its reply reads as the desktop reads it, and records its times.
fn act(input: &Input, command: Value, timings: Option<&mut Timings>) -> Value {
    let started = Instant::now();
    let reply = input.act(&command, &identity);
    let wall = started.elapsed().as_secs_f64() * 1000.0;
    let json = reply.json(1);
    assert!(
        encode(&json, Platform::Windows).is_some(),
        "the desktop would refuse {json}"
    );
    if let (Some(timings), "done") = (timings, reply.outcome) {
        let (Some(post), Some(ack)) = (reply.post_t, reply.ack_t) else {
            panic!("a done step must carry postT and ackT: {json}");
        };
        timings.ack_ms.push(ack - post);
        timings.act_ms.push(wall);
    }
    json
}

fn untagged(events: &[INPUT]) {
    // SAFETY: fully built INPUT records.
    let sent = unsafe { SendInput(events, std::mem::size_of::<INPUT>() as i32) };
    assert_eq!(sent as usize, events.len(), "SendInput was blocked");
}

fn untagged_move(dx: i32, dy: i32) {
    untagged(&[INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                dwFlags: MOUSEEVENTF_MOVE,
                ..Default::default()
            },
        },
    }]);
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

/// Presses the keys in order and releases them in reverse, untagged, in one SendInput call.
fn untagged_chord(vks: &[u16]) {
    let key = |vk: u16, flags| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                dwFlags: flags,
                ..Default::default()
            },
        },
    };
    let downs = vks.iter().map(|&vk| key(vk, KEYBD_EVENT_FLAGS(0)));
    let ups = vks.iter().rev().map(|&vk| key(vk, KEYEVENTF_KEYUP));
    untagged(&downs.chain(ups).collect::<Vec<_>>());
}

static BARE_CALLS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

unsafe extern "system" fn bare_proc(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    BARE_CALLS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    // SAFETY: passes the event on.
    unsafe { CallNextHookEx(None, code, w, l) }
}

/// Diagnosis only: a second keyboard hook with nothing in it, on its own thread, while the test
/// posts one untagged key. Returns how often it was called.
fn bare_keyboard_hook_calls() -> u64 {
    let (send, recv) = mpsc::channel();
    let thread = std::thread::spawn(move || {
        // SAFETY: one hook and a short message loop on this thread.
        unsafe {
            let mut msg = MSG::default();
            let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE);
            let hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(bare_proc), None, 0);
            send.send((GetCurrentThreadId(), hook.is_ok())).unwrap();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                DispatchMessageW(&msg);
            }
            if let Ok(hook) = hook {
                let _ = UnhookWindowsHookEx(hook);
            }
        }
    });
    let (id, installed) = recv.recv().unwrap();
    println!("hooks: bare keyboard hook installed {installed}");
    std::thread::sleep(Duration::from_millis(100));
    untagged_key(keys::VK_SHIFT);
    std::thread::sleep(Duration::from_millis(300));
    // SAFETY: ends the diagnosis thread's loop.
    unsafe {
        let _ = PostThreadMessageW(id, WM_QUIT, WPARAM(0), LPARAM(0));
    }
    let _ = thread.join();
    BARE_CALLS.swap(0, std::sync::atomic::Ordering::Relaxed)
}

fn next_event(events: &Receiver<Event>, within: Duration) -> Option<Event> {
    events.recv_timeout(within).ok()
}

fn drain(events: &Receiver<Event>) {
    while events.try_recv().is_ok() {}
}

/// Waits until the hooks report quiet again after the test's own untagged input.
fn wait_quiet(hooks: &Hooks) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !hooks.quiet() {
        assert!(Instant::now() < deadline, "the hooks never went quiet");
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn wait_until(what: &str, check: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_millis(1000);
    while !check() {
        assert!(Instant::now() < deadline, "{what} never happened");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn acts_in_a_scratch_window_with_the_takeover_rule() {
    require_desktop();
    let s = scratch();
    // Diagnosis: whether this desktop calls a keyboard hook at all before the helper registers
    // its own hooks and Raw Input.
    std::thread::sleep(Duration::from_millis(300));
    println!(
        "hooks: before install, a bare keyboard hook saw {} calls for one key",
        bare_keyboard_hook_calls()
    );
    let (hooks, events) = Hooks::install().expect("both low level hooks install");
    let hooks = Arc::new(hooks);
    assert!(
        !hooks.raw_input(),
        "keyboard Raw Input in this process silences every keyboard hook of it"
    );
    let input = Arc::new(Input::new(hooks.clone()));
    let mut moves = Timings::new("move");
    let mut clicks = Timings::new("click");
    let mut typing = Timings::new("type run");
    let mut presses = Timings::new("press");

    // Bring the scratch window in front with a click on its own title bar if Windows refused.
    std::thread::sleep(Duration::from_millis(300));
    if unsafe { GetForegroundWindow() } != s.window {
        let (x, y) = s.caption();
        let reply = act(
            &input,
            json!({"verb":"click","x":x,"y":y,"button":"left","count":1}),
            None,
        );
        assert_eq!(reply["outcome"], "done", "{reply}");
        wait_until("the scratch window in front", || unsafe {
            GetForegroundWindow() == s.window
        });
    }

    // First one key and one move: each must be seen by the helper's own hook.
    let reply = act(&input, json!({"verb":"press","keys":["end"]}), None);
    let first = s.point(0.5, 0.5);
    s.assert_owns(first);
    let (x, y) = at(first);
    let moved = act(&input, json!({"verb":"move","x":x,"y":y}), None);
    let calls = hooks.calls();
    println!("hooks: after a key and a move {calls:?} (keyboard, mouse, tagged, raw calls)");
    assert_eq!(reply["outcome"], "done", "{reply}");
    assert_eq!(moved["outcome"], "done", "{moved}");
    assert!(
        calls.0 >= 2 && calls.1 >= 1,
        "a hook stayed silent: {calls:?}"
    );
    assert_eq!(calls.3, 0, "no Raw Input record may confirm a step");

    // Scaled FrameMap::to_physical check: verifies Input::pointer does not double-add +0.5.
    {
        let origin = s.point(0.25, 0.25);
        let bounds =
            persi_live_control::displays::Rect::new(origin.0 - 200, origin.1 - 100, 400, 200);
        let scaled = persi_live_control::displays::FrameMap::new(bounds, 200, 100);
        let frame_pt = (100.0, 50.0);
        let expected = scaled.to_physical(frame_pt.0, frame_pt.1);
        let map = |x: f64, y: f64| Some(scaled.to_physical(x, y));
        let reply = input
            .act(&json!({"verb":"move","x":frame_pt.0,"y":frame_pt.1}), &map)
            .json(1);
        assert_eq!(reply["outcome"], "done", "{reply}");
        let got = persi_live_control::input::cursor().expect("cursor");
        assert!(
            (got.0 - expected.0).abs() <= 1 && (got.1 - expected.1).abs() <= 1,
            "scaled FrameMap move landed at {got:?}, want {expected:?}"
        );
    }

    // Move: 24 points inside the edit, each read back within 1 px.
    for i in 0..24 {
        let p = s.point(
            0.1 + 0.8 * f64::from(i % 6) / 5.0,
            0.2 + 0.6 * f64::from(i / 6) / 3.0,
        );
        s.assert_owns(p);
        let (x, y) = at(p);
        let reply = act(&input, json!({"verb":"move","x":x,"y":y}), Some(&mut moves));
        assert_eq!(reply["outcome"], "done", "{reply}");
        let now = persi_live_control::input::cursor().unwrap();
        assert!(
            (now.0 - p.0).abs() <= 1 && (now.1 - p.1).abs() <= 1,
            "pointer at {now:?}, wanted {p:?}"
        );
    }

    // Click: focuses the edit.
    for _ in 0..3 {
        let p = s.point(0.5, 0.5);
        s.assert_owns(p);
        let (x, y) = at(p);
        let reply = act(
            &input,
            json!({"verb":"click","x":x,"y":y,"button":"left","count":1}),
            Some(&mut clicks),
        );
        assert_eq!(reply["outcome"], "done", "{reply}");
    }
    wait_until("focus in the edit", || s.focus() == s.edit);

    // Type: Unicode text, a surrogate pair and a line break, run by run.
    s.set_text("");
    let text = "Persi Jarvis types é, ü, 日本 and \u{1F600}\nline two";
    s.assert_owns(s.point(0.5, 0.5));
    // Several runs in one act: postT is the first run and ackT the last, so it is timed apart.
    let started = Instant::now();
    let reply = act(&input, json!({"verb":"type","text":text}), None);
    println!(
        "timing: type of {} UTF-16 units in {} runs, act to done {:.1} ms",
        text.encode_utf16().count(),
        keys::plan(text).len(),
        started.elapsed().as_secs_f64() * 1000.0
    );
    assert_eq!(reply["outcome"], "done", "{reply}");
    wait_until("the typed text", || s.text() == text.replace('\n', "\r\n"));
    // Each run on its own, for the per-run times.
    let words = [
        "alpha ", "beta ", "gamma ", "delta ", "epsilon ", "zeta ", "eta ", "theta ",
    ];
    for word in words {
        let reply = act(
            &input,
            json!({"verb":"type","text":word}),
            Some(&mut typing),
        );
        assert_eq!(reply["outcome"], "done", "{reply}");
    }
    // The hook sees a key before the edit does, so wait for the last run to land.
    let all = format!("{}{}", text.replace('\n', "\r\n"), words.concat());
    wait_until("the typed words", || s.text() == all);

    // Press: End, Backspace, then Shift+Home and Backspace clear the line.
    s.set_text("abc");
    for (keys, want) in [
        (json!(["end"]), "abc"),
        (json!(["backspace"]), "ab"),
        (json!(["shift", "home"]), "ab"),
        (json!(["backspace"]), ""),
    ] {
        s.assert_owns(s.point(0.5, 0.5));
        let reply = act(
            &input,
            json!({"verb":"press","keys":keys}),
            Some(&mut presses),
        );
        assert_eq!(reply["outcome"], "done", "{reply}");
        wait_until("the pressed key's effect", || s.text() == want);
    }
    // A PC has no Command key, and a Tab in typed text moves focus nobody judged.
    let reply = act(&input, json!({"verb":"press","keys":["cmd","c"]}), None);
    assert_eq!(
        (reply["outcome"].as_str(), reply["reason"].as_str()),
        (Some("refused"), Some("no_cmd_key"))
    );
    let reply = act(&input, json!({"verb":"type","text":"a\tb"}), None);
    assert_eq!(
        (reply["outcome"].as_str(), reply["reason"].as_str()),
        (Some("refused"), Some("focus_key_in_text"))
    );

    // Scroll: down 480 px moves the first visible line, and back up returns it.
    let lines: Vec<String> = (1..=200).map(|n| format!("line {n}")).collect();
    s.set_text(&lines.join("\r\n"));
    let before = s.first_line();
    let p = s.point(0.5, 0.5);
    s.assert_owns(p);
    let (x, y) = at(p);
    let reply = act(
        &input,
        json!({"verb":"scroll","x":x,"y":y,"dx":0,"dy":480}),
        None,
    );
    assert_eq!(reply["outcome"], "done", "{reply}");
    wait_until("the edit scrolled down", || s.first_line() > before);
    let down = s.first_line();
    let reply = act(
        &input,
        json!({"verb":"scroll","x":x,"y":y,"dx":0,"dy":-480}),
        None,
    );
    assert_eq!(reply["outcome"], "done", "{reply}");
    wait_until("the edit scrolled up", || s.first_line() < down);
    println!("scroll: 480 px moved the edit by {} lines", down - before);

    // Takeover: untagged input of another program pauses work; work resumes after 1.5 s quiet.
    drain(&events);
    hooks.set_working(
        true,
        persi_live_control::input::cursor().map(|(x, y)| (f64::from(x), f64::from(y))),
    );
    let posted = Instant::now();
    untagged_move(100, 0);
    let seen = next_event(&events, Duration::from_millis(400));
    let confirm_ms = posted.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(
        seen,
        Some(Event::Takeover),
        "the hook did not report the takeover"
    );
    println!("timing: takeover hook confirmation {confirm_ms:.1} ms");
    let p = s.point(0.4, 0.4);
    let (x, y) = at(p);
    let reply = act(&input, json!({"verb":"move","x":x,"y":y}), None);
    assert_eq!(
        (reply["outcome"].as_str(), reply["reason"].as_str()),
        (Some("refused"), Some("paused"))
    );
    let idle = next_event(&events, Duration::from_millis(2500));
    let idle_ms = posted.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(idle, Some(Event::Idle), "work never resumed");
    println!("timing: takeover to idle {idle_ms:.1} ms (rule 1500 ms of quiet)");
    assert!(
        (1450.0..2300.0).contains(&idle_ms),
        "idle came after {idle_ms} ms"
    );
    let reply = act(&input, json!({"verb":"move","x":x,"y":y}), None);
    assert_eq!(reply["outcome"], "done", "{reply}");

    // Parity row 7: the talk shortcut, Control+Alt+H, pauses work like any key and counts each
    // of its keys, as the Mac's TakeoverMachine does ("talk never overrides takeover").
    drain(&events);
    s.assert_owns(p);
    let (inputs_before, presses_before) = (hooks.inputs(), hooks.presses());
    let posted = Instant::now();
    untagged_chord(&[keys::VK_CONTROL, keys::VK_MENU, u16::from(b'H')]);
    let seen = next_event(&events, Duration::from_millis(400));
    assert_eq!(
        seen,
        Some(Event::Takeover),
        "the talk chord must pause work"
    );
    wait_until("the hook saw the whole chord", || {
        hooks.presses() >= presses_before + 3
    });
    assert_eq!(
        (
            hooks.inputs() - inputs_before,
            hooks.presses() - presses_before,
        ),
        (3, 3),
        "each key of the chord counts once"
    );
    let idle = next_event(&events, Duration::from_millis(2500));
    let idle_ms = posted.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(
        idle,
        Some(Event::Idle),
        "work never resumed after the chord"
    );
    println!("talk chord: paused, 3 presses counted, idle after {idle_ms:.1} ms");

    // An injected Escape pauses but never stops: only a physical one counts.
    drain(&events);
    s.assert_owns(p);
    untagged_key(keys::VK_ESCAPE);
    untagged_key(keys::VK_ESCAPE);
    let mut seen = Vec::new();
    while let Some(e) = next_event(&events, Duration::from_millis(500)) {
        seen.push(e);
    }
    assert!(
        seen.contains(&Event::Takeover),
        "injected Escape must pause: {seen:?}"
    );
    assert!(
        !seen
            .iter()
            .any(|e| matches!(e, Event::Stop(_) | Event::Escape)),
        "injected Escape must not count toward a stop: {seen:?}"
    );
    let _ = next_event(&events, Duration::from_millis(2500));
    wait_quiet(&hooks);
    hooks.set_working(false, None);

    // Hold Shift and the left button, then cancel: both read up again and nothing is held.
    s.assert_owns(p);
    assert!(input.hold_key(keys::Key {
        vk: keys::VK_SHIFT,
        extended: false
    }));
    assert!(input.hold_button(Button::Left));
    let shift = Held::Key {
        vk: keys::VK_SHIFT,
        extended: false,
    };
    let left = Held::button(Button::Left, swapped());
    assert!(
        Input::reads_down(shift) && Input::reads_down(left),
        "the holds did not take"
    );
    assert_eq!(input.held(), ["button:left", "key:16"]);
    let started = Instant::now();
    let released = input.cancel();
    println!(
        "timing: release of 2 held inputs {:.1} ms",
        started.elapsed().as_secs_f64() * 1000.0
    );
    assert!(released.released, "{released:?}");
    assert!(input.held().is_empty());
    assert!(!Input::reads_down(shift) && !Input::reads_down(left));
    assert!(encode(&released.json(9), Platform::Windows).is_some());

    // Cancel mid-text: typing stops between runs and says the effect is uncertain.
    wait_quiet(&hooks);
    s.set_text("");
    let p = s.point(0.5, 0.5);
    s.assert_owns(p);
    let long = "0123456789abcdef".repeat(30);
    let typer = {
        let input = input.clone();
        let long = long.clone();
        std::thread::spawn(move || input.act(&json!({"verb":"type","text":long}), &identity))
    };
    std::thread::sleep(Duration::from_millis(250));
    let started = Instant::now();
    let cancelled = input.cancel();
    let cancel_ms = started.elapsed().as_secs_f64() * 1000.0;
    let reply = typer.join().unwrap();
    println!("timing: cancel during type {cancel_ms:.1} ms");
    assert!(cancelled.stopped && cancelled.released, "{cancelled:?}");
    assert_eq!(
        (reply.outcome, reply.reason.as_deref()),
        ("unknown_effect", Some("cancelled"))
    );
    std::thread::sleep(Duration::from_millis(100));
    let typed = s.text().len();
    assert!(
        typed > 0 && typed < long.len(),
        "typed {typed} of {}",
        long.len()
    );

    // A stop ends the session: held input is released and no act posts again.
    assert!(input.hold_key(keys::Key {
        vk: keys::VK_SHIFT,
        extended: false
    }));
    let stop = input.stop();
    assert!(stop.released && !Input::reads_down(shift), "{stop:?}");
    assert!(encode(&stop.stop_event("escape"), Platform::Windows).is_some());
    let reply = act(&input, json!({"verb":"move","x":x,"y":y}), None);
    assert_eq!(reply["outcome"], "stopped");

    for t in [&moves, &clicks, &typing, &presses] {
        t.print();
        assert!(
            t.ack_ms.iter().all(|&ms| (0.0..=400.0).contains(&ms)),
            "{}: an acknowledgement outside 0 to 400 ms: {:?}",
            t.name,
            t.ack_ms
        );
    }
    assert_eq!(hooks::tagged(hooks::tag(1)), Some(1));
    drop(input);
    drop(s);
}

/// F24: a real key no app on the runner listens to.
const VK_F24: u16 = 0x87;

static SWALLOWED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Swallows the helper's own (tagged) F24 releases, so Windows goes on reading F24 down after
/// the helper let it go: a key the helper cannot release.
unsafe extern "system" fn swallow_proc(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code >= 0 && matches!(w.0 as u32, WM_KEYUP | WM_SYSKEYUP) {
        // SAFETY: Windows passes a KBDLLHOOKSTRUCT to a low level keyboard hook.
        if let Some(k) = unsafe { (l.0 as *const KBDLLHOOKSTRUCT).as_ref() }
            && k.vkCode == u32::from(VK_F24)
            && hooks::tagged(k.dwExtraInfo).is_some()
        {
            SWALLOWED.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            return LRESULT(1);
        }
    }
    // SAFETY: passes the event on.
    unsafe { CallNextHookEx(None, code, w, l) }
}

/// The swallowing hook on its own thread, removed when dropped.
struct Swallow {
    thread: u32,
    join: Option<std::thread::JoinHandle<()>>,
}

impl Swallow {
    fn install() -> Swallow {
        let (send, recv) = mpsc::channel();
        let join = std::thread::spawn(move || {
            // SAFETY: one hook and its message loop on this thread; removed before it ends.
            unsafe {
                let mut msg = MSG::default();
                let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE);
                let hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(swallow_proc), None, 0);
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
        assert!(installed, "the swallowing keyboard hook must install");
        Swallow {
            thread,
            join: Some(join),
        }
    }
}

impl Drop for Swallow {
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

/// Lets F24 up as a person would if the test ends with it still down, after the swallowing
/// hook is gone (it is declared before the hook, so it drops after it).
struct F24Up;

impl Drop for F24Up {
    fn drop(&mut self) {
        let f24 = Held::Key {
            vk: VK_F24,
            extended: false,
        };
        if Input::reads_down(f24) {
            let up = INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(VK_F24),
                        dwFlags: KEYEVENTF_KEYUP,
                        ..Default::default()
                    },
                },
            };
            // SAFETY: a fully built INPUT record.
            let _ = unsafe { SendInput(&[up], std::mem::size_of::<INPUT>() as i32) };
        }
    }
}

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn a_key_windows_still_reads_down_is_never_reported_released() {
    require_desktop();
    let (hooks, _events) = Hooks::install().expect("both low level hooks install");
    let input = Input::new(Arc::new(hooks));
    let _up = F24Up;
    let f24 = Held::Key {
        vk: VK_F24,
        extended: false,
    };
    let swallow = Swallow::install();
    assert!(input.hold_key(keys::Key {
        vk: VK_F24,
        extended: false
    }));
    wait_until("F24 reads down", || Input::reads_down(f24));
    assert_eq!(input.held(), ["key:135"]);

    // The release went in and Windows dropped it: the key still reads down, so it is reported
    // held and stays in the ledger, never `released`.
    let cancelled = input.cancel();
    println!("release: {cancelled:?}");
    assert!(
        SWALLOWED.load(std::sync::atomic::Ordering::SeqCst) > 0,
        "the helper's release never reached the hook"
    );
    assert!(Input::reads_down(f24), "the swallowed release took");
    assert!(!cancelled.released, "{cancelled:?}");
    assert_eq!(cancelled.held, ["key:135"], "{cancelled:?}");
    assert!(encode(&cancelled.json(3), Platform::Windows).is_some());
    assert_eq!(input.held(), ["key:135"]);

    // The next release (the stop's, after a failed gesture) finds it again.
    let again = input.release_held();
    assert!(!again.released && again.held == ["key:135"], "{again:?}");
    assert!(encode(&again.stop_event("error"), Platform::Windows).is_some());

    // Once Windows takes the release, nothing is held and the stop says released.
    drop(swallow);
    let stop = input.stop();
    assert!(stop.released && stop.held.is_empty(), "{stop:?}");
    assert!(!Input::reads_down(f24));
    assert!(input.held().is_empty());
}

/// Whether the person's primary and secondary buttons are swapped now.
fn swapped() -> bool {
    // SAFETY: a plain metric read.
    (unsafe { GetSystemMetrics(SM_SWAPBUTTON) }) != 0
}

/// Whether Windows reads this physical button's key (`VK_LBUTTON` 1, `VK_RBUTTON` 2) down.
fn physical_down(vk: u16) -> bool {
    // SAFETY: a plain state read.
    (unsafe { GetAsyncKeyState(i32::from(vk)) } as u16 & 0x8000) != 0
}

/// Swaps the primary and secondary buttons for this test, and puts them back as they were when
/// dropped, also when the test fails.
struct Unswap(bool);

impl Unswap {
    fn swap() -> Unswap {
        // SAFETY: changes the session's button setting; `drop` restores it.
        let before = unsafe { SwapMouseButton(true) }.as_bool();
        Unswap(before)
    }
}

impl Drop for Unswap {
    fn drop(&mut self) {
        // SAFETY: restores the setting read when the test swapped it.
        let _ = unsafe { SwapMouseButton(self.0) };
    }
}

/// Lets every physical button up as a person would if the test ends with one still down. It is
/// declared after [`Unswap`], so it drops first. SendInput's buttons are physical, so the swap
/// does not change which button each up lets go of.
struct ButtonsUp;

impl Drop for ButtonsUp {
    fn drop(&mut self) {
        for (vk, flags) in [
            (0x01, MOUSEEVENTF_LEFTUP),
            (0x02, MOUSEEVENTF_RIGHTUP),
            (0x04, MOUSEEVENTF_MIDDLEUP),
        ] {
            if physical_down(vk) {
                let up = INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dwFlags: flags,
                            ..Default::default()
                        },
                    },
                };
                // SAFETY: a fully built INPUT record.
                let _ = unsafe { SendInput(&[up], std::mem::size_of::<INPUT>() as i32) };
            }
        }
    }
}

/// Primary (`WM_LBUTTONDOWN`) and secondary (`WM_RBUTTONDOWN`) presses the pad received: window
/// messages carry logical buttons, after the swap.
static PAD_PRIMARY: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static PAD_SECONDARY: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

unsafe extern "system" fn pad_proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match msg {
        WM_LBUTTONDOWN | WM_LBUTTONDBLCLK => {
            PAD_PRIMARY.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
        WM_RBUTTONDOWN | WM_RBUTTONDBLCLK => {
            PAD_SECONDARY.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
        WM_DESTROY => {
            // SAFETY: ends this thread's message loop.
            unsafe { PostQuitMessage(0) };
            return LRESULT(0);
        }
        _ => {}
    }
    // SAFETY: default handling; a plain window has no menu for a secondary click.
    unsafe { DefWindowProcW(hwnd, msg, w, l) }
}

/// A plain topmost window that counts the presses it receives, on its own thread with a message
/// loop; closed when dropped.
struct Pad(HWND);

// SAFETY: a window handle is a plain identifier, usable from any thread for these calls.
unsafe impl Send for Pad {}

impl Pad {
    fn open() -> Pad {
        let (send, recv) = mpsc::channel();
        std::thread::spawn(move || {
            // SAFETY: window creation and the message loop on this thread.
            unsafe {
                let module = GetModuleHandleW(None).unwrap();
                let class = WNDCLASSW {
                    lpfnWndProc: Some(pad_proc),
                    hInstance: module.into(),
                    lpszClassName: w!("PersiJarvisInputPad"),
                    ..Default::default()
                };
                RegisterClassW(&class);
                let window = CreateWindowExW(
                    WS_EX_TOPMOST,
                    w!("PersiJarvisInputPad"),
                    w!("Persi Jarvis button test"),
                    WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                    160,
                    160,
                    480,
                    320,
                    None,
                    None,
                    Some(module.into()),
                    None,
                )
                .unwrap();
                send.send(window.0 as isize).unwrap();
                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
        });
        let window = recv.recv_timeout(Duration::from_secs(10)).unwrap();
        Pad(HWND(window as *mut _))
    }

    /// The middle of its client area, in physical screen pixels, which must be the pad's.
    fn center(&self) -> (i32, i32) {
        let mut client = RECT::default();
        let mut origin = POINT::default();
        // SAFETY: plain geometry reads.
        unsafe {
            GetClientRect(self.0, &mut client).unwrap();
            let _ = ClientToScreen(self.0, &mut origin);
        }
        let p = (origin.x + client.right / 2, origin.y + client.bottom / 2);
        // SAFETY: a plain read.
        let at = unsafe { WindowFromPoint(POINT { x: p.0, y: p.1 }) };
        assert_eq!(at, self.0, "{p:?} is not in the pad");
        p
    }
}

impl Drop for Pad {
    fn drop(&mut self) {
        // SAFETY: asks the pad's thread to close its window, which ends its loop.
        unsafe {
            let _ = PostMessageW(Some(self.0), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
    }
}

#[test]
#[ignore = "needs an interactive desktop: set PERSI_JARVIS_DESKTOP_E2E=1 and run with --ignored"]
fn left_stays_the_primary_button_when_the_buttons_are_swapped() {
    require_desktop();
    let pad = Pad::open();
    let (hooks, _events) = Hooks::install().expect("both low level hooks install");
    let input = Input::new(Arc::new(hooks));
    let _unswap = Unswap::swap();
    let _up = ButtonsUp;
    assert!(swapped(), "SwapMouseButton did not swap the buttons");
    let primary = || PAD_PRIMARY.load(std::sync::atomic::Ordering::SeqCst);
    let secondary = || PAD_SECONDARY.load(std::sync::atomic::Ordering::SeqCst);

    // A left click is the primary click: SendInput's buttons are physical, so the helper presses
    // the physical right one, and the pad receives WM_LBUTTONDOWN, never the secondary click.
    let p = pad.center();
    let (x, y) = at(p);
    let reply = act(
        &input,
        json!({"verb":"click","x":x,"y":y,"button":"left","count":1}),
        None,
    );
    assert_eq!(reply["outcome"], "done", "{reply}");
    wait_until("the primary click reached the pad", || primary() == 1);
    assert_eq!(secondary(), 0, "a left click was the secondary click");

    // A held left button is the physical right one, and the ledger reads it by that one: it
    // reads down while held and up once released, so `released` is never reported for a
    // button that still reads down.
    pad.center();
    assert!(input.hold_button(Button::Left));
    let left = Held::button(Button::Left, true);
    wait_until("the held left button reads down", || {
        Input::reads_down(left)
    });
    assert!(
        physical_down(0x02) && !physical_down(0x01),
        "the held primary button must be the physical right one"
    );
    assert_eq!(input.held(), ["button:left"]);
    wait_until("the held press reached the pad", || primary() == 2);
    assert_eq!(secondary(), 0, "a held left button was the secondary one");
    let released = input.cancel();
    assert!(
        released.released && released.held.is_empty(),
        "{released:?}"
    );
    assert!(!Input::reads_down(left));
    assert!(!physical_down(0x01) && !physical_down(0x02));
    assert!(input.held().is_empty());
}
