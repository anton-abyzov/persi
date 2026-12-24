//! When a session counts as locked. The request is repeated: a desktop that is just starting misses
//! it, and an unlock that is under way undoes it.
use std::time::{Duration, Instant};

const AGAIN: Duration = Duration::from_millis(500);

/// What logind says of the session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Seen {
    /// It is gone, so there is nothing to lock.
    Ended,
    Locked,
    /// Open, or not known.
    NotLocked,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    /// Ask for the lock, then look again.
    Ask,
    Look,
    Locked,
    Failed,
}

pub struct Locking {
    until: Instant,
    /// How long the lock has to hold.
    settle: Duration,
    asked: Option<Instant>,
    held: Option<Instant>,
}

impl Locking {
    pub fn new(until: Instant, settle: Duration) -> Self {
        Self {
            until,
            settle,
            asked: None,
            held: None,
        }
    }

    pub fn step(&mut self, seen: Seen, now: Instant, stopped: bool) -> Step {
        if seen == Seen::Ended {
            return Step::Locked;
        }
        // Asked at least once, also when an earlier session used up the time.
        let Some(asked) = self.asked else {
            self.asked = Some(now);
            return Step::Ask;
        };
        if seen == Seen::Locked {
            let held = *self.held.get_or_insert(now);
            if now.duration_since(held) >= self.settle {
                return Step::Locked;
            }
        } else {
            self.held = None;
        }
        if stopped || now > self.until {
            return Step::Failed;
        }
        if self.held.is_none() && now.duration_since(asked) > AGAIN {
            self.asked = Some(now);
            return Step::Ask;
        }
        Step::Look
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const fn ms(count: u64) -> Duration {
        Duration::from_millis(count)
    }

    /// Runs the steps for `(time, seen)` pairs.
    fn steps(patience: u64, settle: u64, seen: &[(u64, Seen)]) -> Vec<Step> {
        let start = Instant::now();
        let mut locking = Locking::new(start + ms(patience), ms(settle));
        let step = |&(at, seen): &(u64, Seen)| locking.step(seen, start + ms(at), false);
        seen.iter().map(step).collect()
    }

    use Seen::{Ended, Locked, NotLocked};

    #[test]
    fn a_lock_from_before_is_asked_for_again() {
        assert_eq!(
            steps(5000, 0, &[(0, Locked), (30, Locked)]),
            [Step::Ask, Step::Locked]
        );
        assert_eq!(steps(5000, 0, &[(0, Ended)]), [Step::Locked]);
    }

    #[test]
    fn a_lock_that_is_undone_starts_over() {
        let seen = [
            (0, Locked),
            (30, Locked),
            (1000, NotLocked),
            (1030, Locked),
            (3000, Locked),
            (3600, Locked),
        ];
        assert_eq!(
            steps(5000, 2500, &seen),
            [
                Step::Ask,
                Step::Look,
                Step::Ask,
                Step::Look,
                Step::Look,
                Step::Locked
            ]
        );
    }

    #[test]
    fn the_time_limit_and_a_stop_also_end_a_lock_that_has_not_held() {
        assert_eq!(
            steps(1000, 2500, &[(0, Locked), (900, Locked), (1001, Locked)]),
            [Step::Ask, Step::Look, Step::Failed]
        );
        // The time was used up by another session.
        assert_eq!(
            steps(0, 2500, &[(10, NotLocked), (40, Locked)]),
            [Step::Ask, Step::Failed]
        );
        let now = Instant::now();
        let mut locking = Locking::new(now + ms(5000), ms(2500));
        assert_eq!(locking.step(Locked, now, true), Step::Ask);
        assert_eq!(locking.step(Locked, now + ms(30), true), Step::Failed);
    }
}
