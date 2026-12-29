//! Whose session is on the display, and the number that changes with it.

/// What logind says of the active session on the seat.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Facts {
    pub id: String,
    pub uid: u32,
    pub class: String,
    pub kind: String,
    pub service: String,
    pub active: bool,
    pub vt: u32,
    pub locked: Option<bool>,
    /// Signed out, though some of its programs still run. Nothing is left that could lock it.
    pub closing: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Who {
    User,
    Greeter,
    Other,
    None,
}

impl Who {
    pub fn name(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Greeter => "greeter",
            Self::Other => "other",
            Self::None => "none",
        }
    }
}

/// One reading of the seat.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Reading {
    pub who: Who,
    /// The lock hint of the enrolled user's session. `None` when unknown, and for anyone else.
    pub locked: Option<bool>,
    pub session: Option<String>,
    /// Whether it is anyone's signed-in desktop, not only the enrolled user's.
    pub desktop: bool,
    pub vt: Option<String>,
}

impl Reading {
    pub fn nobody() -> Self {
        Self {
            who: Who::None,
            locked: None,
            session: None,
            desktop: false,
            vt: None,
        }
    }

    pub fn user_locked(&self) -> bool {
        self.who == Who::User && self.locked == Some(true)
    }

    pub fn user_unlocked(&self) -> bool {
        self.who == Who::User && self.locked == Some(false)
    }
}

/// Reads the facts for one enrolled user. `vt` is the kernel's active terminal, like `tty2`: when it
/// is not the session's own, a switch is under way and nobody is on the display.
pub fn read(facts: Option<&Facts>, vt: Option<&str>, enrolled: u32) -> Reading {
    let vt = vt.map(str::to_owned);
    let Some(facts) = facts
        .filter(|facts| facts.active && vt.as_deref() == Some(format!("tty{}", facts.vt).as_str()))
    else {
        return Reading {
            vt,
            ..Reading::nobody()
        };
    };
    let graphical = matches!(facts.kind.as_str(), "wayland" | "x11");
    let who = if !graphical {
        Who::Other
    } else if facts.class == "greeter" && facts.service == "gdm-launch-environment" {
        Who::Greeter
    } else if facts.class == "user" && facts.uid == enrolled && enrolled != 0 {
        Who::User
    } else {
        Who::Other
    };
    Reading {
        who,
        locked: facts.locked.filter(|_| who == Who::User),
        session: Some(facts.id.clone()),
        desktop: graphical && facts.class == "user",
        vt,
    }
}

/// A reading with its numbers. `generation` grows on every change; `switches` only when another
/// session or terminal took the display.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Snapshot {
    pub reading: Reading,
    pub generation: u64,
    pub switches: u64,
}

impl Default for Snapshot {
    fn default() -> Self {
        Self {
            reading: Reading::nobody(),
            generation: 1,
            switches: 1,
        }
    }
}

impl Snapshot {
    /// Takes a new reading. Returns whether anything changed.
    pub fn update(&mut self, reading: Reading) -> bool {
        if reading == self.reading {
            return false;
        }
        if reading.session != self.reading.session || reading.vt != self.reading.vt {
            self.switches += 1;
        }
        self.generation += 1;
        self.reading = reading;
        true
    }

    pub fn message(&self, armed: bool) -> serde_json::Value {
        serde_json::json!({
            "generation": self.generation,
            "session": self.reading.who.name(),
            "locked": self.reading.locked,
            "armed": armed,
        })
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub fn facts(uid: u32, class: &str, locked: bool) -> Facts {
        Facts {
            id: "3".into(),
            uid,
            class: class.into(),
            kind: "wayland".into(),
            service: match class {
                "greeter" => "gdm-launch-environment",
                _ => "gdm-password",
            }
            .into(),
            active: true,
            vt: 2,
            locked: Some(locked),
            closing: false,
        }
    }

    #[test]
    fn the_enrolled_user_and_nobody_else_is_user() {
        let mine = read(Some(&facts(1000, "user", true)), Some("tty2"), 1000);
        assert_eq!((mine.who, mine.locked), (Who::User, Some(true)));
        let theirs = read(Some(&facts(1001, "user", true)), Some("tty2"), 1000);
        assert_eq!((theirs.who, theirs.locked), (Who::Other, None));
        assert!(mine.desktop && theirs.desktop);
        assert_eq!(
            read(Some(&facts(0, "user", false)), Some("tty2"), 0).who,
            Who::Other
        );
    }

    #[test]
    fn a_console_or_a_session_that_only_calls_itself_a_greeter_is_other() {
        let mut console = facts(1000, "user", false);
        console.kind = "tty".into();
        let console = read(Some(&console), Some("tty2"), 1000);
        assert_eq!((console.who, console.desktop), (Who::Other, false));
        let mut greeter = facts(60580, "greeter", false);
        assert_eq!(read(Some(&greeter), Some("tty2"), 1000).who, Who::Greeter);
        greeter.service = "login".into();
        assert_eq!(read(Some(&greeter), Some("tty2"), 1000).who, Who::Other);
    }

    #[test]
    fn a_switch_under_way_is_nobody() {
        let mine = facts(1000, "user", false);
        assert_eq!(read(Some(&mine), Some("tty1"), 1000).who, Who::None);
        assert_eq!(read(Some(&mine), None, 1000).who, Who::None);
        assert_eq!(read(None, Some("tty3"), 1000).who, Who::None);
        let idle = Facts {
            active: false,
            ..mine
        };
        assert_eq!(read(Some(&idle), Some("tty2"), 1000).who, Who::None);
    }

    #[test]
    fn an_unreadable_lock_is_neither_locked_nor_unlocked() {
        let unknown = Facts {
            locked: None,
            ..facts(1000, "user", false)
        };
        let reading = read(Some(&unknown), Some("tty2"), 1000);
        assert!(!reading.user_locked() && !reading.user_unlocked());
    }

    #[test]
    fn numbers_grow_on_change_only() {
        let mut now = Snapshot::default();
        let open = read(Some(&facts(1000, "user", false)), Some("tty2"), 1000);
        assert!(now.update(open.clone()));
        assert!(!now.update(open));
        assert_eq!((now.generation, now.switches), (2, 2));
        now.update(read(Some(&facts(1000, "user", true)), Some("tty2"), 1000));
        assert_eq!((now.generation, now.switches), (3, 2));
        now.update(read(None, Some("tty1"), 1000));
        assert_eq!((now.generation, now.switches), (4, 3));
        assert_eq!(
            now.message(true).to_string(),
            r#"{"armed":true,"generation":4,"locked":null,"session":"none"}"#
        );
    }
}
