//! The link to the session rules, and starting them.
use crate::frame::{self, Frame};
use serde_json::Value;
use std::io::{self, Write};
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

/// Rules that do not read for this long are taken for dead.
const STUCK: Duration = Duration::from_secs(5);

/// Writes one message within one time limit. The kernel's own limit starts again after every piece,
/// so rules that read very slowly could hold up every thread for minutes.
struct Sending<'a> {
    stream: &'a mut UnixStream,
    until: Instant,
}

impl Write for Sending<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let left = self.until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        self.stream.set_write_timeout(Some(left))?;
        self.stream.write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// The sending side. Every thread has a copy.
#[derive(Clone)]
pub struct Link(Arc<Mutex<UnixStream>>);

impl Link {
    pub fn new(stream: UnixStream) -> io::Result<Self> {
        Ok(Self(Arc::new(Mutex::new(stream))))
    }

    /// Sends one message. When it cannot be sent whole the link is shut, which ends the broker.
    pub fn send(&self, kind: u8, parts: &[&[u8]]) {
        let mut stream = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let mut sending = Sending {
            stream: &mut stream,
            until: Instant::now() + STUCK,
        };
        if frame::write(&mut sending, kind, parts, frame::TO_RULES_MAX).is_err() {
            let _ = stream.shutdown(std::net::Shutdown::Both);
        }
    }

    pub fn json(&self, kind: u8, message: &Value) {
        self.send(kind, &[message.to_string().as_bytes()]);
    }

    pub fn close(&self) {
        let stream = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let _ = stream.shutdown(std::net::Shutdown::Both);
    }
}

pub fn next(stream: &mut UnixStream) -> Option<Frame> {
    frame::read(stream, frame::TO_BROKER_MAX).ok().flatten()
}

/// Whether only root can change a file, and the folders on the way to it.
pub fn is_roots_own(path: &Path) -> bool {
    path.is_absolute()
        && path.canonicalize().is_ok_and(|real| {
            real.is_file()
                && real.ancestors().all(|part| {
                    part.symlink_metadata()
                        .is_ok_and(|meta| meta.uid() == 0 && meta.mode() & 0o022 == 0)
                })
        })
}

/// Starts the rules through this same program, which becomes them once the link is in place.
pub fn start_rules(
    app: &Path,
    rules: &Path,
    uid: u32,
    gid: u32,
) -> io::Result<(Child, Link, UnixStream)> {
    if !is_roots_own(app) || !is_roots_own(rules) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "the app or its rules can be changed by others than root",
        ));
    }
    let (ours, theirs) = UnixStream::pair()?;
    let child = Command::new("/proc/self/exe")
        .arg("start-rules")
        .args([app, rules])
        .args([uid.to_string(), gid.to_string()])
        .env_clear()
        .stdin(Stdio::from(OwnedFd::from(theirs)))
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()?;
    Ok((child, Link::new(ours.try_clone()?)?, ours))
}

/// The `start-rules` step, in the new process: puts the link at file descriptor 3, gives up root
/// for good and becomes the rules. Returns only when it failed.
pub fn become_rules(app: &Path, rules: &Path, uid: u32, gid: u32) -> io::Error {
    let step = || -> io::Result<()> {
        // The lowest free number is wanted, so anything else that is open is a mistake.
        let link = rustix::io::fcntl_dupfd_cloexec(rustix::stdio::stdin(), 3)?;
        if link.as_raw_fd() != 3 {
            return Err(io::Error::other("file descriptor 3 is taken"));
        }
        rustix::io::fcntl_setfd(&link, rustix::io::FdFlags::empty())?;
        std::mem::forget(link);
        rustix::thread::set_no_new_privs(true)?;
        Ok(())
    };
    if let Err(error) = step() {
        return error;
    }
    // Changing the user clears the groups too: the standard library does that for root.
    Command::new(app)
        .arg(rules)
        .env_clear()
        .env("ELECTRON_RUN_AS_NODE", "1")
        .env("PATH", "/usr/bin:/bin")
        .env("LANG", "C.UTF-8")
        .stdin(Stdio::null())
        .uid(uid)
        .gid(gid)
        .exec()
}
