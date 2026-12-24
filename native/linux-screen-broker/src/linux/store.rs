//! The two small files the broker keeps for itself in `/run`, and writing files whole.
use crate::armed::{self, Armed};
use crate::unlock::{Attempts, Checked};
use std::fs::{self, OpenOptions, Permissions};
use std::io::{self, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;

const ATTEMPTS: &str = "/run/persi-screen/attempts";

/// Replaces a file in one step, so that nobody ever reads half of it.
pub fn write_whole(path: &Path, text: &[u8], mode: u32) -> io::Result<()> {
    let fresh = path.with_extension("new");
    match fs::remove_file(&fresh) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .open(&fresh)?;
    file.set_permissions(Permissions::from_mode(mode))?;
    file.write_all(text)?;
    file.sync_all()?;
    fs::rename(&fresh, path)
}

pub fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// What must be locked again. The file is written before the memory, and removed before it too, so
/// a crash at any point leaves the machine to be locked rather than open.
pub struct ArmedFile {
    now: Option<Armed>,
}

impl ArmedFile {
    /// Reads what an earlier run left. Text that makes no sense still means that something is armed.
    pub fn open() -> Self {
        let now = match fs::read_to_string(armed::PATH) {
            Ok(text) => Some(Armed::parse(&text).unwrap_or(Armed::Login)),
            Err(_) => None,
        };
        Self { now }
    }

    pub fn get(&self) -> Option<&Armed> {
        self.now.as_ref()
    }

    pub fn arm(&mut self, armed: Armed) -> io::Result<()> {
        if self.now.as_ref() != Some(&armed) {
            write_whole(Path::new(armed::PATH), armed.text().as_bytes(), 0o600)?;
            self.now = Some(armed);
        }
        Ok(())
    }

    pub fn disarm(&mut self) {
        if let Err(error) = remove(Path::new(armed::PATH)) {
            eprintln!("the armed file stays: {error}");
        }
        self.now = None;
    }
}

/// Seconds since the machine started, sleep included.
pub fn uptime() -> u64 {
    let now = rustix::time::clock_gettime(rustix::time::ClockId::Boottime);
    u64::try_from(now.tv_sec).unwrap_or(0)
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

    /// Whether a password may be checked now. Not when the result could not be written down.
    pub fn allowed(&mut self) -> bool {
        self.0.allowed(uptime()) && self.keep()
    }

    pub fn record(&mut self, checked: Checked) {
        self.0.record(checked, uptime());
        self.keep();
    }

    fn keep(&self) -> bool {
        serde_json::to_vec(&self.0).is_ok_and(|text| {
            write_whole(Path::new(ATTEMPTS), &text, 0o600)
                .inspect_err(|error| eprintln!("attempts: {error}"))
                .is_ok()
        })
    }
}
