//! The `permissions` report and the Settings pages Windows uses for them (design section 7.1).
//!
//! Nothing here captures the screen or posts input, so `hello` and `check` show nothing on screen
//! (no yellow capture border before consent):
//!
//! - `screen` is `granted` when Windows Graphics Capture is supported, the process is not in
//!   session 0 and the input desktop is `Default`; `restricted` otherwise.
//! - `accessibility` is `granted` when the UI Automation root element reads; `restricted` if not.
//! - `inputMonitoring` is `granted` when both low level hooks install (tried, then removed at
//!   once); `restricted` if one cannot. A success is kept, and a running session's own hooks
//!   count as one, so nothing is probed while they run. A failure is tried again at most once
//!   a second ([`HookProbe`]), so a passing condition (the secure desktop at `hello`) does not
//!   refuse every later start.
//! - `microphone` is what speech/mic.rs last proved by opening it: `missing` before any try,
//!   then `granted` or `denied` (Windows has no way to ask without opening it).
//! - `speech` is `notRequired`: Windows asks no Speech Recognition grant.
//!
//! `openPane` opens the one Windows Settings page that applies, the microphone's. Every other
//! permission needs no Windows setting, so its pane is `unsupported`.
//!
//! The derivation from those facts is pure and tested on every OS.

/// The hello capabilities this module serves. dispatch.rs lists only what a module names here;
/// `permissions` itself is answered whenever the session is built (dispatch.rs).
pub const CAPABILITIES: &[&str] = &[];

/// What the report is derived from.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Facts {
    /// `GraphicsCaptureSession::IsSupported`.
    pub capture_supported: bool,
    /// This process's session id, when readable.
    pub session_id: Option<u32>,
    /// The input desktop is `Default`.
    pub default_desktop: bool,
    /// The UI Automation root element read.
    pub automation_root: bool,
    /// Both low level hooks installed.
    pub hooks: bool,
}

/// The report for these facts, with every permission name the protocol knows.
pub fn report_from(f: &Facts) -> serde_json::Value {
    let state = |ok: bool| if ok { "granted" } else { "restricted" };
    let screen = f.capture_supported && f.session_id.is_some_and(|id| id != 0) && f.default_desktop;
    serde_json::json!({
        "microphone": "missing",
        "speech": "notRequired",
        "screen": state(screen),
        "accessibility": state(f.automation_root),
        "inputMonitoring": state(f.hooks),
    })
}

/// When the low level hooks are installed to read `inputMonitoring`: never again once they
/// installed, and after a failure at most once per [`HookProbe::RETRY_MS`]. Times are the
/// helper clock in ms.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct HookProbe {
    granted: bool,
    tried_at: Option<f64>,
}

impl HookProbe {
    pub const RETRY_MS: f64 = 1000.0;

    pub const fn new() -> HookProbe {
        HookProbe {
            granted: false,
            tried_at: None,
        }
    }

    /// Whether the hooks installed once (or a session's own hooks did).
    pub fn granted(&self) -> bool {
        self.granted
    }

    /// Whether to try the hooks at `now`.
    pub fn due(&self, now: f64) -> bool {
        !self.granted && self.tried_at.is_none_or(|at| now - at >= Self::RETRY_MS)
    }

    /// The hooks were tried at `now`.
    pub fn tried(&mut self, ok: bool, now: f64) {
        self.granted |= ok;
        self.tried_at = Some(now);
    }

    /// A session installed its own hooks: proof enough, and no probe may run beside them.
    pub fn proven(&mut self) {
        self.granted = true;
    }
}

/// The Windows Settings page for a permission's `openPane`, or `None` when the permission needs
/// no Windows setting.
pub fn pane(name: &str) -> Option<&'static str> {
    match name {
        "microphone" => Some("ms-settings:privacy-microphone"),
        _ => None,
    }
}

/// What `hello` and `permissions` report. Off Windows nothing is granted.
#[cfg(not(windows))]
pub fn report() -> serde_json::Value {
    serde_json::json!({
        "microphone": "missing",
        "speech": "notRequired",
        "screen": "missing",
        "accessibility": "missing",
        "inputMonitoring": "missing",
    })
}

#[cfg(windows)]
pub use self::win::*;

#[cfg(windows)]
mod win {
    use super::{Facts, HookProbe};
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, Ordering};
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
        CoUninitialize,
    };
    use windows::Win32::UI::Accessibility::{CUIAutomation8, IUIAutomation};
    use windows::Win32::UI::Shell::{
        SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW, ShellExecuteExW,
    };
    use windows::core::{PCWSTR, w};

    static PROBE: Mutex<HookProbe> = Mutex::new(HookProbe::new());
    /// Set once the hooks installed: every later report reads it without the probe's lock.
    static GRANTED: AtomicBool = AtomicBool::new(false);

    /// True when the hooks installed here once (removed at once), or a session's own hooks
    /// did. A failure is tried again at most once a second.
    fn hooks_install() -> bool {
        if GRANTED.load(Ordering::SeqCst) {
            return true;
        }
        // Waits for a probe another thread runs (installs and removes at once), so a report
        // never says `restricted` only because two threads asked together.
        let mut probe = PROBE.lock().unwrap_or_else(|e| e.into_inner());
        if GRANTED.load(Ordering::SeqCst) {
            return true;
        }
        if probe.due(crate::hooks::helper_time()) {
            let ok = crate::hooks::Hooks::install().is_ok();
            probe.tried(ok, crate::hooks::helper_time());
        }
        if probe.granted() {
            GRANTED.store(true, Ordering::SeqCst);
        }
        probe.granted()
    }

    /// A session's own hooks installed: Input Monitoring is granted, and the report never
    /// installs a second set beside them.
    pub fn hooks_installed() {
        GRANTED.store(true, Ordering::SeqCst);
        if let Ok(mut probe) = PROBE.try_lock() {
            probe.proven();
        }
    }

    /// True when the UI Automation root element reads on this thread.
    fn automation_root() -> bool {
        crate::capture::com_init();
        // SAFETY: COM calls on this thread, which joined the multithreaded apartment above.
        unsafe {
            CoCreateInstance::<_, IUIAutomation>(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
                .and_then(|a| a.GetRootElement())
                .is_ok()
        }
    }

    /// The facts the report reads now.
    pub fn facts() -> Facts {
        Facts {
            capture_supported: crate::capture::supported(),
            session_id: crate::session::session_id(),
            default_desktop: crate::session::on_default_desktop(),
            automation_root: automation_root(),
            hooks: hooks_install(),
        }
    }

    /// What `hello` and `permissions` report now.
    pub fn report() -> serde_json::Value {
        crate::speech::mic::with_microphone(super::report_from(&facts()))
    }

    /// Opens the Windows Settings page of `name`. `None` when it has none; `Some(false)` when
    /// Windows would not open it.
    pub fn open_pane(name: &str) -> Option<bool> {
        let page = super::pane(name)?;
        // The shell wants a single-threaded apartment, so the call gets a thread of its own.
        let opened = std::thread::spawn(move || {
            let wide: Vec<u16> = page.encode_utf16().chain([0]).collect();
            // SAFETY: COM setup on this new thread; the strings outlive the synchronous call
            // (`SEE_MASK_NOASYNC`), and the thread leaves its apartment before it ends.
            unsafe {
                let joined = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
                let mut info = SHELLEXECUTEINFOW {
                    cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
                    fMask: SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
                    lpVerb: w!("open"),
                    lpFile: PCWSTR(wide.as_ptr()),
                    // SW_SHOWNORMAL
                    nShow: 1,
                    ..Default::default()
                };
                let ok = ShellExecuteExW(&mut info).is_ok();
                if joined {
                    CoUninitialize();
                }
                ok
            }
        })
        .join()
        .unwrap_or(false);
        Some(opened)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{PERMISSION_NAMES, PERMISSION_STATES};

    fn all() -> Facts {
        Facts {
            capture_supported: true,
            session_id: Some(1),
            default_desktop: true,
            automation_root: true,
            hooks: true,
        }
    }

    #[test]
    fn grants_what_windows_allows_without_a_prompt() {
        let r = report_from(&all());
        assert_eq!(r["screen"], "granted");
        assert_eq!(r["accessibility"], "granted");
        assert_eq!(r["inputMonitoring"], "granted");
        assert_eq!(
            r["microphone"], "missing",
            "the pure report leaves the microphone to speech/mic.rs"
        );
        assert_eq!(r["speech"], "notRequired");
        let names: Vec<&str> = r.as_object().unwrap().keys().map(String::as_str).collect();
        for name in PERMISSION_NAMES {
            assert!(names.contains(name), "{name} is reported");
            assert!(PERMISSION_STATES.contains(&r[*name].as_str().unwrap()));
        }
        assert_eq!(names.len(), PERMISSION_NAMES.len());
    }

    #[test]
    fn restricts_each_permission_by_its_own_fact() {
        let screen = |f: Facts| report_from(&f)["screen"].clone();
        assert_eq!(
            screen(Facts {
                capture_supported: false,
                ..all()
            }),
            "restricted"
        );
        assert_eq!(
            screen(Facts {
                session_id: Some(0),
                ..all()
            }),
            "restricted",
            "session 0 has no desktop"
        );
        assert_eq!(
            screen(Facts {
                session_id: None,
                ..all()
            }),
            "restricted"
        );
        assert_eq!(
            screen(Facts {
                default_desktop: false,
                ..all()
            }),
            "restricted",
            "the secure desktop"
        );
        let r = report_from(&Facts {
            automation_root: false,
            hooks: false,
            ..all()
        });
        assert_eq!(r["screen"], "granted");
        assert_eq!(r["accessibility"], "restricted");
        assert_eq!(r["inputMonitoring"], "restricted");
    }

    #[test]
    fn keeps_a_hook_success_and_retries_a_failure_once_a_second() {
        let mut probe = HookProbe::new();
        assert!(probe.due(0.0), "the first report tries");
        probe.tried(false, 10.0);
        assert!(!probe.granted());
        assert!(!probe.due(500.0), "not again within a second");
        assert!(probe.due(1010.0), "a passing failure is tried again");
        probe.tried(true, 1010.0);
        assert!(probe.granted());
        assert!(!probe.due(1_000_000.0), "a success is kept");
        let mut session = HookProbe::new();
        session.proven();
        assert!(
            session.granted() && !session.due(0.0),
            "a session's hooks are proof"
        );
    }

    #[test]
    fn opens_only_the_microphone_page() {
        assert_eq!(pane("microphone"), Some("ms-settings:privacy-microphone"));
        for name in ["screen", "accessibility", "inputMonitoring", "speech"] {
            assert_eq!(pane(name), None, "{name} needs no Windows setting");
        }
    }
}
