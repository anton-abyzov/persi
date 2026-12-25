//! Unlocking and locking a session. Both wait for logind to confirm, so each runs on its own thread
//! and the main loop goes on meanwhile.
use super::password;
use super::seat::Seat;
use crate::locking::{self, Machine, Seen};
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

struct Locker<'a> {
    seat: &'a Seat,
    until: Instant,
    stop: &'a AtomicBool,
}

impl Machine for Locker<'_> {
    fn see(&mut self, session: &str) -> Seen {
        match self.seat.logind.session(session) {
            Ok(None) => Seen::Ended,
            Ok(Some(facts)) if facts.closing => Seen::Ended,
            Ok(Some(facts)) if facts.locked == Some(true) => Seen::Locked,
            _ => Seen::NotLocked,
        }
    }

    fn ask(&mut self, session: &str) {
        let _ = self.seat.logind.lock(session);
    }

    fn now(&mut self) -> Instant {
        Instant::now()
    }

    fn over(&mut self) -> bool {
        self.stop.load(Ordering::Acquire) || Instant::now() > self.until
    }

    fn rest(&mut self) {
        thread::sleep(LOOK);
    }
}

/// Locks sessions within one time limit. See `locking::lock`.
pub fn lock(
    seat: &Seat,
    sessions: &[String],
    patience: Duration,
    settle: Duration,
    stop: &AtomicBool,
) -> bool {
    let until = Instant::now() + patience;
    let locked = locking::lock(&mut Locker { seat, until, stop }, sessions, settle);
    // The lock is known here before the caller says that nothing is armed any more.
    seat.fresh();
    locked
}
