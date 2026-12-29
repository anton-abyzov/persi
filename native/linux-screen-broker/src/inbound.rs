//! What the rules may say. Anything else ends the link.
use crate::approval::Permission;
use crate::frame::{self, Frame};
use crate::picture::Want;
use crate::unlock::{self, Secret};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Map, Value};

/// The largest whole number that JavaScript keeps exact.
const WHOLE_MAX: u64 = (1 << 53) - 1;

/// A request's or connection's number, given back as it came: 1 to 2^53 - 1.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(try_from = "u64")]
pub struct Id(pub u64);

impl TryFrom<u64> for Id {
    type Error = &'static str;

    fn try_from(number: u64) -> Result<Self, Self::Error> {
        match number {
            1..=WHOLE_MAX => Ok(Self(number)),
            _ => Err("number"),
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PictureAsk {
    pub id: Id,
    pub display: String,
    pub max_edge: u32,
    pub quality: u8,
    /// May be null but not absent.
    #[serde(deserialize_with = "Option::deserialize")]
    pub previous_digest: Option<String>,
    pub want: Want,
}

impl PictureAsk {
    fn sound(&self) -> bool {
        let digest = self.previous_digest.as_deref();
        (1..=16_384).contains(&self.max_edge)
            && (1..=100).contains(&self.quality)
            && has_length(&self.display, 64)
            && digest.is_none_or(|digest| has_length(digest, 128))
    }

    /// Smaller pictures than this are of no use, and larger ones are too slow.
    pub fn edge(&self) -> u32 {
        self.max_edge.clamp(64, 4096)
    }

    pub fn jpeg_quality(&self) -> u8 {
        self.quality.clamp(10, 95)
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub id: Id,
    pub action: Permission,
    pub device: String,
    pub short_id: String,
    /// Whether a `view` is allowed once or from now on. The other actions do not have it.
    #[serde(default, deserialize_with = "present")]
    pub once: Option<bool>,
}

impl Question {
    fn sound(&self) -> bool {
        has_length(&self.device, 200)
            && has_length(&self.short_id, 32)
            && self.once.is_some() == (self.action == Permission::View)
    }
}

/// A field that may be missing, but is never null.
fn present<'d, D: serde::Deserializer<'d>>(field: D) -> Result<Option<bool>, D::Error> {
    bool::deserialize(field).map(Some)
}

fn has_length(text: &str, longest: usize) -> bool {
    (1..=longest).contains(&text.chars().count())
}

#[derive(Deserialize)]
struct On {
    on: bool,
}

#[derive(Deserialize)]
struct Named {
    id: Id,
}

#[derive(Deserialize)]
struct Desk {
    conn: Id,
    data: Map<String, Value>,
}

#[derive(Deserialize)]
struct Conn {
    conn: Id,
}

#[derive(Debug)]
pub enum Inbound {
    OpenRun,
    /// A control command. Never one that mentions an unlock.
    Command(Map<String, Value>),
    /// `None` when the line is not in the exact form.
    Unlock(Option<Secret>),
    CloseRun,
    Picture(PictureAsk),
    KeepAwake(bool),
    Ask(Question),
    CancelAsk(Id),
    TurnOff,
    DeskMessage(Id, Map<String, Value>),
    DeskClose(Id),
}

/// What was wrong, without any of the message itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Violation(pub u8);

pub fn parse(frame: &Frame) -> Result<Inbound, Violation> {
    let bad = Violation(frame.kind);
    let payload = frame.payload.as_slice();
    let empty = |message: Inbound| {
        if payload.is_empty() {
            Ok(message)
        } else {
            Err(bad)
        }
    };
    fn json<T: DeserializeOwned>(payload: &[u8], bad: Violation) -> Result<T, Violation> {
        // A sequence would also fill a struct: only an object is a message.
        if payload.first() != Some(&b'{') {
            return Err(bad);
        }
        serde_json::from_slice(payload).map_err(|_| bad)
    }
    match frame.kind {
        frame::OPEN_RUN => empty(Inbound::OpenRun),
        frame::CLOSE_RUN => empty(Inbound::CloseRun),
        frame::TURN_OFF => empty(Inbound::TurnOff),
        frame::LINE if payload.is_empty() || payload.contains(&b'\n') => Err(bad),
        frame::LINE if unlock::mentions_unlock(payload) => {
            Ok(Inbound::Unlock(unlock::decode(payload)))
        }
        frame::LINE => json(payload, bad).map(Inbound::Command),
        frame::TAKE_PICTURE => {
            let ask: PictureAsk = json(payload, bad)?;
            if ask.sound() {
                Ok(Inbound::Picture(ask))
            } else {
                Err(bad)
            }
        }
        frame::KEEP_AWAKE => json(payload, bad).map(|On { on }| Inbound::KeepAwake(on)),
        frame::ASK => {
            let question: Question = json(payload, bad)?;
            if question.sound() {
                Ok(Inbound::Ask(question))
            } else {
                Err(bad)
            }
        }
        frame::CANCEL_ASK => json(payload, bad).map(|Named { id }| Inbound::CancelAsk(id)),
        frame::DESK_MESSAGE => {
            json(payload, bad).map(|Desk { conn, data }| Inbound::DeskMessage(conn, data))
        }
        frame::DESK_CLOSED => json(payload, bad).map(|Conn { conn }| Inbound::DeskClose(conn)),
        _ => Err(bad),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(kind: u8, payload: &str) -> Result<Inbound, Violation> {
        parse(&Frame {
            kind,
            payload: payload.as_bytes().to_vec().into(),
        })
    }

    #[test]
    fn a_picture_question_is_read_and_bounded() {
        let text = r#"{"id":7,"display":"DP-1","maxEdge":16384,"quality":1,"previousDigest":null,"want":"lock","new":[1]}"#;
        let Ok(Inbound::Picture(ask)) = read(0x10, text) else {
            panic!()
        };
        assert_eq!(
            (ask.edge(), ask.jpeg_quality(), ask.want),
            (4096, 10, Want::Lock)
        );
        assert_eq!(ask.id, Id(7));
        let long = |length: usize| format!("\"{}\"", "x".repeat(length));
        for (part, bad) in [
            ("\"lock\"", "\"all\""),
            ("16384", "16385"),
            ("16384", "0"),
            ("16384", "1.5"),
            ("16384", "\"9\""),
            ("\"quality\":1", "\"quality\":0"),
            ("\"quality\":1", "\"quality\":101"),
            ("\"id\":7", "\"id\":0"),
            ("\"id\":7", "\"id\":9007199254740992"),
            ("\"id\":7", "\"id\":\"7\""),
            ("\"DP-1\"", "\"\""),
            ("\"DP-1\"", &long(65)),
            ("null", "\"\""),
            ("null", &long(129)),
            ("\"previousDigest\":null,", ""),
        ] {
            assert!(text.contains(part));
            assert!(
                read(0x10, &text.replace(part, bad)).is_err(),
                "{part} {bad}"
            );
        }
        assert!(read(0x10, &text.replace("null", &long(128))).is_ok());
    }

    #[test]
    fn unknown_types_bad_json_and_extra_payloads_end_the_link() {
        for (kind, payload) in [
            (0x00, ""),
            (0x05, ""),
            (0x04, r#"{"code":0}"#),
            (0x90, ""),
            (0x30, r#"{"conn":1}"#),
            (0x01, "x"),
            (0x03, "{}"),
            (0x22, "{}"),
            (0x02, ""),
            (0x02, "[1]"),
            (0x02, r#"{"t":"keep""#),
            (0x02, r#"{"t":"keep"} x"#),
            (0x02, "{\"t\":\"keep\"}\n"),
            (0x02, "{\"t\":\n\"unlock\"}"),
            (0x11, r#"{"on":1}"#),
            (0x11, "{}"),
            (0x11, "[true]"),
            (
                0x20,
                r#"{"id":1,"action":"enable","device":"x","shortId":"y","once":true}"#,
            ),
            (
                0x20,
                r#"{"id":1,"action":"view","device":"","shortId":"y","once":true}"#,
            ),
            (0x20, r#"{"id":1,"action":"view","device":"x","once":true}"#),
            (
                0x20,
                r#"{"id":1,"action":"view","device":"x","shortId":"y"}"#,
            ),
            (
                0x20,
                r#"{"id":1,"action":"view","device":"x","shortId":"y","once":1}"#,
            ),
            (
                0x20,
                r#"{"id":1,"action":"view","device":"x","shortId":"y","once":null}"#,
            ),
            (
                0x20,
                r#"{"id":1,"action":"control","device":"x","shortId":"y","once":true}"#,
            ),
            (
                0x20,
                r#"{"id":1,"action":"login","device":"x","shortId":"y","once":null}"#,
            ),
            (0x21, r#"{"id":"a"}"#),
            (0x31, r#"{"conn":1,"data":"text"}"#),
            (0x31, r#"{"conn":0,"data":{}}"#),
            (0x32, r#"{"conn":-1}"#),
        ] {
            assert_eq!(
                read(kind, payload).unwrap_err(),
                Violation(kind),
                "{kind:#x} {payload}"
            );
        }
    }

    #[test]
    fn unlock_lines_never_become_commands() {
        assert!(matches!(
            read(0x02, r#"{"t":"unlock","h":"6869"}"#),
            Ok(Inbound::Unlock(None))
        ));
        assert!(matches!(
            read(0x02, r#"{"t":"unlock""#),
            Ok(Inbound::Unlock(None))
        ));
        assert!(matches!(
            read(0x02, r#"{"t":"keep"}"#),
            Ok(Inbound::Command(_))
        ));
    }

    #[test]
    fn the_rest_is_read() {
        assert!(matches!(read(0x01, ""), Ok(Inbound::OpenRun)));
        assert!(matches!(
            read(0x11, r#"{"on":true}"#),
            Ok(Inbound::KeepAwake(true))
        ));
        assert!(matches!(
            read(0x21, r#"{"id":9007199254740991}"#),
            Ok(Inbound::CancelAsk(_))
        ));
        assert!(matches!(
            read(0x32, r#"{"conn":4}"#),
            Ok(Inbound::DeskClose(Id(4)))
        ));
        assert!(matches!(
            read(0x31, r#"{"conn":4,"data":{"t":"x"}}"#),
            Ok(Inbound::DeskMessage(Id(4), _))
        ));
        let ask = r#"{"id":1,"action":"unlock","device":"Mac","shortId":"AB12"}"#;
        assert!(matches!(read(0x20, ask), Ok(Inbound::Ask(q)) if q.action == Permission::Unlock));
        let view = r#"{"id":1,"action":"view","device":"Mac","shortId":"7K3Q-ABCD-EFGH-JKMN","once":false}"#;
        assert!(matches!(read(0x20, view), Ok(Inbound::Ask(q))
            if q.once == Some(false) && q.short_id == "7K3Q-ABCD-EFGH-JKMN"));
    }
}
