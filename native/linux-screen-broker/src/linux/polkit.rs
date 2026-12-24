//! Asks the person at the machine through polkit's own dialog.
use super::logind::system_bus;
use crate::approval::{self, Outcome, Permission};
use std::collections::HashMap;
use std::time::Duration;
use zbus::blocking::Connection;
use zbus::zvariant::Value;

/// The longest a question stays open.
pub const LONGEST: Duration = Duration::from_secs(120);
const MAY_ASK: u32 = 1;

/// A process, named so that a new process with the same number is not taken for it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Process {
    pub pid: u32,
    pub started: u64,
    pub uid: u32,
}

impl Process {
    pub fn read(pid: u32, uid: u32) -> Option<Self> {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        // The name in brackets may itself have brackets and spaces.
        let (_, fields) = stat.rsplit_once(')')?;
        let started = fields.split_whitespace().nth(19)?.parse().ok()?;
        Some(Self { pid, started, uid })
    }
}

fn call(
    method: &str,
    bus: &Connection,
    body: &(impl serde::Serialize + zbus::zvariant::DynamicType),
) -> zbus::Result<zbus::Message> {
    bus.call_method(
        Some("org.freedesktop.PolicyKit1"),
        "/org/freedesktop/PolicyKit1/Authority",
        Some("org.freedesktop.PolicyKit1.Authority"),
        method,
        body,
    )
}

/// One check: whether it is authorized, and whether a person could change that.
///
/// The subject is always a process. polkit 127 stops working when it is given a session.
fn check(
    bus: &Connection,
    subject: Process,
    action: &str,
    message: Option<&str>,
    cancel: &str,
) -> zbus::Result<(bool, bool)> {
    let named = HashMap::from([
        ("pid", Value::from(subject.pid)),
        ("start-time", Value::from(subject.started)),
        ("uid", Value::from(subject.uid as i32)),
    ]);
    let details: HashMap<&str, &str> = message
        .map(|text| ("polkit.message", text))
        .into_iter()
        .collect();
    let flags = if message.is_some() { MAY_ASK } else { 0 };
    let body = (("unix-process", named), action, details, flags, cancel);
    let reply = call("CheckAuthorization", bus, &body)?;
    let ((authorized, challenge, _),): ((bool, bool, HashMap<String, String>),) =
        reply.body().deserialize()?;
    Ok((authorized, challenge))
}

/// Whether polkit would approve without asking anyone.
pub fn is_silent(subject: Process, action: &str) -> zbus::Result<bool> {
    let bus = system_bus(Duration::from_secs(5))?;
    Ok(check(&bus, subject, action, None, "")?.0)
}

/// One question. It has its own connection, so that it can be cancelled from another thread.
#[derive(Clone)]
pub struct Question {
    bus: Connection,
}

const CANCEL: &str = "persi-screen";

impl Question {
    pub fn new() -> zbus::Result<Self> {
        Ok(Self {
            bus: system_bus(LONGEST + Duration::from_secs(10))?,
        })
    }

    /// Asks, and waits for the answer.
    pub fn ask(
        &self,
        subject: Process,
        permission: Permission,
        device: &str,
        short_id: &str,
    ) -> Outcome {
        let action = permission.action();
        let message = approval::message(permission, device, short_id);
        let outcome =
            check(&self.bus, subject, action, None, "").and_then(|(authorized, challenge)| {
                if let Some(outcome) = approval::first(authorized, challenge) {
                    return Ok(outcome);
                }
                check(&self.bus, subject, action, Some(&message), CANCEL)
                    .map(|(authorized, _)| approval::second(authorized))
            });
        outcome.unwrap_or_else(|error| {
            eprintln!("polkit: {error}");
            Outcome::Unavailable
        })
    }

    pub fn cancel(&self) {
        let _ = call("CancelCheckAuthorization", &self.bus, &(CANCEL,));
    }
}
