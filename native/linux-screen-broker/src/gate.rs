//! What input may pass, from who is on the display and what the rules allow.
use crate::session::{Reading, Who};
use serde_json::{Map, Value};

/// The rules' settings for this control run. Each one replaces the last, and only a literal `true`
/// turns something on.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Config {
    pub gate: bool,
    pub lock_screen: bool,
    pub login: bool,
    pub relock_on_exit: bool,
}

impl Config {
    pub fn read(line: &Map<String, Value>) -> Self {
        let gate = line.get("gate").and_then(Value::as_u64) == Some(3);
        let on = |name: &str| gate && line.get(name) == Some(&Value::Bool(true));
        Self {
            gate,
            lock_screen: on("lockScreen"),
            login: on("login"),
            relock_on_exit: on("relockOnExit"),
        }
    }

    /// What is left once the machine was told to stay unlocked.
    pub fn plain() -> Self {
        Self {
            gate: true,
            ..Self::default()
        }
    }
}

/// Why presses are refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Block {
    /// The enrolled user's own lock screen: only an unlock line passes.
    LockScreen,
    /// Anything else that is not the enrolled user's open desktop.
    Locked,
}

impl Block {
    pub fn name(self) -> &'static str {
        match self {
            Self::LockScreen => "lock_screen",
            Self::Locked => "locked",
        }
    }
}

/// `None` lets input pass.
pub fn block(reading: &Reading, config: &Config) -> Option<Block> {
    if !config.gate {
        return Some(Block::Locked);
    }
    match (reading.who, reading.locked) {
        (Who::User, Some(false)) => None,
        (Who::User, Some(true)) => Some(Block::LockScreen),
        (Who::Greeter, _) if config.login => None,
        _ => Some(Block::Locked),
    }
}

pub fn unlock_allowed(reading: &Reading, config: &Config) -> bool {
    config.gate && config.lock_screen && reading.user_locked()
}

/// Whether the display may be kept awake: never in someone else's session.
pub fn wake_allowed(reading: &Reading) -> bool {
    matches!(reading.who, Who::User | Who::Greeter)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(who: Who, locked: Option<bool>) -> Reading {
        Reading {
            who,
            locked,
            session: Some("3".into()),
            desktop: who == Who::User,
            vt: Some("tty2".into()),
        }
    }

    fn config(text: &str) -> Config {
        Config::read(
            serde_json::from_str::<Value>(text)
                .unwrap()
                .as_object()
                .unwrap(),
        )
    }

    #[test]
    fn the_contract_table() {
        let plain = Config::plain();
        let all = config(r#"{"gate":3,"lockScreen":true,"login":true,"lockClicks":true}"#);
        for (who, locked, without, with) in [
            (Who::User, Some(false), None, None),
            (
                Who::User,
                Some(true),
                Some(Block::LockScreen),
                Some(Block::LockScreen),
            ),
            (Who::User, None, Some(Block::Locked), Some(Block::Locked)),
            (Who::Greeter, None, Some(Block::Locked), None),
            (Who::Other, None, Some(Block::Locked), Some(Block::Locked)),
            (Who::None, None, Some(Block::Locked), Some(Block::Locked)),
        ] {
            assert_eq!(
                block(&at(who, locked), &plain),
                without,
                "{who:?} {locked:?}"
            );
            assert_eq!(block(&at(who, locked), &all), with, "{who:?} {locked:?}");
            assert_eq!(
                block(&at(who, locked), &Config::default()),
                Some(Block::Locked)
            );
        }
    }

    #[test]
    fn unlock_needs_the_users_lock_screen_and_the_permission() {
        let locked = at(Who::User, Some(true));
        let allowed = config(r#"{"gate":3,"lockScreen":true}"#);
        assert!(unlock_allowed(&locked, &allowed));
        assert!(!unlock_allowed(&locked, &Config::plain()));
        assert!(!unlock_allowed(&at(Who::User, Some(false)), &allowed));
        assert!(!unlock_allowed(&at(Who::User, None), &allowed));
        assert!(!unlock_allowed(&at(Who::Greeter, None), &allowed));
    }

    #[test]
    fn only_a_literal_true_at_gate_3_turns_anything_on() {
        assert_eq!(
            config(r#"{"gate":2,"lockScreen":true,"login":true}"#),
            Config::default()
        );
        assert_eq!(config(r#"{"lockScreen":true}"#), Config::default());
        assert_eq!(
            config(r#"{"gate":3,"lockScreen":1,"login":"true","relockOnExit":null}"#),
            Config::plain()
        );
    }

    #[test]
    fn nobody_elses_display_is_kept_awake() {
        assert!(wake_allowed(&at(Who::User, Some(true))));
        assert!(wake_allowed(&at(Who::Greeter, None)));
        assert!(!wake_allowed(&at(Who::Other, None)));
        assert!(!wake_allowed(&at(Who::None, None)));
    }
}
