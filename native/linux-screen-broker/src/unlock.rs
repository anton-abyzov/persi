//! The unlock line and the limit on wrong passwords.
//!
//! The password never becomes a string or a JSON value here. The line is matched on its raw bytes
//! and decoded into one fixed buffer that is wiped when it is dropped.
use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

pub const RECORD_BYTES: usize = 256;
pub const PASSWORD_MAX: usize = 200;
const PREFIX: &[u8] = br#"{"t":"unlock","h":""#;
const SUFFIX: &[u8] = br#""}"#;
pub const LINE_BYTES: usize = PREFIX.len() + 2 * RECORD_BYTES + SUFFIX.len();

/// One record: the password's length, the password, zeros. Boxed, so a move copies no password.
pub struct Secret(Box<[u8; RECORD_BYTES]>);

impl Drop for Secret {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

impl Default for Secret {
    fn default() -> Self {
        Self(Box::new([0; RECORD_BYTES]))
    }
}

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Secret")
    }
}

impl Secret {
    pub fn record(&self) -> &[u8] {
        self.0.as_slice()
    }

    pub fn record_mut(&mut self) -> &mut [u8] {
        self.0.as_mut_slice()
    }

    /// The password, when the record is well formed.
    pub fn password(&self) -> Option<&[u8]> {
        let length = usize::from(self.0[0]);
        let (password, padding) = self.0[1..].split_at_checked(length)?;
        let text = std::str::from_utf8(password).ok()?;
        let sound = (1..=PASSWORD_MAX).contains(&length)
            && padding.iter().all(|byte| *byte == 0)
            && !text.chars().any(char::is_control);
        sound.then_some(password)
    }
}

fn skip_blanks(line: &[u8]) -> &[u8] {
    let start = line
        .iter()
        .position(|b| !matches!(b, b' ' | b'\t' | b'\r' | b'\n'));
    &line[start.unwrap_or(line.len())..]
}

/// Whether a line may carry a password. Such a line must never reach the JSON reader, not even
/// when it is malformed.
pub fn mentions_unlock(line: &[u8]) -> bool {
    line.windows(3).enumerate().any(|(at, key)| {
        if key != b"\"t\"" && key != b"\"h\"" {
            return false;
        }
        let Some(value) = skip_blanks(&line[at + 3..]).strip_prefix(b":") else {
            return false;
        };
        key == b"\"h\"" || skip_blanks(value).starts_with(b"\"unlock\"")
    })
}

fn nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        _ => None,
    }
}

/// The record in an unlock line, or `None` for anything but the exact form.
pub fn decode(line: &[u8]) -> Option<Secret> {
    if line.len() != LINE_BYTES {
        return None;
    }
    let hex = line.strip_prefix(PREFIX)?.strip_suffix(SUFFIX)?;
    let mut secret = Secret::default();
    for (byte, pair) in secret.0.iter_mut().zip(hex.as_chunks::<2>().0) {
        *byte = nibble(pair[0])? << 4 | nibble(pair[1])?;
    }
    secret.password()?;
    Some(secret)
}

/// Why an unlock did not happen. The names are fixed: nothing from the line is ever in a reply.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    WrongPassword,
    NotLockScreen,
    StillLocked,
    Busy,
    Malformed,
    Unavailable,
}

impl Reason {
    pub fn name(self) -> &'static str {
        match self {
            Self::WrongPassword => "wrong_password",
            Self::NotLockScreen => "not_lock_screen",
            Self::StillLocked => "still_locked",
            Self::Busy => "busy",
            Self::Malformed => "malformed",
            Self::Unavailable => "unavailable",
        }
    }
}

pub fn reply(result: Result<(), Reason>) -> serde_json::Value {
    match result {
        Ok(()) => serde_json::json!({"t": "unlock", "ok": true}),
        Err(reason) => serde_json::json!({"t": "unlock", "ok": false, "reason": reason.name()}),
    }
}

/// The answer while nothing is checked for any device. `left` is in seconds. It says how long and not
/// until when, because the pause runs on another clock than the rules do.
pub fn paused(left: u64) -> serde_json::Value {
    let mut reply = reply(Err(Reason::Unavailable));
    reply["pauseMs"] = (left * 1000).into();
    reply
}

/// How the password check ended, as its exit code says it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Checked {
    Right,
    Wrong,
    /// PAM was asked and gave no clear answer.
    Unavailable,
    /// The password never reached PAM.
    NotAsked,
}

impl Checked {
    pub fn exit_code(self) -> u8 {
        match self {
            Self::Right => 0,
            Self::Wrong => 10,
            Self::Unavailable => 11,
            Self::NotAsked => 12,
        }
    }

    /// Any other end, a signal included, says nothing of the password.
    pub fn from_exit(code: Option<i32>) -> Self {
        match code {
            Some(0) => Self::Right,
            Some(10) => Self::Wrong,
            Some(12) => Self::NotAsked,
            _ => Self::Unavailable,
        }
    }
}

const FAILURES: u32 = 3;
const PAUSE: u64 = 15 * 60;

/// The broker's own limit: three wrong passwords, then nothing is checked for 15 minutes. Times are
/// seconds since the machine started. It is kept in a file of root's, because the rules can make
/// the broker start again by going away.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Attempts {
    failures: u32,
    paused_at: Option<u64>,
}

impl Attempts {
    /// Reads the kept count. One that cannot be read counts as a pause that starts now.
    pub fn read(text: Option<&str>, now: u64) -> Self {
        let Some(text) = text else {
            return Self::default();
        };
        serde_json::from_str(text).unwrap_or(Self {
            failures: FAILURES,
            paused_at: Some(now),
        })
    }

    /// Seconds until a password is checked again. `None` when one may be checked now.
    pub fn pause(&mut self, now: u64) -> Option<u64> {
        let until = self.paused_at?.saturating_add(PAUSE);
        if now < until {
            return Some(until - now);
        }
        *self = Self::default();
        None
    }

    /// Counts a password before it is checked, as if it were wrong. However the check ends, and
    /// whoever stops it, it was not a free try.
    pub fn charge(&mut self, now: u64) {
        self.failures += 1;
        if self.failures >= FAILURES {
            self.paused_at = Some(now);
        }
    }

    /// Takes the charge back when the password was right or PAM never saw it.
    pub fn settle(&mut self, checked: Checked, before: Self) {
        match checked {
            Checked::Right => *self = Self::default(),
            Checked::NotAsked => *self = before,
            Checked::Wrong | Checked::Unavailable => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(record: &[u8]) -> Vec<u8> {
        let hex: String = record.iter().map(|byte| format!("{byte:02x}")).collect();
        [PREFIX, hex.as_bytes(), SUFFIX].concat()
    }

    fn record(password: &[u8]) -> Vec<u8> {
        let mut record = vec![0; RECORD_BYTES];
        record[0] = password.len() as u8;
        record[1..=password.len()].copy_from_slice(password);
        record
    }

    #[test]
    fn unlock_line_decodes_only_in_its_exact_form() {
        let good = line(&record("pä ss".as_bytes()));
        assert_eq!(good.len(), LINE_BYTES);
        assert_eq!(decode(&good).unwrap().password(), Some("pä ss".as_bytes()));
        for (at, byte) in [(0, b' '), (20, b'A'), (20, b'g'), (LINE_BYTES - 1, b' ')] {
            let mut bad = good.clone();
            bad[at] = byte;
            assert!(decode(&bad).is_none());
        }
        assert!(decode(&good[..good.len() - 1]).is_none());
        assert!(decode(b"").is_none());
    }

    #[test]
    fn unlock_record_refuses_bad_lengths_padding_and_text() {
        for bad in [
            &b""[..],
            b"a\nb",
            b"a\x7f",
            b"\xff\xfe",
            &[b'a'; 201],
            "\u{85}".as_bytes(),
        ] {
            assert!(decode(&line(&record(bad))).is_none(), "{bad:?}");
        }
        let mut padded = record(b"abc");
        padded[200] = 1;
        assert!(decode(&line(&padded)).is_none());
        let mut long = record(b"abc");
        long[0] = 255;
        assert!(decode(&line(&long)).is_none());
        assert!(decode(&line(&record(&[b'a'; 200]))).is_some());
    }

    #[test]
    fn unlock_is_recognised_before_any_json_is_read() {
        for text in [
            r#"{"t":"unlock","h":"00"}"#,
            r#"{"t" : "unlock"}"#,
            r#"{ "h" :"6162"}"#,
            r#"{"x":1,"h":3"#,
            "{\"t\"\t:\r\"unlock\"",
        ] {
            assert!(mentions_unlock(text.as_bytes()), "{text}");
        }
        for text in [
            r#"{"t":"keep"}"#,
            r#"{"t":"config","gate":3}"#,
            "",
            "\"t\"",
            "\"h\"",
        ] {
            assert!(!mentions_unlock(text.as_bytes()), "{text}");
        }
    }

    #[test]
    fn unlock_replies_are_fixed() {
        assert_eq!(reply(Ok(())).to_string(), r#"{"ok":true,"t":"unlock"}"#);
        assert_eq!(reply(Err(Reason::Busy))["reason"], "busy");
        assert_eq!(
            reply(Err(Reason::Unavailable)).to_string(),
            r#"{"ok":false,"reason":"unavailable","t":"unlock"}"#
        );
        assert_eq!(
            paused(PAUSE).to_string(),
            r#"{"ok":false,"pauseMs":900000,"reason":"unavailable","t":"unlock"}"#
        );
    }

    #[test]
    fn unlock_check_exit_codes_fail_closed() {
        for checked in [
            Checked::Right,
            Checked::Wrong,
            Checked::Unavailable,
            Checked::NotAsked,
        ] {
            assert_eq!(
                Checked::from_exit(Some(checked.exit_code().into())),
                checked
            );
        }
        for code in [None, Some(1), Some(101), Some(-1)] {
            assert_eq!(Checked::from_exit(code), Checked::Unavailable);
        }
    }

    #[test]
    fn unlock_pauses_for_15_minutes_after_three_failures() {
        let mut attempts = Attempts::default();
        let mut attempt = |checked, now| {
            let allowed = attempts.pause(now).is_none();
            if allowed {
                let before = attempts.clone();
                attempts.charge(now);
                attempts.settle(checked, before);
            }
            allowed
        };
        for checked in [
            Checked::Wrong,
            Checked::NotAsked,
            Checked::Unavailable,
            Checked::NotAsked,
            Checked::Wrong,
        ] {
            assert!(attempt(checked, 1000));
        }
        assert!(!attempt(Checked::Right, 1000 + PAUSE - 1));
        assert!(attempt(Checked::Wrong, 1000 + PAUSE));
        assert!(attempt(Checked::Wrong, 1000 + PAUSE));
        assert!(attempt(Checked::Right, 1000 + PAUSE));
        assert!(attempt(Checked::Wrong, 1000 + PAUSE));
    }

    #[test]
    fn unlock_count_survives_a_restart_and_fails_closed() {
        let mut attempts = Attempts::read(None, 5);
        for _ in 0..3 {
            assert_eq!(attempts.pause(5), None);
            attempts.charge(5);
        }
        let text = serde_json::to_string(&attempts).unwrap();
        let mut again = Attempts::read(Some(&text), 6);
        assert_eq!(again.pause(6), Some(PAUSE - 1));
        assert_eq!(again.pause(4 + PAUSE), Some(1));
        assert_eq!(again.pause(5 + PAUSE), None);
        for broken in ["", "{}", "{\"failures\":-1,\"paused_at\":null}"] {
            let mut unreadable = Attempts::read(Some(broken), 5);
            assert_eq!(unreadable.pause(5), Some(PAUSE), "{broken}");
        }
    }
}
