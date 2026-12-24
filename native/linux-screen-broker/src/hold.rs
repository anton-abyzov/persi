//! Holds back the last session's picture after a switch.
//!
//! When another session takes the display, the hardware keeps showing the previous session's last
//! framebuffer until the new one draws. That was seen to last for seconds. The old session cannot
//! draw any more, so a different framebuffer on a display proves that the new session owns it.
//!
//! Only the framebuffer that is on the display at the first look counts as old. The kernel gives
//! freed numbers out again, so a longer list of old numbers would soon hold the new session's too.
//! A framebuffer that is being shown is not freed, so its number cannot be given out.
//!
//! Nothing here counts time: a picture is never released because it waited long enough.
//!
//! A `Mark` in `/run` lets the next run of the service go on where this one was. Without it, a still
//! lock screen would show nothing after each update until its clock moves.
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// One uninterrupted time of a session on the display.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Turn {
    /// `Snapshot::switches`.
    pub switches: u64,
    pub session: Option<String>,
    pub vt: Option<String>,
    /// Which file logind's record of the seat is. It writes a new one at every switch, so this also
    /// tells a switch away and back that happened between two readings.
    pub seat: Option<String>,
}

/// On which displays a session was seen to draw, and during which turn.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Mark {
    session: String,
    vt: String,
    seat: String,
    card: String,
    displays: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Seen {
    /// The framebuffer that was on the display at the first look.
    Old(u32),
    /// The new session drew.
    New,
}

#[derive(Debug, Default)]
pub struct Hold {
    turn: Turn,
    displays: HashMap<String, Seen>,
}

impl Hold {
    /// Tells whose turn it is. Another one starts a hold; returns whether it did.
    pub fn turn(&mut self, turn: Turn) -> bool {
        let other = turn != self.turn;
        if other {
            self.turn = turn;
            self.displays.clear();
        }
        other
    }

    /// Whether logind's record of the seat is still the one of this turn.
    pub fn recorded(&self, seat: Option<&str>) -> bool {
        self.turn.seat.as_deref() == seat
    }

    /// What the next run may rely on. `None` when no display was drawn on, or when a switch could
    /// not be told later.
    pub fn mark(&self, card: &str) -> Option<Mark> {
        let new = self.displays.iter().filter(|(_, seen)| **seen == Seen::New);
        let mut displays: Vec<String> = new.map(|(display, _)| display.clone()).collect();
        displays.sort();
        Some(Mark {
            session: self.turn.session.clone()?,
            vt: self.turn.vt.clone()?,
            seat: self.turn.seat.clone()?,
            card: card.to_owned(),
            displays,
        })
        .filter(|mark| !mark.displays.is_empty())
    }

    /// Goes on from an earlier run's mark, if the turn it was made in never ended.
    pub fn resume(&mut self, mark: &Mark, card: &str) {
        let same = |known: &Option<String>, marked: &str| known.as_deref() == Some(marked);
        if same(&self.turn.session, &mark.session)
            && same(&self.turn.vt, &mark.vt)
            && same(&self.turn.seat, &mark.seat)
            && card == mark.card
        {
            for display in &mark.displays {
                self.displays.insert(display.clone(), Seen::New);
            }
        }
    }

    /// Looks at what a display's primary plane shows. Returns whether it may be captured.
    ///
    /// The caller must have read the framebuffer during the turn of the last `turn` call.
    pub fn look(&mut self, display: &str, framebuffer: Option<u32>) -> bool {
        let Some(framebuffer) = framebuffer else {
            return false;
        };
        let seen = match self.displays.get(display) {
            Some(Seen::Old(old)) if *old == framebuffer => Seen::Old(framebuffer),
            Some(_) => Seen::New,
            None => Seen::Old(framebuffer),
        };
        self.displays.insert(display.to_owned(), seen);
        seen == Seen::New
    }

    /// Whether some display still waits for the new session's first picture.
    pub fn waiting(&self) -> bool {
        self.displays.is_empty() || self.displays.values().any(|seen| *seen != Seen::New)
    }

    /// Forgets displays that are gone, so that they do not keep the hold waiting.
    pub fn only(&mut self, displays: &[String]) {
        self.displays
            .retain(|display, _| displays.contains(display));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn turn(switches: u64) -> Turn {
        Turn {
            switches,
            session: Some("3".into()),
            vt: Some("tty2".into()),
            seat: Some("a".into()),
        }
    }

    impl Hold {
        fn session(&mut self, switches: u64) {
            self.turn(turn(switches));
        }
    }

    #[test]
    fn a_switch_away_and_back_between_two_readings_starts_over() {
        let mut hold = settled();
        let back = Turn {
            seat: Some("b".into()),
            ..turn(1)
        };
        assert!(hold.turn(back.clone()));
        assert!(hold.mark("card0").is_none());
        assert!(!hold.look("A", Some(99)));
        assert!(!hold.turn(back));
    }

    #[test]
    fn the_next_run_goes_on_only_where_and_while_the_session_had_drawn() {
        let mut before = settled();
        before.look("B", Some(7));
        let mark = before.mark("card0").unwrap();
        let resumed = |turn: Turn, card: &str| {
            let mut hold = Hold::default();
            hold.turn(turn);
            hold.resume(&mark, card);
            (hold.look("A", Some(11)), hold.look("B", Some(7)))
        };
        // The numbers of a new process start over.
        assert_eq!(resumed(turn(2), "card0"), (true, false));
        assert_eq!(resumed(turn(2), "card1"), (false, false));
        let other = |change: fn(&mut Turn)| {
            let mut other = turn(2);
            change(&mut other);
            resumed(other, "card0")
        };
        assert_eq!(other(|t| t.session = Some("4".into())), (false, false));
        assert_eq!(other(|t| t.vt = Some("tty3".into())), (false, false));
        assert_eq!(other(|t| t.seat = Some("b".into())), (false, false));
        assert_eq!(other(|t| t.seat = None), (false, false));
    }

    #[test]
    fn a_mark_names_no_display_that_is_gone_or_was_not_drawn_on() {
        let mut hold = settled();
        hold.look("B", Some(7));
        hold.look("B", Some(8));
        hold.look("C", Some(9));
        assert_eq!(hold.mark("card0").unwrap().displays, ["A", "B"]);
        hold.only(&["B".into(), "C".into()]);
        assert_eq!(hold.mark("card0").unwrap().displays, ["B"]);
        hold.only(&["C".into()]);
        assert!(hold.mark("card0").is_none());
        let mut unknown = Hold::default();
        unknown.turn(Turn {
            seat: None,
            ..turn(1)
        });
        unknown.look("A", Some(1));
        assert!(unknown.look("A", Some(2)));
        assert!(unknown.mark("card0").is_none());
    }

    fn settled() -> Hold {
        let mut hold = Hold::default();
        hold.session(1);
        assert!(!hold.look("A", Some(10)));
        assert!(hold.look("A", Some(11)));
        hold
    }

    #[test]
    fn the_first_framebuffer_after_a_switch_is_never_shown() {
        let mut hold = settled();
        assert!(
            hold.look("A", Some(10)),
            "an old id is fine once the session has drawn"
        );
        hold.session(2);
        for _ in 0..1000 {
            assert!(!hold.look("A", Some(11)));
        }
        assert!(hold.waiting());
        assert!(hold.look("A", Some(20)));
        assert!(!hold.waiting());
    }

    #[test]
    fn a_frame_drawn_just_before_the_switch_and_never_seen_is_held() {
        let mut hold = settled();
        hold.session(2);
        assert!(!hold.look("A", Some(12)));
        assert!(!hold.look("A", Some(12)));
        assert!(hold.look("A", Some(13)));
    }

    #[test]
    fn a_new_session_that_gets_old_numbers_again_is_shown() {
        let mut hold = settled();
        for id in 440..460 {
            hold.look("A", Some(id));
        }
        hold.session(2);
        assert!(!hold.look("A", Some(459)));
        assert!(hold.look("A", Some(446)));
        assert!(hold.look("A", Some(459)));
    }

    #[test]
    fn a_blanked_display_shows_nothing_and_releases_nothing() {
        let mut hold = settled();
        hold.session(2);
        assert!(!hold.look("A", None));
        assert!(
            !hold.look("A", Some(30)),
            "the first lit frame is held as well"
        );
        assert!(!hold.look("A", None));
        assert!(!hold.look("A", Some(30)));
        assert!(hold.look("A", Some(31)));
        assert!(!hold.look("A", None));
    }

    #[test]
    fn one_display_never_releases_another() {
        let mut hold = Hold::default();
        hold.session(1);
        hold.look("A", Some(1));
        hold.look("B", Some(2));
        assert!(hold.look("A", Some(3)));
        assert!(!hold.look("B", Some(2)));
        assert!(
            !hold.look("B", Some(2)),
            "each display has to change by itself"
        );
        assert!(hold.waiting());
        hold.only(&["A".into()]);
        assert!(!hold.waiting());
    }

    #[test]
    fn switching_twice_starts_over() {
        let mut hold = settled();
        hold.session(2);
        assert!(!hold.look("A", Some(11)));
        hold.session(3);
        assert!(!hold.look("A", Some(11)));
        assert!(hold.look("A", Some(40)));
    }

    #[test]
    fn returning_to_a_session_shows_it_after_it_draws() {
        let mut hold = settled();
        hold.session(2);
        hold.look("A", Some(11));
        assert!(hold.look("A", Some(50)));
        hold.session(3);
        assert!(!hold.look("A", Some(50)));
        assert!(
            hold.look("A", Some(10)),
            "its own old buffers are new again here"
        );
    }

    #[test]
    fn nothing_is_shown_before_the_first_look() {
        let mut hold = Hold::default();
        assert!(hold.waiting());
        assert!(!hold.look("A", Some(1)));
    }
}
