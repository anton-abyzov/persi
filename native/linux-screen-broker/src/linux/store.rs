//! The small files the broker keeps for itself in `/run`, and writing files whole.
use crate::armed::{self, Armed};
use crate::hold::Mark;
use crate::unlock::{Attempts, Checked};
use std::fs::{self, OpenOptions, Permissions};
use std::io::{self, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt, fchown};
use std::path::Path;

const ATTEMPTS: &str = "/run/persi-screen/attempts";
const DRAWN: &str = "/run/persi-screen/drawn";

/// Replaces a file in one step, so that nobody ever reads half of it. `owner` is a user and group,
/// or root.
pub fn write_whole(
    path: &Path,
    text: &[u8],
    mode: u32,
    owner: Option<(u32, u32)>,
) -> io::Result<()> {
    let fresh = path.with_extension("new");
    remove(&fresh)?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .open(&fresh)?;
    file.set_permissions(Permissions::from_mode(mode))?;
    file.write_all(text)?;
    if let Some((uid, gid)) = owner {
        // Through the open file: in the service's own folder a name could be swapped for a link.
        fchown(&file, Some(uid), Some(gid))?;
    }
    file.sync_all()?;
    fs::rename(&fresh, path)
}

pub fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// What must be locked again. It is written down before anything is opened, and taken away only after
/// it was locked, so a crash at any point leaves the machine to be locked rather than open.
pub struct ArmedFile {
    now: Armed,
    /// The file does not say what `now` says, because writing it failed.
    stale: bool,
}

impl ArmedFile {
    /// Reads what an earlier run left. A file that cannot be read still says that something is armed.
    pub fn open() -> Self {
        let now = match fs::read(armed::PATH) {
            Ok(text) => Armed::parse(&String::from_utf8_lossy(&text)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Armed::default(),
            Err(_) => Armed::parse(""),
        };
        Self { now, stale: false }
    }

    pub fn get(&self) -> &Armed {
        &self.now
    }

    fn set(&mut self, armed: Armed) -> io::Result<()> {
        if armed == self.now && !self.stale {
            return Ok(());
        }
        let path = Path::new(armed::PATH);
        if armed.is_empty() {
            remove(path)?;
        } else {
            write_whole(path, armed.text().as_bytes(), 0o600, None)?;
        }
        self.now = armed;
        self.stale = false;
        Ok(())
    }

    /// Also when it cannot be written down, this process remembers it and locks the session.
    pub fn arm_session(&mut self, id: &str) -> io::Result<()> {
        let mut armed = self.now.clone();
        armed.session(id);
        self.set(armed.clone()).inspect_err(|_| {
            self.now = armed;
            self.stale = true;
        })
    }

    pub fn arm_login(&mut self) -> io::Result<()> {
        let mut armed = self.now.clone();
        armed.login = true;
        self.set(armed)
    }

    /// Takes away what was locked, or what nobody signed in to after all.
    pub fn done(&mut self, sessions: &[String], login: bool) {
        let mut armed = self.now.clone();
        armed.sessions.retain(|id| !sessions.contains(id));
        armed.login &= !login;
        if let Err(error) = self.set(armed) {
            eprintln!("the armed file stays: {error}");
        }
    }

    pub fn disarm(&mut self) {
        let sessions = self.now.sessions.clone();
        self.done(&sessions, true);
    }
}

/// Seconds since the machine started, sleep included.
pub fn uptime() -> u64 {
    let now = rustix::time::clock_gettime(rustix::time::ClockId::Boottime);
    u64::try_from(now.tv_sec).unwrap_or(0)
}

/// The hold's mark. The file always says what the hold says: it goes as soon as a hold starts over.
pub struct DrawnFile {
    mark: Option<Mark>,
    /// The file may still say something else, because deleting it failed.
    stale: bool,
}

impl DrawnFile {
    /// What an earlier run left. Anything that is not a whole mark is none.
    pub fn open() -> Self {
        let text = fs::read(DRAWN).unwrap_or_default();
        Self {
            mark: serde_json::from_slice(&text).ok(),
            stale: false,
        }
    }

    pub fn get(&self) -> Option<&Mark> {
        self.mark.as_ref()
    }

    /// Without the file the next run only waits for a new picture.
    pub fn set(&mut self, mark: Option<Mark>) {
        if mark == self.mark && !self.stale {
            return;
        }
        let path = Path::new(DRAWN);
        let written = match mark.as_ref().map(serde_json::to_vec) {
            Some(Ok(text)) => write_whole(path, &text, 0o600, None),
            _ => remove(path),
        };
        self.stale = false;
        if let Err(error) = written {
            // A mark that could not be written is not tried again until it changes. An old one must
            // not stay, so deleting that is.
            self.stale = remove(path).is_err();
            if mark != self.mark {
                eprintln!("drawn: {error}");
            }
        }
        self.mark = mark;
    }
}

pub struct AttemptsFile(Attempts);

impl AttemptsFile {
    pub fn open() -> Self {
        let text = match fs::read_to_string(ATTEMPTS) {
            Ok(text) => Some(text),
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(_) => Some(String::new()),
        };
        Self(Attempts::read(text.as_deref(), uptime()))
    }

    /// Seconds until a password is checked again, while none is.
    pub fn pause(&mut self) -> Option<u64> {
        self.0.pause(uptime())
    }

    /// Charges one attempt before a password is checked. `None`: none is left, or the charge could
    /// not be written down. The result goes to `settle` with the outcome.
    pub fn charge(&mut self) -> Option<Attempts> {
        if self.pause().is_some() {
            return None;
        }
        let before = self.0.clone();
        self.0.charge(uptime());
        self.keep().then_some(before)
    }

    pub fn settle(&mut self, checked: Checked, before: Attempts) {
        self.0.settle(checked, before);
        self.keep();
    }

    fn keep(&self) -> bool {
        serde_json::to_vec(&self.0).is_ok_and(|text| {
            write_whole(Path::new(ATTEMPTS), &text, 0o600, None)
                .inspect_err(|error| eprintln!("attempts: {error}"))
                .is_ok()
        })
    }
}
