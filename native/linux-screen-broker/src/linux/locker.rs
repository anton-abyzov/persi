//! Unlocking and locking a session. Both wait for logind to confirm, so each runs on its own thread
//! and the main loop goes on meanwhile.
use super::password;
use super::seat::Seat;
use crate::locking::{Locking, Seen, Step};
use crate::session::Snapshot;
use crate::unlock::{Checked, Reason, Secret};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const UNLOCKING: Duration = Duration::from_secs(5);
/// How long a lock must hold after an unlock that may still be on its way through the desktop.
pub const SETTLE: Duration = Duration::from_millis(2500);
const LOOK: Duration = Duration::from_millis(30);

pub enum Done {
    Checked(Checked),
    Unlocked(Result<(), Reason>),
    Locked(bool),
}

/// One piece of work under way.
pub struct Work {
    pub since: Instant,
    stop: Arc<AtomicBool>,
    thread: JoinHandle<Done>,
}

impl Work {
    fn start(
        seat: &Arc<Seat>,
        wake: impl Fn() + Send + 'static,
        work: impl FnOnce(&Seat, &AtomicBool) -> Done + Send + 'static,
    ) -> Self {
        let since = Instant::now();
        let stop = Arc::new(AtomicBool::new(false));
        let (seat, stopped) = (Arc::clone(seat), Arc::clone(&stop));
        let thread = thread::spawn(move || {
            let done = work(&seat, &stopped);
            wake();
            done
        });
        Self {
            since,
            stop,
            thread,
        }
    }

    pub fn check(seat: &Arc<Seat>, wake: impl Fn() + Send + 'static, secret: Secret) -> Self {
        Self::start(seat, wake, move |_, stop| {
            Done::Checked(password::check(secret, stop))
        })
    }

    pub fn unlock(seat: &Arc<Seat>, wake: impl Fn() + Send + 'static, session: String) -> Self {
        Self::start(seat, wake, move |seat, stop| {
            Done::Unlocked(unlock(seat, &session, stop))
        })
    }

    pub fn lock(
        seat: &Arc<Seat>,
        wake: impl Fn() + Send + 'static,
        sessions: Vec<String>,
        patience: Duration,
        settle: Duration,
    ) -> Self {
        Self::start(seat, wake, move |seat, stop| {
            Done::Locked(lock(seat, &sessions, patience, settle, stop))
        })
    }

    /// Takes the result once there is one.
    pub fn finished(&self) -> bool {
        self.thread.is_finished()
    }

    pub fn result(self) -> Option<Done> {
        self.thread.join().ok()
    }

    /// Stops the work and gives what it came to.
    pub fn cancel(self) -> Option<Done> {
        self.stop.store(true, Ordering::Release);
        self.result()
    }
}

/// Whether the display still shows this session of the enrolled user, locked.
pub fn is_locked_on_display(seat: &Snapshot, session: &str) -> bool {
    seat.reading.user_locked() && seat.reading.session.as_deref() == Some(session)
}

fn unlock(seat: &Seat, session: &str, stop: &AtomicBool) -> Result<(), Reason> {
    if stop.load(Ordering::Acquire) || !is_locked_on_display(&seat.fresh(), session) {
        return Err(Reason::NotLockScreen);
    }
    if seat.logind.unlock(session).is_err() {
        return Err(Reason::StillLocked);
    }
    let deadline = Instant::now() + UNLOCKING;
    while Instant::now() < deadline && !stop.load(Ordering::Acquire) {
        let now = seat.fresh();
        if now.reading.user_unlocked() && now.reading.session.as_deref() == Some(session) {
            return Ok(());
        }
        thread::sleep(LOOK);
    }
    Err(Reason::StillLocked)
}

/// Locks sessions, one after the other, within one time limit. See `lock_one`.
pub fn lock(
    seat: &Seat,
    sessions: &[String],
    patience: Duration,
    settle: Duration,
    stop: &AtomicBool,
) -> bool {
    let until = Instant::now() + patience;
    // All are tried, also after one failed.
    let results: Vec<bool> = sessions
        .iter()
        .map(|session| lock_one(seat, session, until, settle, stop))
        .collect();
    results.into_iter().all(|locked| locked)
}

/// Locks a session and waits until it stayed locked for `settle`. `true` also when it has ended.
fn lock_one(
    seat: &Seat,
    session: &str,
    until: Instant,
    settle: Duration,
    stop: &AtomicBool,
) -> bool {
    let mut locking = Locking::new(until, settle);
    loop {
        let seen = match seat.logind.session(session) {
            Ok(None) => Seen::Ended,
            Ok(Some(facts)) if facts.closing => Seen::Ended,
            Ok(Some(facts)) if facts.locked == Some(true) => Seen::Locked,
            _ => Seen::NotLocked,
        };
        match locking.step(seen, Instant::now(), stop.load(Ordering::Acquire)) {
            Step::Ask => drop(seat.logind.lock(session)),
            Step::Look => {}
            Step::Locked => {
                seat.fresh();
                return true;
            }
            Step::Failed => return false,
        }
        thread::sleep(LOOK);
    }
}
