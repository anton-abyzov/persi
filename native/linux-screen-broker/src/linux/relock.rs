//! `relock-if-armed`: what systemd runs after the service ended in any way. The package's scripts and
//! `disable` run it too, so it may run twice and outside the unit.
use super::locker::{SETTLE, lock};
use super::logind::Logind;
use super::seat::Seat;
use super::store::ArmedFile;
use std::sync::atomic::AtomicBool;
use std::thread;
use std::time::{Duration, Instant};

/// How long a sign-in that is under way may take to show its desktop. Together with the time for the
/// lock it stays below the unit's `TimeoutStopSec`.
const SIGN_IN: Duration = Duration::from_secs(15);
const PATIENCE: Duration = Duration::from_secs(20);

pub fn run() -> Result<(), String> {
    let mut file = ArmedFile::open();
    if file.get().is_empty() {
        return Ok(());
    }
    let logind = Logind::connect().map_err(|error| error.to_string())?;
    // No user is needed: whoever signed in from another device is locked.
    let seat = Seat::new(logind, 0, Box::new(|| {}));
    let started = Instant::now();
    while file.get().login && started.elapsed() < SIGN_IN {
        let now = seat.fresh().reading;
        if let Some(id) = now.session.filter(|_| now.desktop) {
            // Kept in memory also when it cannot be written: it is locked below all the same.
            if let Err(error) = file.arm_session(&id) {
                eprintln!("cannot arm: {error}");
            }
        } else {
            thread::sleep(Duration::from_millis(200));
        }
    }
    let sessions = file.get().sessions.clone();
    // An unlock may have been asked for just before the end, so the lock has to hold for a while.
    if !lock(&seat, &sessions, PATIENCE, SETTLE, &AtomicBool::new(false)) {
        return Err("the session could not be locked".into());
    }
    // Where nobody signed in the mark stays: a service that starts again looks out for longer.
    file.done(&sessions, false);
    Ok(())
}
