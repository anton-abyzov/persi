//! The lines of the desktop side socket, which any program of the desktop user can write to.
use serde_json::{Map, Value};

/// Holds the longest list of permissions, and fits a frame to the broker with room to spare.
pub const LINE_MAX: usize = 48 * 1024;
pub const CONNECTIONS_MAX: usize = 8;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Agent,
    Windows,
    Settings,
}

impl Role {
    pub fn name(self) -> &'static str {
        match self {
            Self::Agent => "agent",
            Self::Windows => "windows",
            Self::Settings => "settings",
        }
    }
}

pub fn object(line: &[u8]) -> Option<Map<String, Value>> {
    match serde_json::from_slice(line) {
        Ok(Value::Object(object)) => Some(object),
        _ => None,
    }
}

/// The role in a connection's first line.
pub fn hello(line: &[u8]) -> Option<Role> {
    let hello = object(line)?;
    if hello.get("t")? != "hello" || hello.get("v")? != 1 {
        return None;
    }
    match hello.get("role")?.as_str()? {
        "agent" => Some(Role::Agent),
        "windows" => Some(Role::Windows),
        "settings" => Some(Role::Settings),
        _ => None,
    }
}

/// Collects bytes into lines of a limited length.
#[derive(Default)]
pub struct Lines {
    partial: Vec<u8>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct TooLong;

impl Lines {
    /// Adds bytes and gives the lines they complete. The connection ends on a line that is too long.
    pub fn push(&mut self, bytes: &[u8]) -> Result<Vec<Vec<u8>>, TooLong> {
        let mut lines = Vec::new();
        for piece in bytes.split_inclusive(|byte| *byte == b'\n') {
            let (text, ended) = match piece.strip_suffix(b"\n") {
                Some(text) => (text, true),
                None => (piece, false),
            };
            if self.partial.len() + text.len() > LINE_MAX {
                return Err(TooLong);
            }
            self.partial.extend_from_slice(text);
            if ended {
                lines.push(std::mem::take(&mut self.partial));
            }
        }
        Ok(lines)
    }
}

/// One message as a line, or `None` when it is too long to send.
pub fn line(message: &Map<String, Value>) -> Option<Vec<u8>> {
    let mut line = serde_json::to_vec(message).ok()?;
    if line.len() > LINE_MAX {
        return None;
    }
    line.push(b'\n');
    Some(line)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_line_names_a_role() {
        assert_eq!(
            hello(br#"{"t":"hello","v":1,"role":"agent"}"#),
            Some(Role::Agent)
        );
        for bad in [
            r#"{"t":"hello","v":2,"role":"agent"}"#,
            r#"{"t":"hello","v":1,"role":"rules"}"#,
            r#"{"t":"hello","v":1}"#,
            r#"{"t":"stop"}"#,
            r#"["hello"]"#,
            "",
        ] {
            assert_eq!(hello(bad.as_bytes()), None, "{bad}");
        }
    }

    #[test]
    fn lines_are_joined_split_and_bounded() {
        let mut lines = Lines::default();
        assert_eq!(lines.push(b"ab"), Ok(vec![]));
        assert_eq!(
            lines.push(b"c\nd\ne"),
            Ok(vec![b"abc".to_vec(), b"d".to_vec()])
        );
        assert_eq!(lines.push(b"\n\n"), Ok(vec![b"e".to_vec(), b"".to_vec()]));
        assert!(lines.push(&[b'x'; LINE_MAX]).is_ok());
        assert_eq!(lines.push(b"x"), Err(TooLong));
        assert_eq!(
            Lines::default().push(&vec![b'x'; LINE_MAX + 1]),
            Err(TooLong)
        );
    }

    #[test]
    fn a_message_never_breaks_its_line() {
        let message = object(br#"{"t":"a\nb"}"#).unwrap();
        let sent = line(&message).unwrap();
        assert_eq!(sent.iter().filter(|byte| **byte == b'\n').count(), 1);
        let long = object(format!(r#"{{"t":"{}"}}"#, "x".repeat(LINE_MAX)).as_bytes()).unwrap();
        assert_eq!(line(&long), None);
    }
}
