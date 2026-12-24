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
use std::collections::HashMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Seen {
    /// The framebuffer that was on the display at the first look.
    Old(u32),
    /// The new session drew.
    New,
}

#[derive(Debug, Default)]
pub struct Hold {
    switches: u64,
    displays: HashMap<String, Seen>,
}

impl Hold {
    /// Tells which session is on the display (`Snapshot::switches`). A new number starts a hold.
    pub fn session(&mut self, switches: u64) {
        if switches != self.switches {
            self.switches = switches;
            self.displays.clear();
        }
    }

    /// Looks at what a display's primary plane shows. Returns whether it may be captured.
    ///
    /// The caller must have read the framebuffer while the session of the last `session` call was
    /// already on the display.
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
