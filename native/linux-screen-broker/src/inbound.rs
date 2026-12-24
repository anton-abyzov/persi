//! What the rules may say. Anything else ends the link.
use crate::approval::Permission;
use crate::frame::{self, Frame};
use crate::picture::Want;
use crate::unlock::{self, Secret};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Map, Value};

/// A request's name, given back as it came.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum Id {
    Number(u64),
    Text(String),
}

impl Id {
    fn sound(&self) -> bool {
        !matches!(self, Self::Text(text) if text.len() > 128)
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PictureAsk {
    pub id: Id,
    pub display: String,
    pub max_edge: f64,
    pub quality: f64,
    pub previous_digest: Option<String>,
    pub want: Want,
}

impl PictureAsk {
    pub fn edge(&self) -> u32 {
        self.max_edge.clamp(64.0, 4096.0) as u32
    }

    pub fn jpeg_quality(&self) -> u8 {
        self.quality.clamp(10.0, 95.0) as u8
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub id: Id,
    pub action: Permission,
    pub device: String,
    pub short_id: String,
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
    conn: u32,
    data: Map<String, Value>,
}

#[derive(Deserialize)]
struct Conn {
    conn: u32,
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
    DeskMessage(u32, Map<String, Value>),
    DeskClose(u32),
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
    let id = |id: Id| if id.sound() { Ok(id) } else { Err(bad) };
    match frame.kind {
        frame::OPEN_RUN => empty(Inbound::OpenRun),
        frame::CLOSE_RUN => empty(Inbound::CloseRun),
        frame::TURN_OFF => empty(Inbound::TurnOff),
        frame::LINE if unlock::mentions_unlock(payload) => {
            Ok(Inbound::Unlock(unlock::decode(payload)))
        }
        frame::LINE => json(payload, bad).map(Inbound::Command),
        frame::TAKE_PICTURE => {
            let ask: PictureAsk = json(payload, bad)?;
            id(ask.id.clone())?;
            Ok(Inbound::Picture(ask))
        }
        frame::KEEP_AWAKE => json(payload, bad).map(|On { on }| Inbound::KeepAwake(on)),
        frame::ASK => {
            let question: Question = json(payload, bad)?;
            id(question.id.clone())?;
            Ok(Inbound::Ask(question))
        }
        frame::CANCEL_ASK => id(json::<Named>(payload, bad)?.id).map(Inbound::CancelAsk),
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
        let text = r#"{"id":7,"display":"DP-1","maxEdge":1e9,"quality":0,"previousDigest":null,"want":"lock"}"#;
        let Ok(Inbound::Picture(ask)) = read(0x10, text) else {
            panic!()
        };
        assert_eq!(
            (ask.edge(), ask.jpeg_quality(), ask.want),
            (4096, 10, Want::Lock)
        );
        assert_eq!(ask.id, Id::Number(7));
        assert!(read(0x10, &text.replace("lock", "all")).is_err());
        assert!(read(0x10, &text.replace("1e9", "\"big\"")).is_err());
        assert!(
            read(
                0x10,
                &text.replace('7', &format!("\"{}\"", "x".repeat(200)))
            )
            .is_err()
        );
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
            (0x11, r#"{"on":1}"#),
            (0x11, "[true]"),
            (
                0x20,
                r#"{"id":1,"action":"enable","device":"x","shortId":"y"}"#,
            ),
            (0x31, r#"{"conn":1,"data":"text"}"#),
            (0x31, r#"{"conn":-1,"data":{}}"#),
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
            read(0x21, r#"{"id":"a"}"#),
            Ok(Inbound::CancelAsk(Id::Text(_)))
        ));
        assert!(matches!(
            read(0x32, r#"{"conn":4}"#),
            Ok(Inbound::DeskClose(4))
        ));
        assert!(matches!(
            read(0x31, r#"{"conn":4,"data":{"t":"x"}}"#),
            Ok(Inbound::DeskMessage(4, _))
        ));
        let ask = r#"{"id":1,"action":"unlock","device":"Mac","shortId":"AB12"}"#;
        assert!(matches!(read(0x20, ask), Ok(Inbound::Ask(q)) if q.action == Permission::Unlock));
    }
}
