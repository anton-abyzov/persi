//! What must be locked again, kept in `/run/persi-screen/armed` so that a crash does not lose it.

pub const PATH: &str = "/run/persi-screen/armed";

/// Written before a sign-in at the login screen has made a session to name.
const LOGIN: &str = "login";
/// More sessions than one machine has. A file with more was not written here.
const SESSIONS_MAX: usize = 32;

/// One line each: the sessions that were unlocked or signed in to from another device, and `login`
/// while someone types at the login screen from there and the session is not known yet.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Armed {
    pub sessions: Vec<String>,
    pub login: bool,
}

/// A logind session id, as logind makes them: `3`, `c2`.
pub fn is_session_id(id: &str) -> bool {
    (1..=32).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

impl Armed {
    pub fn is_empty(&self) -> bool {
        self.sessions.is_empty() && !self.login
    }

    /// Adds a session. A sign-in that was awaited is this one.
    pub fn session(&mut self, id: &str) {
        self.login = false;
        if !self.sessions.iter().any(|other| other == id) {
            self.sessions.push(id.to_owned());
        }
    }

    /// Reads the file. Text that makes no sense still means that something is armed.
    pub fn parse(text: &str) -> Self {
        let mut armed = Self::default();
        for line in text.lines() {
            match line {
                LOGIN => armed.login = true,
                id if is_session_id(id) && armed.sessions.len() < SESSIONS_MAX => {
                    armed.sessions.push(id.to_owned());
                }
                _ => armed.login = true,
            }
        }
        armed.login |= armed.sessions.is_empty();
        armed
    }

    pub fn text(&self) -> String {
        let login = self.login.then_some(LOGIN);
        let lines = self.sessions.iter().map(String::as_str).chain(login);
        lines.map(|line| format!("{line}\n")).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_session_never_replaces_another() {
        let mut armed = Armed::default();
        assert!(armed.is_empty());
        armed.session("3");
        armed.login = true;
        assert_eq!(armed.text(), "3\nlogin\n");
        assert_eq!(Armed::parse(&armed.text()), armed);
        armed.session("c5");
        armed.session("3");
        assert_eq!(armed.text(), "3\nc5\n");
        assert_eq!(Armed::parse("3"), Armed::parse("3\n"));
    }

    #[test]
    fn a_damaged_file_still_arms() {
        for bad in ["", "\n", "3/..", "3 4", &"9".repeat(33), "é"] {
            let armed = Armed::parse(bad);
            assert!(armed.login && armed.sessions.is_empty(), "{bad}");
        }
        let half = Armed::parse("3\n4 5\n");
        assert_eq!((half.sessions, half.login), (vec!["3".to_owned()], true));
    }
}
