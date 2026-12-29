//! One shared, numbered view of the seat. Every thread that must know who is on the display asks
//! here, so a number always means the same thing to all of them.
use super::logind::Logind;
use crate::hold::Turn;
use crate::session::{self, Snapshot};
use std::os::unix::fs::MetadataExt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use zbus::blocking::MessageIterator;

/// Which file logind's record of the seat is now. logind never changes that file; it puts a new one
/// in its place, at every switch and when a session on the seat starts or ends.
pub fn record() -> Option<String> {
    let file = std::fs::metadata("/run/systemd/seats/seat0").ok()?;
    let (at, part) = (file.ctime(), file.ctime_nsec());
    Some(format!("{}:{}:{at}.{part:09}", file.dev(), file.ino()))
}

pub struct Seat {
    pub logind: Logind,
    enrolled: u32,
    now: Mutex<Snapshot>,
    changed: AtomicBool,
    /// Told after every change.
    wake: Box<dyn Fn() + Send + Sync>,
}

impl Seat {
    pub fn new(logind: Logind, enrolled: u32, wake: Box<dyn Fn() + Send + Sync>) -> Arc<Self> {
        Arc::new(Self {
            logind,
            enrolled,
            now: Mutex::default(),
            changed: AtomicBool::new(true),
            wake,
        })
    }

    /// Reads the seat now. The lock is held while reading, so readings are numbered in order.
    pub fn fresh(&self) -> Snapshot {
        let mut now = self.now.lock().unwrap_or_else(PoisonError::into_inner);
        let facts = self.logind.on_display();
        let terminal = std::fs::read_to_string("/sys/class/tty/tty0/active").ok();
        let terminal = terminal.as_deref().map(str::trim);
        let changed = now.update(session::read(facts.as_ref(), terminal, self.enrolled));
        let snapshot = now.clone();
        if changed {
            // Before anyone else can read the new state, or it could be used without being acted on.
            self.changed.store(true, Ordering::Release);
        }
        drop(now);
        if changed {
            (self.wake)();
        }
        snapshot
    }

    /// Whose turn on the display it is now. It holds for something read between two calls that
    /// return the same.
    pub fn turn(&self) -> Turn {
        // The record first: a switch that comes between makes the next call return something else.
        let seat = record();
        let now = self.fresh();
        Turn {
            switches: now.switches,
            session: now.reading.session,
            vt: now.reading.vt,
            seat,
        }
    }

    /// The last reading, without asking logind again.
    pub fn last(&self) -> Snapshot {
        self.now
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Whether there was a change since this was last asked.
    pub fn take_change(&self) -> bool {
        self.changed.swap(false, Ordering::AcqRel)
    }

    /// Reads the seat whenever logind says that something changed. The caller also reads it every
    /// second, so a lost signal costs a second at most.
    ///
    /// Signals have a connection of their own. When too many wait, a connection stops reading, and
    /// on a shared one the answers to our own calls would be stuck behind them.
    pub fn follow(self: &Arc<Self>) -> zbus::Result<()> {
        let rule = zbus::MatchRule::builder()
            .msg_type(zbus::message::Type::Signal)
            .sender("org.freedesktop.login1")?
            .path_namespace("/org/freedesktop/login1")?
            .build();
        let signals = MessageIterator::for_match_rule(rule, Logind::connect()?.bus(), Some(64))?;
        let seat = Arc::clone(self);
        thread::spawn(move || {
            for signal in signals {
                if signal.is_err() {
                    break;
                }
                seat.fresh();
            }
        });
        Ok(())
    }
}
