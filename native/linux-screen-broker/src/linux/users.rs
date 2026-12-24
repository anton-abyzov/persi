//! Accounts, as the system's own lookup tool gives them, so that directory users work too.
use crate::conf::{Entry, passwd_entry};
use std::process::{Command, Stdio};

fn look_up(key: &str) -> Option<Entry> {
    let output = Command::new("/usr/bin/getent")
        .args(["passwd", "--", key])
        .env_clear()
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8(output.stdout).ok()?;
    let mut lines = text.lines();
    let entry = passwd_entry(lines.next()?)?;
    lines.next().is_none().then_some(entry)
}

pub fn by_name(name: &str) -> Option<Entry> {
    look_up(name).filter(|entry| entry.name == name)
}

pub fn by_uid(uid: u32) -> Option<Entry> {
    look_up(&uid.to_string()).filter(|entry| entry.uid == uid)
}
