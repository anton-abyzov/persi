//! `windowTargets` and `selectWindow` (design 5.1), the Windows twin of the Mac helper's
//! `windowTargets` and `selectWindow` (native/live-control/LiveAgent.swift, AgentYieldRules in
//! LiveCapture.swift).
//!
//! - **The window list.** Ordinary apps' windows, front to back, from `EnumWindows`: visible
//!   (`IsWindowVisible`), not minimized (`IsIconic`), not cloaked (`DWMWA_CLOAKED`: another
//!   virtual desktop, a suspended Store app), at least 64 by 64 px, and never a tool window, an
//!   owned window (a dialog, a palette), a window that cannot be activated or a shell window. A
//!   Store app's frame (`applicationframehost.exe`) counts as the app inside it; one whose app
//!   cannot be read is left out, so a protected Store app never passes as its frame host.
//! - **`windowTargets`.** Each app's foremost window, the app in front first, then the others in
//!   z-order, at most 12. Never Persi, this helper, a protected app, a terminal or a console
//!   window (by its class too, whatever process owns it), a window whose app or owner runs at a
//!   higher integrity level, or, with one app shared, another app; nothing at all with a
//!   terminal in front. No title leaves: an entry is
//!   the app's name, id and process, the window's number and whether the app has more windows.
//!   The name is the one the app's executable gives itself (`FileDescription`: "Microsoft Edge"),
//!   as the Mac sends `localizedName`, else its file name ("Notepad"). A name the desktop denies
//!   (a password manager, a terminal, Persi) is never offered, so it never drops the listing.
//!   Without Persi in front and without the front app first, nothing is offered (the Mac's "no
//!   focus information means no suggestion"). The reply is a ticket: the request's id, good for
//!   one `selectWindow` within 60 s while the same window stays in front.
//! - **Store apps are not offered.** `observe` and the pointer checks now name a Store app by
//!   the app inside its frame (runtime.rs through `mask::window_app`), as a listing would, but
//!   bringing a frame forward by its title area has not been proven on a Store app on the
//!   `windows-2025` runner, so they stay left out (fail closed).
//! - **`selectWindow`.** Brings the chosen app's foremost window forward, only while it is still
//!   on screen, still that app's foremost window, still allowed, and the person has not touched
//!   anything since the request came. It first asks `SetForegroundWindow`, which Windows may
//!   refuse a background process (design p24); then it clicks the window's own title area once
//!   with a tagged click through the input ledger, at a point the window itself answers
//!   `HTCAPTION` for and nothing covers; otherwise it answers `selected: false`. The whole pick
//!   ends within [`PICK_WITHIN`], inside the desktop's 4 s: no click is posted once too little
//!   time is left to see it through. The protocol's reply has no reason field, so the reason
//!   stays inside (`NoPick`).
//! - **The reply text form** (`target: "bigger"` or `"smaller"`) resizes the reply Persi shows.
//!   That text lives in the pill and the text window (overlay/panels.rs, overlay/text_window.rs),
//!   which expose no reply to resize, so a listing says `reply: false` and this form answers
//!   `selected: false`, as the Mac helper does when there is no reply.
//!
//! The rules (window classes, choices, the ticket) are pure and tested on every OS; the reads and
//! the activation are Windows only.

use crate::displays::Rect;
use serde_json::{Value, json};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

/// The hello capability this module serves on Windows. `windowTargets` names both ops, the
/// listing and `selectWindow`, as on the Mac.
pub const CAPABILITIES: &[&str] = &["windowTargets"];

/// How long a listing's ticket lives (the Mac's `WindowOffer`).
pub const TICKET_LIFE: Duration = Duration::from_secs(60);
/// The most windows one listing offers (the protocol's reader).
pub const MAX_TARGETS: usize = 12;
/// The smallest side of an ordinary window (the Mac's 64 pt).
pub const MIN_SIDE: i32 = 64;
/// The longest app name a listing carries (the Mac's `AgentText.line(raw, max: 60)`).
pub const MAX_NAME: usize = 60;
/// How long the desktop waits for a `selectWindow` answer (LiveAgentPipe.ts).
pub const DESKTOP_WAIT: Duration = Duration::from_millis(4000);
/// The longest one `selectWindow` takes, from its start to its answer, inside [`DESKTOP_WAIT`].
pub const PICK_WITHIN: Duration = Duration::from_millis(3600);
/// How long `SetForegroundWindow` gets before the title click.
pub const FOREGROUND_GRACE: Duration = Duration::from_millis(300);
/// The longest the title-area hit tests take together (each one at most 100 ms).
pub const PROBE_BUDGET: Duration = Duration::from_millis(250);
/// The least time left for the title click: the tagged click and its acknowledgement, then
/// time to see the window come forward. With less left, nothing is posted.
pub const CLICK_LEAD: Duration = Duration::from_millis(1200);

/// Whether the title click still fits before the pick's end: `left` is the time to it, with
/// the hit tests still to run (`probing`) or done.
pub fn click_fits(left: Duration, probing: bool) -> bool {
    let probes = if probing {
        PROBE_BUDGET
    } else {
        Duration::ZERO
    };
    left >= CLICK_LEAD + probes
}

/// Window styles, as the Win32 headers define them (checked against the `windows` crate below).
pub const WS_CHILD: u32 = 0x4000_0000;
pub const WS_VISIBLE: u32 = 0x1000_0000;
pub const WS_THICKFRAME: u32 = 0x0004_0000;
pub const WS_MAXIMIZEBOX: u32 = 0x0001_0000;
pub const WS_EX_TOOLWINDOW: u32 = 0x0000_0080;
pub const WS_EX_APPWINDOW: u32 = 0x0004_0000;
pub const WS_EX_NOACTIVATE: u32 = 0x0800_0000;

/// Shell windows that belong to no app: the desktop, the taskbars and system UI hosts.
pub const SHELL_CLASSES: &[&str] = &[
    "Progman",
    "WorkerW",
    "Shell_TrayWnd",
    "Shell_SecondaryTrayWnd",
    "Windows.UI.Core.CoreWindow",
];

/// The Store app frame host: its windows count as the app inside them.
pub const FRAME_HOST: &str = crate::mask::FRAME_HOST;

/// What the helper reads of one top-level window.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Facts {
    /// `GWL_STYLE`.
    pub style: u32,
    /// `GWL_EXSTYLE`.
    pub ex_style: u32,
    /// It has an owner window (`GW_OWNER`).
    pub owned: bool,
    /// `IsWindowVisible`.
    pub visible: bool,
    /// `IsIconic`: minimized.
    pub iconic: bool,
    /// `DWMWA_CLOAKED` is set.
    pub cloaked: bool,
    /// `IsZoomed`: maximized.
    pub zoomed: bool,
    pub class: String,
    /// The visible frame (`DWMWA_EXTENDED_FRAME_BOUNDS`), physical pixels.
    pub bounds: Rect,
}

impl Facts {
    /// An app's own window, shown or minimized: not a child, a tool window, an owned window, a
    /// window that cannot be activated or a shell window.
    pub fn is_app_window(&self) -> bool {
        let tool = self.ex_style & WS_EX_TOOLWINDOW != 0 && self.ex_style & WS_EX_APPWINDOW == 0;
        self.visible
            && self.style & WS_CHILD == 0
            && !self.owned
            && !tool
            && self.ex_style & WS_EX_NOACTIVATE == 0
            && !SHELL_CLASSES.contains(&self.class.as_str())
    }

    /// An app window the person can see now: not minimized, not cloaked, at least 64 px a side.
    pub fn on_screen(&self) -> bool {
        self.is_app_window()
            && !self.iconic
            && !self.cloaked
            && self.bounds.width() >= MIN_SIDE
            && self.bounds.height() >= MIN_SIDE
    }

    /// The person can size it: it has a sizing border.
    pub fn resizable(&self) -> bool {
        self.style & WS_THICKFRAME != 0
    }

    /// It has a maximize button.
    pub fn can_maximize(&self) -> bool {
        self.style & WS_MAXIMIZEBOX != 0
    }
}

/// One app window in z-order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Row {
    pub hwnd: isize,
    /// The process that owns the window (`GetWindowThreadProcessId`).
    pub window_pid: u32,
    /// The app's process: the owner, or for a Store app's frame the app inside it.
    pub pid: u32,
    /// The app id (`protocol::windows_app_id`), never empty.
    pub app: String,
    pub facts: Facts,
}

/// A window's number on the wire: the low 32 bits of its handle, as `observe` and `facts` send
/// it. Window handles are 32-bit values on 64-bit Windows too.
pub fn window_id(hwnd: isize) -> u32 {
    (hwnd as usize as u64 & 0xFFFF_FFFF) as u32
}

/// `notepad.exe` as `Notepad`, as runtime.rs names the app in front, at most [`MAX_NAME`]
/// characters.
pub fn app_name(app: &str) -> String {
    let stem = app.strip_suffix(".exe").unwrap_or(app);
    let mut chars = stem.chars();
    let name: String = match chars.next() {
        Some(c) => c.to_uppercase().chain(chars).collect(),
        None => String::new(),
    };
    name.chars().take(MAX_NAME).collect()
}

/// A name in the app id alphabet: lower case, `-` for anything but a letter or a digit.
fn id_form(s: &str) -> String {
    s.trim()
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

/// Whether a spoken app name (`arrange pair`) names this app id: its file name with or without
/// `.exe`, in any case, with spaces and punctuation read as `-` (`Notepad`, `notepad.exe`,
/// `Persi layout a` for `persi-layout-a.exe`).
pub fn names_app(name: &str, app: &str) -> bool {
    let wanted = id_form(name);
    let stem = app.strip_suffix(".exe").unwrap_or(app);
    !wanted.is_empty() && (wanted == id_form(stem) || wanted == id_form(app))
}

/// The name an app gives itself (its executable's `FileDescription`), cleaned, at most
/// [`MAX_NAME`] characters; without one, its file name ([`app_name`]).
pub fn display_name(description: Option<&str>, app: &str) -> String {
    let own = description
        .map(|d| crate::uia::clean_name(d, MAX_NAME))
        .filter(|d| !d.is_empty());
    own.unwrap_or_else(|| app_name(app))
}

/// A name as words: lower case, letters and digits of any script, one `-` between words.
fn name_key(s: &str) -> String {
    s.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join("-")
}

/// Whether a spoken name (`arrange pair`) names a running app: the name it gives itself, with
/// or without a leading "Microsoft" ("Microsoft Edge", "Edge"), in any case and spacing, or its
/// file name ([`names_app`]). The Mac matches `localizedName` the same way.
pub fn names_running_app(spoken: &str, name: &str, app: &str) -> bool {
    let wanted = name_key(spoken);
    if wanted.is_empty() {
        return false;
    }
    let own = name_key(name);
    let short = own.strip_prefix("microsoft-").unwrap_or(&own);
    (!own.is_empty() && (wanted == own || wanted == short)) || names_app(spoken, app)
}

/// The app names the desktop denies (safetyRules.ts `isDeniedAppName`: fixtures.json
/// `denylist.appNames` and `denylist.terminalAppNames`). A listing entry with one of them would
/// make the desktop drop the whole listing.
pub const DESKTOP_DENIED_NAMES: &[&str] = &[
    "1password",
    "1password 7",
    "bitwarden",
    "lastpass",
    "dashlane",
    "keepassxc",
    "keychain access",
    "passwords",
    "system settings",
    "system preferences",
    "terminal",
    "iterm",
    "iterm2",
    "warp",
    "kitty",
    "alacritty",
    "ghostty",
    "wezterm",
    "hyper",
];

/// Whether a name names a protected app, a terminal or Persi, running or not: by a protected,
/// Persi or terminal app's file name, by a name the desktop denies, as `Persi` followed by nothing
/// or a non-word character (the desktop's `^persi\b`), or by any name the Windows rule denies
/// (apps.rs `is_denied_app_name`: "Windows PowerShell ISE", "Git CMD", a shell's or a WSL
/// distribution's Start name, a versioned WSL launcher).
pub fn names_denied_app(name: &str) -> bool {
    let words = name.split_whitespace().collect::<Vec<_>>().join(" ");
    let lower = words.to_lowercase();
    let persi = lower
        .strip_prefix("persi")
        .is_some_and(|rest| !rest.starts_with(|c: char| c.is_alphanumeric() || c == '_'));
    persi
        || DESKTOP_DENIED_NAMES.contains(&lower.as_str())
        || crate::protocol::WINDOWS_DENIED_APP_IDS
            .iter()
            .chain(crate::protocol::WINDOWS_PERSI_APP_IDS)
            .chain(crate::protocol::WINDOWS_TERMINAL_APP_IDS)
            .any(|app| names_app(name, app))
        || crate::apps::is_denied_app_name(name)
}

/// One app offered by `windowTargets`: its foremost window.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Choice {
    pub hwnd: isize,
    pub pid: u32,
    pub app: String,
    pub name: String,
    /// The app has more windows on screen.
    pub more: bool,
}

impl Choice {
    /// The listing entry: no title, ever.
    pub fn json(&self) -> Value {
        json!({
            "app": {"name": self.name, "bundleId": self.app, "pid": self.pid},
            "windowId": window_id(self.hwnd),
            "more": self.more,
        })
    }
}

/// A Store app's frame: the window belongs to the frame host, the app to another process.
/// Never offered (see the module notes).
pub fn frame_hosted(row: &Row) -> bool {
    row.pid != row.window_pid
}

/// A console or terminal window: a terminal app's, or one of a console class whatever process
/// owns it (`python.exe` or `ssh.exe` in a console own a `ConsoleWindowClass` window under their
/// own name, as runtime.rs reads the front). Never offered, brought forward, moved or sized.
pub fn terminal_row(row: &Row) -> bool {
    crate::protocol::is_windows_terminal_app(&row.app)
        || crate::mask::TERMINAL_CLASSES.contains(&row.facts.class.as_str())
}

/// Whether a window runs above this helper at level `own`: its app's process or the process
/// that owns the window (a Store app's frame host) is at a higher integrity level, or cannot be
/// read (`integrity::blocks`). Window calls go to the owner, input to the app.
pub fn elevated_row(own: Option<u32>, row: &Row, level: impl Fn(u32) -> Option<u32>) -> bool {
    crate::integrity::blocks(own, level(row.pid))
        || (row.window_pid != row.pid && crate::integrity::blocks(own, level(row.window_pid)))
}

/// The apps a listing offers, from `rows` front to back. `front_app` is the app of the window
/// in front; `persi`: Persi is in front, so the person may name any app behind it. `eligible`
/// says whether an app's window may be offered at all; `name_of` gives an app's name. One entry
/// per app, its foremost window on screen, the front app first; never a Store app's frame, a
/// console or terminal window ([`terminal_row`]) or a name the desktop denies; nothing unless
/// Persi or the front app leads the list.
pub fn choices(
    front_app: Option<&str>,
    persi: bool,
    rows: &[Row],
    eligible: impl Fn(&Row) -> bool,
    name_of: impl Fn(&Row) -> String,
) -> Vec<Choice> {
    let shown: Vec<&Row> = rows.iter().filter(|r| r.facts.on_screen()).collect();
    let mut order: Vec<&Row> = shown
        .iter()
        .copied()
        .filter(|r| Some(r.app.as_str()) == front_app)
        .collect();
    order.extend(shown.iter().copied());
    let mut seen: Vec<&str> = Vec::new();
    let mut picks = Vec::new();
    for row in order {
        if seen.contains(&row.app.as_str()) {
            continue;
        }
        seen.push(&row.app);
        if frame_hosted(row)
            || terminal_row(row)
            || !eligible(row)
            || row.app.is_empty()
            || row.app.len() > 255
            || window_id(row.hwnd) == 0
            || names_denied_app(&app_name(&row.app))
        {
            continue;
        }
        let name = name_of(row);
        if name.is_empty() || names_denied_app(&name) {
            continue;
        }
        let more = shown.iter().filter(|r| r.app == row.app).count() > 1;
        picks.push(Choice {
            hwnd: row.hwnd,
            pid: row.pid,
            app: row.app.clone(),
            name,
            more,
        });
    }
    let leads = picks
        .first()
        .is_some_and(|c| Some(c.app.as_str()) == front_app);
    if persi || leads {
        picks.truncate(MAX_TARGETS);
        picks
    } else {
        Vec::new()
    }
}

/// One listing, kept for the one `selectWindow` it allows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Offer {
    /// The listing request's id.
    pub ticket: i64,
    /// [`ticket_clock`] when it ends.
    pub expires: Duration,
    /// The window in front when it was listed.
    pub front: isize,
    /// The front app's foremost window on screen then, if it has one.
    pub front_window: Option<isize>,
    pub choices: Vec<Choice>,
}

/// Why a `selectWindow` selected nothing. The wire says only `selected: false`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoPick {
    /// No listing is kept (none yet, or its pick was used).
    NoListing,
    /// The ticket is not the newest listing's.
    OtherTicket,
    /// The ticket is older than [`TICKET_LIFE`].
    Expired,
    /// Not Act mode, no running session, or the person paused it.
    NotActing,
    /// The window in front, the front app's window or what is withheld changed.
    FrontChanged,
    /// The person used the mouse or keyboard since the request came.
    PersonInput,
    /// The reply text form: no reply text is held here.
    NoReply,
    /// The target is not one the listing offered, or no longer that app's foremost window.
    NotOffered,
    /// The app may not be brought forward (protected, Persi, a terminal, elevated, not shared).
    NotAllowed,
    /// Windows refused the activation and no free title area could be clicked.
    Refused,
    /// Too little of [`PICK_WITHIN`] was left to post the title click and see it through.
    Late,
    /// The app did not come forward in time.
    NotForward,
}

/// Takes the listing a `selectWindow` names: only the newest, only by its ticket, only within
/// its life. A ticket that names an older listing leaves the newest in place; otherwise the
/// listing is used up, whatever follows.
pub fn take(slot: &mut Option<Offer>, ticket: i64, now: Duration) -> Result<Offer, NoPick> {
    match slot {
        None => return Err(NoPick::NoListing),
        Some(offer) if offer.ticket != ticket => return Err(NoPick::OtherTicket),
        Some(_) => {}
    }
    let offer = slot.take().ok_or(NoPick::NoListing)?;
    if now >= offer.expires {
        return Err(NoPick::Expired);
    }
    Ok(offer)
}

/// What a `selectWindow` asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Pick {
    /// A listed window by its number.
    Window(u32),
    /// The reply text, bigger or smaller.
    Resize(bool),
}

pub fn pick_of(target: Option<&Value>) -> Option<Pick> {
    match target? {
        Value::String(s) if s == "bigger" => Some(Pick::Resize(true)),
        Value::String(s) if s == "smaller" => Some(Pick::Resize(false)),
        v => v
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .filter(|&n| n > 0)
            .map(Pick::Window),
    }
}

/// The listed choice with this window number.
pub fn chosen(offer: &Offer, target: u32) -> Option<&Choice> {
    offer.choices.iter().find(|c| window_id(c.hwnd) == target)
}

/// The foremost on-screen window of `app` in `rows`.
pub fn foremost<'a>(rows: &'a [Row], app: &str) -> Option<&'a Row> {
    rows.iter().find(|r| r.app == app && r.facts.on_screen())
}

static EPOCH: OnceLock<Instant> = OnceLock::new();
static SHIFT_MS: AtomicU64 = AtomicU64::new(0);

/// The clock tickets are read on: time since this module first read it.
pub fn ticket_clock() -> Duration {
    EPOCH.get_or_init(Instant::now).elapsed()
        + Duration::from_millis(SHIFT_MS.load(Ordering::SeqCst))
}

/// Test seam: moves the ticket clock forward, so a desktop test proves the 60 s life without
/// waiting a minute. The helper never calls it.
pub fn advance_ticket_clock(by: Duration) {
    let ms = u64::try_from(by.as_millis()).unwrap_or(u64::MAX);
    SHIFT_MS.fetch_add(ms, Ordering::SeqCst);
}

#[cfg(windows)]
pub use self::win::*;

#[cfg(windows)]
mod win {
    use super::*;
    use crate::hooks::IDLE_AFTER_MS;
    use crate::protocol::{self, Request};
    use crate::runtime::{self, Session};
    use crate::{integrity, mask};
    use std::collections::HashMap;
    use std::sync::{Mutex, MutexGuard};
    use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, POINT, WPARAM};
    use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DwmGetWindowAttribute};
    use windows::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
        QueryFullProcessImageNameW,
    };
    use windows::Win32::UI::HiDpi::{
        GetDpiForWindow, GetSystemMetricsForDpi, PhysicalToLogicalPointForPerMonitorDPI,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GA_ROOT, GW_OWNER, GWL_EXSTYLE, GWL_STYLE, GetAncestor, GetClassNameW,
        GetForegroundWindow, GetWindow, GetWindowLongPtrW, GetWindowTextW,
        GetWindowThreadProcessId, HTCAPTION, IsIconic, IsWindow, IsWindowVisible, IsZoomed,
        SM_CXPADDEDBORDER, SM_CYCAPTION, SM_CYFRAME, SMTO_ABORTIFHUNG, SMTO_ERRORONEXIT,
        SendMessageTimeoutW, SetForegroundWindow, WM_NCHITTEST, WindowFromPoint,
    };
    use windows::core::{BOOL, PCWSTR, PWSTR};

    // The pure style constants are the headers' values.
    const _: () = {
        use windows::Win32::UI::WindowsAndMessaging as wm;
        assert!(WS_CHILD == wm::WS_CHILD.0);
        assert!(WS_VISIBLE == wm::WS_VISIBLE.0);
        assert!(WS_THICKFRAME == wm::WS_THICKFRAME.0);
        assert!(WS_MAXIMIZEBOX == wm::WS_MAXIMIZEBOX.0);
        assert!(WS_EX_TOOLWINDOW == wm::WS_EX_TOOLWINDOW.0);
        assert!(WS_EX_APPWINDOW == wm::WS_EX_APPWINDOW.0);
        assert!(WS_EX_NOACTIVATE == wm::WS_EX_NOACTIVATE.0);
    };

    /// The newest listing (the worker is the only caller; the lock keeps it sound anyway).
    static OFFER: Mutex<Option<Offer>> = Mutex::new(None);

    fn offer_slot() -> MutexGuard<'static, Option<Offer>> {
        OFFER.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn hwnd(value: isize) -> HWND {
        HWND(value as *mut _)
    }

    fn class_of(h: HWND) -> String {
        let mut buf = [0u16; 128];
        // SAFETY: the buffer outlives the call; a stale handle reads as no class.
        let n = unsafe { GetClassNameW(h, &mut buf) };
        String::from_utf16_lossy(&buf[..n.clamp(0, 128) as usize])
    }

    /// What the helper reads of one window now.
    pub fn facts(h: HWND) -> Facts {
        // SAFETY: plain queries on a window handle; a stale handle reads as nothing.
        unsafe {
            let mut cloaked: u32 = 0;
            let _ = DwmGetWindowAttribute(
                h,
                DWMWA_CLOAKED,
                &mut cloaked as *mut u32 as *mut _,
                size_of::<u32>() as u32,
            );
            Facts {
                style: GetWindowLongPtrW(h, GWL_STYLE) as u32,
                ex_style: GetWindowLongPtrW(h, GWL_EXSTYLE) as u32,
                owned: GetWindow(h, GW_OWNER).is_ok_and(|o| !o.is_invalid()),
                visible: IsWindowVisible(h).as_bool(),
                iconic: IsIconic(h).as_bool(),
                cloaked: cloaked != 0,
                zoomed: IsZoomed(h).as_bool(),
                class: class_of(h),
                bounds: mask::frame_bounds(h).unwrap_or_default(),
            }
        }
    }

    /// The process that owns a window, 0 when unreadable.
    pub fn owner_pid(h: HWND) -> u32 {
        let mut pid = 0u32;
        // SAFETY: an out pointer to a local; a stale handle gives 0.
        unsafe { GetWindowThreadProcessId(h, Some(&mut pid)) };
        pid
    }

    /// The app of a window: its process, or for a Store app's frame the app process inside it.
    /// `None` when the app cannot be read.
    fn app_of(
        h: HWND,
        window_pid: u32,
        ids: &mut HashMap<u32, Option<String>>,
    ) -> Option<(u32, String)> {
        let mut id = |pid: u32| ids.entry(pid).or_insert_with(|| mask::app_id(pid)).clone();
        let app = id(window_pid)?;
        if app != FRAME_HOST {
            return Some((window_pid, app));
        }
        // Every CoreWindow child, not only the first (mask.rs `framed_app`).
        let inner = mask::framed_pid(h, window_pid)?;
        id(inner).map(|app| (inner, app))
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// A process's executable path, `None` when it cannot be read.
    fn image_path(pid: u32) -> Option<String> {
        // SAFETY: the handle is closed below; the buffer outlives the call.
        unsafe {
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
            let mut buf = [0u16; 1024];
            let mut len = buf.len() as u32;
            let read = QueryFullProcessImageNameW(
                process,
                PROCESS_NAME_WIN32,
                PWSTR(buf.as_mut_ptr()),
                &mut len,
            );
            let _ = CloseHandle(process);
            read.ok()?;
            Some(String::from_utf16_lossy(
                &buf[..(len as usize).min(buf.len())],
            ))
        }
    }

    /// The name an executable gives itself: `FileDescription` in its own language, else in US
    /// English. `None` when it gives none.
    pub fn file_description(path: &str) -> Option<String> {
        let file = wide(path);
        // SAFETY: the buffers outlive the calls; `VerQueryValueW` points into `data`, and every
        // length it gives is checked against the block before it is read.
        unsafe {
            let size = GetFileVersionInfoSizeW(PCWSTR(file.as_ptr()), None);
            if size == 0 || size > 4 * 1024 * 1024 {
                return None;
            }
            let mut data = vec![0u8; size as usize];
            GetFileVersionInfoW(
                PCWSTR(file.as_ptr()),
                None,
                size,
                data.as_mut_ptr() as *mut _,
            )
            .ok()?;
            let block = data.as_ptr() as *const core::ffi::c_void;
            let inside = |ptr: *const u8, bytes: usize| {
                let start = data.as_ptr() as usize;
                let at = ptr as usize;
                at >= start && at.saturating_add(bytes) <= start + data.len()
            };
            let mut keys = Vec::new();
            let translation = wide(r"\VarFileInfo\Translation");
            let mut ptr: *mut core::ffi::c_void = std::ptr::null_mut();
            let mut len = 0u32;
            if VerQueryValueW(block, PCWSTR(translation.as_ptr()), &mut ptr, &mut len).as_bool()
                && len >= 4
                && inside(ptr as *const u8, 4)
            {
                let pair = ptr as *const u16;
                keys.push(format!(
                    "{:04x}{:04x}",
                    pair.read_unaligned(),
                    pair.add(1).read_unaligned()
                ));
            }
            keys.push("040904b0".into());
            for key in keys {
                let sub = wide(&format!(r"\StringFileInfo\{key}\FileDescription"));
                let mut text: *mut core::ffi::c_void = std::ptr::null_mut();
                let mut units = 0u32;
                if VerQueryValueW(block, PCWSTR(sub.as_ptr()), &mut text, &mut units).as_bool()
                    && units > 0
                    && inside(text as *const u8, units as usize * 2)
                {
                    let raw: Vec<u16> = (0..units as usize)
                        .map(|i| (text as *const u16).add(i).read_unaligned())
                        .take_while(|&c| c != 0)
                        .collect();
                    let s = String::from_utf16_lossy(&raw);
                    if !s.trim().is_empty() {
                        return Some(s);
                    }
                }
            }
            None
        }
    }

    /// Descriptions by executable path for this helper's run: an executable's own name does not
    /// change while it runs. Bounded; emptied when full.
    static DESCRIPTIONS: Mutex<Vec<(String, Option<String>)>> = Mutex::new(Vec::new());
    const KEEP_DESCRIPTIONS: usize = 256;

    /// An app's name as people read it ([`display_name`]): its executable's `FileDescription`,
    /// else its file name.
    pub fn friendly_name(pid: u32, app: &str) -> String {
        let description = image_path(pid).and_then(|path| {
            let known = DESCRIPTIONS
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .find(|(p, _)| *p == path)
                .map(|(_, d)| d.clone());
            known.unwrap_or_else(|| {
                let read = file_description(&path);
                let mut kept = DESCRIPTIONS.lock().unwrap_or_else(|e| e.into_inner());
                if kept.len() >= KEEP_DESCRIPTIONS {
                    kept.clear();
                }
                kept.push((path, read.clone()));
                read
            })
        });
        display_name(description.as_deref(), app)
    }

    unsafe extern "system" fn collect(h: HWND, data: LPARAM) -> BOOL {
        // SAFETY: `data` is the `Vec<HWND>` that `rows` passed in and outlives the call.
        let list = unsafe { &mut *(data.0 as *mut Vec<HWND>) };
        list.push(h);
        BOOL(1)
    }

    /// Every app window, shown or minimized, front to back. A window whose app cannot be read
    /// is left out.
    pub fn rows() -> Vec<Row> {
        let mut handles: Vec<HWND> = Vec::new();
        // SAFETY: the callback only pushes into `handles`, which lives across the call.
        unsafe {
            let _ = EnumWindows(
                Some(collect),
                LPARAM(&mut handles as *mut Vec<HWND> as isize),
            );
        }
        let mut ids: HashMap<u32, Option<String>> = HashMap::new();
        handles
            .into_iter()
            // SAFETY: a plain query; filters most windows before the dearer reads.
            .filter(|&h| unsafe { IsWindowVisible(h) }.as_bool())
            .filter_map(|h| {
                let facts = facts(h);
                if !facts.is_app_window() {
                    return None;
                }
                let window_pid = owner_pid(h);
                if window_pid == 0 {
                    return None;
                }
                let (pid, app) = app_of(h, window_pid, &mut ids)?;
                Some(Row {
                    hwnd: h.0 as isize,
                    window_pid,
                    pid,
                    app,
                    facts,
                })
            })
            .collect()
    }

    /// A window's title, for matching a `place` target by its title. Never sent anywhere.
    pub fn title(value: isize) -> String {
        let mut buf = [0u16; 512];
        // SAFETY: the buffer outlives the call; a stale handle reads as no title.
        let n = unsafe { GetWindowTextW(hwnd(value), &mut buf) };
        String::from_utf16_lossy(&buf[..n.clamp(0, 512) as usize])
    }

    /// The window in front, 0 when none.
    pub fn foreground() -> isize {
        // SAFETY: no arguments.
        unsafe { GetForegroundWindow() }.0 as isize
    }

    /// Whether the handle still names a window owned by `window_pid`.
    pub fn same_window(value: isize, window_pid: u32) -> bool {
        // SAFETY: plain queries.
        unsafe { IsWindow(Some(hwnd(value))) }.as_bool() && owner_pid(hwnd(value)) == window_pid
    }

    /// Whether this app window may be offered or brought forward: not Persi, this helper or a
    /// protected app, not a terminal or console window ([`terminal_row`]), neither its app nor
    /// the window's owner at a higher integrity level ([`elevated_row`]), and with one app
    /// shared, that app.
    pub fn allowed(session: &Session, row: &Row) -> bool {
        let policy = session.policy();
        !policy.masks(row.hwnd, row.window_pid, Some(&row.app))
            && !policy.masks(row.hwnd, row.pid, Some(&row.app))
            && protocol::is_windows_app_id(&row.app)
            && !protocol::is_denied_windows_app(&row.app)
            && !terminal_row(row)
            && !elevated_row(integrity::own_level(), row, integrity::process_level)
            && session.scope().is_none_or(|s| s.admits(row.pid))
    }

    /// Whether the window at a physical point is `value`'s (its root window).
    fn owns_point(value: isize, p: (i32, i32)) -> bool {
        // SAFETY: plain window queries.
        unsafe {
            let at = WindowFromPoint(POINT { x: p.0, y: p.1 });
            !at.is_invalid() && GetAncestor(at, GA_ROOT) == hwnd(value)
        }
    }

    /// A point of the window's title area that nothing covers and that the window itself
    /// answers `HTCAPTION` for (a tab strip answers `HTCLIENT` over its tabs), in physical
    /// pixels. `None` when there is none, or once `until` passed or `stop` says so: each hit
    /// test waits at most 100 ms and never past `until`, and `stop` is asked before each.
    pub fn caption_point(
        value: isize,
        frame: Rect,
        until: Instant,
        stop: &dyn Fn() -> bool,
    ) -> Option<(i32, i32)> {
        let h = hwnd(value);
        // SAFETY: plain metric reads.
        let band = unsafe {
            let dpi = GetDpiForWindow(h).max(96);
            GetSystemMetricsForDpi(SM_CYCAPTION, dpi)
                + GetSystemMetricsForDpi(SM_CYFRAME, dpi)
                + GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi)
        }
        .clamp(16, (frame.height() / 3).max(16));
        let width = f64::from(frame.width());
        for dy in [band / 2, band / 3, 6] {
            for fx in [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8] {
                let p = (frame.left + (width * fx) as i32, frame.top + dy);
                let left = until.saturating_duration_since(Instant::now());
                if stop() || left.is_zero() {
                    return None;
                }
                if !frame.contains(p.0, p.1) || !owns_point(value, p) {
                    continue;
                }
                let wait_ms = left.as_millis().clamp(1, 100) as u32;
                // The window reads its hit test in its own coordinates.
                let mut logical = POINT { x: p.0, y: p.1 };
                // SAFETY: an out pointer to a local; on failure the physical point stays.
                let _ = unsafe { PhysicalToLogicalPointForPerMonitorDPI(Some(h), &mut logical) };
                let packed = (u32::from(logical.y as u16) << 16) | u32::from(logical.x as u16);
                let mut hit = 0usize;
                // SAFETY: a bounded send; a hung window aborts it.
                let sent = unsafe {
                    SendMessageTimeoutW(
                        h,
                        WM_NCHITTEST,
                        WPARAM(0),
                        LPARAM(packed as i32 as isize),
                        SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT,
                        wait_ms,
                        Some(&mut hit),
                    )
                };
                if sent.0 != 0 && hit == HTCAPTION as usize {
                    return Some(p);
                }
            }
        }
        None
    }

    /// runtime.rs routes here: `windowTargets` and `selectWindow`, on the worker.
    pub fn handle(session: &mut Session, request: &Request) -> runtime::Reply {
        match request.op.as_str() {
            "windowTargets" => Some(window_targets(session, request.id)),
            "selectWindow" => select_window(session, request),
            _ => Some(runtime::error(request.id, &request.op, "unsupported")),
        }
    }

    fn withheld_reply(id: i64, reason: &str) -> Value {
        json!({"id": id, "op": "windowTargets", "withheld": reason})
    }

    /// The front app: the app of the window in front, read through a Store frame.
    fn front_app(rows: &[Row], front: &runtime::Front) -> String {
        rows.iter()
            .find(|r| r.hwnd == front.hwnd)
            .map_or_else(|| front.app.clone(), |r| r.app.clone())
    }

    fn window_targets(session: &mut Session, id: i64) -> Value {
        // A new listing ends the one before, whatever happens next.
        *offer_slot() = None;
        if session.mode() != "act" {
            return runtime::error(id, "windowTargets", "guide_mode");
        }
        let Some(hooks) = session.live().map(|l| l.hooks.clone()) else {
            return withheld_reply(id, "no_permission");
        };
        let inputs = hooks.inputs();
        let (scene, front) = session.scene();
        let held = runtime::withheld(&scene);
        if let Some(reason) = held.filter(|r| *r != "persi_front") {
            return withheld_reply(id, reason);
        }
        // A terminal in front, by its app or by a console window's class (`python.exe` in a
        // console): nothing is offered over it.
        if scene.terminal_front {
            return withheld_reply(id, "denied_app");
        }
        let Some(front) = front.filter(|f| !protocol::is_windows_terminal_app(&f.app)) else {
            return withheld_reply(id, "denied_app");
        };
        let rows = rows();
        let app = front_app(&rows, &front);
        if protocol::is_windows_terminal_app(&app) {
            return withheld_reply(id, "denied_app");
        }
        let persi = held == Some("persi_front");
        let picks = choices(
            Some(&app),
            persi,
            &rows,
            |r| allowed(session, r),
            |r| friendly_name(r.pid, &r.app),
        );
        // Nothing may have moved while the list was read.
        let (again, now_front) = session.scene();
        if hooks.inputs() != inputs
            || runtime::withheld(&again) != held
            || now_front.map(|f| f.hwnd) != Some(front.hwnd)
        {
            return withheld_reply(id, "no_frame");
        }
        *offer_slot() = Some(Offer {
            ticket: id,
            expires: ticket_clock() + TICKET_LIFE,
            front: front.hwnd,
            front_window: foremost(&rows, &app).map(|r| r.hwnd),
            choices: picks.clone(),
        });
        let windows: Vec<Value> = picks.iter().map(Choice::json).collect();
        json!({
            "id": id,
            "op": "windowTargets",
            "windows": windows,
            "persi": persi,
            "reply": false,
        })
    }

    fn select_window(session: &mut Session, request: &Request) -> runtime::Reply {
        let id = request.id;
        let reply =
            |selected: bool| Some(json!({"id": id, "op": "selectWindow", "selected": selected}));
        // After a cancel or the stop the runtime drops this reply: they answered it already.
        reply(pick(session, request).is_ok())
    }

    /// The checks of a pick that hold before and after the wait for quiet.
    fn steady(
        session: &Session,
        offer: &Offer,
        baseline: u64,
        held: Option<&'static str>,
    ) -> Result<(), NoPick> {
        let live = session.live().ok_or(NoPick::NotActing)?;
        if live.hooks.paused() || session.mode() != "act" {
            return Err(NoPick::NotActing);
        }
        if live.hooks.inputs() != baseline {
            return Err(NoPick::PersonInput);
        }
        if ticket_clock() >= offer.expires {
            return Err(NoPick::Expired);
        }
        let (scene, front) = session.scene();
        let reason = runtime::withheld(&scene);
        if front.map(|f| f.hwnd) != Some(offer.front) || reason != held {
            return Err(NoPick::FrontChanged);
        }
        Ok(())
    }

    /// `Ok` once the chosen app is in front. `Err(None)`: a cancel or the stop came. Ends
    /// within [`PICK_WITHIN`] of its start.
    fn pick(session: &Session, request: &Request) -> Result<(), Option<NoPick>> {
        let deadline = Instant::now() + PICK_WITHIN;
        let ticket = request.get("ticket").and_then(Value::as_i64).unwrap_or(0);
        let offer = take(&mut offer_slot(), ticket, ticket_clock())?;
        let live = session.live().ok_or(NoPick::NotActing)?;
        let baseline = live.hooks.inputs();
        let (scene, _) = session.scene();
        let held = runtime::withheld(&scene);
        if held.is_some_and(|r| r != "persi_front") {
            return Err(Some(NoPick::FrontChanged));
        }
        steady(session, &offer, baseline, held)?;
        let before = rows();
        let front_app = before
            .iter()
            .find(|r| r.hwnd == offer.front)
            .map(|r| r.app.clone());
        let front_window = front_app
            .as_deref()
            .and_then(|a| foremost(&before, a))
            .map(|r| r.hwnd);
        if front_window != offer.front_window {
            return Err(Some(NoPick::FrontChanged));
        }
        let target = match pick_of(request.get("target")) {
            Some(Pick::Window(target)) => target,
            _ => return Err(Some(NoPick::NoReply)),
        };
        // A fast spoken answer can come while the talk keys are still in their quiet interval:
        // wait for quiet once, within the ticket's life, never forgiving an input.
        let quiet_by =
            (Instant::now() + Duration::from_millis(IDLE_AFTER_MS as u64 + 50)).min(deadline);
        while !live.hooks.quiet() {
            if session.cancelled() {
                return Err(None);
            }
            if Instant::now() >= quiet_by {
                return Err(Some(NoPick::PersonInput));
            }
            steady(session, &offer, baseline, held)?;
            std::thread::sleep(Duration::from_millis(10));
        }
        let choice = chosen(&offer, target).ok_or(NoPick::NotOffered)?.clone();
        let fresh = rows();
        let row = foremost(&fresh, &choice.app)
            .filter(|r| r.hwnd == choice.hwnd && r.pid == choice.pid)
            .ok_or(NoPick::NotOffered)?
            .clone();
        if !allowed(session, &row) {
            return Err(Some(NoPick::NotAllowed));
        }
        steady(session, &offer, baseline, held)?;
        if Some(row.app.as_str()) == front_app.as_deref() {
            // That app is already in front.
            return Ok(());
        }
        if session.cancelled() {
            return Err(None);
        }
        // SAFETY: a plain request; Windows may refuse it for a background process.
        let asked = unsafe { SetForegroundWindow(hwnd(row.hwnd)) }.as_bool();
        let forward = |within: Instant| -> Result<bool, Option<NoPick>> {
            loop {
                if session.cancelled() {
                    return Err(None);
                }
                if live.hooks.inputs() != baseline {
                    return Err(Some(NoPick::PersonInput));
                }
                if foreground() == row.hwnd {
                    return Ok(true);
                }
                if Instant::now() >= within {
                    return Ok(false);
                }
                std::thread::sleep(Duration::from_millis(15));
            }
        };
        let mut came = asked && forward((Instant::now() + FOREGROUND_GRACE).min(deadline))?;
        if !came {
            // The fallback: one tagged click on the window's own free title area, posted only
            // with time left to see it land; then the rest of the pick's time to come forward.
            came =
                click_title(session, &offer, &row, baseline, held, deadline)? && forward(deadline)?;
        }
        if !came {
            return Err(Some(NoPick::NotForward));
        }
        // In front, nothing withheld, still that app's foremost window.
        let (scene, front) = session.scene();
        let still = foremost(&rows(), &row.app).is_some_and(|r| r.hwnd == row.hwnd);
        if front.map(|f| f.hwnd) == Some(row.hwnd) && runtime::withheld(&scene).is_none() && still {
            Ok(())
        } else {
            Err(Some(NoPick::NotForward))
        }
    }

    /// The title-area click: posted through the ledger under the posting gate, only with
    /// [`CLICK_LEAD`] left before `deadline`, while the same window is in front, the ticket
    /// lives, the person is quiet, and the point is still the chosen window's free caption, all
    /// read again after the hit tests. `Ok(true)` once the click went in (acknowledged or not),
    /// `Ok(false)` when nothing was posted.
    fn click_title(
        session: &Session,
        offer: &Offer,
        row: &Row,
        baseline: u64,
        held: Option<&'static str>,
        deadline: Instant,
    ) -> Result<bool, Option<NoPick>> {
        let left = || deadline.saturating_duration_since(Instant::now());
        if !click_fits(left(), true) {
            return Err(Some(NoPick::Late));
        }
        steady(session, offer, baseline, held)?;
        let frame = facts(hwnd(row.hwnd)).bounds;
        let probe_until = Instant::now() + PROBE_BUDGET;
        let point = caption_point(row.hwnd, frame, probe_until, &|| session.cancelled());
        if session.cancelled() {
            return Err(None);
        }
        let point = point.ok_or(NoPick::Refused)?;
        // The hit tests took time: everything is read again before anything is posted.
        if !click_fits(left(), false) {
            return Err(Some(NoPick::Late));
        }
        steady(session, offer, baseline, held)?;
        let now = facts(hwnd(row.hwnd));
        if !now.on_screen() || now.bounds != frame || !owns_point(row.hwnd, point) {
            return Err(Some(NoPick::NotOffered));
        }
        let live = session.live().ok_or(NoPick::NotActing)?;
        let target = session.target_at(point);
        if target.elevated || target.persi || target.denied || target.terminal || target.other_app {
            return Err(Some(NoPick::NotAllowed));
        }
        let Some(posting) = session.posting() else {
            return Err(None);
        };
        let click = json!({"verb": "click", "x": 0, "y": 0, "button": "left", "count": 1});
        let at = move |_: f64, _: f64| Some(point);
        let posted = live.input.act_guarded(&click, &at, &posting.guard);
        Ok(posted.outcome == "done" || posted.post_t.is_some())
    }

    /// Test only: the newest listing's ticket.
    pub fn listed_ticket() -> Option<i64> {
        offer_slot().as_ref().map(|o| o.ticket)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{self, Platform};

    fn app_window() -> Facts {
        Facts {
            style: WS_VISIBLE | WS_THICKFRAME | WS_MAXIMIZEBOX,
            ex_style: 0,
            owned: false,
            visible: true,
            iconic: false,
            cloaked: false,
            zoomed: false,
            class: "Notepad".into(),
            bounds: Rect::new(10, 10, 640, 480),
        }
    }

    fn row(hwnd: isize, pid: u32, app: &str) -> Row {
        Row {
            hwnd,
            window_pid: pid,
            pid,
            app: app.into(),
            facts: app_window(),
        }
    }

    #[test]
    fn only_ordinary_app_windows_count() {
        let base = app_window();
        assert!(base.is_app_window() && base.on_screen());
        let not = |f: Facts, why: &str| assert!(!f.is_app_window(), "{why}");
        not(
            Facts {
                ex_style: WS_EX_TOOLWINDOW,
                ..base.clone()
            },
            "a tool window",
        );
        not(
            Facts {
                owned: true,
                ..base.clone()
            },
            "an owned dialog",
        );
        not(
            Facts {
                ex_style: WS_EX_NOACTIVATE,
                ..base.clone()
            },
            "cannot activate",
        );
        not(
            Facts {
                style: base.style | WS_CHILD,
                ..base.clone()
            },
            "a child",
        );
        not(
            Facts {
                visible: false,
                ..base.clone()
            },
            "hidden",
        );
        for class in SHELL_CLASSES {
            not(
                Facts {
                    class: (*class).into(),
                    ..base.clone()
                },
                class,
            );
        }
        // A tool window that asks for a taskbar button is an app window.
        let app_tool = Facts {
            ex_style: WS_EX_TOOLWINDOW | WS_EX_APPWINDOW,
            ..base.clone()
        };
        assert!(app_tool.is_app_window());
        // Minimized, cloaked or tiny: an app window, but not on screen.
        for f in [
            Facts {
                iconic: true,
                ..base.clone()
            },
            Facts {
                cloaked: true,
                ..base.clone()
            },
            Facts {
                bounds: Rect::new(0, 0, 63, 400),
                ..base.clone()
            },
            Facts {
                bounds: Rect::new(0, 0, 400, 63),
                ..base.clone()
            },
        ] {
            assert!(f.is_app_window() && !f.on_screen(), "{f:?}");
        }
        assert!(base.resizable() && base.can_maximize());
        let fixed = Facts {
            style: WS_VISIBLE,
            ..base
        };
        assert!(!fixed.resizable() && !fixed.can_maximize());
    }

    #[test]
    fn window_ids_are_the_low_32_bits() {
        assert_eq!(window_id(0x0001_02A4), 0x0001_02A4);
        assert_eq!(window_id(0x7_0001_02A4), 0x0001_02A4);
        // A sign-extended handle keeps its low bits.
        assert_eq!(window_id(-2), 0xFFFF_FFFE);
    }

    #[test]
    fn names_read_like_the_app_ids() {
        assert_eq!(app_name("notepad.exe"), "Notepad");
        assert_eq!(app_name("persi-layout-a.exe"), "Persi-layout-a");
        assert_eq!(
            app_name(&format!("{}.exe", "a".repeat(80))).chars().count(),
            MAX_NAME
        );
        assert!(names_app("Notepad", "notepad.exe"));
        assert!(names_app("notepad.exe", "notepad.exe"));
        assert!(names_app(" Persi layout A ", "persi-layout-a.exe"));
        assert!(names_app("Persi-layout-a", "persi-layout-a.exe"));
        assert!(!names_app("Note", "notepad.exe"));
        assert!(!names_app("", "notepad.exe"));
        assert!(!names_app("Visual Studio Code", "code.exe"));
        assert!(names_denied_app("KeePassXC"));
        assert!(names_denied_app("persi"));
        assert!(!names_denied_app("Notepad"));
        // The desktop's names too: Mac names, terminals, and `^persi\b`.
        assert!(names_denied_app("Keychain  Access"));
        assert!(names_denied_app("iTerm2"));
        assert!(names_denied_app("cmd"));
        assert!(names_denied_app("Persi layout a"));
        assert!(names_denied_app("Persi-layout-a"));
        assert!(names_denied_app("Persi (Nightly)"));
        assert!(!names_denied_app("Persistence"));
        assert!(!names_denied_app("Scratch-layout-a"));
        // The Windows names: shown names that are not a file name, shells' Start names, and a
        // versioned WSL launcher no list names.
        for name in [
            "Windows PowerShell ISE (x86)",
            "Windows Terminal Preview",
            "Git CMD",
            "Developer Command Prompt for VS 2022",
            "Ubuntu 22.04 LTS",
            "Cygwin64 Terminal",
            "MSYS2 UCRT64",
            "ubuntu2604",
            "OracleLinux_9_1",
        ] {
            assert!(names_denied_app(name), "{name}");
        }
        assert!(!names_denied_app("Ubuntero"));
        assert!(!names_denied_app("Windows Media Player"));
    }

    #[test]
    fn friendly_names_are_the_ones_apps_give_themselves() {
        assert_eq!(
            display_name(Some("Microsoft Edge"), "msedge.exe"),
            "Microsoft Edge"
        );
        assert_eq!(
            display_name(Some("  Visual\tStudio  Code "), "code.exe"),
            "Visual Studio Code"
        );
        assert_eq!(display_name(Some("   "), "notepad.exe"), "Notepad");
        assert_eq!(display_name(None, "winword.exe"), "Winword");
        let long = "x".repeat(200);
        assert_eq!(display_name(Some(&long), "a.exe").chars().count(), MAX_NAME);
        // Spoken names match the app's own name, with or without "Microsoft", or its file name.
        assert!(names_running_app(
            "Microsoft Edge",
            "Microsoft Edge",
            "msedge.exe"
        ));
        assert!(names_running_app("edge", "Microsoft Edge", "msedge.exe"));
        assert!(names_running_app("msedge", "Microsoft Edge", "msedge.exe"));
        assert!(names_running_app("Word", "Microsoft Word", "winword.exe"));
        assert!(names_running_app(
            "visual studio code",
            "Visual Studio Code",
            "code.exe"
        ));
        assert!(names_running_app("Notepad++", "Notepad++", "notepad++.exe"));
        assert!(names_running_app("Блокнот", "Блокнот", "notepad.exe"));
        assert!(!names_running_app(
            "Studio",
            "Visual Studio Code",
            "code.exe"
        ));
        assert!(!names_running_app(
            "Microsoft",
            "Microsoft Edge",
            "msedge.exe"
        ));
        assert!(!names_running_app("", "Microsoft Edge", "msedge.exe"));
        assert!(!names_running_app("  ", "", "notepad.exe"));
    }

    #[test]
    fn the_desktop_denied_names_are_the_fixtures() {
        let fixtures: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/shared/src/liveAgent/fixtures.json"
        )))
        .unwrap();
        let mut want: Vec<String> = ["appNames", "terminalAppNames"]
            .iter()
            .flat_map(|k| fixtures["denylist"][k].as_array().unwrap().clone())
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        let mut have: Vec<String> = DESKTOP_DENIED_NAMES.iter().map(|s| s.to_string()).collect();
        want.sort();
        have.sort();
        assert_eq!(have, want);
    }

    fn stem(r: &Row) -> String {
        app_name(&r.app)
    }

    #[test]
    fn one_choice_per_app_front_first_and_never_a_title() {
        let rows = vec![
            row(0x10, 1, "msedge.exe"),
            row(0x20, 2, "notepad.exe"),
            row(0x30, 1, "msedge.exe"),
            row(0x40, 3, "code.exe"),
        ];
        let picks = choices(Some("notepad.exe"), false, &rows, |_| true, stem);
        let apps: Vec<&str> = picks.iter().map(|c| c.app.as_str()).collect();
        assert_eq!(apps, ["notepad.exe", "msedge.exe", "code.exe"]);
        assert_eq!(picks[1].hwnd, 0x10, "an app's foremost window");
        assert!(picks[1].more && !picks[0].more && !picks[2].more);
        for pick in &picks {
            let v = pick.json();
            assert!(v.get("title").is_none());
            assert_eq!(v["app"]["name"], app_name(&pick.app));
        }
        // The listing as the desktop reads it.
        let reply = json!({
            "id": 7, "op": "windowTargets", "persi": false, "reply": false,
            "windows": picks.iter().map(Choice::json).collect::<Vec<_>>(),
        });
        assert!(protocol::encode(&reply, Platform::Windows).is_some());
    }

    #[test]
    fn no_suggestion_without_focus_information() {
        let rows = vec![row(0x10, 1, "msedge.exe"), row(0x20, 2, "notepad.exe")];
        // The front app is not offered (a terminal, say): nothing, unless Persi is in front.
        let not_terminal = |r: &Row| r.app != "notepad.exe";
        assert!(choices(Some("notepad.exe"), false, &rows, not_terminal, stem).is_empty());
        assert!(choices(None, false, &rows, |_| true, stem).is_empty());
        let behind = choices(Some("persi.exe"), true, &rows, |_| true, stem);
        assert_eq!(behind.len(), 2);
        // Minimized and cloaked windows are never offered.
        let mut hidden = rows.clone();
        hidden[1].facts.iconic = true;
        let picks = choices(Some("msedge.exe"), false, &hidden, |_| true, stem);
        assert_eq!(picks.len(), 1);
        // Denied names and empty ids never pass.
        let odd = vec![
            row(0x10, 1, "msedge.exe"),
            row(0x50, 5, "keepassxc.exe"),
            row(0x60, 6, ""),
        ];
        assert_eq!(
            choices(Some("msedge.exe"), false, &odd, |_| true, stem).len(),
            1
        );
    }

    #[test]
    fn store_frames_and_denied_names_are_never_offered() {
        // A Store app's frame: the window is the frame host's, the app another process's.
        let mut calculator = row(0x30, 7, "calculatorapp.exe");
        calculator.window_pid = 8;
        assert!(frame_hosted(&calculator) && !frame_hosted(&row(0x10, 1, "msedge.exe")));
        let rows = vec![row(0x10, 1, "msedge.exe"), calculator.clone()];
        let picks = choices(Some("msedge.exe"), false, &rows, |_| true, stem);
        assert_eq!(picks.len(), 1);
        assert_eq!(picks[0].app, "msedge.exe");
        // In front, it is not offered, so nothing leads and nothing is offered.
        let front = vec![calculator, row(0x10, 1, "msedge.exe")];
        assert!(choices(Some("calculatorapp.exe"), false, &front, |_| true, stem).is_empty());
        // The listing carries the app's own name; one the desktop denies is left out.
        let rows = vec![row(0x10, 1, "msedge.exe"), row(0x20, 2, "vault.exe")];
        let named = |r: &Row| match r.app.as_str() {
            "msedge.exe" => "Microsoft Edge".to_string(),
            _ => "Passwords".to_string(),
        };
        let picks = choices(Some("msedge.exe"), false, &rows, |_| true, named);
        assert_eq!(picks.len(), 1);
        assert_eq!(picks[0].json()["app"]["name"], "Microsoft Edge");
        // A name that cannot be read leaves the app out.
        assert!(
            choices(
                Some("msedge.exe"),
                false,
                &rows,
                |_| true,
                |_| String::new()
            )
            .is_empty()
        );
    }

    #[test]
    fn shells_are_never_offered_by_id_launcher_shape_or_shown_name() {
        // A shell on the shared list, a versioned WSL launcher no list names, and apps that show
        // a denied Windows name: none is offered, whichever window class they use.
        let rows = vec![
            row(0x10, 1, "msedge.exe"),
            row(0x20, 2, "git-bash.exe"),
            row(0x30, 3, "ubuntu2604.exe"),
            row(0x40, 4, "ise-host.exe"),
            row(0x50, 5, "distro.exe"),
            row(0x60, 6, "notepad.exe"),
        ];
        assert!(terminal_row(&rows[1]) && terminal_row(&rows[2]));
        assert!(!terminal_row(&rows[3]) && !terminal_row(&rows[4]));
        let named = |r: &Row| match r.app.as_str() {
            "ise-host.exe" => "Windows PowerShell ISE".to_string(),
            "distro.exe" => "Kali Linux".to_string(),
            other => app_name(other),
        };
        let picks = choices(Some("msedge.exe"), false, &rows, |_| true, named);
        let apps: Vec<&str> = picks.iter().map(|c| c.app.as_str()).collect();
        assert_eq!(apps, ["msedge.exe", "notepad.exe"]);
    }

    #[test]
    fn console_windows_are_terminals_whatever_process_owns_them() {
        let mut python = row(0x20, 2, "python.exe");
        python.facts.class = "ConsoleWindowClass".into();
        let mut terminal = row(0x30, 3, "notepad-host.exe");
        terminal.facts.class = "CASCADIA_HOSTING_WINDOW_CLASS".into();
        assert!(terminal_row(&python) && terminal_row(&terminal));
        assert!(terminal_row(&row(0x40, 4, "cmd.exe")));
        assert!(!terminal_row(&row(0x10, 1, "msedge.exe")));
        // A console window is never offered, and its app is not offered through another window.
        let rows = vec![
            row(0x10, 1, "msedge.exe"),
            python.clone(),
            row(0x50, 2, "python.exe"),
        ];
        let picks = choices(Some("msedge.exe"), false, &rows, |_| true, stem);
        let apps: Vec<&str> = picks.iter().map(|c| c.app.as_str()).collect();
        assert_eq!(apps, ["msedge.exe"]);
        // In front, nothing leads, so nothing is offered.
        let front = vec![python, row(0x10, 1, "msedge.exe")];
        assert!(choices(Some("python.exe"), false, &front, |_| true, stem).is_empty());
    }

    #[test]
    fn a_window_is_elevated_by_its_app_or_its_owner() {
        use crate::integrity::{HIGH, MEDIUM};
        let own = Some(MEDIUM);
        let levels = |high: &'static [u32], unreadable: &'static [u32]| {
            move |pid: u32| {
                if unreadable.contains(&pid) {
                    None
                } else if high.contains(&pid) {
                    Some(HIGH)
                } else {
                    Some(MEDIUM)
                }
            }
        };
        let plain = row(0x10, 1, "notepad.exe");
        assert!(!elevated_row(own, &plain, levels(&[], &[])));
        assert!(elevated_row(own, &plain, levels(&[1], &[])));
        assert!(elevated_row(own, &plain, levels(&[], &[1])));
        assert!(elevated_row(None, &plain, levels(&[], &[])));
        // A Store app's frame: the app inside and the frame's owner both count.
        let mut framed = row(0x30, 7, "calculatorapp.exe");
        framed.window_pid = 8;
        assert!(!elevated_row(own, &framed, levels(&[], &[])));
        assert!(elevated_row(own, &framed, levels(&[7], &[])));
        assert!(elevated_row(own, &framed, levels(&[8], &[])));
        assert!(elevated_row(own, &framed, levels(&[], &[8])));
    }

    #[test]
    fn a_pick_ends_inside_the_desktop_wait() {
        // Quiet wait, the foreground grace, the hit tests and the click with its look all fit.
        let worst = Duration::from_millis(hooks_quiet_ms() + 50)
            + FOREGROUND_GRACE
            + PROBE_BUDGET
            + CLICK_LEAD;
        assert!(worst <= PICK_WITHIN, "{worst:?}");
        assert!(PICK_WITHIN + Duration::from_millis(300) <= DESKTOP_WAIT);
        assert!(click_fits(PROBE_BUDGET + CLICK_LEAD, true));
        assert!(!click_fits(
            PROBE_BUDGET + CLICK_LEAD - Duration::from_millis(1),
            true
        ));
        assert!(click_fits(CLICK_LEAD, false));
        assert!(!click_fits(CLICK_LEAD - Duration::from_millis(1), false));
        assert!(!click_fits(Duration::ZERO, false));
    }

    fn hooks_quiet_ms() -> u64 {
        crate::hooks::IDLE_AFTER_MS as u64
    }

    #[test]
    fn at_most_twelve_choices() {
        let rows: Vec<Row> = (0..20)
            .map(|i| row(0x100 + i, i as u32 + 1, &format!("app{i}.exe")))
            .collect();
        let picks = choices(Some("app0.exe"), false, &rows, |_| true, stem);
        assert_eq!(picks.len(), MAX_TARGETS);
    }

    fn offer(ticket: i64, expires: Duration) -> Offer {
        Offer {
            ticket,
            expires,
            front: 0x20,
            front_window: Some(0x20),
            choices: choices(
                Some("notepad.exe"),
                false,
                &[row(0x20, 2, "notepad.exe"), row(0x10, 1, "msedge.exe")],
                |_| true,
                stem,
            ),
        }
    }

    #[test]
    fn a_ticket_is_one_pick_within_its_life() {
        let life = TICKET_LIFE;
        let mut slot = None;
        assert_eq!(take(&mut slot, 7, Duration::ZERO), Err(NoPick::NoListing));
        slot = Some(offer(7, life));
        // Another ticket leaves the listing in place.
        assert_eq!(take(&mut slot, 6, Duration::ZERO), Err(NoPick::OtherTicket));
        assert!(slot.is_some());
        let got = take(&mut slot, 7, life - Duration::from_millis(1)).unwrap();
        assert_eq!(got.ticket, 7);
        // Used up.
        assert_eq!(take(&mut slot, 7, Duration::ZERO), Err(NoPick::NoListing));
        // Older than its life: refused, and used up too.
        slot = Some(offer(8, life));
        assert_eq!(take(&mut slot, 8, life), Err(NoPick::Expired));
        assert!(slot.is_none());
    }

    #[test]
    fn picks_read_the_wire_forms() {
        assert_eq!(pick_of(Some(&json!(123))), Some(Pick::Window(123)));
        assert_eq!(pick_of(Some(&json!("bigger"))), Some(Pick::Resize(true)));
        assert_eq!(pick_of(Some(&json!("smaller"))), Some(Pick::Resize(false)));
        assert_eq!(pick_of(Some(&json!(0))), None);
        assert_eq!(pick_of(Some(&json!(5_000_000_000u64))), None);
        assert_eq!(pick_of(None), None);
        let o = offer(7, TICKET_LIFE);
        assert_eq!(
            chosen(&o, window_id(0x10)).map(|c| c.app.as_str()),
            Some("msedge.exe")
        );
        assert!(chosen(&o, 0x99).is_none());
        // Every request form the readers accept.
        for line in [
            r#"{"id":9,"op":"windowTargets"}"#,
            r#"{"id":9,"op":"selectWindow","ticket":7,"target":16}"#,
            r#"{"id":9,"op":"selectWindow","ticket":7,"target":"smaller"}"#,
        ] {
            assert!(
                protocol::parse_request(line, Platform::Windows).is_some(),
                "{line}"
            );
        }
        for reply in [
            json!({"id": 9, "op": "selectWindow", "selected": true}),
            json!({"id": 9, "op": "windowTargets", "withheld": "elevated_front"}),
            json!({"id": 9, "op": "windowTargets", "withheld": "no_frame"}),
        ] {
            assert!(
                protocol::encode(&reply, Platform::Windows).is_some(),
                "{reply}"
            );
        }
    }

    #[test]
    fn the_ticket_clock_moves_forward_on_request() {
        let before = ticket_clock();
        advance_ticket_clock(Duration::from_secs(61));
        assert!(ticket_clock() >= before + Duration::from_secs(61));
    }

    #[test]
    fn foremost_skips_hidden_windows() {
        let mut rows = vec![row(0x10, 1, "msedge.exe"), row(0x30, 1, "msedge.exe")];
        rows[0].facts.iconic = true;
        assert_eq!(foremost(&rows, "msedge.exe").map(|r| r.hwnd), Some(0x30));
        assert!(foremost(&rows, "notepad.exe").is_none());
    }
}
