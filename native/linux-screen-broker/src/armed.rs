//! What must be locked again, kept in `/run/persi-screen/armed` so that a crash does not lose it.

pub const PATH: &str = "/run/persi-screen/armed";

/// Written before a sign-in at the login screen has made a session to name.
const LOGIN: &str = "login";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Armed {
    /// This session was unlocked or signed in to from another device.
    Session(String),
    /// Someone typed at the login screen from another device. The session is not known yet.
    Login,
}

/// A logind session id, as logind makes them: `3`, `c2`.
pub fn is_session_id(id: &str) -> bool {
    (1..=32).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

impl Armed {
    pub fn parse(text: &str) -> Option<Self> {
        match text.trim_end_matches('\n') {
            LOGIN => Some(Self::Login),
            id if is_session_id(id) => Some(Self::Session(id.to_owned())),
            _ => None,
        }
    }

    pub fn text(&self) -> &str {
        match self {
            Self::Session(id) => id,
            Self::Login => LOGIN,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_and_nothing_else() {
        for armed in [Armed::Session("c2".into()), Armed::Login] {
            assert_eq!(Armed::parse(armed.text()), Some(armed));
        }
        for bad in ["", "\n", "3/..", "3 4", &"9".repeat(33), "é"] {
            assert_eq!(Armed::parse(bad), None, "{bad}");
        }
    }
}
