//! What earlier runs left to be locked, and how sure a lock can be.
use crate::armed::Armed;
use std::time::Instant;

#[derive(Debug)]
pub struct Owed {
    /// A run that is over left a session open. Until it is locked no other run may use it.
    open: bool,
    /// The same for a sign-in that such a run began and that may still show its desktop.
    login: bool,
    /// When a session was last being opened, unless a lock or an unlock was seen to hold since.
    opening: Option<Instant>,
}

impl Owed {
    /// Whatever an earlier process left is owed, and an unlock it asked for may still arrive.
    pub fn new(armed: &Armed, now: Instant) -> Self {
        Self {
            open: !armed.sessions.is_empty(),
            login: armed.login,
            opening: Some(now),
        }
    }

    /// Whether a session is open that this run did not open.
    pub fn open(&self) -> bool {
        self.open
    }

    pub fn login(&self) -> bool {
        self.login
    }

    /// Then a run may neither unlock nor leave anything unlocked.
    pub fn any(&self) -> bool {
        self.open || self.login
    }

    pub fn unlocking(&mut self, now: Instant) {
        self.opening = Some(now);
    }

    /// A sign-in that was typed from another device shows its desktop. The login screen opens a
    /// session that was locked only after that.
    pub fn signed_in(&mut self, run_open: bool, now: Instant) {
        self.opening = Some(now);
        self.open |= !run_open || self.login;
        self.login = false;
    }

    pub fn run_ended(&mut self, armed: &Armed) {
        self.open |= !armed.sessions.is_empty();
        self.login |= armed.login;
    }

    /// Nobody signed in after all.
    pub fn give_up_login(&mut self) {
        self.login = false;
    }

    /// Everything is locked. Returns whether that was still owed.
    pub fn paid(&mut self) -> bool {
        std::mem::take(&mut self.open)
    }

    /// Work that began at `since` saw its session locked or unlocked. `false`: a session was opened
    /// after that, so what the work saw says nothing.
    pub fn confirmed(&mut self, since: Instant) -> bool {
        let holds = self.opening.is_none_or(|at| at <= since);
        if holds {
            self.opening = None;
        }
        holds
    }

    /// Whether a lock has to hold for a while: a session may still be on its way to being open.
    pub fn unsure(&self) -> bool {
        self.opening.is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    const SECOND: Duration = Duration::from_secs(1);

    fn login() -> Armed {
        Armed {
            login: true,
            ..Armed::default()
        }
    }

    fn session() -> Armed {
        let mut armed = Armed::default();
        armed.session("3");
        armed
    }

    #[test]
    fn a_sign_in_belongs_to_the_run_that_typed_it() {
        let now = Instant::now();
        let mut owed = Owed::new(&Armed::default(), now);
        // The run that typed it is still open.
        owed.signed_in(true, now);
        assert!(!owed.any());
        // It ends before the desktop shows, and another run opens meanwhile.
        owed.run_ended(&login());
        assert!(owed.any() && !owed.open());
        owed.signed_in(true, now);
        assert!(owed.open() && !owed.login());
        assert!(owed.paid() && !owed.any() && !owed.paid());
        // Or no run is open.
        owed.signed_in(false, now);
        assert!(owed.open());
    }

    #[test]
    fn a_restart_owes_what_is_armed() {
        let now = Instant::now();
        assert!(Owed::new(&session(), now).open());
        let mut owed = Owed::new(&login(), now);
        assert!(owed.login() && !owed.open() && owed.unsure());
        owed.give_up_login();
        assert!(!owed.any());
    }

    #[test]
    fn a_lock_from_before_a_sign_in_or_unlock_confirms_nothing() {
        let began = Instant::now();
        let later = began + SECOND;
        for open in [
            |owed: &mut Owed, at| owed.signed_in(false, at),
            |owed: &mut Owed, at| owed.unlocking(at),
        ] {
            let mut owed = Owed::new(&Armed::default(), began);
            open(&mut owed, later);
            assert!(!owed.confirmed(began) && owed.unsure());
            assert!(owed.confirmed(later) && !owed.unsure());
            assert!(owed.confirmed(began));
        }
    }
}
