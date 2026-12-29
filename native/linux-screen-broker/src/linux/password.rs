//! The password check, in a process of its own that can do nothing else.
use super::pam;
use crate::conf;
use crate::unlock::{Checked, Secret};
use rustix::process::{DumpableBehavior, Resource, Rlimit};
use rustix::thread::{CapabilitySet, CapabilitySets};
use std::fs::File;
use std::io::{self, Read, Write};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

/// PAM waits about 2 seconds after a wrong password. The viewer waits 11 seconds for everything.
const LONGEST: Duration = Duration::from_millis(5500);

/// The broker's side: starts the check, hands it the password and waits. Once the password was handed
/// over, only a clear answer says anything else than `Unavailable`, and that costs an attempt.
pub fn check(secret: Secret, stop: &AtomicBool) -> Checked {
    let child = Command::new("/proc/self/exe")
        .arg("check-password")
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .spawn();
    let Ok(mut child) = child else {
        return Checked::NotAsked;
    };
    let sent = child
        .stdin
        .take()
        .is_some_and(|mut pipe| pipe.write_all(secret.record()).is_ok());
    drop(secret);
    let deadline = Instant::now() + LONGEST;
    while sent && !stop.load(Ordering::Acquire) && Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(status)) => return Checked::from_exit(status.code()),
            Ok(None) => thread::sleep(Duration::from_millis(10)),
            Err(_) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    if sent {
        Checked::Unavailable
    } else {
        // The check needs the whole record and its end, and got less.
        Checked::NotAsked
    }
}

/// Gives up everything the check does not need. It stays uid 0, which reads the password file.
fn shut_in() -> io::Result<()> {
    let none = CapabilitySets {
        effective: CapabilitySet::empty(),
        permitted: CapabilitySet::empty(),
        inheritable: CapabilitySet::empty(),
    };
    let nothing = Rlimit {
        current: Some(0),
        maximum: Some(0),
    };
    rustix::process::setrlimit(Resource::Core, nothing)?;
    rustix::process::set_dumpable_behavior(DumpableBehavior::NotDumpable)?;
    rustix::process::set_parent_process_death_signal(Some(rustix::process::Signal::KILL))?;
    // This may be refused where the service has no right to change groups. Root's own are harmless.
    let _ = rustix::thread::set_thread_groups(&[]);
    rustix::thread::set_no_new_privs(true)?;
    rustix::thread::set_capabilities(None, none)?;
    Ok(())
}

/// The `check-password` step: the record on standard input, the result in the exit code.
pub fn run() -> Checked {
    if let Err(error) = shut_in() {
        eprintln!("password check: {error}");
        return Checked::NotAsked;
    }
    let mut secret = Secret::default();
    // Not through `io::stdin`, whose buffer would keep a second copy.
    let Ok(input) = rustix::io::dup(rustix::stdio::stdin()) else {
        return Checked::NotAsked;
    };
    let mut input = File::from(input);
    let whole =
        input.read_exact(secret.record_mut()).is_ok() && matches!(input.read(&mut [0u8; 1]), Ok(0));
    let Some(password) = secret.password().filter(|_| whole) else {
        return Checked::NotAsked;
    };
    let text = std::fs::read_to_string(conf::PATH).ok();
    let Some(conf) = text.as_deref().and_then(conf::parse) else {
        return Checked::NotAsked;
    };
    if super::users::by_name(&conf.user).is_none_or(|user| user.uid != conf.uid) {
        return Checked::NotAsked;
    }
    pam::check(c"persi-screen", &conf.user, password)
}
