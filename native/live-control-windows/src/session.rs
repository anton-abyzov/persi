//! Session changes (design sections 5.2 and 7.2): lock, sleep, sign-out, user switch, the secure
//! desktop and display changes.
//!
//! - The input desktop: before every `observe` and `act` the helper reads the name of the desktop
//!   that receives input (`OpenInputDesktop`, `GetUserObjectInformationW`). Anything but
//!   `Default` (the UAC prompt, the Ctrl+Alt+Del screen) withholds the frame with
//!   `secure_desktop` and refuses input.
//! - The session ends a running Persi Jarvis session, as on the Mac: `WTS_SESSION_LOCK` is
//!   `lock`, `PBT_APMSUSPEND` is `sleep`, and `WTS_CONSOLE_DISCONNECT`, `WTS_REMOTE_DISCONNECT`
//!   and `WTS_SESSION_LOGOFF` are `user_switch`. Windows sends them only to a window that asked,
//!   so a [`Watcher`] keeps a hidden top-level window on its own thread with its own message loop,
//!   registered with `NOTIFY_FOR_THIS_SESSION`. It also hears `WM_DISPLAYCHANGE` and
//!   `WM_DPICHANGED`, which make every observation of the display stale.
//!
//! The mapping from a message to what it means is pure and tested on every OS.
//!
//! It serves no capability by itself: runtime.rs stops on its signals and checks the desktop.

/// The hello capabilities this module serves. dispatch.rs lists only what a module names here.
pub const CAPABILITIES: &[&str] = &[];

/// The messages and codes the watcher reads, as Windows defines them (checked against the
/// `windows` crate at compile time on Windows).
pub const WM_DISPLAYCHANGE: u32 = 0x007E;
pub const WM_POWERBROADCAST: u32 = 0x0218;
pub const WM_WTSSESSION_CHANGE: u32 = 0x02B1;
pub const WM_DPICHANGED: u32 = 0x02E0;
pub const PBT_APMSUSPEND: usize = 0x0004;
pub const WTS_CONSOLE_DISCONNECT: usize = 0x2;
pub const WTS_REMOTE_DISCONNECT: usize = 0x4;
pub const WTS_SESSION_LOGOFF: usize = 0x6;
pub const WTS_SESSION_LOCK: usize = 0x7;

/// What a session or display message means for the running session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Signal {
    /// End the session; the reason is a protocol stop reason.
    Stop(&'static str),
    /// A display's resolution or scale changed: observations of it are stale.
    DisplayChanged,
}

/// The meaning of one window message, or `None` for every other message and code.
pub fn signal(message: u32, wparam: usize) -> Option<Signal> {
    match (message, wparam) {
        (WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK) => Some(Signal::Stop("lock")),
        (
            WM_WTSSESSION_CHANGE,
            WTS_CONSOLE_DISCONNECT | WTS_REMOTE_DISCONNECT | WTS_SESSION_LOGOFF,
        ) => Some(Signal::Stop("user_switch")),
        (WM_POWERBROADCAST, PBT_APMSUSPEND) => Some(Signal::Stop("sleep")),
        (WM_DISPLAYCHANGE | WM_DPICHANGED, _) => Some(Signal::DisplayChanged),
        _ => None,
    }
}

/// True when input goes to the ordinary desktop: its name is `Default`. An unreadable name is
/// the secure desktop's answer to a medium process, so it does not pass.
pub fn desktop_allows(name: Option<&str>) -> bool {
    name.is_some_and(|n| n.eq_ignore_ascii_case("Default"))
}

#[cfg(windows)]
pub use self::win::*;

#[cfg(windows)]
mod win {
    use super::Signal;
    use std::cell::RefCell;
    use std::sync::mpsc;
    use std::time::Duration;
    use windows::Win32::Foundation::{HANDLE, HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::RemoteDesktop::{
        NOTIFY_FOR_THIS_SESSION, ProcessIdToSessionId, WTSRegisterSessionNotification,
        WTSUnRegisterSessionNotification,
    };
    use windows::Win32::System::StationsAndDesktops::{
        CloseDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, GetUserObjectInformationW,
        OpenInputDesktop, UOI_NAME,
    };
    use windows::Win32::System::Threading::{GetCurrentProcessId, GetCurrentThreadId};
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW, MSG,
        PM_NOREMOVE, PeekMessageW, PostQuitMessage, PostThreadMessageW, RegisterClassW,
        TranslateMessage, WINDOW_EX_STYLE, WM_DESTROY, WM_QUIT, WNDCLASSW, WS_EX_TOOLWINDOW,
        WS_POPUP,
    };
    use windows::core::w;

    const _: () = {
        use windows::Win32::UI::WindowsAndMessaging as wm;
        assert!(super::WM_DISPLAYCHANGE == wm::WM_DISPLAYCHANGE);
        assert!(super::WM_POWERBROADCAST == wm::WM_POWERBROADCAST);
        assert!(super::WM_WTSSESSION_CHANGE == wm::WM_WTSSESSION_CHANGE);
        assert!(super::WM_DPICHANGED == wm::WM_DPICHANGED);
        assert!(super::PBT_APMSUSPEND == wm::PBT_APMSUSPEND as usize);
        assert!(super::WTS_CONSOLE_DISCONNECT == wm::WTS_CONSOLE_DISCONNECT as usize);
        assert!(super::WTS_REMOTE_DISCONNECT == wm::WTS_REMOTE_DISCONNECT as usize);
        assert!(super::WTS_SESSION_LOGOFF == wm::WTS_SESSION_LOGOFF as usize);
        assert!(super::WTS_SESSION_LOCK == wm::WTS_SESSION_LOCK as usize);
    };

    /// The name of the desktop that receives input now, or `None` when it cannot be opened or
    /// read (the secure desktop refuses a medium process).
    pub fn input_desktop() -> Option<String> {
        // SAFETY: the desktop handle is closed below; the buffer outlives the call.
        unsafe {
            let desk =
                OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS).ok()?;
            let mut name = [0u16; 64];
            let mut needed = 0u32;
            let read = GetUserObjectInformationW(
                HANDLE(desk.0),
                UOI_NAME,
                Some(name.as_mut_ptr().cast()),
                std::mem::size_of_val(&name) as u32,
                Some(&mut needed),
            );
            let _ = CloseDesktop(desk);
            read.ok()?;
            let end = name.iter().position(|&c| c == 0).unwrap_or(name.len());
            Some(String::from_utf16_lossy(&name[..end]))
        }
    }

    /// True when input goes to the `Default` desktop now.
    pub fn on_default_desktop() -> bool {
        super::desktop_allows(input_desktop().as_deref())
    }

    /// This process's session id; 0 is the services session, which has no desktop.
    pub fn session_id() -> Option<u32> {
        let mut id = 0u32;
        // SAFETY: an out pointer to a local.
        unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut id) }.ok()?;
        Some(id)
    }

    type Notify = Box<dyn Fn(Signal) + Send>;

    thread_local! {
        static NOTIFY: RefCell<Option<Notify>> = const { RefCell::new(None) };
    }

    unsafe extern "system" fn proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
        if msg == WM_DESTROY {
            // SAFETY: the window registered itself on creation; this thread ends its loop.
            unsafe {
                let _ = WTSUnRegisterSessionNotification(hwnd);
                PostQuitMessage(0);
            }
            return LRESULT(0);
        }
        if let Some(signal) = super::signal(msg, w.0) {
            NOTIFY.with(|n| {
                if let Some(notify) = n.borrow().as_ref() {
                    notify(signal);
                }
            });
            if msg == super::WM_POWERBROADCAST {
                // TRUE: the suspend may go on; the release path runs on another thread.
                return LRESULT(1);
            }
        }
        // SAFETY: default handling of every other message.
        unsafe { DefWindowProcW(hwnd, msg, w, l) }
    }

    /// The hidden window that hears session, power and display messages, until dropped.
    pub struct Watcher {
        thread_id: u32,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl Watcher {
        /// Starts the watcher; `notify` runs on its thread for every signal.
        pub fn start(notify: impl Fn(Signal) + Send + 'static) -> Result<Watcher, String> {
            let notify: Notify = Box::new(notify);
            let (ready_tx, ready) = mpsc::channel::<Result<u32, String>>();
            let thread = std::thread::Builder::new()
                .name("persi-session".into())
                .spawn(move || {
                    // SAFETY: class and window creation and the message loop of this thread;
                    // the window lives and dies here.
                    unsafe {
                        let mut msg = MSG::default();
                        let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE);
                        NOTIFY.with(|n| *n.borrow_mut() = Some(notify));
                        let made = (|| -> Result<HWND, String> {
                            let module = GetModuleHandleW(None).map_err(|e| e.to_string())?;
                            let class = WNDCLASSW {
                                lpfnWndProc: Some(proc),
                                hInstance: module.into(),
                                lpszClassName: w!("PersiJarvisSession"),
                                ..Default::default()
                            };
                            // A second watcher in one process finds the class registered.
                            let _ = RegisterClassW(&class);
                            // A top-level window, never shown: power and display broadcasts go
                            // to top-level windows only.
                            let hwnd = CreateWindowExW(
                                WINDOW_EX_STYLE(WS_EX_TOOLWINDOW.0),
                                w!("PersiJarvisSession"),
                                w!("Persi Jarvis session"),
                                WS_POPUP,
                                0,
                                0,
                                0,
                                0,
                                None,
                                None,
                                Some(module.into()),
                                None,
                            )
                            .map_err(|e| e.to_string())?;
                            if let Err(e) =
                                WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION)
                            {
                                let _ = DestroyWindow(hwnd);
                                return Err(e.to_string());
                            }
                            Ok(hwnd)
                        })();
                        let hwnd = match made {
                            Ok(hwnd) => hwnd,
                            Err(e) => {
                                let _ = ready_tx.send(Err(e));
                                return;
                            }
                        };
                        let _ = ready_tx.send(Ok(GetCurrentThreadId()));
                        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                            if msg.hwnd.is_invalid() && msg.message == WM_QUIT_REQUEST {
                                let _ = DestroyWindow(hwnd);
                                continue;
                            }
                            let _ = TranslateMessage(&msg);
                            DispatchMessageW(&msg);
                        }
                        NOTIFY.with(|n| *n.borrow_mut() = None);
                    }
                })
                .map_err(|e| e.to_string())?;
            let thread_id = ready
                .recv_timeout(Duration::from_secs(5))
                .map_err(|_| "the session watcher did not start".to_string())??;
            Ok(Watcher {
                thread_id,
                thread: Some(thread),
            })
        }
    }

    /// Asks the watcher thread to destroy its window, which ends its loop.
    const WM_QUIT_REQUEST: u32 = windows::Win32::UI::WindowsAndMessaging::WM_APP + 1;

    impl Drop for Watcher {
        fn drop(&mut self) {
            // SAFETY: posts to the watcher thread's queue, made before `start` returned.
            unsafe {
                if PostThreadMessageW(self.thread_id, WM_QUIT_REQUEST, WPARAM(0), LPARAM(0))
                    .is_err()
                {
                    let _ = PostThreadMessageW(self.thread_id, WM_QUIT, WPARAM(0), LPARAM(0));
                }
            }
            if let Some(t) = self.thread.take() {
                let _ = t.join();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_session_and_power_messages_to_stop_reasons() {
        assert_eq!(
            signal(WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK),
            Some(Signal::Stop("lock"))
        );
        for code in [
            WTS_CONSOLE_DISCONNECT,
            WTS_REMOTE_DISCONNECT,
            WTS_SESSION_LOGOFF,
        ] {
            assert_eq!(
                signal(WM_WTSSESSION_CHANGE, code),
                Some(Signal::Stop("user_switch"))
            );
        }
        assert_eq!(
            signal(WM_POWERBROADCAST, PBT_APMSUSPEND),
            Some(Signal::Stop("sleep"))
        );
        // Unlock, logon, connect and resume end nothing.
        for code in [0x1, 0x3, 0x5, 0x8] {
            assert_eq!(signal(WM_WTSSESSION_CHANGE, code), None, "code {code}");
        }
        assert_eq!(signal(WM_POWERBROADCAST, 0x7), None, "resume");
        assert_eq!(signal(WM_POWERBROADCAST, 0x12), None, "resume automatic");
        assert_eq!(signal(WM_DISPLAYCHANGE, 0), Some(Signal::DisplayChanged));
        assert_eq!(
            signal(WM_DPICHANGED, 0x0090_0090),
            Some(Signal::DisplayChanged)
        );
        assert_eq!(signal(0x0001, WTS_SESSION_LOCK), None, "another message");
        for reason in ["lock", "user_switch", "sleep"] {
            assert!(crate::protocol::STOP_REASONS.contains(&reason));
        }
    }

    #[test]
    fn only_the_default_desktop_takes_input() {
        assert!(desktop_allows(Some("Default")));
        assert!(desktop_allows(Some("default")));
        assert!(
            !desktop_allows(Some("Winlogon")),
            "the UAC and Ctrl+Alt+Del desktop"
        );
        assert!(!desktop_allows(Some("Screen-saver")));
        assert!(!desktop_allows(Some("")));
        assert!(!desktop_allows(None), "unreadable is the secure desktop");
    }
}
