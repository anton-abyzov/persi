//! Holds back the last session's picture after a switch.
//!
//! When another session takes the display, the hardware keeps showing the previous session's last
//! framebuffer until the new one draws. That was seen to last for seconds. The old session cannot
//! draw any more, so a different framebuffer on a display proves that the new session owns it.
//! Nothing here counts time: a picture is never released because it waited long enough.
use std::collections::{HashMap, HashSet};

/// How many recent framebuffers are remembered. A compositor turns over three or four per display.
const RECENT: usize = 16;

#[derive(Debug, Default)]
pub struct Hold {
    switches: u64,
    recent: Vec<u32>,
    held: HashSet<u32>,
    /// Per display: whether the new session was seen drawing on it. Absent: not looked at yet.
    drawn: HashMap<String, bool>,
}

impl Hold {
    /// Tells which session is on the display (`Snapshot::switches`). A new number starts a hold.
    pub fn session(&mut self, switches: u64) {
        if switches == self.switches {
            return;
        }
        self.switches = switches;
        // An unfinished hold stays: the display may still show the session before the last.
        if self.drawn.is_empty() || self.drawn.values().any(|drawn| !drawn) {
            self.held.extend(self.recent.drain(..));
        } else {
            self.held = self.recent.drain(..).collect();
        }
        self.drawn.clear();
    }

    /// Looks at what a display's primary plane shows. Returns whether it may be captured.
    ///
    /// The first framebuffer seen after a switch is always held, also when it was not seen before:
    /// the old session may have drawn it just before the switch.
    pub fn look(&mut self, display: &str, framebuffer: Option<u32>) -> bool {
        let Some(framebuffer) = framebuffer else {
            return false;
        };
        let drawn = match self.drawn.get(display) {
            Some(true) => true,
            Some(false) => !self.held.contains(&framebuffer),
            None => {
                self.held.insert(framebuffer);
                false
            }
        };
        self.drawn.insert(display.to_owned(), drawn);
        if !self.recent.contains(&framebuffer) {
            if self.recent.len() == RECENT {
                self.recent.remove(0);
            }
            self.recent.push(framebuffer);
        }
        drawn
    }

    /// Whether some display still waits for the new session's first picture.
    pub fn waiting(&self) -> bool {
        self.drawn.is_empty() || self.drawn.values().any(|drawn| !drawn)
    }

    /// Forgets displays that are gone, so that they do not keep the hold waiting.
    pub fn only(&mut self, displays: &[String]) {
        self.drawn.retain(|display, _| displays.contains(display));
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
        assert!(
            !hold.look("A", Some(10)),
            "ids seen before the switch are held too"
        );
        assert!(hold.look("A", Some(13)));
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
            !hold.look("B", Some(1)),
            "nor by showing the other's old frame"
        );
        assert!(hold.waiting());
        hold.only(&["A".into()]);
        assert!(!hold.waiting());
    }

    #[test]
    fn switching_twice_keeps_both_old_sessions_back() {
        let mut hold = settled();
        hold.session(2);
        assert!(!hold.look("A", Some(11)));
        hold.session(3);
        assert!(!hold.look("A", Some(11)));
        assert!(!hold.look("A", Some(10)));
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
