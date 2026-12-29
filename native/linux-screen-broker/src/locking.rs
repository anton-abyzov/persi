//! When sessions count as locked. The request is repeated: a desktop that is just starting misses
//! it, and an unlock that is under way undoes it.
use std::time::{Duration, Instant};

const AGAIN: Duration = Duration::from_millis(500);

/// What logind says of a session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Seen {
    /// It is gone, so there is nothing to lock.
    Ended,
    Locked,
    /// Open, or not known.
    NotLocked,
}

/// What locking needs from the machine.
pub trait Machine {
    fn see(&mut self, session: &str) -> Seen;
    fn ask(&mut self, session: &str);
    fn now(&mut self) -> Instant;
    /// Whether to give up: the time is over, or nobody wants the result any more.
    fn over(&mut self) -> bool;
    /// Waits until it is worth looking again.
    fn rest(&mut self);
}

struct Locking<'a> {
    session: &'a str,
    asked: Option<Instant>,
    held: Option<Instant>,
}

impl Locking<'_> {
    /// Looks once. `true`: it was asked for, and has held for `settle` since.
    fn step(&mut self, machine: &mut impl Machine, settle: Duration) -> bool {
        let seen = machine.see(self.session);
        let now = machine.now();
        if seen == Seen::Ended {
            return true;
        }
        // A lock from before says nothing: something may be opening the session right now.
        if seen == Seen::Locked && self.asked.is_some() {
            return now.duration_since(*self.held.get_or_insert(now)) >= settle;
        }
        self.held = None;
        if self.asked.is_none_or(|at| now.duration_since(at) > AGAIN) {
            machine.ask(self.session);
            self.asked = Some(now);
        }
        false
    }
}

/// Locks all sessions at the same time and waits until each stayed locked for `settle` or has ended.
/// `false` when that was not seen for every one of them.
pub fn lock(machine: &mut impl Machine, sessions: &[String], settle: Duration) -> bool {
    let mut left: Vec<_> = sessions
        .iter()
        .map(|session| Locking {
            session,
            asked: None,
            held: None,
        })
        .collect();
    loop {
        let mut over = false;
        left.retain_mut(|locking| {
            over |= machine.over();
            over || !locking.step(machine, settle)
        });
        if left.is_empty() {
            return true;
        }
        if over {
            return false;
        }
        machine.rest();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const fn ms(count: u64) -> Duration {
        Duration::from_millis(count)
    }

    /// A machine whose clock only moves when it is used.
    struct Fake<F> {
        start: Instant,
        now: Instant,
        until: Duration,
        /// How long each call takes.
        call: Duration,
        asked: Vec<(String, u64)>,
        see: F,
    }

    impl<F: Fn(&str, u64) -> Seen> Fake<F> {
        fn new(until: u64, see: F) -> Self {
            let start = Instant::now();
            Self {
                start,
                now: start,
                until: ms(until),
                call: Duration::ZERO,
                asked: Vec::new(),
                see,
            }
        }

        fn at(&self) -> u64 {
            (self.now - self.start).as_millis() as u64
        }
    }

    impl<F: Fn(&str, u64) -> Seen> Machine for Fake<F> {
        fn see(&mut self, session: &str) -> Seen {
            self.now += self.call;
            (self.see)(session, self.at())
        }
        fn ask(&mut self, session: &str) {
            self.now += self.call;
            self.asked.push((session.to_owned(), self.at()));
        }
        fn now(&mut self) -> Instant {
            self.now
        }
        fn over(&mut self) -> bool {
            self.now - self.start > self.until
        }
        fn rest(&mut self) {
            self.now += ms(100);
        }
    }

    fn names(names: &[&str]) -> Vec<String> {
        names.iter().map(|name| (*name).to_owned()).collect()
    }

    use Seen::{Ended, Locked, NotLocked};

    #[test]
    fn a_lock_from_before_is_asked_for_again() {
        let mut fake = Fake::new(5000, |_, _| Locked);
        assert!(lock(&mut fake, &names(&["3"]), Duration::ZERO));
        assert_eq!((fake.asked.len(), fake.at()), (1, 100));
        let mut gone = Fake::new(5000, |_, _| Ended);
        assert!(lock(&mut gone, &names(&["3"]), ms(2500)) && gone.asked.is_empty());
        assert!(lock(&mut gone, &[], ms(2500)));
    }

    #[test]
    fn a_lock_that_is_undone_starts_over() {
        let see = |_: &str, at| if at == 1000 { NotLocked } else { Locked };
        let mut fake = Fake::new(5000, see);
        assert!(lock(&mut fake, &names(&["3"]), ms(2500)));
        assert_eq!(fake.asked, [("3".to_owned(), 0), ("3".to_owned(), 1000)]);
        assert_eq!(fake.at(), 3600);
    }

    #[test]
    fn a_session_that_stays_open_is_asked_again_until_the_time_is_over() {
        let mut fake = Fake::new(2000, |_, _| NotLocked);
        assert!(!lock(&mut fake, &names(&["3"]), Duration::ZERO));
        assert_eq!((fake.asked.len(), fake.at()), (4, 2100));
        // Locked, but not for long enough.
        let mut fake = Fake::new(1000, |_, _| Locked);
        assert!(!lock(&mut fake, &names(&["3"]), ms(2500)) && fake.at() == 1100);
    }

    #[test]
    fn all_are_asked_at_once_and_one_that_fails_fails_all() {
        let see = |session: &str, _| if session == "3" { NotLocked } else { Locked };
        let mut fake = Fake::new(3000, see);
        assert!(!lock(&mut fake, &names(&["3", "c4", "5"]), ms(2500)));
        assert!(fake.asked[..3].iter().all(|(_, at)| *at == 0));
        let mut both = Fake::new(3000, |_, _| Locked);
        assert!(lock(&mut both, &names(&["3", "c4"]), ms(2500)) && both.at() == 2600);
    }

    #[test]
    fn a_bus_that_hangs_cannot_stretch_the_time_by_the_number_of_sessions() {
        let mut fake = Fake::new(5000, |_, _| NotLocked);
        fake.call = ms(3000);
        let many: Vec<String> = (1..=32).map(|id| id.to_string()).collect();
        assert!(!lock(&mut fake, &many, ms(2500)));
        assert_eq!(fake.at(), 6000);
    }
}
