//! The link between the broker and the session rules: a 4-byte big-endian length, a type byte, a
//! payload. Every size is checked before anything is allocated for it.
use std::io::{self, Read, Write};
use zeroize::Zeroizing;

/// The most payload bytes the broker takes from the rules, and the most it sends them.
pub const TO_BROKER_MAX: usize = 64 * 1024;
pub const TO_RULES_MAX: usize = 8 * 1024 * 1024;

pub const OPEN_RUN: u8 = 0x01;
pub const LINE: u8 = 0x02;
pub const CLOSE_RUN: u8 = 0x03;
pub const RUN_ENDED: u8 = 0x04;
pub const TAKE_PICTURE: u8 = 0x10;
pub const KEEP_AWAKE: u8 = 0x11;
pub const ASK: u8 = 0x20;
pub const CANCEL_ASK: u8 = 0x21;
pub const TURN_OFF: u8 = 0x22;
pub const DESK_OPEN: u8 = 0x30;
pub const DESK_MESSAGE: u8 = 0x31;
pub const DESK_CLOSED: u8 = 0x32;
pub const PICTURE: u8 = 0x90;
pub const DISPLAYS: u8 = 0x91;
pub const SESSION: u8 = 0x92;
pub const HELLO: u8 = 0x93;
pub const ANSWER: u8 = 0xA0;

/// One message. The payload is wiped when it is dropped: it may be an unlock line.
#[derive(Debug)]
pub struct Frame {
    pub kind: u8,
    pub payload: Zeroizing<Vec<u8>>,
}

/// The next message, or `None` when the other side closed between two messages.
pub fn read(from: &mut impl Read, max: usize) -> io::Result<Option<Frame>> {
    let mut head = [0u8; 4];
    let first = loop {
        match from.read(&mut head) {
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            other => break other?,
        }
    };
    if first == 0 {
        return Ok(None);
    }
    from.read_exact(&mut head[first..])?;
    let length = u32::from_be_bytes(head) as usize;
    if length == 0 || length > max + 1 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "frame size"));
    }
    let mut kind = [0u8; 1];
    from.read_exact(&mut kind)?;
    let mut payload = Zeroizing::new(vec![0u8; length - 1]);
    from.read_exact(&mut payload)?;
    Ok(Some(Frame {
        kind: kind[0],
        payload,
    }))
}

/// Sends one message whose payload is given in parts.
pub fn write(to: &mut impl Write, kind: u8, parts: &[&[u8]], max: usize) -> io::Result<()> {
    let size: usize = parts.iter().map(|part| part.len()).sum();
    if size > max {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "frame size"));
    }
    let mut head = [0u8; 5];
    head[..4].copy_from_slice(&(size as u32 + 1).to_be_bytes());
    head[4] = kind;
    to.write_all(&head)?;
    for part in parts {
        to.write_all(part)?;
    }
    to.flush()
}

/// Splits a picture answer into its JSON header and its JPEG.
pub fn split_picture(payload: &[u8]) -> Option<(&[u8], &[u8])> {
    let size = usize::from(u16::from_be_bytes([*payload.first()?, *payload.get(1)?]));
    payload.get(2..)?.split_at_checked(size)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_in_parts() {
        let mut bytes = Vec::new();
        write(&mut bytes, LINE, &[b"{\"t\":", b"\"keep\"}"], TO_BROKER_MAX).unwrap();
        assert_eq!(bytes[..5], [0, 0, 0, 13, LINE]);
        let mut from = bytes.as_slice();
        let frame = read(&mut from, TO_BROKER_MAX).unwrap().unwrap();
        assert_eq!(
            (frame.kind, frame.payload.as_slice()),
            (LINE, &b"{\"t\":\"keep\"}"[..])
        );
        assert!(read(&mut from, TO_BROKER_MAX).unwrap().is_none());
    }

    #[test]
    fn sizes_are_bounded_before_reading() {
        assert!(read(&mut &[0u8, 0, 0, 0][..], 10).is_err());
        assert!(read(&mut &[0u8, 0, 0, 12, 1][..], 10).is_err());
        assert!(read(&mut &[0xffu8; 40][..], TO_BROKER_MAX).is_err());
        let mut full = vec![0, 0, 0, 11, 1];
        full.extend([7; 10]);
        assert_eq!(
            read(&mut full.as_slice(), 10)
                .unwrap()
                .unwrap()
                .payload
                .len(),
            10
        );
        assert!(write(&mut Vec::new(), 1, &[&[0; 11]], 10).is_err());
    }

    #[test]
    fn a_cut_message_is_an_error_not_an_end() {
        assert!(read(&mut &[0u8, 0][..], 10).is_err());
        assert!(read(&mut &[0u8, 0, 0, 5, 1, 2][..], 10).is_err());
    }

    #[test]
    fn picture_header_length_is_checked() {
        assert_eq!(
            split_picture(&[0, 2, b'{', b'}', 9]),
            Some((&b"{}"[..], &[9u8][..]))
        );
        assert_eq!(split_picture(&[0, 9, 1]), None);
        assert_eq!(split_picture(&[0]), None);
    }
}
