//! Asking a person at the machine: which polkit action, what it says, and what an answer means.
use crate::session::Snapshot;
use serde::Deserialize;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Permission {
    View,
    Control,
    Unlock,
    Login,
}

impl Permission {
    pub fn action(self) -> &'static str {
        match self {
            Self::View => "dev.persi.screen.view",
            Self::Control => "dev.persi.screen.control",
            Self::Unlock => "dev.persi.screen.unlock",
            Self::Login => "dev.persi.screen.login",
        }
    }

    /// `once` is what the person chose for `View`. The other actions have no such choice.
    fn sentence(self, once: Option<bool>) -> &'static str {
        match self {
            Self::View if once == Some(true) => "see this screen this once",
            Self::View => "see this screen from now on, without asking again",
            Self::Control => "see this screen and use its pointer and keyboard",
            Self::Unlock => "unlock this computer with your password",
            Self::Login => "see and use this computer's login screen",
        }
    }
}

/// Text from another device, safe to show in a system dialog: no line breaks, no characters that
/// reorder or hide text, and no `$`, which polkit would expand.
pub fn plain(text: &str, longest: usize) -> String {
    let hidden = |c: char| {
        c.is_control()
            || matches!(
                c,
                '$' | '"' | '“' | '”' | '\u{ad}' | '\u{61c}' | '\u{180e}' | '\u{feff}'
            )
            || matches!(c, '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}')
            || matches!(c, '\u{e0000}'..='\u{e0fff}' | '\u{fff0}'..='\u{fffb}' | '\u{fe00}'..='\u{fe0f}')
    };
    let shown: String = text.chars().filter(|c| !hidden(*c)).take(longest).collect();
    shown.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// What the system's dialog says. It names the choice itself: the window that offered it belongs to
/// the desktop user, whose other programs could have shown something else.
pub fn message(permission: Permission, once: Option<bool>, device: &str, short_id: &str) -> String {
    let device = Some(plain(device, 60)).filter(|name| !name.is_empty());
    let device = device.as_deref().unwrap_or("Unnamed device");
    let short_id = Some(plain(short_id, 24)).filter(|id| !id.is_empty());
    let short_id = short_id.as_deref().unwrap_or("no id");
    format!(
        "Persi: allow “{device}” ({short_id}) to {}?",
        permission.sentence(once)
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Approved,
    Denied,
    /// The system approves without asking anyone, so an approval proves nothing.
    Silent,
    Unavailable,
}

impl Outcome {
    pub fn name(self) -> &'static str {
        match self {
            Self::Approved => "approved",
            Self::Denied => "denied",
            Self::Silent => "silent",
            Self::Unavailable => "unavailable",
        }
    }
}

/// The first question is asked without letting polkit show anything. `None`: a person is needed, ask
/// again with the dialog.
pub fn first(authorized: bool, challenge: bool) -> Option<Outcome> {
    match (authorized, challenge) {
        (true, _) => Some(Outcome::Silent),
        (false, true) => None,
        (false, false) => Some(Outcome::Denied),
    }
}

pub fn second(authorized: bool) -> Outcome {
    if authorized {
        Outcome::Approved
    } else {
        Outcome::Denied
    }
}

/// Whether a question asked at `asked` (`Snapshot::generation`) still counts. It is only asked on the
/// user's unlocked desktop, so every change since then was a lock or a switch, also one that is over.
pub fn stands(asked: u64, now: &Snapshot) -> bool {
    now.generation == asked && now.reading.user_unlocked()
}

/// What an answer is worth. One that comes after its question was taken back approves nothing.
pub fn settle(outcome: Outcome, stands: bool) -> Outcome {
    match outcome {
        Outcome::Approved if !stands => Outcome::Denied,
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::{read, tests::facts};

    #[test]
    fn a_question_does_not_outlive_a_lock_or_a_switch() {
        let desktop = |locked| read(Some(&facts(1000, "user", locked)), Some("tty2"), 1000);
        let mut seat = Snapshot::default();
        assert!(!stands(seat.generation, &seat), "nobody is there");
        seat.update(desktop(false));
        let asked = seat.generation;
        assert!(!seat.update(desktop(false)));
        assert!(stands(asked, &seat));
        let elsewhere = [
            desktop(true),
            read(Some(&facts(1001, "user", false)), Some("tty2"), 1000),
            read(None, Some("tty3"), 1000),
        ];
        for other in elsewhere {
            let mut seat = seat.clone();
            seat.update(other);
            assert!(!stands(asked, &seat));
            assert!(!stands(seat.generation, &seat), "nor can one be asked");
            seat.update(desktop(false));
            assert!(!stands(asked, &seat), "coming back does not revive it");
            assert!(stands(seat.generation, &seat));
        }
    }

    #[test]
    fn a_late_approval_is_a_denial() {
        assert_eq!(settle(Outcome::Approved, true), Outcome::Approved);
        for outcome in [Outcome::Approved, Outcome::Denied] {
            assert_eq!(settle(outcome, false), Outcome::Denied);
        }
        assert_eq!(settle(Outcome::Unavailable, false), Outcome::Unavailable);
        assert_eq!(settle(Outcome::Silent, false), Outcome::Silent);
    }

    #[test]
    fn a_silent_approval_is_never_an_approval() {
        assert_eq!(first(true, false), Some(Outcome::Silent));
        assert_eq!(first(true, true), Some(Outcome::Silent));
        assert_eq!(first(false, false), Some(Outcome::Denied));
        assert_eq!(first(false, true), None);
        assert_eq!(
            (second(true), second(false)),
            (Outcome::Approved, Outcome::Denied)
        );
    }

    #[test]
    fn a_device_cannot_write_its_own_dialog() {
        let text = message(
            Permission::View,
            Some(true),
            "Mac”\nPress OK. $(user) \u{202e}live\u{200b} \"x",
            "AB\u{2028}12",
        );
        assert_eq!(
            text,
            "Persi: allow “MacPress OK. (user) live x” (AB12) to see this screen this once?"
        );
        assert!(message(Permission::Unlock, None, "\n\n", "").contains("“Unnamed device” (no id)"));
        assert!(message(Permission::Login, None, &"a".repeat(5000), "x").len() < 200);
        assert!(message(Permission::Control, None, "Студия", "x").contains("Студия"));
    }

    #[test]
    fn the_dialog_says_for_how_long_and_shows_the_whole_id() {
        let ask = |once| message(Permission::View, once, "Mac", "7K3Q-ABCD-EFGH-JKMN");
        assert_eq!(
            ask(Some(true)),
            "Persi: allow “Mac” (7K3Q-ABCD-EFGH-JKMN) to see this screen this once?"
        );
        let always = "Persi: allow “Mac” (7K3Q-ABCD-EFGH-JKMN) to see this screen from now on, \
                      without asking again?";
        assert_eq!(ask(Some(false)), always);
        // Never the smaller promise by mistake.
        assert_eq!(ask(None), always);
    }
}
