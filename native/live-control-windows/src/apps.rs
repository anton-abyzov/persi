//! The app index, `folders`, the launch look (`facts` with `openBundle`) and the `open`,
//! `openFolder`, `openFile` and `visit` verbs (design 5.1 and section 11), and the `--agent-apps`
//! picker list.
//!
//! # Identity
//!
//! Every app crosses the pipe by its Windows app id: the executable's file name in lower case,
//! `-` for any character outside `[a-z0-9.-]` (`protocol::windows_app_id`, `msedge.exe`). Paths,
//! shortcut files and Store AppUserModelIDs stay in the helper. Only the picker list
//! (`--agent-apps`) carries a path, in the share form `protocol::is_share` reads.
//!
//! # The index
//!
//! Built in the background on its own apartment thread, at most once a minute: File Explorer
//! (as the Mac adds Finder), the Start menu shortcuts of the user and of all users resolved to
//! their targets, and the Store apps of the Apps folder (their executable read from the package
//! manifest). The running windowed processes are merged in on every `apps` request, as the Mac
//! merges its running apps, and the generation moves whenever the list changes. The first
//! build starts with the first request this module gets, and at a start once runtime.rs calls
//! [`warm`], as the Mac starts its index at `start`. Until it is built, File Explorer and the
//! in-box apps stand in for it, as the Mac resolves an app by its path meanwhile. Only apps with
//! a window of their own are named: a console program (a REPL, an interpreter) and a program
//! that runs what it is handed (a script host, a system console) never are.
//!
//! # Launching
//!
//! A launch posts no input, so it holds no posting gate; it checks `session.cancelled()` instead,
//! as UI Automation steps do. A desktop app starts with `ShellExecuteExW` (its Start menu
//! shortcut when it has one), a Store app with `IApplicationActivationManager`. Both run on a
//! short-lived apartment thread, so a hung shell extension never holds the worker. `open`
//! answers `opened` only once a window or the process of that app id is seen; `openFolder`,
//! `openFile` and `visit` only once that app is in front, as on the Mac. Otherwise
//! `unknown_effect`, also when the shell call fails, since it may have started the app anyway.
//! A running app is brought forward, never started twice: when Windows keeps its window behind,
//! `open` answers `unknown_effect` `not_front`. Every wait of an act (the index, the shell call,
//! seeing the app) counts against one [`ACT_BUDGET`], inside the desktop's 10 s.
//!
//! # Safety
//!
//! Every verb checks, in this order: a one-app share (refused `other_app`), `guide_mode`, the
//! look (a `facts` look only for the one `open` it was taken for, within 2 s), the person
//! (`person_input`, `paused`), the scene (`launch_refusal`), then the target: protected apps,
//! Persi and terminals by name and by id (the shared `denylistWindows` lists, also by every name
//! the resolved app gives itself), console programs and script hosts, system roots and links
//! that lead into one, files only in a code editor, folders only in File Explorer or a code
//! editor, pages only over `http` or `https` in a browser. The person and the scene are read
//! again right before the first effect, since finding the target can wait on the index, and
//! again right before any push of a window to the front (`activate`, `wait_for`).

use crate::protocol;
use crate::runtime::Scene;
use serde_json::{Value, json};
use std::collections::{HashSet, VecDeque};
use std::time::Duration;

/// The hello capabilities this module serves. dispatch.rs lists only what a module names here.
/// `openContext` is the launch look served here plus `facts` `frontOnly`, which the runtime's
/// `facts` answers (uia.rs names `facts`).
pub const CAPABILITIES: &[&str] = &["apps", "folders", "openContext", "files"];

/// At most this many apps in the index (protocol `MAX_APP_INDEX`).
pub const MAX_INDEX: usize = 4000;
/// At most this many names per app (protocol `MAX_APP_NAMES`).
pub const MAX_NAMES: usize = 6;
/// At most this many rows in the picker list (`LIVE_AGENT_SHAREABLE_APPS_MAX`).
pub const PICKER_MAX: usize = 30;
/// How long `apps` waits for the first build, as the Mac's `whenReady(timeout: 3)`.
pub const INDEX_WAIT: Duration = Duration::from_secs(3);
/// The installed part of the index is built again when older than this.
pub const INDEX_FRESH: Duration = Duration::from_secs(60);
/// A launch look authorizes its `open` only this long (Mac rule).
pub const LAUNCH_LOOK_FOR: Duration = Duration::from_secs(2);
/// Folder search: levels below each root, time, directories listed, candidates kept.
pub const FOLDER_DEPTH: usize = 5;
pub const FOLDER_BUDGET: Duration = Duration::from_millis(1500);
pub const FOLDER_DIRS: usize = 40_000;
pub const FOLDER_FOUND: usize = 200;
/// The `folders` reply comes by then at the latest, inside the desktop's 3 s: a listing that
/// hangs on a slow drive answers what is known, `complete: false`.
pub const FOLDER_ANSWER: Duration = Duration::from_millis(2200);
/// Every wait of one act, from its start: the index, the activation, the shell call and seeing
/// the app. The desktop closes the pipe when an act takes 10 s.
pub const ACT_BUDGET: Duration = Duration::from_secs(8);
/// The longest the shell call itself may take before the launch counts as hung.
pub const LAUNCH_WAIT: Duration = Duration::from_secs(5);
/// No shell call starts with less than this left of the act's budget to see its effect.
pub const SEE_MIN: Duration = Duration::from_secs(1);
/// After the shell call: how long to look for the app's window or process.
pub const SEE_WAIT: Duration = Duration::from_secs(3);
/// After the window was seen: how long it may take to come to the front.
pub const FRONT_WAIT: Duration = Duration::from_millis(1500);
/// How long a running app's window gets to come to the front.
pub const ACTIVATE_WAIT: Duration = Duration::from_millis(500);

// ---------------------------------------------------------------------------------------------
// Names, places and entries

/// Where an app's executable lives, as a class (protocol `APP_PLACES`); the path never crosses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Place {
    /// Under the Windows folder.
    System,
    /// Under Program Files, or a Store app.
    Applications,
    /// Under the user's profile (`AppData\Local\Programs`).
    Home,
    Other,
}

impl Place {
    pub fn as_str(self) -> &'static str {
        match self {
            Place::System => "system",
            Place::Applications => "applications",
            Place::Home => "home",
            Place::Other => "other",
        }
    }
}

/// The folders a place is read from, as `SHGetKnownFolderPath` names them.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Roots {
    pub windows: String,
    pub program_files: Vec<String>,
    pub profile: String,
}

fn under(path: &str, root: &str) -> bool {
    let root = root.trim_end_matches('\\');
    !root.is_empty()
        && path.len() > root.len() + 1
        && path.is_char_boundary(root.len())
        && path[..root.len()].eq_ignore_ascii_case(root)
        && path.as_bytes()[root.len()] == b'\\'
}

/// The place of an executable at `path`. Pure.
pub fn place_of(path: &str, roots: &Roots) -> Place {
    if under(path, &roots.windows) {
        Place::System
    } else if roots.program_files.iter().any(|r| under(path, r)) {
        Place::Applications
    } else if under(path, &roots.profile) {
        Place::Home
    } else {
        Place::Other
    }
}

/// The last part of a Windows path.
pub fn file_name(path: &str) -> &str {
    path.rsplit(['\\', '/']).next().unwrap_or(path)
}

/// The app id of an executable path, or `None` when it is not an `.exe` with an id.
pub fn app_id_of_path(path: &str) -> Option<String> {
    let name = file_name(path);
    let exe = name.len() > 4 && name.get(name.len() - 4..)?.eq_ignore_ascii_case(".exe");
    exe.then(|| protocol::windows_app_id(name)).flatten()
}

fn strip_suffix_ignore_case<'a>(s: &'a str, suffix: &str) -> Option<&'a str> {
    let cut = s.len().checked_sub(suffix.len())?;
    s.get(cut..)?
        .eq_ignore_ascii_case(suffix)
        .then(|| s[..cut].trim_end())
}

/// An untrusted app name as people read it, or `None`: control characters out, at most 200
/// units, no `.exe` or `.lnk`, and never anything that reads as a path.
pub fn clean_app_name(raw: &str) -> Option<String> {
    let mut name = crate::uia::clean_name(raw, 200);
    for suffix in [".exe", ".lnk"] {
        if let Some(stem) = strip_suffix_ignore_case(&name, suffix) {
            name = stem.to_string();
        }
    }
    let b = name.as_bytes();
    let drive = b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':';
    (!name.is_empty() && !name.contains(['\\', '/']) && !drive).then_some(name)
}

/// Up to six clean, distinct names, the first first (the Mac's `names`).
pub fn names(raw: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for value in raw {
        let Some(name) = clean_app_name(&value) else {
            continue;
        };
        if seen.insert(name.to_lowercase()) {
            out.push(name);
            if out.len() == MAX_NAMES {
                break;
            }
        }
    }
    out
}

/// How an app starts. Kept in the helper only.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Launch {
    /// Its Start menu shortcut, with the shortcut's own arguments and folder.
    Shortcut(String),
    /// Its executable.
    Exe(String),
    /// A Store app, by AppUserModelID.
    Store(String),
    /// Known only as running, with no readable path.
    None,
}

/// One app of the index.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    pub id: String,
    pub names: Vec<String>,
    pub running: bool,
    pub place: Place,
    pub launch: Launch,
    /// The executable, when known: what `openFolder` and `openFile` hand a path to.
    pub exe: Option<String>,
}

impl Entry {
    /// The row the desktop reads (`readAppEntry`): never a path.
    pub fn json(&self) -> Value {
        json!({
            "bundleId": self.id,
            "names": self.names,
            "running": self.running,
            "place": self.place.as_str(),
        })
    }
}

/// One running app with a window, read from its process.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Running {
    pub id: String,
    pub names: Vec<String>,
    pub path: Option<String>,
    pub place: Place,
}

/// Adds `entry`, or folds its names into the app of the same id. Entries with no name or an
/// invalid id are dropped, so every row passes the desktop's reader.
pub fn add(list: &mut Vec<Entry>, entry: Entry) {
    if !protocol::is_windows_app_id(&entry.id) || entry.names.is_empty() {
        return;
    }
    if let Some(have) = list.iter_mut().find(|e| e.id == entry.id) {
        have.names = names(have.names.iter().chain(&entry.names).cloned());
        return;
    }
    if list.len() < MAX_INDEX {
        list.push(entry);
    }
}

/// The installed apps with the running ones marked and named; one missing is added (the Mac's
/// `merge`). Pure.
pub fn merge(installed: &[Entry], running: &[Running]) -> Vec<Entry> {
    let mut list: Vec<Entry> = installed
        .iter()
        .cloned()
        .map(|mut e| {
            e.running = false;
            e
        })
        .collect();
    for app in running {
        if let Some(have) = list.iter_mut().find(|e| e.id == app.id) {
            have.running = true;
            have.names = names(have.names.iter().chain(&app.names).cloned());
            if have.exe.is_none() {
                have.exe.clone_from(&app.path);
            }
            continue;
        }
        let stem = app.id.trim_end_matches(".exe").to_string();
        add(
            &mut list,
            Entry {
                id: app.id.clone(),
                names: names(app.names.iter().cloned().chain([stem])),
                running: true,
                place: app.place,
                launch: app.path.clone().map_or(Launch::None, Launch::Exe),
                exe: app.path.clone(),
            },
        );
    }
    list
}

/// The `apps` reply: `unchanged` when the desktop already has this generation of a built index,
/// else the rows, cut to fit one record.
pub fn apps_reply(
    id: i64,
    generation: u64,
    entries: &[Entry],
    since: Option<u64>,
    built: bool,
) -> Value {
    if built && since == Some(generation) {
        return json!({"id": id, "op": "apps", "generation": generation, "unchanged": true});
    }
    let mut n = entries.len().min(MAX_INDEX);
    loop {
        let rows: Vec<Value> = entries[..n].iter().map(Entry::json).collect();
        let reply = json!({"id": id, "op": "apps", "generation": generation, "apps": rows});
        if n == 0 || protocol::encode(&reply, protocol::Platform::Windows).is_some() {
            return reply;
        }
        n /= 2;
    }
}

// ---------------------------------------------------------------------------------------------
// Protected names, editors and browsers

/// Windows names of protected apps and terminals that are not their executable's name
/// (safetyRules.ts `WINDOWS_DENIED_APP_NAMES`, the `denylistWindows.appNames` fixture).
pub const WINDOWS_DENIED_APP_NAMES: &[&str] = &[
    "command prompt",
    "windows powershell",
    "windows powershell (x86)",
    "windows powershell ise",
    "windows powershell ise (x86)",
    "powershell ise",
    "powershell 7",
    "windows terminal",
    "windows terminal preview",
    "git bash",
    "git cmd",
    "credential manager",
    "settings",
    "windows settings",
];

/// The Start names a WSL distribution, Cygwin, MSYS2 or MinGW shell begins with, each followed by
/// the end of the name or a character that is not a word character (safetyRules.ts
/// `WINDOWS_SHELL_NAME`, its `^(?:ubuntu|...|clang64)\b` half, with each `?` spelled out).
const WINDOWS_SHELL_NAME_STARTS: &[&str] = &[
    "ubuntu",
    "debian",
    "kali linux",
    "opensuse",
    "suse linux enterprise",
    "sles",
    "oracle linux",
    "oraclelinux",
    "almalinux",
    "fedora remix",
    "fedoraremix",
    "pengwin",
    "alpine wsl",
    "arch wsl",
    "archwsl",
    "cygwin",
    "cygwin64",
    "msys2",
    "mingw",
    "mingw32",
    "mingw64",
    "ucrt64",
    "clang64",
];

/// A JavaScript regular expression's word character without the `u` flag: `[A-Za-z0-9_]`.
fn js_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// Whether `name` (lower case, spaces collapsed) is a name Windows shows for a command shell:
/// "command prompt" or "powershell" as whole words anywhere ("Developer Command Prompt for VS
/// 2022", "PowerShell 7 (x64)"), or a WSL distribution's, Cygwin's, MSYS2's or MinGW's Start name
/// ("Ubuntu 22.04 LTS", "Cygwin64 Terminal"). The hand-written form of safetyRules.ts
/// `WINDOWS_SHELL_NAME`; the `denylistWindows.patterns` fixture rows hold both to it. Pure.
pub fn is_windows_shell_name(name: &str) -> bool {
    let bounded_after = |rest: &str| !rest.chars().next().is_some_and(js_word);
    let whole_word = |word: &str| {
        name.match_indices(word).any(|(at, _)| {
            !name[..at].chars().next_back().is_some_and(js_word)
                && bounded_after(&name[at + word.len()..])
        })
    };
    whole_word("command prompt")
        || whole_word("powershell")
        || WINDOWS_SHELL_NAME_STARTS
            .iter()
            .any(|start| name.strip_prefix(start).is_some_and(bounded_after))
}
/// The Mac's protected and terminal names (safetyRules.ts `DENYLIST_APP_NAMES`,
/// `TERMINAL_APP_NAMES`), which the desktop's gate also applies on Windows.
const MAC_DENIED_APP_NAMES: &[&str] = &[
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

/// A protected app, Persi or a terminal, by app id.
pub fn denied_or_terminal(id: &str) -> bool {
    protocol::is_denied_windows_app(id) || protocol::is_windows_terminal_app(id)
}

fn compact(s: &str) -> String {
    s.chars()
        .filter(char::is_ascii_alphanumeric)
        .collect::<String>()
        .to_ascii_lowercase()
}

/// Whether a name `open` or `visit` gives is one Persi Jarvis never opens on Windows: a
/// protected app, Persi or a terminal, by the name Windows shows, by executable name with or
/// without `.exe` or a path, or by id (safetyRules.ts `isDeniedWindowsAppName`, plus the Mac
/// names the desktop also denies). Every name list is asked of the name both as given and with
/// `.exe` dropped, so `terminal.exe` is refused as `terminal` is; safetyRules.ts asks the same.
/// Quotes of any kind are trimmed from both ends. Pure.
pub fn is_denied_app_name(raw: &str) -> bool {
    let quotes = |c: char| {
        matches!(
            c,
            '"' | '\'' | '\u{201c}' | '\u{201d}' | '\u{2018}' | '\u{2019}'
        )
    };
    let trimmed = raw
        .trim()
        .trim_matches(quotes)
        .trim_end_matches(['\\', '/']);
    let last = file_name(trimmed);
    let name = last
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    if name.is_empty() {
        return false;
    }
    let listed = |said: &str| {
        // `^persi\b`: Persi, `Persi (Nightly)`, `persi-live-control`, never `Personal`.
        let persi = said
            .strip_prefix("persi")
            .is_some_and(|rest| !rest.starts_with(|c: char| c.is_alphanumeric() || c == '_'));
        !said.is_empty()
            && (WINDOWS_DENIED_APP_NAMES.contains(&said)
                || is_windows_shell_name(said)
                || MAC_DENIED_APP_NAMES.contains(&said)
                || persi)
    };
    let bare = name.strip_suffix(".exe").unwrap_or(&name);
    if listed(&name) || listed(bare) {
        return true;
    }
    [
        protocol::windows_app_id(&format!("{bare}.exe")),
        Some(format!("{}.exe", compact(bare))),
    ]
    .into_iter()
    .flatten()
    .any(|id| denied_or_terminal(&id))
}

/// Code editors that open a folder or a file (appNames.ts `WINDOWS_FOLDER_EDITOR_APP_IDS`).
pub const FOLDER_EDITOR_APP_IDS: &[&str] = &[
    "code.exe",
    "code---insiders.exe",
    "vscodium.exe",
    "cursor.exe",
    "windsurf.exe",
    "zed.exe",
    "sublime-text.exe",
    "studio64.exe",
];
const JETBRAINS: &[&str] = &[
    "idea",
    "pycharm",
    "webstorm",
    "goland",
    "rider",
    "clion",
    "phpstorm",
    "rubymine",
    "rustrover",
    "datagrip",
];
/// Web browsers (liveAgentApps.ts `WINDOWS_BROWSER_APP_IDS`).
pub const BROWSER_APP_IDS: &[&str] = &[
    "msedge.exe",
    "chrome.exe",
    "firefox.exe",
    "brave.exe",
    "opera.exe",
    "vivaldi.exe",
    "arc.exe",
    "zen.exe",
    "chromium.exe",
];
/// File Explorer, the folder app when none is named.
pub const FILE_EXPLORER: &str = "explorer.exe";

/// appNames.ts `isFolderEditorOn(id, "windows")`. Pure.
pub fn is_folder_editor(id: &str) -> bool {
    let id = id.to_ascii_lowercase();
    if FOLDER_EDITOR_APP_IDS.contains(&id.as_str()) {
        return true;
    }
    let Some(stem) = id.strip_suffix(".exe") else {
        return false;
    };
    let stem = stem.strip_suffix("64").unwrap_or(stem);
    JETBRAINS.contains(&stem)
}

pub fn is_browser(id: &str) -> bool {
    BROWSER_APP_IDS.contains(&id.to_ascii_lowercase().as_str())
}

/// Why `open` may not start this app, by its id, or `None`: a protected app, Persi, a terminal,
/// or a program that runs what it is handed ([`is_script_host`]). Pure.
pub fn open_refusal(id: &str) -> Option<&'static str> {
    (denied_or_terminal(id) || is_script_host(id)).then_some("denied_app")
}

/// Why `open` may not start the app a name resolved to, or `None`: by its id, and by every name
/// it gives itself, so a Start menu shortcut named "Git Bash" to an executable no list names is
/// denied as "Git Bash" is. Pure.
pub fn entry_refusal(entry: &Entry) -> Option<&'static str> {
    open_refusal(&entry.id).or_else(|| {
        entry
            .names
            .iter()
            .any(|n| is_denied_app_name(n))
            .then_some("denied_app")
    })
}

/// Why this app may not open a folder, or `None`: File Explorer or a code editor only, never a
/// protected app or a terminal (a folder there is a shell). Pure.
pub fn folder_app_refusal(id: &str) -> Option<&'static str> {
    if protocol::is_denied_windows_app(id) {
        return Some("denied_app");
    }
    if protocol::is_windows_terminal_app(id) {
        return Some("terminal");
    }
    if is_denied_app_name(id) {
        return Some("denied_app");
    }
    if !id.eq_ignore_ascii_case(FILE_EXPLORER) && !is_folder_editor(id) {
        return Some("not_folder_app");
    }
    None
}

/// Why this app may not open a file, or `None`: a code editor only, never a terminal, a
/// launcher or a script runner, which could run it (the Mac's `fileAppRefusal`). Pure.
pub fn file_app_refusal(id: &str) -> Option<&'static str> {
    if protocol::is_denied_windows_app(id) {
        return Some("denied_app");
    }
    if protocol::is_windows_terminal_app(id) {
        return Some("terminal");
    }
    if !is_folder_editor(id) {
        return Some("no_editor");
    }
    None
}

/// Why a page may not open in this browser, or `None`. Pure.
pub fn browser_refusal(id: &str) -> Option<&'static str> {
    if denied_or_terminal(id) {
        return Some("denied_app");
    }
    if !is_browser(id) {
        return Some("not_browser");
    }
    None
}

/// Only `https`, as the Windows reader takes a `visit` (so the `https` handler is the one that
/// opens it), one plain token with a host: no space, quote, backslash or control character, so
/// it can never break out of a command line. Pure.
pub fn visit_url_allowed(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("https://") else {
        return false;
    };
    !rest.is_empty()
        && !rest.starts_with('/')
        && url.len() <= 2048
        && url
            .bytes()
            .all(|b| (0x21..=0x7e).contains(&b) && b != b'"' && b != b'\\')
}

/// A path as one quoted command-line argument, or `None` when it could break out of the quotes.
pub fn quoted(path: &str) -> Option<String> {
    (!path.contains('"') && !path.ends_with('\\') && !path.is_empty())
        .then(|| format!("\"{path}\""))
}

/// The path `std::fs::canonicalize` gives, as a plain drive path, or `None` for a network path.
pub fn plain_path(canonical: &str) -> Option<String> {
    let rest = canonical.strip_prefix(r"\\?\").unwrap_or(canonical);
    let b = rest.as_bytes();
    (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\')
        .then(|| rest.to_string())
}

/// Why the scene keeps a launch from starting, or `None` (design 7.2, the Mac's launch checks).
/// A launch posts no input, so a terminal in front does not matter; Persi in front matters only
/// without a launch look, which is taken over Persi on purpose. Pure.
pub fn launch_refusal(s: &Scene, launch_look: bool) -> Option<&'static str> {
    if !s.default_desktop {
        return Some("secure_desktop");
    }
    if s.front_elevated {
        return Some("elevated_target");
    }
    if s.shared_away || s.other_app {
        return Some("other_app");
    }
    if s.persi_front && !launch_look {
        return Some("persi_front");
    }
    if s.denied_front {
        return Some("denied_app");
    }
    if s.secure_input {
        return Some("secure_input");
    }
    None
}

/// The answer of an `open` whose push of a running app's window to the front was withheld right
/// before it: `refusal` is what a cancel (`stopped`), the person, the scene or the window said
/// then. With nothing done it stands; once a minimized window was asked to restore (`restored`),
/// the act had an effect, so it is `unknown_effect` with the refusal's reason (its error code, or
/// `cancelled` for a cancel) and the act's `postT`. Pure.
pub fn withheld_push(refusal: Value, restored: bool, post: f64) -> Value {
    if !restored {
        return refusal;
    }
    let reason = ["reason", "error"]
        .iter()
        .find_map(|k| refusal.get(*k).and_then(Value::as_str))
        .unwrap_or("cancelled");
    let id = refusal.get("id").and_then(Value::as_i64).unwrap_or(0);
    let t = refusal.get("t").and_then(Value::as_f64).unwrap_or(post);
    let mut reply = crate::runtime::act_reply(id, "unknown_effect", Some(reason), t.max(post));
    reply["postT"] = json!(post);
    reply
}

/// The one app a name means: an app id exactly, else one app by a name it gives itself, else
/// one app whose executable is that name. `app_not_found` or `app_ambiguous` otherwise. Pure.
pub fn resolve<'a>(raw: &str, entries: &'a [Entry]) -> Result<&'a Entry, &'static str> {
    let said = raw.trim().to_lowercase();
    if said.ends_with(".exe")
        && let Some(id) = protocol::windows_app_id(&said)
    {
        return entries.iter().find(|e| e.id == id).ok_or("app_not_found");
    }
    let spaced = |s: &str| {
        s.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase()
    };
    let said_spaced = spaced(&said);
    // "the Notepad app" means Notepad, unless an app is named with the word.
    let wanted = said_spaced
        .strip_suffix(" app")
        .unwrap_or(&said_spaced)
        .to_string();
    let tiers: [&dyn Fn(&Entry) -> bool; 3] = [
        &|e| {
            e.names
                .iter()
                .any(|n| spaced(n) == said_spaced || spaced(n) == wanted)
        },
        &|e| {
            let c = compact(&wanted);
            !c.is_empty() && e.names.iter().any(|n| compact(n) == c)
        },
        &|e| {
            let c = compact(&wanted);
            !c.is_empty() && compact(e.id.trim_end_matches(".exe")) == c
        },
    ];
    for tier in tiers {
        let found: Vec<&Entry> = entries.iter().filter(|e| tier(e)).collect();
        match found.as_slice() {
            [] => continue,
            [one] => return Ok(one),
            _ => return Err("app_ambiguous"),
        }
    }
    Err("app_not_found")
}

// ---------------------------------------------------------------------------------------------
// Shortcuts and Store packages

/// Programs that run a script, a library, an installer, a snap-in or a command handed to them,
/// or that are a shell themselves: a shortcut to one runs that payload, not an app, and typing
/// into one can run code, so the index never names them and `open` refuses them (the Mac opens
/// only app bundles and denies System Settings). Console programs (`python.exe`, `node.exe`,
/// `wsl.exe`) are left out by their executable's subsystem ([`pe_subsystem`]); these have a
/// window of their own. By app id (`powershell_ise.exe` is `powershell-ise.exe`).
const SCRIPT_HOSTS: &[&str] = &[
    "wscript.exe",
    "cscript.exe",
    "mshta.exe",
    "rundll32.exe",
    "regsvr32.exe",
    "msiexec.exe",
    "mmc.exe",
    "control.exe",
    "regedit.exe",
    "pythonw.exe",
    "javaw.exe",
    "powershell-ise.exe",
    "git-bash.exe",
    "mintty.exe",
    "wsl.exe",
    "bash.exe",
];

/// Whether an app id is a script, installer or command host. Pure.
pub fn is_script_host(id: &str) -> bool {
    SCRIPT_HOSTS.contains(&id.to_ascii_lowercase().as_str())
}

/// Why `open` or `visit` refuses an app by the name it was given, before any index is read, or
/// `None`: a protected app, Persi or a terminal by any name ([`is_denied_app_name`]), or a
/// script, installer or command host named by its executable (`mmc.exe`, a path to
/// `control.exe`), which the index never holds, so it is refused as what it is. A bare word
/// (`Control`) may name an app, so only the executable form counts. Pure.
pub fn open_name_refusal(raw: &str) -> Option<&'static str> {
    if is_denied_app_name(raw) {
        return Some("denied_app");
    }
    let name = file_name(raw.trim().trim_matches(['"', '\'']));
    app_id_of_path(name)
        .is_some_and(|id| is_script_host(&id))
        .then_some("denied_app")
}

/// The subsystem of an executable with a window of its own (`IMAGE_SUBSYSTEM_WINDOWS_GUI`).
pub const SUBSYSTEM_GUI: u16 = 2;

/// The `Subsystem` of a Windows executable's optional header, read from the file's first bytes,
/// or `None` when they hold no PE image or its header lies past them. Pure.
pub fn pe_subsystem(head: &[u8]) -> Option<u16> {
    let u16_at = |at: usize| {
        head.get(at..at + 2)
            .map(|b| u16::from_le_bytes([b[0], b[1]]))
    };
    if head.get(..2)? != b"MZ" {
        return None;
    }
    let pe = head
        .get(0x3c..0x40)
        .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize)?;
    if pe > head.len() || head.get(pe..pe + 4)? != b"PE\0\0" {
        return None;
    }
    // The file header (20 bytes) follows the signature; its `SizeOfOptionalHeader` is at 16.
    let optional_size = usize::from(u16_at(pe + 20)?);
    let optional = pe + 24;
    // PE32 and PE32+ both keep `Subsystem` at offset 68 of the optional header.
    let magic = u16_at(optional)?;
    if !matches!(magic, 0x10b | 0x20b) || optional_size < 70 {
        return None;
    }
    u16_at(optional + 68)
}

/// Whether a Start menu shortcut is no app to open: an uninstaller, a script or installer host,
/// or a target that is not an executable (a help file, a web link). Pure.
pub fn skip_shortcut(name: &str, target: &str) -> bool {
    let name = name.to_lowercase();
    let file = file_name(target).to_lowercase();
    name.contains("uninstall")
        || file.starts_with("unins")
        || file.starts_with("uninstall")
        || app_id_of_path(target).is_none_or(|id| is_script_host(&id))
}

/// The executable a Squirrel shortcut starts (`Update.exe --processStart "Slack.exe"`), by file
/// name: `Update.exe` runs it from beside itself, so a name with a folder in it (which could
/// lead anywhere) is none. Pure.
pub fn squirrel_exe(target: &str, args: &str) -> Option<String> {
    if !file_name(target).eq_ignore_ascii_case("update.exe") {
        return None;
    }
    let at = args.find("--processStart")? + "--processStart".len();
    let rest = args[at..].trim_start_matches(['=', ' ']);
    let exe = match rest.strip_prefix('"') {
        Some(quoted) => quoted.split('"').next()?,
        None => rest.split_whitespace().next()?,
    };
    let plain = !exe.is_empty() && !exe.contains(['\\', '/', ':']) && exe != "." && exe != "..";
    plain.then(|| exe.to_string())
}

/// The app a Squirrel shortcut starts, by id ([`squirrel_exe`]). Pure.
pub fn squirrel_target(target: &str, args: &str) -> Option<String> {
    app_id_of_path(&squirrel_exe(target, args)?)
}

/// Where the executable `exe` a Squirrel shortcut starts may lie, from its `Update.exe` at
/// `update` and the names of the entries of `Update.exe`'s folder: the stub beside it and the
/// copy in each `app-<version>` folder, which `Update.exe` runs. Each one that exists must have
/// a window of its own before the shortcut is an app's (a console program opens a REPL). Pure.
pub fn squirrel_exes(update: &str, exe: &str, children: &[String]) -> Vec<String> {
    let Some(root) = update.rsplit_once(['\\', '/']).map(|(dir, _)| dir) else {
        return Vec::new();
    };
    let mut out = vec![format!("{root}\\{exe}")];
    let mut versions: Vec<&String> = children
        .iter()
        .filter(|c| {
            c.get(..4).is_some_and(|p| p.eq_ignore_ascii_case("app-"))
                && !c.contains(['\\', '/'])
                && c.as_str() != "app-"
        })
        .collect();
    versions.sort();
    out.extend(versions.into_iter().map(|v| format!("{root}\\{v}\\{exe}")));
    out
}

/// The process whose app a top-level window shows, from its owner `pid` and that process's app
/// id (`None`: unreadable): the owner, or for a Store app's frame ([`crate::mask::FRAME_HOST`])
/// the app process `framed` reads inside it (runtime.rs and mask.rs read windows so too). `None`
/// when the owner cannot be read or the frame holds no app of another process: such a window is
/// no app's, so it is never activated, waited for or offered (fail closed). Pure.
pub fn shown_pid(
    pid: u32,
    owner_app: Option<&str>,
    framed: impl FnOnce() -> Option<u32>,
) -> Option<u32> {
    if owner_app? != crate::mask::FRAME_HOST {
        return Some(pid);
    }
    framed().filter(|&inner| inner != 0 && inner != pid)
}

fn attribute<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let mut from = 0;
    while let Some(i) = tag[from..].find(name) {
        let at = from + i;
        from = at + name.len();
        let before = tag[..at].chars().last();
        if !before.is_some_and(char::is_whitespace) {
            continue;
        }
        let rest = tag[from..].trim_start();
        let Some(rest) = rest.strip_prefix('=') else {
            continue;
        };
        let rest = rest.trim_start();
        let quote = rest.chars().next().filter(|c| *c == '"' || *c == '\'')?;
        return rest[1..].split(quote).next();
    }
    None
}

/// The attributes of the `<Application>` whose `Id` is `app` in a package manifest.
fn application_tag<'a>(xml: &'a str, app: &str) -> Option<&'a str> {
    let mut rest = xml;
    while let Some(i) = rest.find("<Application") {
        let tail = &rest[i + "<Application".len()..];
        rest = tail;
        if !tail.starts_with(char::is_whitespace) {
            continue;
        }
        let tag = &tail[..tail.find('>').unwrap_or(tail.len())];
        if attribute(tag, "Id") == Some(app) {
            return Some(tag);
        }
    }
    None
}

/// The executable file name of the `<Application>` whose `Id` is `app` in a package manifest
/// (`AppxManifest.xml`). Pure.
pub fn manifest_executable(xml: &str, app: &str) -> Option<String> {
    let exe = attribute(application_tag(xml, app)?, "Executable")?;
    Some(file_name(exe).to_string())
}

/// Whether the `<Application>` whose `Id` is `app` runs in a console (`desktop4:Subsystem` or
/// `uap10:Subsystem` is `console`, as a Store Python declares). Pure.
pub fn manifest_console(xml: &str, app: &str) -> bool {
    let Some(tag) = application_tag(xml, app) else {
        return false;
    };
    let mut from = 0;
    while let Some(i) = tag[from..].find("Subsystem") {
        let at = from + i;
        from = at + "Subsystem".len();
        let before = tag[..at].chars().last();
        if !before.is_some_and(|c| c == ':' || c.is_whitespace()) {
            continue;
        }
        let Some(rest) = tag[from..].trim_start().strip_prefix('=') else {
            continue;
        };
        let rest = rest.trim_start();
        let Some(quote) = rest.chars().next().filter(|c| *c == '"' || *c == '\'') else {
            continue;
        };
        if rest[1..]
            .split(quote)
            .next()
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("console"))
        {
            return true;
        }
    }
    false
}

// ---------------------------------------------------------------------------------------------
// Folder search

pub const ATTR_HIDDEN: u32 = 0x2;
pub const ATTR_SYSTEM: u32 = 0x4;
pub const ATTR_DIRECTORY: u32 = 0x10;
pub const ATTR_REPARSE: u32 = 0x400;
pub const ATTR_OFFLINE: u32 = 0x1000;
pub const ATTR_RECALL_ON_OPEN: u32 = 0x4_0000;
pub const ATTR_RECALL_ON_DATA_ACCESS: u32 = 0x40_0000;

/// One entry of a directory listing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Child {
    pub name: String,
    pub attributes: u32,
    /// A link that leads elsewhere (a junction or a symbolic link: a name-surrogate reparse
    /// point). Other reparse points, such as cloud files, stay where they are.
    pub link: bool,
}

/// The file system the search reads: the real one on Windows, a fixture in tests.
pub trait Tree {
    /// The entries of a directory, empty when it cannot be read.
    fn children(&self, path: &str) -> Vec<Child>;
    /// Where a link leads, as a plain drive path, or `None`.
    fn resolve(&self, path: &str) -> Option<String>;
}

/// What a search found: `(name, path)` best first, and whether it looked everywhere.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Found {
    pub folders: Vec<(String, String)>,
    pub complete: bool,
}

/// The name to look for: no wildcard or separator, trimmed, lower case; `None` when empty.
pub fn folder_query(raw: &str) -> Option<String> {
    let clean: String = crate::uia::clean_name(raw, 100)
        .chars()
        .filter(|c| !matches!(c, '*' | '?' | '\\' | '/'))
        .collect();
    let trimmed = clean.trim().to_lowercase();
    (!trimmed.is_empty()).then_some(trimmed)
}

fn words(s: &str) -> String {
    s.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Best first: the name equal to the query, then starting with it, then the rest; shallower
/// paths first; then by path (the Mac's `order`). Pure.
pub fn order_folders(query: &str, mut paths: Vec<String>) -> Vec<String> {
    let wanted = words(query);
    let score = |p: &str| {
        let name = words(file_name(p));
        if name == wanted {
            0
        } else if name.starts_with(&wanted) {
            1
        } else {
            2
        }
    };
    paths.sort_by(|a, b| {
        score(a)
            .cmp(&score(b))
            .then(a.matches('\\').count().cmp(&b.matches('\\').count()))
            .then(a.cmp(b))
    });
    paths
}

/// A name search under `roots` (the known folders and the profile): every folder whose name
/// holds the query, at most `FOLDER_DEPTH` levels down. It never lists or enters a hidden or
/// system folder, a path `protocol::is_windows_folder_path` refuses (`AppData`, `node_modules`,
/// dot folders, system roots), or a link that leads to one; it lists but never enters a cloud
/// placeholder, so nothing downloads. Only a link is resolved (one open each); a cloud file
/// stays where it is. The roots themselves count when their name matches (a Documents folder
/// moved to OneDrive). `within(true)` is asked before each listing and `within(false)` before
/// each entry of one, and the search stops when it answers false: the time, the listing budget
/// (counted on `true`) and the request still owed.
pub fn search(
    tree: &dyn Tree,
    roots: &[String],
    query: &str,
    limit: usize,
    within: &mut dyn FnMut(bool) -> bool,
) -> Found {
    let Some(wanted) = folder_query(query) else {
        return Found {
            folders: Vec::new(),
            complete: true,
        };
    };
    let matches = |name: &str| name.to_lowercase().contains(&wanted);
    let mut seen = HashSet::new();
    let mut queue = VecDeque::new();
    let mut hits = Vec::new();
    let mut cut = false;
    for root in roots {
        if !protocol::is_windows_folder_path(root) || !seen.insert(root.to_lowercase()) {
            continue;
        }
        if matches(file_name(root)) {
            hits.push(root.clone());
        }
        queue.push_back((root.clone(), 0usize));
    }
    'walk: while let Some((dir, depth)) = queue.pop_front() {
        if !within(true) {
            cut = true;
            break;
        }
        for child in tree.children(&dir) {
            if !within(false) {
                cut = true;
                break 'walk;
            }
            let a = child.attributes;
            if a & ATTR_DIRECTORY == 0 || a & (ATTR_HIDDEN | ATTR_SYSTEM) != 0 {
                continue;
            }
            let path = format!("{dir}\\{}", child.name);
            if !protocol::is_windows_folder_path(&path) {
                continue;
            }
            let key = if a & ATTR_REPARSE != 0 && child.link {
                match tree.resolve(&path) {
                    Some(to) if protocol::is_windows_folder_path(&to) => to,
                    _ => continue,
                }
            } else {
                path.clone()
            };
            if !seen.insert(key.to_lowercase()) {
                continue;
            }
            if matches(&child.name) {
                hits.push(path.clone());
                if hits.len() >= FOLDER_FOUND {
                    cut = true;
                    break 'walk;
                }
            }
            let placeholder =
                a & (ATTR_OFFLINE | ATTR_RECALL_ON_OPEN | ATTR_RECALL_ON_DATA_ACCESS) != 0;
            if depth + 1 < FOLDER_DEPTH && !placeholder {
                queue.push_back((path, depth + 1));
            }
        }
    }
    let ordered = order_folders(&wanted, hits);
    let complete = !cut && ordered.len() <= limit;
    let folders = ordered
        .into_iter()
        .filter_map(|p| {
            let name = crate::uia::clean_name(file_name(&p), 255);
            (!name.is_empty()).then_some((name, p))
        })
        .take(limit)
        .collect();
    Found { folders, complete }
}

/// The `folders` reply.
pub fn folders_reply(id: i64, found: &Found) -> Value {
    let rows: Vec<Value> = found
        .folders
        .iter()
        .map(|(name, path)| json!({"name": name, "path": path}))
        .collect();
    json!({"id": id, "op": "folders", "folders": rows, "complete": found.complete})
}

// ---------------------------------------------------------------------------------------------
// Launch looks and the picker

/// The launch looks a `facts` with `openBundle` took: one at a time, each for one `open` of
/// that bundle, as the Mac's `openBundle` observation. The runtime keeps the look itself
/// (`keep_facts_look`); this keeps what it may open, keyed by its id and creation time so a
/// look id of an earlier session never matches.
#[derive(Debug, Default)]
pub struct Launches {
    look: Option<(String, std::time::Instant, String)>,
}

impl Launches {
    pub const fn new() -> Self {
        Launches { look: None }
    }

    /// A new launch look replaces any earlier one (the Mac's `forgetLaunch`).
    pub fn remember(&mut self, obs: &str, created: std::time::Instant, bundle: &str) {
        self.look = Some((obs.to_string(), created, bundle.to_string()));
    }

    /// The bundle the look may open, taken once.
    pub fn take(&mut self, obs: &str, created: std::time::Instant) -> Option<String> {
        match &self.look {
            Some((o, c, _)) if o == obs && *c == created => self.look.take().map(|(_, _, b)| b),
            _ => None,
        }
    }
}

/// The picker list (`--agent-apps`): running apps with a window, front first, each once by
/// path, at most 30, only those the share reader takes (never under `C:\Windows`, never a
/// protected app or Persi), and never a terminal or shell, by id, by a WSL launcher's shape or by
/// the name it shows ([`denied_or_terminal`], [`is_denied_app_name`]: the names and ids the
/// desktop's Windows rules deny). `candidates` are `(id, name, path)`. Pure.
pub fn picker_line(candidates: impl IntoIterator<Item = (String, String, String)>) -> String {
    let mut rows = Vec::new();
    let mut seen = HashSet::new();
    for (id, name, path) in candidates {
        let Some(name) = clean_app_name(&name) else {
            continue;
        };
        let share = json!({"kind": "app", "bundleId": id, "name": name, "path": path});
        if !protocol::is_share(Some(&share), protocol::Platform::Windows)
            || denied_or_terminal(&id)
            || is_denied_app_name(&name)
            || !seen.insert(path.to_lowercase())
        {
            continue;
        }
        rows.push(json!({"bundleId": id, "name": name, "path": path}));
        if rows.len() == PICKER_MAX {
            break;
        }
    }
    json!({"apps": rows}).to_string()
}

/// The picker list main.rs prints for `--agent-apps`: nothing off Windows.
pub fn agent_apps_line() -> String {
    #[cfg(windows)]
    {
        win::agent_apps_line()
    }
    #[cfg(not(windows))]
    {
        picker_line(Vec::new())
    }
}

/// Starts building the app index in the background when it is missing or older than a minute,
/// and returns at once. runtime.rs calls it at a screen share's `start`, as the Mac starts its
/// index there, so the first `open` finds installed apps; the first request this module gets
/// calls it too. Nothing off Windows.
pub fn warm() {
    #[cfg(windows)]
    win::warm();
}

/// Builds the index again in the background, now, instead of within a minute: for a check that
/// adds a Start menu shortcut and looks for it. Nothing off Windows.
#[doc(hidden)]
pub fn refresh_index() {
    #[cfg(windows)]
    win::refresh_index();
}

// ---------------------------------------------------------------------------------------------
// The session's handler

/// runtime.rs routes here: `apps`, `folders`, `facts` with `openBundle`, and the act verbs
/// `open`, `openFolder`, `openFile` and `visit`. The contract is at the top of runtime.rs.
#[cfg(windows)]
pub fn handle(
    session: &mut crate::runtime::Session,
    request: &crate::protocol::Request,
) -> crate::runtime::Reply {
    win::warm();
    win::handle(session, request)
}

#[cfg(windows)]
mod win {
    use super::*;
    use crate::hooks::helper_time;
    use crate::integrity;
    use crate::protocol::Request;
    use crate::runtime::{Reply, Session, act_reply, error, person_refusal, withheld};
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use std::sync::{Arc, Condvar, Mutex, MutexGuard};
    use std::time::Instant;
    use windows::Win32::Foundation::{
        CloseHandle, HANDLE, HWND, LPARAM, PROPERTYKEY, STILL_ACTIVE,
    };
    use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DwmGetWindowAttribute};
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, CLSCTX_LOCAL_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance,
        CoInitializeEx, CoTaskMemFree, CoUninitialize, IBindCtx, IPersistFile, STGM_READ,
    };
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, GetProcessId, OpenProcess, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
    };
    use windows::Win32::UI::Shell::{
        AO_NONE, ASSOCF, ASSOCF_IS_PROTOCOL, ASSOCF_NONE, ASSOCSTR_EXECUTABLE,
        ApplicationActivationManager, AssocQueryStringW, BHID_EnumItems, FOLDERID_AppsFolder,
        FOLDERID_CommonPrograms, FOLDERID_Desktop, FOLDERID_Documents, FOLDERID_Downloads,
        FOLDERID_Pictures, FOLDERID_Profile, FOLDERID_ProgramFiles, FOLDERID_ProgramFilesX86,
        FOLDERID_Programs, FOLDERID_Windows, IApplicationActivationManager, IEnumShellItems,
        IShellItem, IShellItem2, IShellLinkW, KF_FLAG_DEFAULT, SEE_MASK_CLASSNAME,
        SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
        SHGetKnownFolderItem, SHGetKnownFolderPath, SIGDN, SIGDN_NORMALDISPLAY,
        SIGDN_PARENTRELATIVEPARSING, ShellExecuteExW, ShellLink,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, EnumWindows, GW_OWNER, GWL_EXSTYLE, GetClassNameW,
        GetForegroundWindow, GetWindow, GetWindowLongPtrW, GetWindowThreadProcessId, IsIconic,
        IsWindowVisible, SW_RESTORE, SW_SHOWNORMAL, SetForegroundWindow, ShowWindowAsync,
        WS_EX_TOOLWINDOW,
    };
    use windows::core::{BOOL, GUID, Interface, PCWSTR, PWSTR};

    /// `System.AppUserModel.PackageInstallPath` of an Apps folder item: the package's folder.
    /// The key is not in the SDK headers this crate wraps; a wrong read only finds no manifest.
    const PACKAGE_INSTALL_PATH: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0x9f4c2855_9f79_4b39_a8d0_e1d42de1d5f3),
        pid: 15,
    };
    /// In-box apps under `System32`, by app id and name.
    const IN_BOX: &[(&str, &str)] = &[("notepad.exe", "Notepad")];
    /// Window classes of the desktop and the taskbars.
    const SHELL_CLASSES: &[&str] = &[
        "Progman",
        "WorkerW",
        "Shell_TrayWnd",
        "Shell_SecondaryTrayWnd",
    ];
    /// Shell hosts whose windows stand for other apps or for the shell itself.
    const SHELL_HOSTS: &[&str] = &[
        "applicationframehost.exe",
        "textinputhost.exe",
        "shellexperiencehost.exe",
        "startmenuexperiencehost.exe",
        "searchhost.exe",
        "searchapp.exe",
    ];

    fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
        m.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    fn from_wide(buf: &[u16]) -> String {
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..end])
    }

    /// Takes a shell-allocated string.
    fn take(p: PWSTR) -> Option<String> {
        if p.is_null() {
            return None;
        }
        // SAFETY: a NUL-terminated string the shell allocated with the COM allocator; freed once.
        unsafe {
            let s = p.to_string().ok();
            CoTaskMemFree(Some(p.0 as *const _));
            s
        }
    }

    /// One apartment for this thread, left when dropped.
    struct Apartment(bool);

    impl Apartment {
        fn single() -> Apartment {
            // SAFETY: no pointers; paired with `CoUninitialize` in drop when it succeeded.
            Apartment(unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok())
        }
    }

    impl Drop for Apartment {
        fn drop(&mut self) {
            if self.0 {
                // SAFETY: pairs the successful `CoInitializeEx` above on this thread.
                unsafe { CoUninitialize() };
            }
        }
    }

    fn known(id: &GUID) -> Option<String> {
        // SAFETY: the returned string is taken and freed once.
        take(unsafe { SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None) }.ok()?)
    }

    fn roots() -> Roots {
        Roots {
            windows: known(&FOLDERID_Windows).unwrap_or_default(),
            program_files: [&FOLDERID_ProgramFiles, &FOLDERID_ProgramFilesX86]
                .into_iter()
                .filter_map(known)
                .collect(),
            profile: known(&FOLDERID_Profile).unwrap_or_default(),
        }
    }

    // --- Processes and windows ---------------------------------------------------------------

    fn process_path(pid: u32) -> Option<String> {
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
            Some(String::from_utf16_lossy(&buf[..len as usize]))
        }
    }

    fn process_alive(pid: u32) -> bool {
        // SAFETY: the handle is closed below.
        unsafe {
            let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                return false;
            };
            let mut code = 0u32;
            let read = GetExitCodeProcess(process, &mut code);
            let _ = CloseHandle(process);
            read.is_ok() && code == STILL_ACTIVE.0 as u32
        }
    }

    /// Executable subsystems by path, read once each.
    static SUBSYSTEMS: Mutex<Option<HashMap<String, Option<u16>>>> = Mutex::new(None);

    /// The subsystem of the executable at `path` ([`pe_subsystem`]), `None` when unreadable.
    fn subsystem(path: &str) -> Option<u16> {
        use std::io::Read;
        let key = path.to_lowercase();
        if let Some(known) = lock(&SUBSYSTEMS)
            .as_ref()
            .and_then(|m| m.get(&key).copied())
        {
            return known;
        }
        let mut head = Vec::with_capacity(4096);
        let read = std::fs::File::open(path)
            .and_then(|f| f.take(4096).read_to_end(&mut head))
            .ok()
            .and_then(|_| pe_subsystem(&head));
        let mut cache = lock(&SUBSYSTEMS);
        let map = cache.get_or_insert_with(HashMap::new);
        if map.len() >= MAX_INDEX {
            map.clear();
        }
        map.insert(key, read);
        read
    }

    /// An executable with a window of its own; an unreadable one is not (fail closed).
    fn gui(path: &str) -> bool {
        subsystem(path) == Some(SUBSYSTEM_GUI)
    }

    /// The product name an executable gives itself (`FileDescription`): winlist.rs reads it,
    /// every pointer checked against the version block and every read unaligned.
    fn file_description(path: &str) -> Option<String> {
        crate::winlist::file_description(path)
    }

    unsafe extern "system" fn collect(hwnd: HWND, data: LPARAM) -> BOOL {
        // SAFETY: `data` is the `Vec<HWND>` `top_windows` passed in, alive across the call.
        let list = unsafe { &mut *(data.0 as *mut Vec<HWND>) };
        list.push(hwnd);
        BOOL(1)
    }

    fn cloaked(hwnd: HWND) -> bool {
        let mut cloaked: u32 = 0;
        // SAFETY: an out pointer to a local of the size passed.
        let read = unsafe {
            DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED,
                &mut cloaked as *mut u32 as *mut _,
                size_of::<u32>() as u32,
            )
        };
        read.is_ok() && cloaked != 0
    }

    /// The process of the app a top-level window of process `pid` shows ([`shown_pid`]): its
    /// own, or for a Store app's frame the app's inside it. `None` when it cannot be read.
    fn shown(hwnd: HWND, pid: u32, ids: &mut Ids) -> Option<u32> {
        shown_pid(pid, ids.of(pid).as_deref(), || {
            crate::mask::framed_pid(hwnd, pid)
        })
    }

    /// Visible top-level app windows, front to back, each with the process of the app it shows
    /// ([`shown`]: a Store app's frame by the app inside it, as the scene reads the front):
    /// unowned, no tool windows, not cloaked. Minimized windows count (the app runs). A window
    /// whose process cannot be read, or a frame that holds no app, is no app's and is left out.
    fn app_windows(ids: &mut Ids) -> Vec<(HWND, u32)> {
        let mut handles: Vec<HWND> = Vec::new();
        // SAFETY: the callback only pushes into `handles`, which lives across the call.
        unsafe {
            let _ = EnumWindows(
                Some(collect),
                LPARAM(&mut handles as *mut Vec<HWND> as isize),
            );
        }
        let own = std::process::id();
        handles
            .into_iter()
            .filter_map(|h| {
                // SAFETY: plain queries on a window handle; a stale one reads as not visible.
                let pid = unsafe {
                    if !IsWindowVisible(h).as_bool() || cloaked(h) {
                        return None;
                    }
                    if GetWindow(h, GW_OWNER).is_ok_and(|o| !o.is_invalid()) {
                        return None;
                    }
                    let ex = GetWindowLongPtrW(h, GWL_EXSTYLE) as u32;
                    if ex & WS_EX_TOOLWINDOW.0 != 0 || shell_window(h) {
                        return None;
                    }
                    let mut pid = 0u32;
                    GetWindowThreadProcessId(h, Some(&mut pid));
                    pid
                };
                if pid == 0 || pid == own {
                    return None;
                }
                shown(h, pid, ids)
                    .filter(|&app| app != own)
                    .map(|app| (h, app))
            })
            .collect()
    }

    /// App ids of processes, read once per pid.
    #[derive(Default)]
    struct Ids(HashMap<u32, Option<String>>);

    impl Ids {
        fn of(&mut self, pid: u32) -> Option<String> {
            self.0
                .entry(pid)
                .or_insert_with(|| process_path(pid).and_then(|p| app_id_of_path(&p)))
                .clone()
        }
    }

    fn running_apps(roots: &Roots) -> Vec<Running> {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for (_, pid) in app_windows(&mut Ids::default()) {
            if !seen.insert(pid) {
                continue;
            }
            let Some(path) = process_path(pid) else {
                continue;
            };
            let Some(id) = app_id_of_path(&path) else {
                continue;
            };
            // A console program's window (a REPL in a console) is reported under its own
            // process, but it is no app to open.
            if SHELL_HOSTS.contains(&id.as_str())
                || is_script_host(&id)
                || out.iter().any(|r: &Running| r.id == id)
                || subsystem(&path).is_some_and(|s| s != SUBSYSTEM_GUI)
            {
                continue;
            }
            let described = file_description(&path).into_iter();
            out.push(Running {
                names: names(described.chain([file_name(&path).to_string()])),
                place: place_of(&path, roots),
                path: Some(path),
                id,
            });
        }
        out
    }

    /// The desktop and the taskbar: File Explorer's process, but no app window of it.
    fn shell_window(hwnd: HWND) -> bool {
        let mut buf = [0u16; 64];
        // SAFETY: the buffer outlives the call; a stale handle reads as no class.
        let n = unsafe { GetClassNameW(hwnd, &mut buf) };
        let class = String::from_utf16_lossy(&buf[..n.clamp(0, 64) as usize]);
        SHELL_CLASSES.contains(&class.as_str())
    }

    /// The app in front, by the app its window shows (a Store app's, not its frame host's), as
    /// the scene reads it.
    fn front_app(ids: &mut Ids) -> Option<(u32, String)> {
        // SAFETY: plain reads.
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.is_invalid() || shell_window(hwnd) {
            return None;
        }
        let mut pid = 0u32;
        // SAFETY: an out pointer to a local.
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        if pid == 0 {
            return None;
        }
        let app = shown(hwnd, pid, ids)?;
        ids.of(app).map(|id| (app, id))
    }

    /// Why a window of the app `id`, showing the app process `app`, may not be brought forward,
    /// or `None`: Persi's, this helper's or a protected app's by the session's policy
    /// (`denied_app`), or the app's process or the window's owner (a Store app's frame host)
    /// runs at a higher integrity level or cannot be read (`elevated_target`).
    fn forward_refusal(session: &Session, hwnd: HWND, app: u32, id: &str) -> Option<&'static str> {
        let Some(owner) = crate::mask::owner(hwnd) else {
            return Some("elevated_target");
        };
        let policy = session.policy();
        let value = hwnd.0 as isize;
        if policy.masks(value, owner, Some(id)) || policy.masks(value, app, Some(id)) {
            return Some("denied_app");
        }
        let own = integrity::own_level();
        let above = |pid: u32| integrity::blocks(own, integrity::process_level(pid));
        (above(app) || (owner != app && above(owner))).then_some("elevated_target")
    }

    // --- The index ---------------------------------------------------------------------------

    struct State {
        installed: Vec<Entry>,
        built_at: Option<Instant>,
        building: bool,
        /// Asked to build again before a minute passed (`refresh_index`).
        stale: bool,
        entries: Vec<Entry>,
        generation: u64,
        built: bool,
    }

    static INDEX: Mutex<State> = Mutex::new(State {
        installed: Vec::new(),
        built_at: None,
        building: false,
        stale: false,
        entries: Vec::new(),
        generation: 0,
        built: false,
    });
    static READY: Condvar = Condvar::new();

    /// Marks the index build ended when dropped, also while a panic unwinds out of it.
    struct BuildEnded;

    impl Drop for BuildEnded {
        fn drop(&mut self) {
            lock(&INDEX).building = false;
            READY.notify_all();
        }
    }

    /// Starts a build in the background when none runs and the installed part is missing, older
    /// than a minute or asked for again.
    fn kick(s: &mut State) {
        let due = s.stale || s.built_at.is_none_or(|t| t.elapsed() > INDEX_FRESH);
        if !due || s.building {
            return;
        }
        s.building = true;
        s.stale = false;
        let spawned = std::thread::Builder::new()
            .name("persi-apps-index".into())
            .spawn(|| {
                // Ends the build however it ends: a build that panics (a build that unwinds;
                // the release helper aborts instead) never leaves `building` set, which would
                // keep every later build from starting and every first wait waiting.
                let _ended = BuildEnded;
                let list = build_installed();
                let mut s = lock(&INDEX);
                s.installed = list;
                s.built_at = Some(Instant::now());
            });
        if spawned.is_err() {
            s.building = false;
        }
    }

    pub fn warm() {
        kick(&mut lock(&INDEX));
    }

    pub fn refresh_index() {
        let mut s = lock(&INDEX);
        s.stale = true;
        kick(&mut s);
    }

    fn read_shortcut(path: &str) -> Option<(String, String)> {
        // SAFETY: COM calls on objects this thread created; buffers outlive the calls.
        unsafe {
            let link: IShellLinkW =
                CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
            let file: IPersistFile = link.cast().ok()?;
            let w = wide(path);
            file.Load(PCWSTR(w.as_ptr()), STGM_READ).ok()?;
            let mut target = [0u16; 1024];
            link.GetPath(&mut target, std::ptr::null_mut(), 0).ok()?;
            let mut args = [0u16; 1024];
            let _ = link.GetArguments(&mut args);
            Some((from_wide(&target), from_wide(&args)))
        }
    }

    fn shortcut_files(dir: &std::path::Path, depth: usize, out: &mut Vec<std::path::PathBuf>) {
        let Ok(items) = std::fs::read_dir(dir) else {
            return;
        };
        let mut items: Vec<_> = items.flatten().collect();
        items.sort_by_key(|e| e.file_name());
        for item in items {
            let path = item.path();
            let Ok(kind) = item.file_type() else {
                continue;
            };
            if kind.is_dir() {
                if depth < 4 {
                    shortcut_files(&path, depth + 1, out);
                }
            } else if path
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("lnk"))
                && out.len() < MAX_INDEX
            {
                out.push(path);
            }
        }
    }

    /// Whether the executable `exe` a Squirrel shortcut to `update` starts has a window of its
    /// own wherever `Update.exe` may run it from ([`squirrel_exes`]): at least one copy is there
    /// and every copy is a windowed executable. An unreadable folder or copy is not (fail
    /// closed).
    fn squirrel_gui(update: &str, exe: &str) -> bool {
        let Some(dir) = std::path::Path::new(update).parent() else {
            return false;
        };
        let Ok(items) = std::fs::read_dir(dir) else {
            return false;
        };
        let folders: Vec<String> = items
            .flatten()
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .filter_map(|e| e.file_name().into_string().ok())
            .collect();
        let found: Vec<String> = squirrel_exes(update, exe, &folders)
            .into_iter()
            .filter(|p| std::path::Path::new(p).is_file())
            .collect();
        !found.is_empty() && found.iter().all(|p| gui(p))
    }

    /// The app a Start menu shortcut stands for, read from the shortcut now, or `None` when it
    /// is none: an uninstaller, a script or installer host, a console program (`Python 3.13`,
    /// `Node.js` open a REPL, not an app). A Squirrel shortcut starts its Electron app through
    /// `Update.exe`, so the executable it names is checked where `Update.exe` runs it from.
    /// The index reads every shortcut with it, and `open` reads its shortcut again with it
    /// right before the launch.
    fn shortcut_entry(path: &str, roots: &Roots) -> Option<Entry> {
        let name = std::path::Path::new(path)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_string();
        let (target, args) = read_shortcut(path)?;
        if skip_shortcut(&name, &target) {
            return None;
        }
        let squirrel = squirrel_exe(&target, &args);
        let windowed = match &squirrel {
            Some(exe) => squirrel_gui(&target, exe),
            None => gui(&target),
        };
        if !windowed {
            return None;
        }
        let id = match &squirrel {
            Some(exe) => app_id_of_path(exe)?,
            None => app_id_of_path(&target)?,
        };
        Some(Entry {
            id,
            names: names([name]),
            running: false,
            place: place_of(&target, roots),
            launch: Launch::Shortcut(path.to_string()),
            exe: squirrel.is_none().then_some(target),
        })
    }

    fn start_menu(roots: &Roots, list: &mut Vec<Entry>) {
        let mut files = Vec::new();
        for folder in [&FOLDERID_Programs, &FOLDERID_CommonPrograms] {
            if let Some(dir) = known(folder) {
                shortcut_files(std::path::Path::new(&dir), 0, &mut files);
            }
        }
        for file in files {
            if let Some(entry) = file.to_str().and_then(|path| shortcut_entry(path, roots)) {
                add(list, entry);
            }
        }
    }

    fn display_name(item: &IShellItem, how: SIGDN) -> Option<String> {
        // SAFETY: the returned string is taken and freed once.
        take(unsafe { item.GetDisplayName(how) }.ok()?)
    }

    fn store_apps(list: &mut Vec<Entry>) {
        // SAFETY: COM calls on objects this thread created.
        unsafe {
            let Ok(folder) =
                SHGetKnownFolderItem::<IShellItem>(&FOLDERID_AppsFolder, KF_FLAG_DEFAULT, None)
            else {
                return;
            };
            let Ok(items) =
                folder.BindToHandler::<_, IEnumShellItems>(None::<&IBindCtx>, &BHID_EnumItems)
            else {
                return;
            };
            loop {
                let mut one = [None];
                let mut got = 0u32;
                if items.Next(&mut one, Some(&mut got)).is_err() || got == 0 {
                    break;
                }
                let Some(item) = one[0].take() else {
                    break;
                };
                let Some(aumid) = display_name(&item, SIGDN_PARENTRELATIVEPARSING) else {
                    continue;
                };
                let Some((_, app)) = aumid.split_once('!') else {
                    continue;
                };
                let Some(shown) = display_name(&item, SIGDN_NORMALDISPLAY) else {
                    continue;
                };
                let Ok(item2) = item.cast::<IShellItem2>() else {
                    continue;
                };
                let Some(folder) = item2.GetString(&PACKAGE_INSTALL_PATH).ok().and_then(take)
                else {
                    continue;
                };
                let manifest = std::path::Path::new(&folder).join("AppxManifest.xml");
                let small = std::fs::metadata(&manifest).is_ok_and(|m| m.len() < 1024 * 1024);
                let Some(xml) = small
                    .then(|| std::fs::read_to_string(&manifest).ok())
                    .flatten()
                else {
                    continue;
                };
                let Some(id) = manifest_executable(&xml, app).and_then(|e| app_id_of_path(&e))
                else {
                    continue;
                };
                if manifest_console(&xml, app) {
                    continue;
                }
                add(
                    list,
                    Entry {
                        id,
                        names: names([shown]),
                        running: false,
                        place: Place::Applications,
                        launch: Launch::Store(aumid.clone()),
                        exe: None,
                    },
                );
            }
        }
    }

    /// File Explorer, as the Mac adds Finder.
    fn explorer(roots: &Roots, list: &mut Vec<Entry>) {
        if roots.windows.is_empty() {
            return;
        }
        let explorer = format!("{}\\{FILE_EXPLORER}", roots.windows);
        add(
            list,
            Entry {
                id: FILE_EXPLORER.into(),
                names: names(["File Explorer".to_string(), "Explorer".to_string()]),
                running: false,
                place: Place::System,
                launch: Launch::Exe(explorer.clone()),
                exe: Some(explorer),
            },
        );
    }

    /// In-box apps a Start menu may not list (Windows Server): added only when present, and only
    /// named once when a shortcut already gave them.
    fn in_box(roots: &Roots, list: &mut Vec<Entry>) {
        for (exe, name) in IN_BOX {
            let path = format!("{}\\System32\\{exe}", roots.windows);
            if roots.windows.is_empty() || !std::path::Path::new(&path).is_file() {
                continue;
            }
            add(
                list,
                Entry {
                    id: exe.to_string(),
                    names: names([name.to_string()]),
                    running: false,
                    place: Place::System,
                    launch: Launch::Exe(path.clone()),
                    exe: Some(path),
                },
            );
        }
    }

    /// What stands in for the installed apps until the first build ends: File Explorer and the
    /// in-box apps, read in a moment, as the Mac resolves an app by its path meanwhile.
    fn basics(roots: &Roots) -> Vec<Entry> {
        let mut list = Vec::new();
        explorer(roots, &mut list);
        in_box(roots, &mut list);
        list
    }

    fn build_installed() -> Vec<Entry> {
        let _apartment = Apartment::single();
        let roots = roots();
        let mut list = Vec::new();
        explorer(&roots, &mut list);
        start_menu(&roots, &mut list);
        store_apps(&mut list);
        in_box(&roots, &mut list);
        list
    }

    /// The index now: waits until `until` at most for a first build, builds again in the
    /// background when stale, and merges the running apps in. `(generation, entries, built)`.
    fn snapshot(until: Instant) -> (u64, Vec<Entry>, bool) {
        {
            let mut s = lock(&INDEX);
            kick(&mut s);
            while s.built_at.is_none() && s.building {
                let left = until.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    break;
                }
                s = READY
                    .wait_timeout(s, left)
                    .unwrap_or_else(|e| e.into_inner())
                    .0;
            }
        }
        let roots = roots();
        let running = running_apps(&roots);
        let basics = basics(&roots);
        let mut s = lock(&INDEX);
        let built = s.built_at.is_some();
        let merged = merge(if built { &s.installed } else { &basics }, &running);
        if merged != s.entries || built != s.built {
            s.entries = merged;
            s.built = built;
            s.generation += 1;
        }
        (s.generation, s.entries.clone(), built)
    }

    // --- Launching ---------------------------------------------------------------------------

    enum Shell {
        /// `ShellExecuteExW` "open" on a file, a shortcut, a URL or a folder (with a class).
        Open {
            file: String,
            params: Option<String>,
            class: Option<&'static str>,
        },
        /// `IApplicationActivationManager::ActivateApplication`.
        Store(String),
    }

    enum Launched {
        /// The call succeeded, with the process it started when it named one.
        Started(Option<u32>),
        /// The call failed: it may still have started the app (an activation that timed out, a
        /// DDE error after the process began), so the effect is unknown, as on the Mac.
        Failed,
        /// No shell call was made: its thread did not start.
        NotStarted,
        /// The shell call did not return in time, or a cancel came meanwhile.
        Unsure(&'static str),
    }

    fn shell(what: &Shell) -> Result<Option<u32>, ()> {
        let _apartment = Apartment::single();
        match what {
            Shell::Store(aumid) => {
                // SAFETY: COM calls on an object this thread created; the string outlives them.
                unsafe {
                    let manager: IApplicationActivationManager =
                        CoCreateInstance(&ApplicationActivationManager, None, CLSCTX_LOCAL_SERVER)
                            .map_err(|_| ())?;
                    let w = wide(aumid);
                    let pid = manager
                        .ActivateApplication(PCWSTR(w.as_ptr()), PCWSTR::null(), AO_NONE)
                        .map_err(|_| ())?;
                    Ok((pid != 0).then_some(pid))
                }
            }
            Shell::Open {
                file,
                params,
                class,
            } => {
                let verb = wide("open");
                let file = wide(file);
                let params = params.as_deref().map(wide);
                let class = class.map(wide);
                let mut mask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_FLAG_NO_UI | SEE_MASK_NOASYNC;
                if class.is_some() {
                    mask |= SEE_MASK_CLASSNAME;
                }
                let mut info = SHELLEXECUTEINFOW {
                    cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
                    fMask: mask,
                    lpVerb: PCWSTR(verb.as_ptr()),
                    lpFile: PCWSTR(file.as_ptr()),
                    lpParameters: params
                        .as_ref()
                        .map_or(PCWSTR::null(), |p| PCWSTR(p.as_ptr())),
                    lpClass: class
                        .as_ref()
                        .map_or(PCWSTR::null(), |c| PCWSTR(c.as_ptr())),
                    nShow: SW_SHOWNORMAL.0,
                    ..Default::default()
                };
                // SAFETY: every string the record points to lives until the call returns.
                unsafe { ShellExecuteExW(&mut info) }.map_err(|_| ())?;
                let process: HANDLE = info.hProcess;
                if process.is_invalid() {
                    return Ok(None);
                }
                // SAFETY: the process handle the shell gave back, closed once.
                let pid = unsafe {
                    let pid = GetProcessId(process);
                    let _ = CloseHandle(process);
                    pid
                };
                if pid != 0 {
                    // The process it started may take the front, that one only. It works only
                    // while this helper may set the front itself, and fails harmlessly otherwise.
                    // SAFETY: no pointers.
                    let _ = unsafe { AllowSetForegroundWindow(pid) };
                }
                Ok((pid != 0).then_some(pid))
            }
        }
    }

    /// Runs the shell call on its own apartment thread, so a hung shell extension never holds
    /// the worker; a cancel meanwhile, or no answer by `until`, leaves the effect unknown.
    fn launch(what: Shell, session: &Session, until: Instant) -> Launched {
        let (tx, rx) = mpsc::channel();
        let spawned = std::thread::Builder::new()
            .name("persi-apps-launch".into())
            .spawn(move || {
                let _ = tx.send(shell(&what));
            });
        if spawned.is_err() {
            return Launched::NotStarted;
        }
        let deadline = until.min(Instant::now() + LAUNCH_WAIT);
        loop {
            match rx.recv_timeout(Duration::from_millis(50)) {
                Ok(Ok(pid)) => return Launched::Started(pid),
                Ok(Err(())) => return Launched::Failed,
                Err(mpsc::RecvTimeoutError::Disconnected) => return Launched::Failed,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
            if session.cancelled() {
                return Launched::Unsure("cancelled");
            }
            if Instant::now() >= deadline {
                return Launched::Unsure("launch_timeout");
            }
        }
    }

    enum Seen {
        /// That app is in front, in this process.
        Front(u32),
        /// A window of that app, not (yet) in front.
        Window(u32),
        /// Only its process.
        Process(u32),
        NotFront,
        Nothing,
        Cancelled,
    }

    /// The launched process, while it runs as that app.
    fn launched_alive(launched: Option<u32>, id: &str, ids: &mut Ids) -> Option<u32> {
        launched.filter(|pid| process_alive(*pid) && ids.of(*pid).as_deref() == Some(id))
    }

    /// Waits for that app until `until` at most: in front, else (for `open`) a new window, the
    /// process the launch named, or any window. `front`: only the front counts, after one try to
    /// bring its window forward, made only when `may_push` allows it for that window and its
    /// app's process (the person, the scene, the window's own safety), so a takeover meanwhile
    /// never has the focus taken from it.
    fn wait_for(
        id: &str,
        before: &HashSet<isize>,
        launched: Option<u32>,
        front: bool,
        session: &Session,
        until: Instant,
        may_push: &dyn Fn(HWND, u32) -> bool,
    ) -> Seen {
        let started = Instant::now();
        let deadline =
            until.min(started + SEE_WAIT + if front { FRONT_WAIT } else { Duration::ZERO });
        let mut ids = Ids::default();
        // A window the launch made, else (at the end) any window of that app.
        let mut new: Option<(HWND, u32)> = None;
        let mut any: Option<(HWND, u32)>;
        let mut pushed = false;
        loop {
            if session.cancelled() {
                return Seen::Cancelled;
            }
            if let Some((pid, app)) = front_app(&mut ids)
                && app == id
            {
                return Seen::Front(pid);
            }
            let mine: Vec<(HWND, u32)> = app_windows(&mut ids)
                .into_iter()
                .filter(|(_, pid)| ids.of(*pid).as_deref() == Some(id))
                .collect();
            if let Some(made) = mine.iter().find(|(h, _)| !before.contains(&(h.0 as isize))) {
                new = Some(*made);
            }
            any = mine.first().copied();
            if !front && started.elapsed() >= Duration::from_millis(1000) {
                // Given a second to come to the front, a new window of that app is enough, and
                // so is the process the launch started (a Store app's window belongs to its
                // frame host, so its own process shows no window).
                if let Some((_, pid)) = new {
                    return Seen::Window(pid);
                }
                if let Some(pid) = launched_alive(launched, id, &mut ids) {
                    return Seen::Process(pid);
                }
            }
            if let Some((hwnd, pid)) = new.or(any)
                && front
                && !pushed
                && started.elapsed() >= Duration::from_millis(700)
            {
                pushed = true;
                if may_push(hwnd, pid) {
                    // SAFETY: plain window calls; a refusal leaves it where it is.
                    let _ = unsafe { SetForegroundWindow(hwnd) };
                }
            }
            if Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        if front {
            // As on the Mac: done only once that app is in front.
            return Seen::NotFront;
        }
        if let Some((_, pid)) = new {
            return Seen::Window(pid);
        }
        if let Some(pid) = launched_alive(launched, id, &mut ids) {
            return Seen::Process(pid);
        }
        match any {
            Some((_, pid)) => Seen::Window(pid),
            None => Seen::Nothing,
        }
    }

    enum Activation {
        /// That app is in front, in this process.
        Front(u32),
        /// It has a window, but Windows kept it behind.
        Behind,
        /// It has no window to bring forward.
        NoWindow,
        Cancelled,
        /// Its foremost window may not be brought forward ([`forward_refusal`]): nothing was
        /// done.
        Refused(&'static str),
        /// A cancel, the person, the scene or the window refused the push right before it
        /// (`refusal`, from `may_push`); `restored`: a minimized window was already asked to
        /// restore.
        Withheld {
            refusal: Value,
            restored: bool,
        },
    }

    /// Brings a running app's foremost window forward, as the Mac activates a running app, and
    /// waits until `until` at most for it to be in front. Only asynchronous calls go to the
    /// app's window, so a hung app never holds the worker past the cancel and the act's budget.
    /// The push itself is made only when `may_push` allows it for that window and its app's
    /// process, read right before it (a cancel, the person, the scene, the window's own
    /// safety), so a takeover during the restore never has the focus taken from it.
    fn activate(
        id: &str,
        session: &Session,
        until: Instant,
        may_push: &dyn Fn(HWND, u32) -> Option<Value>,
    ) -> Activation {
        let mut ids = Ids::default();
        let Some((hwnd, app)) = app_windows(&mut ids)
            .into_iter()
            .find(|(_, pid)| ids.of(*pid).as_deref() == Some(id))
        else {
            return Activation::NoWindow;
        };
        if let Some(reason) = forward_refusal(session, hwnd, app, id) {
            return Activation::Refused(reason);
        }
        let until = until.min(Instant::now() + ACTIVATE_WAIT);
        let mut restored = false;
        // SAFETY: a plain query; a stale handle reads as not minimized.
        if unsafe { IsIconic(hwnd) }.as_bool() {
            restored = true;
            // SAFETY: an asynchronous request: it is posted, never waited on.
            let _ = unsafe { ShowWindowAsync(hwnd, SW_RESTORE) };
            // SAFETY: a plain query.
            while unsafe { IsIconic(hwnd) }.as_bool() && Instant::now() < until {
                if session.cancelled() {
                    return Activation::Cancelled;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        if let Some(refusal) = may_push(hwnd, app) {
            return Activation::Withheld { refusal, restored };
        }
        // SAFETY: a plain request; a refusal leaves it where it is.
        let _ = unsafe { SetForegroundWindow(hwnd) };
        loop {
            if session.cancelled() {
                return Activation::Cancelled;
            }
            if let Some((pid, app)) = front_app(&mut ids)
                && app == id
            {
                return Activation::Front(pid);
            }
            if Instant::now() >= until {
                return Activation::Behind;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// The executable the shell runs for a file type (`.ts`) or a protocol (`https`).
    fn associated(what: &str, protocol: bool) -> Option<String> {
        let flags: ASSOCF = if protocol {
            ASSOCF_IS_PROTOCOL
        } else {
            ASSOCF_NONE
        };
        let w = wide(what);
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        // SAFETY: the buffer and its length match; the input string outlives the call.
        let hr = unsafe {
            AssocQueryStringW(
                flags,
                ASSOCSTR_EXECUTABLE,
                PCWSTR(w.as_ptr()),
                PCWSTR::null(),
                Some(PWSTR(buf.as_mut_ptr())),
                &mut len,
            )
        };
        hr.is_ok()
            .then(|| from_wide(&buf))
            .filter(|s| !s.is_empty())
    }

    // --- The handler -------------------------------------------------------------------------

    static LAUNCHES: Mutex<Launches> = Mutex::new(Launches::new());

    pub fn handle(session: &mut Session, request: &Request) -> Reply {
        match request.op.as_str() {
            "apps" => apps(session, request),
            "folders" => folders(session, request),
            "facts" => launch_look(session, request),
            "act" => act(session, request),
            _ => Some(error(request.id, &request.op, "unsupported")),
        }
    }

    fn apps(session: &mut Session, request: &Request) -> Reply {
        let id = request.id;
        // One app shared: no other app is named (the Mac answers an empty index).
        if session.scope().is_some() {
            return Some(json!({"id": id, "op": "apps", "generation": 0, "apps": []}));
        }
        let since = request.get("since").and_then(Value::as_u64);
        let answer = move || {
            let (generation, entries, built) = snapshot(Instant::now() + INDEX_WAIT);
            apps_reply(id, generation, &entries, since, built)
        };
        let Some(later) = session.later() else {
            return Some(answer());
        };
        let spawned = std::thread::Builder::new()
            .name("persi-apps".into())
            .spawn(move || {
                let reply = answer();
                later.answer(reply);
            });
        // A thread that did not start dropped its `Later`, which answers `internal`.
        let _ = spawned;
        None
    }

    fn folder_roots() -> Vec<String> {
        [
            &FOLDERID_Desktop,
            &FOLDERID_Documents,
            &FOLDERID_Downloads,
            &FOLDERID_Pictures,
            &FOLDERID_Profile,
        ]
        .into_iter()
        .filter_map(known)
        .collect()
    }

    struct Disk;

    impl Tree for Disk {
        fn children(&self, path: &str) -> Vec<Child> {
            use std::os::windows::fs::MetadataExt;
            let Ok(items) = std::fs::read_dir(path) else {
                return Vec::new();
            };
            // The attributes and the reparse tag come with the listing (no open per entry); a
            // name-surrogate tag (a junction, a symbolic link) reads as a symlink.
            items
                .flatten()
                .filter_map(|e| {
                    let attributes = e.metadata().ok()?.file_attributes();
                    let link = e.file_type().map_or(true, |t| t.is_symlink());
                    Some(Child {
                        name: e.file_name().into_string().ok()?,
                        attributes,
                        link,
                    })
                })
                .collect()
        }

        fn resolve(&self, path: &str) -> Option<String> {
            plain_path(std::fs::canonicalize(path).ok()?.to_str()?)
        }
    }

    fn folders(session: &mut Session, request: &Request) -> Reply {
        let id = request.id;
        if session.scope().is_some() {
            return Some(json!({"id": id, "op": "folders", "folders": [], "complete": false}));
        }
        let query = request
            .get("query")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let limit = request.get("limit").and_then(Value::as_u64).unwrap_or(1) as usize;
        let run = move |owed: &dyn Fn() -> bool| {
            let started = Instant::now();
            let mut listed = 0usize;
            let mut within = |listing: bool| {
                listed += usize::from(listing);
                listed <= FOLDER_DIRS && started.elapsed() < FOLDER_BUDGET && owed()
            };
            let found = search(&Disk, &folder_roots(), &query, limit, &mut within);
            folders_reply(id, &found)
        };
        let Some(later) = session.later() else {
            return Some(run(&|| true));
        };
        // The search runs on a thread of its own; the answer waits for it until FOLDER_ANSWER at
        // most, so a listing that hangs on a slow or offline drive never holds the reply past
        // the desktop's 3 s. The search then ends at its next check, or leaks with the hung call.
        let quit = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::channel();
        let quit_search = quit.clone();
        // A search thread that does not start drops its sender, so the answer below drops the
        // `Later`, which answers `internal`.
        let _ = std::thread::Builder::new()
            .name("persi-folders-search".into())
            .spawn(move || {
                let _ = tx.send(run(&|| !quit_search.load(Ordering::SeqCst)));
            });
        let spawned = std::thread::Builder::new()
            .name("persi-folders".into())
            .spawn(move || {
                let until = Instant::now() + FOLDER_ANSWER;
                let reply = loop {
                    match rx.recv_timeout(Duration::from_millis(50)) {
                        Ok(reply) => break Some(reply),
                        Err(mpsc::RecvTimeoutError::Disconnected) => break None,
                        Err(mpsc::RecvTimeoutError::Timeout) => {}
                    }
                    if !later.owed() || Instant::now() >= until {
                        break Some(json!({
                            "id": id, "op": "folders", "folders": [], "complete": false
                        }));
                    }
                };
                quit.store(true, Ordering::SeqCst);
                if let Some(reply) = reply {
                    later.answer(reply);
                }
            });
        let _ = spawned;
        None
    }

    /// `facts` with `openBundle`: a frameless look that authorizes one `open` of that bundle
    /// within 2 s, taken over Persi on purpose (the Mac's `appIdentity`). Nothing of the app in
    /// front crosses the pipe.
    fn launch_look(session: &mut Session, request: &Request) -> Reply {
        let id = request.id;
        let withheld_reply =
            |reason: &str| Some(json!({"id": id, "op": "facts", "withheld": reason}));
        if session.scope().is_some() {
            return withheld_reply("other_app");
        }
        let Some(bundle) = request.get("openBundle").and_then(Value::as_str) else {
            return Some(error(id, "facts", "bad_request"));
        };
        // Before the scene: input made while it is read counts against the look.
        let inputs = session.inputs();
        let (scene, front) = session.scene();
        if let Some(reason) = withheld(&scene)
            && reason != "persi_front"
        {
            return withheld_reply(reason);
        }
        let (Some(front), Some(display)) = (front, session.display()) else {
            return withheld_reply("no_display");
        };
        let paused = session.live().is_none_or(|l| l.hooks.paused());
        if session.mode() != "act" || paused {
            return Some(error(id, "facts", "busy"));
        }
        let t = helper_time();
        let obs = session.keep_facts_look(display, front, inputs);
        let Ok(created) = session.look(id, "facts", &obs).map(|l| l.created) else {
            return Some(error(id, "facts", "internal"));
        };
        lock(&LAUNCHES).remember(&obs, created, bundle);
        Some(json!({
            "id": id,
            "op": "facts",
            "obs": obs,
            "t": t,
            "app": {"name": "", "bundleId": "", "pid": 0},
            "cursor": Value::Null,
            "window": Value::Null,
            "focused": Value::Null,
        }))
    }

    /// What the act's look saw, to read the person and the scene against: once before the
    /// target is found, and again right before the first effect, since finding it can wait on
    /// the index.
    struct Guard {
        inputs: u64,
        launch_look: bool,
        /// The app in front when the look was taken: `(pid, app id)`.
        look_front: (u32, String),
        simulate: bool,
    }

    impl Guard {
        /// The person first: input since the look, a takeover, then 1.5 s of quiet. An approved
        /// act reads the approval instead (`Session::person_since`, `person_quiet`).
        fn person(&self, session: &Session, id: i64) -> Option<Value> {
            let refused = |reason| Some(act_reply(id, "refused", Some(reason), helper_time()));
            let Some(live) = session.live() else {
                return Some(error(id, "act", "not_started"));
            };
            if !self.simulate && session.person_since(self.inputs) {
                return refused("person_input");
            }
            person_refusal(live.hooks.paused(), session.person_quiet(), self.simulate)
                .and_then(refused)
        }

        /// The person, then the scene, then (for a launch look) the app in front.
        fn check(&self, session: &Session, id: i64) -> Option<Value> {
            if let Some(reply) = self.person(session, id) {
                return Some(reply);
            }
            let (scene, front) = session.scene();
            if let Some(reason) = launch_refusal(&scene, self.launch_look) {
                return Some(act_reply(id, "refused", Some(reason), helper_time()));
            }
            let (pid, app) = &self.look_front;
            if self.launch_look
                && front
                    .as_ref()
                    .is_none_or(|f| f.pid != *pid || f.app != *app)
            {
                return Some(act_reply(
                    id,
                    "stale_target",
                    Some("front_changed"),
                    helper_time(),
                ));
            }
            None
        }
    }

    fn act(session: &mut Session, request: &Request) -> Reply {
        // Every wait from here on counts against this one deadline.
        let until = Instant::now() + ACT_BUDGET;
        let id = request.id;
        let null = Value::Null;
        let command = request.get("command").unwrap_or(&null);
        let verb = command.get("verb").and_then(Value::as_str).unwrap_or("");
        let refused = |reason: &str| Some(act_reply(id, "refused", Some(reason), helper_time()));
        // One app shared: launch, files, folders and visit leave it (the scope refuses first).
        if session.scope().is_some() {
            return refused("other_app");
        }
        let mode = session.mode();
        if mode == "guide" {
            return Some(error(id, "act", "guide_mode"));
        }
        let dry = request
            .get("dryRun")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let simulate = dry || mode == "dry-run";
        let obs = request.get("obs").and_then(Value::as_str).unwrap_or("");
        let (look_front, inputs, facts_only, created) = match session.look(id, "act", obs) {
            Ok(l) => (l.front.clone(), l.inputs, l.facts_only, l.created),
            Err(e) => return Some(e),
        };
        // A frameless look authorizes only the one `open` it was taken for, once, within 2 s.
        let launch_look = facts_only;
        let mut launch_bundle = None;
        if facts_only {
            let bundle = lock(&LAUNCHES).take(obs, created);
            let name = command.get("name").and_then(Value::as_str);
            if verb != "open" || bundle.is_none() || bundle.as_deref() != name {
                return Some(error(id, "act", "unknown_observation"));
            }
            if simulate || created.elapsed() > LAUNCH_LOOK_FOR {
                return Some(error(id, "act", "stale_observation"));
            }
            launch_bundle = bundle;
        }
        let guard = Guard {
            inputs,
            launch_look,
            look_front: (look_front.pid, look_front.app),
            simulate,
        };
        if let Some(reply) = guard.check(session, id) {
            return Some(reply);
        }
        let target = match verb {
            "open" => open_target(command, launch_bundle.as_deref(), until),
            "openFolder" => folder_target(command, until),
            "openFile" => file_target(command, until),
            "visit" => visit_target(command, until),
            _ => return Some(error(id, "act", "unsupported")),
        };
        let target = match target {
            Ok(target) => target,
            Err(reason) => return refused(reason),
        };
        if simulate {
            return Some(act_reply(id, "done", Some(target.would), helper_time()));
        }
        Some(run(session, id, target, &guard, until))
    }

    /// What a verb starts, checked.
    struct Target {
        shell: Shell,
        /// The app id whose window or process proves it.
        app: String,
        /// Only the front counts (`openFolder`, `openFile`, `visit`).
        front: bool,
        /// `open`: try the running app's window first.
        activate: bool,
        /// The dry-run reason.
        would: &'static str,
    }

    /// The index, waiting for a first build until `until` at most.
    fn index(until: Instant) -> Vec<Entry> {
        snapshot(until.min(Instant::now() + INDEX_WAIT)).1
    }

    /// The executable of an entry, when it is that app's own.
    fn own_exe(entry: &Entry) -> Option<String> {
        entry
            .exe
            .clone()
            .filter(|exe| app_id_of_path(exe).as_deref() == Some(entry.id.as_str()))
    }

    /// `launch_bundle`: the app a launch look was taken for, which must be the app it opens.
    fn open_target(
        command: &Value,
        launch_bundle: Option<&str>,
        until: Instant,
    ) -> Result<Target, &'static str> {
        let name = command.get("name").and_then(Value::as_str).unwrap_or("");
        if let Some(reason) = open_name_refusal(name) {
            return Err(reason);
        }
        let entries = index(until);
        let entry = resolve(name, &entries)?;
        if let Some(reason) = entry_refusal(entry) {
            return Err(reason);
        }
        if launch_bundle.is_some_and(|b| b != entry.id) {
            return Err("app_not_found");
        }
        // A console program opens a REPL, not an app. A Store app's manifest was read when it
        // was indexed (its running executable may be unreadable); a Squirrel shortcut's app was
        // checked where `Update.exe` runs it from.
        let store = matches!(entry.launch, Launch::Store(_));
        if !store && entry.exe.as_deref().is_some_and(|exe| !gui(exe)) {
            return Err("denied_app");
        }
        let open = |file: String| Shell::Open {
            file,
            params: None,
            class: None,
        };
        let shell = match &entry.launch {
            Launch::Store(aumid) => Shell::Store(aumid.clone()),
            Launch::Shortcut(file) if std::path::Path::new(file).is_file() => {
                // The index may be a minute old: the shortcut is read again now and must still
                // stand for this app, with every check of the index, so a shortcut changed
                // since (to a console program, a script host or another target) opens nothing.
                let _apartment = Apartment::single();
                let fresh = shortcut_entry(file, &Roots::default()).ok_or("app_not_found")?;
                let same_target = match (&fresh.exe, &entry.exe) {
                    (Some(now), Some(then)) => now.eq_ignore_ascii_case(then),
                    _ => true,
                };
                if fresh.id != entry.id || !same_target {
                    return Err("app_not_found");
                }
                open(file.clone())
            }
            // A shortcut removed since the index was built: its executable, when it is that
            // app's own.
            Launch::Shortcut(_) | Launch::Exe(_) => open(own_exe(entry).ok_or("app_not_found")?),
            Launch::None => return Err("app_not_found"),
        };
        Ok(Target {
            shell,
            app: entry.id.clone(),
            front: false,
            activate: true,
            would: "would_open_app",
        })
    }

    /// The path as it really is: a link is followed and checked again like the path itself.
    fn real_path(path: &str) -> Result<(String, std::fs::Metadata), &'static str> {
        let canonical = std::fs::canonicalize(path).map_err(|_| "not_found")?;
        let plain = canonical
            .to_str()
            .and_then(plain_path)
            .ok_or("not_allowed")?;
        let meta = std::fs::metadata(&plain).map_err(|_| "not_found")?;
        Ok((plain, meta))
    }

    /// An app id the index knows, with its executable, for a path to be handed to.
    fn exe_of(app: &str, until: Instant) -> Result<String, &'static str> {
        let entries = index(until);
        let entry = entries
            .iter()
            .find(|e| e.id.eq_ignore_ascii_case(app))
            .ok_or("app_not_found")?;
        own_exe(entry).ok_or("app_not_found")
    }

    fn folder_target(command: &Value, until: Instant) -> Result<Target, &'static str> {
        let path = command.get("path").and_then(Value::as_str).unwrap_or("");
        if !protocol::is_windows_folder_path(path) {
            return Err("not_folder");
        }
        let (real, meta) = real_path(path).map_err(|e| match e {
            "not_found" => "folder_not_found",
            _ => "not_folder",
        })?;
        if !protocol::is_windows_folder_path(&real) || !meta.is_dir() {
            return Err("not_folder");
        }
        let app = command.get("app").and_then(Value::as_str);
        let id = app.unwrap_or(FILE_EXPLORER).to_ascii_lowercase();
        if let Some(reason) = folder_app_refusal(&id) {
            return Err(reason);
        }
        let shell = if id == FILE_EXPLORER {
            // The Folder class's own verb: File Explorer, never a program a folder names.
            Shell::Open {
                file: real,
                params: None,
                class: Some("Folder"),
            }
        } else {
            Shell::Open {
                file: exe_of(&id, until)?,
                params: Some(quoted(&real).ok_or("not_folder")?),
                class: None,
            }
        };
        Ok(Target {
            shell,
            app: id,
            front: true,
            activate: false,
            would: "would_open_folder",
        })
    }

    fn file_target(command: &Value, until: Instant) -> Result<Target, &'static str> {
        let path = command.get("path").and_then(Value::as_str).unwrap_or("");
        let windows = protocol::Platform::Windows;
        if !protocol::is_file_path(path, windows) {
            return Err("not_file");
        }
        let (real, meta) = real_path(path).map_err(|e| match e {
            "not_found" => "file_not_found",
            _ => "not_file",
        })?;
        if !protocol::is_file_path(&real, windows) || !meta.is_file() {
            return Err("not_file");
        }
        // With no editor named, the file's own default app opens it only when it is an editor.
        let (id, exe) = match command.get("app").and_then(Value::as_str) {
            Some(app) => {
                let id = app.to_ascii_lowercase();
                if let Some(reason) = file_app_refusal(&id) {
                    return Err(reason);
                }
                let exe = exe_of(&id, until)?;
                (id, exe)
            }
            None => {
                let ext = file_name(&real)
                    .rsplit_once('.')
                    .map(|(_, e)| format!(".{e}"))
                    .ok_or("not_file")?;
                let exe = associated(&ext, false).ok_or("no_editor")?;
                let id = app_id_of_path(&exe).ok_or("no_editor")?;
                if let Some(reason) = file_app_refusal(&id) {
                    return Err(reason);
                }
                (id, exe)
            }
        };
        Ok(Target {
            shell: Shell::Open {
                file: exe,
                params: Some(quoted(&real).ok_or("not_file")?),
                class: None,
            },
            app: id,
            front: true,
            activate: false,
            would: "would_open_file",
        })
    }

    fn visit_target(command: &Value, until: Instant) -> Result<Target, &'static str> {
        let url = command.get("url").and_then(Value::as_str).unwrap_or("");
        if !visit_url_allowed(url) {
            return Err("bad_request");
        }
        let shell_url = Shell::Open {
            file: url.to_string(),
            params: None,
            class: None,
        };
        let (app, shell) = match command.get("app").and_then(Value::as_str) {
            Some(name) => {
                if let Some(reason) = open_name_refusal(name) {
                    return Err(reason);
                }
                let entries = index(until);
                let entry = resolve(name, &entries)?;
                if let Some(reason) = entry_refusal(entry).or_else(|| browser_refusal(&entry.id)) {
                    return Err(reason);
                }
                let shell = Shell::Open {
                    file: own_exe(entry).ok_or("app_not_found")?,
                    params: Some(quoted(url).ok_or("bad_request")?),
                    class: None,
                };
                (entry.id.clone(), shell)
            }
            None => {
                // The default handler of the page's scheme (only `https` passes) opens it, so it
                // is held to what a named browser is: a browser by id, a windowed executable,
                // and no protected app or terminal by the name it gives itself.
                let exe = associated("https", true).ok_or("app_not_found")?;
                let id = app_id_of_path(&exe).ok_or("app_not_found")?;
                if let Some(reason) = browser_refusal(&id) {
                    return Err(reason);
                }
                if !gui(&exe) {
                    return Err("not_browser");
                }
                if file_description(&exe).is_some_and(|d| is_denied_app_name(&d)) {
                    return Err("denied_app");
                }
                (id, shell_url)
            }
        };
        Ok(Target {
            shell,
            app,
            front: true,
            activate: false,
            would: "would_open_url",
        })
    }

    fn opened(id: i64, app: &str, pid: u32, post: f64) -> Value {
        let mut reply = act_reply(id, "done", None, helper_time());
        reply["opened"] = json!({"bundleId": app, "pid": pid});
        reply["postT"] = json!(post);
        reply
    }

    /// Starts the target and answers once its app is seen, by `until` at most. A cancel since
    /// the act began, the person or the scene keeps it from starting; a running app is brought
    /// forward, never started twice.
    fn run(session: &Session, id: i64, target: Target, guard: &Guard, until: Instant) -> Value {
        let uncertain = |reason: &str, post: f64| {
            let mut reply = act_reply(id, "unknown_effect", Some(reason), helper_time());
            reply["postT"] = json!(post);
            reply
        };
        if session.cancelled() {
            return act_reply(id, "stopped", None, helper_time());
        }
        // Finding the target may have waited on the index: the person and the scene again,
        // right before the first effect.
        if let Some(reply) = guard.check(session, id) {
            return reply;
        }
        let app = target.app.as_str();
        if target.activate {
            let post = helper_time();
            // The push to the front: a cancel, the person and the scene again, and the window's
            // own safety, right before it (the restore of a minimized window waits up to
            // 500 ms).
            let may_push = |hwnd: HWND, pid: u32| {
                if session.cancelled() {
                    return Some(act_reply(id, "stopped", None, helper_time()));
                }
                guard.check(session, id).or_else(|| {
                    forward_refusal(session, hwnd, pid, app)
                        .map(|reason| act_reply(id, "refused", Some(reason), helper_time()))
                })
            };
            match activate(app, session, until, &may_push) {
                Activation::Front(pid) => return opened(id, app, pid, post),
                // A second copy would be a new window the person did not ask for (the Mac
                // activates a running app and never starts it again).
                Activation::Behind => return uncertain("not_front", post),
                Activation::Cancelled => return uncertain("cancelled", post),
                // Nothing was done: the app's window is Persi's, protected or elevated.
                Activation::Refused(reason) => {
                    return act_reply(id, "refused", Some(reason), helper_time());
                }
                Activation::Withheld { refusal, restored } => {
                    return withheld_push(refusal, restored, post);
                }
                Activation::NoWindow => {}
            }
        }
        if session.cancelled() {
            return act_reply(id, "stopped", None, helper_time());
        }
        if let Some(reply) = guard.person(session, id) {
            return reply;
        }
        // No shell call without time left to see what it did.
        let Some(launch_until) = until.checked_sub(SEE_MIN).filter(|t| Instant::now() < *t) else {
            return act_reply(id, "refused", Some("launch_timeout"), helper_time());
        };
        let before: HashSet<isize> = app_windows(&mut Ids::default())
            .iter()
            .map(|(h, _)| h.0 as isize)
            .collect();
        let post = helper_time();
        let launched = match launch(target.shell, session, launch_until) {
            Launched::Started(pid) => pid,
            Launched::Failed => return uncertain("launch_failed", post),
            Launched::NotStarted => {
                return act_reply(id, "refused", Some("launch_failed"), helper_time());
            }
            Launched::Unsure(reason) => return uncertain(reason, post),
        };
        // The one push to the front: only while the person and the scene still allow an effect
        // and only to a window that may be brought forward.
        let may_push = |hwnd: HWND, pid: u32| {
            guard.check(session, id).is_none() && forward_refusal(session, hwnd, pid, app).is_none()
        };
        let seen = wait_for(
            app,
            &before,
            launched,
            target.front,
            session,
            until,
            &may_push,
        );
        match seen {
            Seen::Front(pid) | Seen::Window(pid) | Seen::Process(pid) => {
                opened(id, &target.app, pid, post)
            }
            Seen::NotFront => uncertain("not_front", post),
            Seen::Nothing => uncertain("not_seen", post),
            Seen::Cancelled => uncertain("cancelled", post),
        }
    }

    // --- The picker --------------------------------------------------------------------------

    pub fn agent_apps_line() -> String {
        let mut seen = HashSet::new();
        let candidates = app_windows(&mut Ids::default())
            .into_iter()
            .filter_map(|(hwnd, pid)| {
                // SAFETY: a plain read; minimized windows are not offered.
                if unsafe { IsIconic(hwnd) }.as_bool() || !seen.insert(pid) {
                    return None;
                }
                let path = process_path(pid)?;
                let id = app_id_of_path(&path)?;
                let name = file_description(&path)
                    .and_then(|d| clean_app_name(&d))
                    .or_else(|| clean_app_name(file_name(&path)))?;
                Some((id, name, path))
            });
        picker_line(candidates.collect::<Vec<_>>())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn entry(id: &str, names_: &[&str]) -> Entry {
        Entry {
            id: id.into(),
            names: names_.iter().map(|s| s.to_string()).collect(),
            running: false,
            place: Place::Applications,
            launch: Launch::Exe(format!(r"C:\Program Files\X\{id}")),
            exe: Some(format!(r"C:\Program Files\X\{id}")),
        }
    }

    fn roots() -> Roots {
        Roots {
            windows: r"C:\Windows".into(),
            program_files: vec![r"C:\Program Files".into(), r"C:\Program Files (x86)".into()],
            profile: r"C:\Users\Ada".into(),
        }
    }

    #[test]
    fn serves_only_protocol_capabilities() {
        for cap in CAPABILITIES {
            assert!(protocol::CAPABILITIES.contains(cap), "{cap}");
        }
    }

    #[test]
    fn app_ids_come_from_the_executable_name_only() {
        assert_eq!(
            app_id_of_path(r"C:\Program Files\Microsoft\Edge\msedge.exe").as_deref(),
            Some("msedge.exe")
        );
        assert_eq!(
            app_id_of_path(r"C:\Users\Ada\AppData\Local\Programs\Persi (Nightly).EXE").as_deref(),
            Some("persi--nightly-.exe")
        );
        assert_eq!(app_id_of_path(r"C:\Windows\help.chm"), None);
        assert_eq!(app_id_of_path(".exe"), None);
        assert_eq!(
            app_id_of_path(r"C:\é.exe"),
            None,
            "an id starts with a letter or digit"
        );
        assert_eq!(app_id_of_path(r"C:\aé.exe").as_deref(), Some("a-.exe"));
    }

    #[test]
    fn places_follow_the_known_folders() {
        let r = roots();
        assert_eq!(
            place_of(r"C:\Windows\System32\notepad.exe", &r),
            Place::System
        );
        assert_eq!(place_of(r"c:\windows\explorer.exe", &r), Place::System);
        assert_eq!(place_of(r"C:\WindowsApps\x.exe", &r), Place::Other);
        assert_eq!(
            place_of(r"C:\Program Files (x86)\Steam\steam.exe", &r),
            Place::Applications
        );
        assert_eq!(
            place_of(r"C:\Users\Ada\AppData\Local\Programs\cursor\Cursor.exe", &r),
            Place::Home
        );
        assert_eq!(place_of(r"D:\tools\x.exe", &r), Place::Other);
        assert_eq!(
            place_of(r"C:\Windows", &r),
            Place::Other,
            "the root is no app"
        );
    }

    #[test]
    fn names_are_clean_distinct_and_never_paths() {
        assert_eq!(
            clean_app_name("  Visual\u{200b} Studio  Code.lnk").as_deref(),
            Some("Visual Studio Code")
        );
        assert_eq!(clean_app_name("notepad.EXE").as_deref(), Some("notepad"));
        assert_eq!(clean_app_name(r"C:\Program Files\x"), None);
        assert_eq!(clean_app_name("a/b"), None);
        assert_eq!(clean_app_name("D:"), None);
        assert_eq!(clean_app_name("\u{7}"), None);
        let list = names(
            ["Edge", "edge", "", "A", "B", "C", "D", "E", "F"]
                .into_iter()
                .map(String::from),
        );
        assert_eq!(list, ["Edge", "A", "B", "C", "D", "E"]);
    }

    #[test]
    fn running_apps_are_marked_named_or_added() {
        let installed = vec![entry("code.exe", &["Visual Studio Code"])];
        let running = vec![
            Running {
                id: "code.exe".into(),
                names: vec!["Code".into()],
                path: Some(r"C:\x\Code.exe".into()),
                place: Place::Home,
            },
            Running {
                id: "slack.exe".into(),
                names: vec!["Slack".into()],
                path: None,
                place: Place::Home,
            },
        ];
        let merged = merge(&installed, &running);
        assert_eq!(merged.len(), 2);
        assert!(merged[0].running);
        assert_eq!(merged[0].names, ["Visual Studio Code", "Code"]);
        assert_eq!(merged[1].id, "slack.exe");
        assert!(merged[1].running);
        assert_eq!(merged[1].launch, Launch::None);
        // Not running any more: the flag drops on the next merge.
        assert!(!merge(&merged, &[])[0].running);
        // An invalid id never reaches the list.
        let mut list = Vec::new();
        add(&mut list, entry("Not An Id", &["x"]));
        add(&mut list, entry("x.exe", &[]));
        assert!(list.is_empty());
    }

    #[test]
    fn apps_rows_pass_the_reader_and_hold_no_path() {
        let mut entries = vec![entry("msedge.exe", &["Microsoft Edge"])];
        entries[0].running = true;
        entries.push(Entry {
            place: Place::System,
            ..entry("explorer.exe", &["File Explorer", "Explorer"])
        });
        let reply = apps_reply(5, 3, &entries, None, true);
        assert!(
            protocol::encode(&reply, protocol::Platform::Windows).is_some(),
            "{reply}"
        );
        let text = reply.to_string();
        assert!(!text.contains('\\') && !text.contains(":/"), "{text}");
        assert_eq!(reply["apps"][0]["place"], "applications");
        assert_eq!(reply["apps"][1]["place"], "system");
        // The desktop already has generation 3 of a built index.
        let same = apps_reply(6, 3, &entries, Some(3), true);
        assert_eq!(same["unchanged"], true);
        assert!(protocol::encode(&same, protocol::Platform::Windows).is_some());
        // Not built yet: the rows, never `unchanged`.
        assert!(apps_reply(7, 3, &entries, Some(3), false)["apps"].is_array());
        // Too many rows for one record are cut until they fit.
        let many: Vec<Entry> = (0..MAX_INDEX)
            .map(|i| {
                let names: Vec<String> = (0..MAX_NAMES)
                    .map(|k| format!("{k}{i:04}{}", "n".repeat(190)))
                    .collect();
                let refs: Vec<&str> = names.iter().map(String::as_str).collect();
                entry(&format!("app{i}.exe"), &refs)
            })
            .collect();
        let cut = apps_reply(8, 1, &many, None, true);
        let rows = cut["apps"].as_array().unwrap().len();
        assert!(rows > 0 && rows < MAX_INDEX, "{rows}");
        assert!(protocol::encode(&cut, protocol::Platform::Windows).is_some());
    }

    #[test]
    fn protected_names_and_ids_are_denied() {
        for name in [
            "Command Prompt",
            "cmd",
            "CMD.EXE",
            "powershell",
            "Power Shell",
            "PowerShell 7",
            "pwsh.exe",
            "Windows Terminal",
            "wt",
            r"C:\Windows\System32\cmd.exe",
            "\u{201c}1Password\u{201d}",
            "1password.exe",
            "KeePassXC",
            "Settings",
            "SystemSettings.exe",
            "consent.exe",
            "Persi",
            "persi.exe",
            "Persi (Nightly)",
            "persi-live-control.exe",
            "persi-web",
            "Terminal",
            "git bash",
        ] {
            assert!(is_denied_app_name(name), "{name}");
        }
        // Every name list is asked with `.exe` dropped as well (safetyRules.ts
        // `isDeniedWindowsAppName` asks the same), and quotes go from both ends in any order.
        for name in [
            "terminal.exe",
            "Terminal.EXE",
            "iterm2.exe",
            "1password 7.exe",
            "passwords.exe",
            "keychain access.exe",
            "system preferences.exe",
            "credential manager.exe",
            "settings.exe",
            "Windows Terminal.exe",
            r"C:\Tools\Keychain Access.exe",
            "\u{201d}Terminal\u{201c}",
            "\u{2019}1Password\u{2018}",
            "'Terminal\"",
        ] {
            assert!(is_denied_app_name(name), "{name}");
        }
        for name in [
            "Notepad",
            "notepad.exe",
            "Visual Studio Code",
            "Microsoft Edge",
            "",
            "Personal",
            "code.exe",
            ".exe",
            "\u{201d}Notepad\u{201c}",
        ] {
            assert!(!is_denied_app_name(name), "{name}");
        }
        // Every id of the shared denylistWindows fixture section.
        let fixtures: Value = serde_json::from_str(include_str!(
            "../../../packages/shared/src/liveAgent/fixtures.json"
        ))
        .unwrap();
        let section = &fixtures["denylistWindows"];
        for key in ["appIds", "persiAppIds", "terminalAppIds"] {
            for id in section[key].as_array().unwrap() {
                let id = id.as_str().unwrap();
                assert!(is_denied_app_name(id), "{key} {id}");
                assert_eq!(open_refusal(id), Some("denied_app"), "{key} {id}");
                assert!(folder_app_refusal(id).is_some(), "{key} {id}");
                assert!(file_app_refusal(id).is_some(), "{key} {id}");
                assert_eq!(browser_refusal(id), Some("denied_app"), "{key} {id}");
            }
        }
    }

    #[test]
    fn an_app_is_refused_by_any_name_it_gives_itself_and_code_hosts_by_id() {
        // Git Bash asked for by its executable: the id is in no list, the shortcut's name is.
        let git_bash = entry("git-bash-launcher.exe", &["Git Bash"]);
        assert!(!is_denied_app_name("git-bash-launcher.exe"));
        assert_eq!(open_refusal("git-bash-launcher.exe"), None);
        assert_eq!(entry_refusal(&git_bash), Some("denied_app"));
        let renamed = entry("x.exe", &["Tools", "Windows Terminal"]);
        assert_eq!(entry_refusal(&renamed), Some("denied_app"));
        assert_eq!(entry_refusal(&entry("notepad.exe", &["Notepad"])), None);
        // Programs that run what they are handed, or are a shell, by id.
        for id in [
            "git-bash.exe",
            "mintty.exe",
            "mmc.exe",
            "control.exe",
            "regedit.exe",
            "pythonw.exe",
            "powershell-ise.exe",
            "wsl.exe",
            "MSHTA.EXE",
        ] {
            assert_eq!(open_refusal(id), Some("denied_app"), "{id}");
            assert_eq!(entry_refusal(&entry(id, &["Some App"])), Some("denied_app"));
            assert!(skip_shortcut("Some App", &format!(r"C:\x\{id}")), "{id}");
        }
        assert_eq!(
            protocol::windows_app_id("powershell_ise.exe").as_deref(),
            Some("powershell-ise.exe")
        );
    }

    /// The first bytes of a PE image: `MZ`, `e_lfanew`, the signature, the file header and an
    /// optional header of `magic` with `subsystem`.
    fn pe(magic: u16, subsystem: u16, at: usize) -> Vec<u8> {
        let mut b = vec![0u8; at + 24 + 240];
        b[..2].copy_from_slice(b"MZ");
        b[0x3c..0x40].copy_from_slice(&(at as u32).to_le_bytes());
        b[at..at + 4].copy_from_slice(b"PE\0\0");
        let size: u16 = if magic == 0x20b { 240 } else { 224 };
        b[at + 20..at + 22].copy_from_slice(&size.to_le_bytes());
        b[at + 24..at + 26].copy_from_slice(&magic.to_le_bytes());
        b[at + 24 + 68..at + 24 + 70].copy_from_slice(&subsystem.to_le_bytes());
        b
    }

    #[test]
    fn the_subsystem_tells_a_windowed_app_from_a_console_program() {
        assert_eq!(pe_subsystem(&pe(0x20b, 2, 0xf8)), Some(SUBSYSTEM_GUI));
        assert_eq!(pe_subsystem(&pe(0x10b, 2, 0x80)), Some(SUBSYSTEM_GUI));
        assert_eq!(
            pe_subsystem(&pe(0x20b, 3, 0x100)),
            Some(3),
            "a console program"
        );
        // Not an image, a header past the bytes read, a bad signature or magic: unknown.
        assert_eq!(pe_subsystem(b""), None);
        assert_eq!(pe_subsystem(b"#!/bin/sh\n"), None);
        let mut far = pe(0x20b, 2, 0x80);
        far[0x3c..0x40].copy_from_slice(&0x10_0000u32.to_le_bytes());
        assert_eq!(pe_subsystem(&far), None);
        let mut sig = pe(0x20b, 2, 0x80);
        sig[0x80] = b'X';
        assert_eq!(pe_subsystem(&sig), None);
        assert_eq!(pe_subsystem(&pe(0x107, 2, 0x80)), None);
        let cut = pe(0x20b, 2, 0x80);
        assert_eq!(pe_subsystem(&cut[..0x80 + 24 + 69]), None);
        let mut small = pe(0x20b, 2, 0x80);
        small[0x80 + 20..0x80 + 22].copy_from_slice(&60u16.to_le_bytes());
        assert_eq!(pe_subsystem(&small), None, "an optional header too short");
    }

    #[test]
    fn a_store_app_that_runs_in_a_console_is_seen_in_its_manifest() {
        let xml = r#"<Package><Applications>
            <Application Id="Python" Executable="python3.13.exe" EntryPoint="Windows.FullTrustApplication"
              desktop4:Subsystem="console" desktop4:SupportsMultipleInstances="true"/>
            <Application Id="Idle" Executable="pythonw3.13.exe" uap10:Subsystem = 'windows'/>
            <Application Id="App" Executable="CalculatorApp.exe" XSubsystem="console"/>
        </Applications></Package>"#;
        assert!(manifest_console(xml, "Python"));
        assert!(!manifest_console(xml, "Idle"));
        assert!(
            !manifest_console(xml, "App"),
            "only a Subsystem attribute counts"
        );
        assert!(!manifest_console(xml, "Missing"));
        assert_eq!(
            manifest_executable(xml, "Python").as_deref(),
            Some("python3.13.exe")
        );
    }

    #[test]
    fn folders_open_in_explorer_or_an_editor_files_only_in_an_editor() {
        assert_eq!(folder_app_refusal("explorer.exe"), None);
        assert_eq!(folder_app_refusal("code.exe"), None);
        assert_eq!(folder_app_refusal("idea64.exe"), None);
        assert_eq!(folder_app_refusal("rider.exe"), None);
        assert_eq!(folder_app_refusal("cmd.exe"), Some("terminal"));
        assert_eq!(folder_app_refusal("1password.exe"), Some("denied_app"));
        assert_eq!(folder_app_refusal("notepad.exe"), Some("not_folder_app"));
        assert_eq!(file_app_refusal("code.exe"), None);
        assert_eq!(file_app_refusal("pycharm64.exe"), None);
        assert_eq!(file_app_refusal("explorer.exe"), Some("no_editor"));
        assert_eq!(file_app_refusal("python.exe"), Some("no_editor"));
        assert_eq!(file_app_refusal("wscript.exe"), Some("no_editor"));
        assert_eq!(file_app_refusal("powershell.exe"), Some("terminal"));
        assert_eq!(browser_refusal("msedge.exe"), None);
        assert_eq!(browser_refusal("notepad.exe"), Some("not_browser"));
        assert!(!is_folder_editor("ideaa.exe") && !is_folder_editor("idea"));
    }

    #[test]
    fn visit_takes_only_plain_https() {
        for url in ["https://www.linkedin.com/", "HTTPS://Example.com/a/b"] {
            assert!(visit_url_allowed(url), "{url}");
        }
        for url in [
            // The Windows reader takes only `https` (protocol.rs), so the handler is the
            // `https` one the browser check reads.
            "http://example.com",
            "HTTP://Example.com/a",
            "file:///C:/Windows/System32",
            "javascript:alert(1)",
            "ms-settings:privacy",
            "https://",
            "https:///x",
            "https://a.com/\"--gpu-launcher=cmd",
            "https://a.com/ x",
            "https://a.com\\b",
            "ftp://a.com",
            "https://a.com/\u{7}",
            "shell:startup",
        ] {
            assert!(!visit_url_allowed(url), "{url}");
        }
    }

    #[test]
    fn arguments_never_break_out_of_their_quotes() {
        assert_eq!(quoted(r"C:\a b\c").as_deref(), Some("\"C:\\a b\\c\""));
        assert_eq!(quoted("C:\\a\"b"), None);
        assert_eq!(quoted("C:\\a\\"), None);
        assert_eq!(quoted(""), None);
        assert_eq!(
            plain_path(r"\\?\C:\Users\Ada").as_deref(),
            Some(r"C:\Users\Ada")
        );
        assert_eq!(plain_path(r"\\?\UNC\server\share\x"), None);
        assert_eq!(plain_path(r"\\server\share"), None);
    }

    #[test]
    fn the_scene_refuses_launches_fail_closed() {
        let ok = Scene {
            capture: true,
            default_desktop: true,
            ..Scene::default()
        };
        assert_eq!(launch_refusal(&ok, false), None);
        let with = |f: fn(&mut Scene)| {
            let mut s = ok.clone();
            f(&mut s);
            s
        };
        assert_eq!(
            launch_refusal(&Scene::default(), false),
            Some("secure_desktop")
        );
        assert_eq!(
            launch_refusal(&with(|s| s.front_elevated = true), false),
            Some("elevated_target")
        );
        assert_eq!(
            launch_refusal(&with(|s| s.other_app = true), true),
            Some("other_app")
        );
        assert_eq!(
            launch_refusal(&with(|s| s.shared_away = true), true),
            Some("other_app")
        );
        assert_eq!(
            launch_refusal(&with(|s| s.persi_front = true), false),
            Some("persi_front")
        );
        assert_eq!(
            launch_refusal(&with(|s| s.persi_front = true), true),
            None,
            "a launch look is taken over Persi"
        );
        assert_eq!(
            launch_refusal(&with(|s| s.denied_front = true), true),
            Some("denied_app")
        );
        assert_eq!(
            launch_refusal(&with(|s| s.secure_input = true), true),
            Some("secure_input")
        );
        assert_eq!(
            launch_refusal(&with(|s| s.terminal_front = true), false),
            None,
            "a launch types nothing"
        );
    }

    #[test]
    fn a_push_withheld_after_a_restore_is_never_read_as_nothing_done() {
        use crate::protocol::{Platform, encode};
        use crate::runtime::{act_reply, error};
        // The person took over before the push: with nothing done, the refusal stands.
        let refused = act_reply(4, "refused", Some("person_input"), 9.0);
        assert_eq!(withheld_push(refused.clone(), false, 5.0), refused);
        // A minimized window was already asked to restore: the effect is uncertain, with the
        // person's reason, and the desktop never retries it as if nothing happened.
        let after = withheld_push(refused, true, 5.0);
        assert_eq!(after["outcome"], "unknown_effect");
        assert_eq!(after["reason"], "person_input");
        assert_eq!(
            (after["id"].as_i64(), after["postT"].as_f64()),
            (Some(4), Some(5.0))
        );
        assert!(encode(&after, Platform::Windows).is_some(), "{after}");
        // A cancel before the push is `stopped` with nothing done, uncertain after a restore.
        let stopped = act_reply(4, "stopped", None, 9.0);
        assert_eq!(withheld_push(stopped.clone(), false, 5.0), stopped);
        let cancelled = withheld_push(stopped, true, 5.0);
        assert_eq!(
            (cancelled["outcome"].as_str(), cancelled["reason"].as_str()),
            (Some("unknown_effect"), Some("cancelled"))
        );
        // A stale launch look and a stopped session read the same way.
        let stale = act_reply(4, "stale_target", Some("front_changed"), 9.0);
        assert_eq!(withheld_push(stale, true, 5.0)["reason"], "front_changed");
        let gone = withheld_push(error(4, "act", "not_started"), true, 5.0);
        assert_eq!(
            (gone["outcome"].as_str(), gone["reason"].as_str()),
            (Some("unknown_effect"), Some("not_started"))
        );
        assert!(encode(&gone, Platform::Windows).is_some(), "{gone}");
    }

    #[test]
    fn names_resolve_to_one_app_or_say_why_not() {
        let entries = vec![
            entry("code.exe", &["Visual Studio Code", "Code"]),
            entry("msedge.exe", &["Microsoft Edge"]),
            entry("winword.exe", &["Word"]),
            entry("word2.exe", &["Word"]),
            entry("notepad.exe", &["Notepad"]),
        ];
        assert_eq!(resolve("code.exe", &entries).unwrap().id, "code.exe");
        assert_eq!(resolve("MSEDGE.EXE", &entries).unwrap().id, "msedge.exe");
        assert_eq!(
            resolve("visual  studio code", &entries).unwrap().id,
            "code.exe"
        );
        assert_eq!(resolve("Notepad app", &entries).unwrap().id, "notepad.exe");
        assert_eq!(resolve("MicrosoftEdge", &entries).unwrap().id, "msedge.exe");
        assert_eq!(resolve("winword", &entries).unwrap().id, "winword.exe");
        assert_eq!(resolve("word", &entries).unwrap_err(), "app_ambiguous");
        assert_eq!(resolve("calc.exe", &entries).unwrap_err(), "app_not_found");
        assert_eq!(resolve("Photoshop", &entries).unwrap_err(), "app_not_found");
        assert_eq!(resolve("", &entries).unwrap_err(), "app_not_found");
    }

    #[test]
    fn shortcuts_skip_uninstallers_and_read_squirrel_targets() {
        assert!(skip_shortcut("Uninstall Foo", r"C:\Foo\foo.exe"));
        assert!(skip_shortcut("Foo", r"C:\Foo\unins000.exe"));
        assert!(skip_shortcut("Foo Help", r"C:\Foo\help.chm"));
        assert!(skip_shortcut("Foo", ""));
        assert!(skip_shortcut(
            "Foo Tools",
            r"C:\Windows\System32\WScript.exe"
        ));
        assert!(skip_shortcut("Setup", r"C:\Windows\System32\msiexec.exe"));
        assert!(skip_shortcut(
            "Control",
            r"C:\Windows\System32\rundll32.exe"
        ));
        assert!(!skip_shortcut("Foo", r"C:\Foo\foo.exe"));
        let update = r"C:\Users\Ada\AppData\Local\slack\Update.exe";
        assert_eq!(
            squirrel_target(update, "--processStart \"slack.exe\"").as_deref(),
            Some("slack.exe")
        );
        assert_eq!(
            squirrel_target(update, "--processStart Discord.exe --x").as_deref(),
            Some("discord.exe")
        );
        assert_eq!(squirrel_target(update, "--other"), None);
        assert_eq!(
            squirrel_target(r"C:\x\app.exe", "--processStart a.exe"),
            None
        );
        // `Update.exe` runs the name from beside itself: a name with a folder leads anywhere.
        for args in [
            r#"--processStart "..\..\Windows\System32\cmd.exe""#,
            r"--processStart C:\Windows\System32\cmd.exe",
            "--processStart ../cmd.exe",
            "--processStart \"\"",
            "--processStart ..",
            "--processStart",
        ] {
            assert_eq!(squirrel_exe(update, args), None, "{args}");
            assert_eq!(squirrel_target(update, args), None, "{args}");
        }
        assert_eq!(
            squirrel_exe(update, "--processStart=Slack.exe").as_deref(),
            Some("Slack.exe")
        );
    }

    #[test]
    fn a_squirrel_app_is_checked_at_its_stub_and_every_version() {
        let update = r"C:\Users\Ada\AppData\Local\slack\Update.exe";
        let children: Vec<String> = [
            "app-4.41.105",
            "packages",
            "Update.exe",
            "app-4.39.95",
            "APP-5.0.0",
            "app-",
            "application",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        assert_eq!(
            squirrel_exes(update, "slack.exe", &children),
            [
                r"C:\Users\Ada\AppData\Local\slack\slack.exe",
                r"C:\Users\Ada\AppData\Local\slack\APP-5.0.0\slack.exe",
                r"C:\Users\Ada\AppData\Local\slack\app-4.39.95\slack.exe",
                r"C:\Users\Ada\AppData\Local\slack\app-4.41.105\slack.exe",
            ]
        );
        assert_eq!(
            squirrel_exes(update, "slack.exe", &[]),
            [r"C:\Users\Ada\AppData\Local\slack\slack.exe"]
        );
        assert!(squirrel_exes("Update.exe", "slack.exe", &children).is_empty());
    }

    #[test]
    fn open_refuses_script_hosts_named_by_their_executable() {
        for name in [
            "mmc.exe",
            "MMC.EXE",
            "control.exe",
            r"C:\Windows\System32\control.exe",
            "\"C:\\Windows\\System32\\mmc.exe\"",
            "rundll32.exe",
            "powershell_ise.exe",
            "wscript.exe",
        ] {
            assert_eq!(open_name_refusal(name), Some("denied_app"), "{name}");
        }
        for name in ["KeePassXC", "Windows Terminal", "cmd.exe", "Persi"] {
            assert_eq!(open_name_refusal(name), Some("denied_app"), "{name}");
        }
        // A bare word may name an app: only the executable form is a script host.
        for name in ["Control", "mmc", "Notepad", "notepad.exe", "Slack"] {
            assert_eq!(open_name_refusal(name), None, "{name}");
        }
    }

    #[test]
    fn a_store_frame_shows_the_app_process_inside_it() {
        let frame = crate::mask::FRAME_HOST;
        assert_eq!(shown_pid(10, Some("notepad.exe"), || Some(99)), Some(10));
        assert_eq!(shown_pid(10, Some(frame), || Some(20)), Some(20));
        // Unreadable owner, empty frame or a frame that names itself: no app's window.
        assert_eq!(shown_pid(10, None, || Some(20)), None);
        assert_eq!(shown_pid(10, Some(frame), || None), None);
        assert_eq!(shown_pid(10, Some(frame), || Some(0)), None);
        assert_eq!(shown_pid(10, Some(frame), || Some(10)), None);
    }

    #[test]
    fn a_package_manifest_names_the_executable_of_its_app() {
        let xml = r#"<?xml version="1.0"?><Package><Applications>
            <Application Id="Other" Executable="other.exe"/>
            <Application  Id='App' EntryPoint="x" Executable="VFS\ProgramFilesX64\Calc\CalculatorApp.exe">
            </Application><ApplicationX Id="App" Executable="no.exe"/></Applications></Package>"#;
        assert_eq!(
            manifest_executable(xml, "App").as_deref(),
            Some("CalculatorApp.exe")
        );
        assert_eq!(
            manifest_executable(xml, "Other").as_deref(),
            Some("other.exe")
        );
        assert_eq!(manifest_executable(xml, "Missing"), None);
        let js = r#"<Application Id="App" StartPage="index.html"/>"#;
        assert_eq!(manifest_executable(js, "App"), None);
        let tricky = r#"<Application XId="App" Id="Real" Executable="real.exe"/>"#;
        assert_eq!(manifest_executable(tricky, "App"), None);
        assert_eq!(
            manifest_executable(tricky, "Real").as_deref(),
            Some("real.exe")
        );
    }

    /// A folder tree in memory: `path -> children`, links by path, and every path resolved.
    #[derive(Default)]
    struct Fixture {
        dirs: HashMap<String, Vec<Child>>,
        links: HashMap<String, String>,
        resolved: std::cell::RefCell<Vec<String>>,
    }

    impl Fixture {
        fn dir(&mut self, parent: &str, name: &str, attributes: u32) -> String {
            self.dirs.entry(parent.into()).or_default().push(Child {
                name: name.into(),
                attributes: ATTR_DIRECTORY | attributes,
                link: false,
            });
            format!("{parent}\\{name}")
        }

        /// A junction or symbolic link to `to`.
        fn link(&mut self, parent: &str, name: &str, to: &str) -> String {
            self.dirs.entry(parent.into()).or_default().push(Child {
                name: name.into(),
                attributes: ATTR_DIRECTORY | ATTR_REPARSE,
                link: true,
            });
            let path = format!("{parent}\\{name}");
            self.links.insert(path.clone(), to.into());
            path
        }
    }

    impl Tree for Fixture {
        fn children(&self, path: &str) -> Vec<Child> {
            self.dirs.get(path).cloned().unwrap_or_default()
        }

        fn resolve(&self, path: &str) -> Option<String> {
            self.resolved.borrow_mut().push(path.into());
            self.links.get(path).cloned()
        }
    }

    fn always() -> impl FnMut(bool) -> bool {
        |_| true
    }

    #[test]
    fn folder_search_finds_names_under_the_roots_and_skips_what_it_must() {
        let mut t = Fixture::default();
        let home = r"C:\Users\Ada";
        let docs = t.dir(home, "Documents", 0);
        let code = t.dir(home, "code", 0);
        let persi = t.dir(&code, "persi", 0);
        t.dir(&persi, "persi-web", 0);
        t.dir(&persi, "node_modules", 0);
        t.dir(&format!("{persi}\\node_modules"), "persi-lib", 0);
        t.dir(home, "AppData", ATTR_HIDDEN);
        t.dir(home, ".persi", 0);
        t.dir(home, "Hidden Persi", ATTR_HIDDEN);
        t.dir(home, "System Persi", ATTR_SYSTEM);
        t.dir(&docs, "Persi notes", 0);
        // A junction into a system root is neither listed nor entered.
        t.link(home, "persi-windows", r"C:\Windows\persi");
        // A cloud placeholder is listed but never entered.
        let cloud = t.dir(home, "OneDrive", 0);
        let held = t.dir(&cloud, "Persi online", ATTR_RECALL_ON_OPEN);
        t.dir(&held, "persi-deep", 0);
        // Not a folder.
        t.dirs.entry(home.into()).or_default().push(Child {
            name: "persi.txt".into(),
            attributes: 0x20,
            link: false,
        });
        let roots = vec![docs.clone(), home.to_string()];
        let found = search(&t, &roots, "Persi", 20, &mut always());
        let paths: Vec<&str> = found.folders.iter().map(|(_, p)| p.as_str()).collect();
        assert_eq!(
            paths,
            [
                r"C:\Users\Ada\code\persi",
                r"C:\Users\Ada\Documents\Persi notes",
                r"C:\Users\Ada\OneDrive\Persi online",
                r"C:\Users\Ada\code\persi\persi-web",
            ]
        );
        assert!(found.complete);
        assert_eq!(found.folders[0].0, "persi");
        let reply = folders_reply(3, &found);
        assert!(
            protocol::encode(&reply, protocol::Platform::Windows).is_some(),
            "{reply}"
        );
    }

    #[test]
    fn folder_search_counts_a_matching_root_and_a_link_that_stays_allowed() {
        let mut t = Fixture::default();
        let home = r"C:\Users\Ada";
        // Documents moved to OneDrive: the known folder root is itself the answer.
        let moved = r"C:\Users\Ada\OneDrive\Documents".to_string();
        let link = t.link(home, "work", r"D:\work");
        t.dir(&link, "documents-archive", 0);
        let found = search(
            &t,
            &[moved.clone(), home.to_string()],
            "documents",
            5,
            &mut always(),
        );
        let paths: Vec<&str> = found.folders.iter().map(|(_, p)| p.as_str()).collect();
        assert_eq!(
            paths,
            [moved.as_str(), r"C:\Users\Ada\work\documents-archive"]
        );
        // A link back to a folder already walked is not walked again.
        let mut t = Fixture::default();
        t.link(home, "again", home);
        let found = search(&t, &[home.to_string()], "again", 5, &mut always());
        assert!(found.folders.is_empty() && found.complete);
    }

    #[test]
    fn folder_search_resolves_only_links_and_never_a_cloud_file() {
        let mut t = Fixture::default();
        let home = r"C:\Users\Ada";
        // OneDrive marks every item with a cloud reparse tag; it is no link, so it is listed
        // and entered as itself, with no open to resolve it.
        let cloud = t.dir(home, "OneDrive", ATTR_REPARSE);
        let synced = t.dir(&cloud, "Projects", ATTR_REPARSE);
        t.dir(&synced, "persi-synced", ATTR_REPARSE);
        let junction = t.link(home, "linked", r"D:\linked");
        t.dir(&junction, "persi-linked", 0);
        let found = search(&t, &[home.to_string()], "persi", 5, &mut always());
        let paths: Vec<&str> = found.folders.iter().map(|(_, p)| p.as_str()).collect();
        assert_eq!(
            paths,
            [
                r"C:\Users\Ada\linked\persi-linked",
                r"C:\Users\Ada\OneDrive\Projects\persi-synced",
            ]
        );
        assert_eq!(*t.resolved.borrow(), [junction]);
    }

    #[test]
    fn folder_search_checks_its_budget_inside_a_listing_too() {
        let mut t = Fixture::default();
        let home = r"C:\Users\Ada";
        for i in 0..50 {
            t.dir(home, &format!("persi{i:02}"), 0);
        }
        // One listing allowed, and ten entries of it: cut inside the listing, not after it.
        let mut listings = 0;
        let mut entries = 0;
        let mut within = |listing: bool| {
            if listing {
                listings += 1;
                listings <= 1
            } else {
                entries += 1;
                entries <= 10
            }
        };
        let found = search(&t, &[home.to_string()], "persi", 100, &mut within);
        assert_eq!(found.folders.len(), 10);
        assert!(!found.complete);
    }

    #[test]
    fn folder_search_stops_when_its_budget_ends_and_says_so() {
        let mut t = Fixture::default();
        let home = r"C:\Users\Ada";
        let mut dir = home.to_string();
        for i in 0..10 {
            dir = t.dir(&dir, &format!("level{i}"), 0);
        }
        // Depth: the root plus five levels are listed, never the sixth.
        let found = search(&t, &[home.to_string()], "level", 20, &mut always());
        assert_eq!(found.folders.len(), FOLDER_DEPTH);
        assert!(found.complete);
        // Two listings allowed: cut short, not complete.
        let mut left = 2;
        let mut within = |listing: bool| {
            left -= i32::from(listing);
            left >= 0
        };
        let found = search(&t, &[home.to_string()], "level", 20, &mut within);
        assert_eq!(found.folders.len(), 2);
        assert!(!found.complete);
        // More matches than the limit: not complete, best first.
        let found = search(&t, &[home.to_string()], "level", 2, &mut always());
        assert_eq!(found.folders.len(), 2);
        assert!(!found.complete);
        // An empty query finds nothing and is complete.
        assert_eq!(
            search(&t, &[home.to_string()], " *? ", 5, &mut always()),
            Found {
                folders: Vec::new(),
                complete: true
            }
        );
    }

    #[test]
    fn a_launch_look_opens_once_and_only_its_own_look() {
        let mut l = Launches::new();
        let t0 = std::time::Instant::now();
        let t1 = t0 + Duration::from_millis(1);
        l.remember("o1", t0, "notepad.exe");
        assert_eq!(l.take("o1", t1), None, "another session's o1");
        assert_eq!(l.take("o2", t0), None);
        assert_eq!(l.take("o1", t0).as_deref(), Some("notepad.exe"));
        assert_eq!(l.take("o1", t0), None, "used once");
        l.remember("o3", t0, "a.exe");
        l.remember("o4", t1, "b.exe");
        assert_eq!(
            l.take("o3", t0),
            None,
            "a new launch look replaces the last"
        );
        assert_eq!(l.take("o4", t1).as_deref(), Some("b.exe"));
    }

    #[test]
    fn the_picker_lists_only_shareable_apps_once_and_at_most_thirty() {
        let row =
            |id: &str, name: &str, path: &str| (id.to_string(), name.to_string(), path.to_string());
        let mut candidates = vec![
            row(
                "code.exe",
                "Visual Studio Code",
                r"C:\Users\Ada\AppData\Local\Programs\Microsoft VS Code\Code.exe",
            ),
            row(
                "code.exe",
                "Visual Studio Code",
                r"C:\Users\Ada\AppData\Local\Programs\Microsoft VS Code\Code.exe",
            ),
            row("notepad.exe", "Notepad", r"C:\Windows\System32\notepad.exe"),
            row(
                "1password.exe",
                "1Password",
                r"C:\Program Files\1Password\1Password.exe",
            ),
            row(
                "persi.exe",
                "Persi",
                r"C:\Users\Ada\AppData\Local\Programs\Persi\Persi.exe",
            ),
            row(
                "msedge.exe",
                "",
                r"C:\Program Files\Microsoft\Edge\msedge.exe",
            ),
        ];
        for i in 0..40 {
            candidates.push(row(
                &format!("app{i}.exe"),
                &format!("App {i}"),
                &format!(r"D:\apps\app{i}.exe"),
            ));
        }
        let line = picker_line(candidates);
        assert!(!line.contains('\n'));
        let v: Value = serde_json::from_str(&line).unwrap();
        let rows = v["apps"].as_array().unwrap();
        assert_eq!(rows.len(), PICKER_MAX);
        assert_eq!(rows[0]["bundleId"], "code.exe");
        assert_eq!(rows[1]["bundleId"], "app0.exe");
        for r in rows {
            let share = json!({"kind": "app", "bundleId": r["bundleId"], "name": r["name"], "path": r["path"]});
            assert!(
                protocol::is_share(Some(&share), protocol::Platform::Windows),
                "{r}"
            );
        }
        assert_eq!(picker_line(Vec::new()), r#"{"apps":[]}"#);
        if !cfg!(windows) {
            assert_eq!(agent_apps_line(), r#"{"apps":[]}"#);
        }
    }

    #[test]
    fn shell_names_read_word_boundaries_as_the_desktop_does() {
        // JavaScript's `\b` without the `u` flag: only [A-Za-z0-9_] are word characters.
        for name in [
            "\u{e9}powershell",
            "run command prompt",
            "powershell",
            "mingw64",
            "sles-12.exe",
            "ubuntu.exe",
            "cygwin64 terminal",
        ] {
            assert!(is_windows_shell_name(name), "{name}");
        }
        for name in [
            "powershell_ise",
            "xpowershell y",
            "mingw6",
            "cygwin6",
            "oracle  linux",
            "ubuntu2604",
            "commandprompt",
            "my ubuntu",
        ] {
            assert!(!is_windows_shell_name(name), "{name}");
        }
    }

    #[test]
    fn the_picker_never_offers_a_terminal_by_id_launcher_shape_or_shown_name() {
        let row =
            |id: &str, name: &str, path: &str| (id.to_string(), name.to_string(), path.to_string());
        let line = picker_line(vec![
            row(
                "git-bash.exe",
                "Git for Windows",
                r"C:\Program Files\Git\git-bash.exe",
            ),
            row(
                "wezterm-gui.exe",
                "WezTerm",
                r"C:\Tools\WezTerm\wezterm-gui.exe",
            ),
            row(
                "ubuntu2604.exe",
                "Ubuntu",
                r"C:\Users\Ada\AppData\Local\Microsoft\WindowsApps\ubuntu2604.exe",
            ),
            row("tools.exe", "Windows PowerShell ISE", r"D:\apps\tools.exe"),
            row("distro.exe", "openSUSE Leap 15.6", r"D:\apps\distro.exe"),
            row(
                "shell.exe",
                "Developer Command Prompt for VS 2022",
                r"D:\apps\shell.exe",
            ),
            row("notes.exe", "Notes", r"D:\apps\notes.exe"),
        ]);
        let v: Value = serde_json::from_str(&line).unwrap();
        let ids: Vec<&str> = v["apps"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["bundleId"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["notes.exe"]);
    }
}
