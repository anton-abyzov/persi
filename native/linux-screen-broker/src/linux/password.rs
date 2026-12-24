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

/// The broker's side: starts the check, hands it the password and waits. A check that was stopped
/// before it answered counts as wrong, or stopping it early would buy free guesses.
pub fn check(secret: Secret, stop: &AtomicBool) -> Checked {
    let child = Command::new("/proc/self/exe")
        .arg("check-password")
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .spawn();
    let Ok(mut child) = child else {
        return Checked::Unavailable;
    };
    let sent = child
        .stdin
        .take()
        .is_some_and(|mut pipe| pipe.write_all(secret.record()).is_ok());
    drop(secret);
    let deadline = Instant::now() + LONGEST;
    let result = loop {
        match child.try_wait() {
            Ok(Some(status)) if sent => return Checked::from_exit(status.code()),
            Ok(Some(_)) | Err(_) => return Checked::Unavailable,
            Ok(None) if stop.load(Ordering::Acquire) => break Checked::Wrong,
            Ok(None) if Instant::now() > deadline => break Checked::Unavailable,
            Ok(None) => thread::sleep(Duration::from_millis(10)),
        }
    };
    let _ = child.kill();
    let _ = child.wait();
    result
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
        return Checked::Unavailable;
    }
    let mut secret = Secret::default();
    // Not through `io::stdin`, whose buffer would keep a second copy.
    let Ok(input) = rustix::io::dup(rustix::stdio::stdin()) else {
        return Checked::Unavailable;
    };
    let mut input = File::from(input);
    let whole =
        input.read_exact(secret.record_mut()).is_ok() && matches!(input.read(&mut [0u8; 1]), Ok(0));
    let Some(password) = secret.password().filter(|_| whole) else {
        return Checked::Unavailable;
    };
    let text = std::fs::read_to_string(conf::PATH).ok();
    let Some(conf) = text.as_deref().and_then(conf::parse) else {
        return Checked::Unavailable;
    };
    if super::users::by_name(&conf.user).is_none_or(|user| user.uid != conf.uid) {
        return Checked::Unavailable;
    }
    pam::check(c"persi-screen", &conf.user, password)
}
