//! logind on the system bus: the only source for whose session is on the display.
use crate::session::Facts;
use std::collections::HashMap;
use std::time::Duration;
use zbus::blocking::Connection;
use zbus::blocking::connection::Builder;
use zbus::zvariant::{OwnedFd, OwnedObjectPath, OwnedValue};

const NAME: &str = "org.freedesktop.login1";
const ROOT: &str = "/org/freedesktop/login1";
const MANAGER: &str = "org.freedesktop.login1.Manager";
const PROPERTIES: &str = "org.freedesktop.DBus.Properties";
/// Nothing on this bus may hold up the broker for longer.
const PATIENCE: Duration = Duration::from_secs(3);

type Properties = HashMap<String, OwnedValue>;

#[derive(Clone)]
pub struct Logind {
    bus: Connection,
}

fn text(properties: &Properties, name: &str) -> Option<String> {
    String::try_from(properties.get(name)?.try_clone().ok()?).ok()
}

fn facts(properties: &Properties) -> Option<Facts> {
    let user = properties.get("User")?.try_clone().ok()?;
    let (uid, _): (u32, OwnedObjectPath) = user.try_into().ok()?;
    Some(Facts {
        id: text(properties, "Id")?,
        uid,
        class: text(properties, "Class")?,
        kind: text(properties, "Type")?,
        service: text(properties, "Service")?,
        active: bool::try_from(properties.get("Active")?).ok()?,
        vt: u32::try_from(properties.get("VTNr")?).ok()?,
        locked: properties
            .get("LockedHint")
            .and_then(|value| bool::try_from(value).ok()),
    })
}

/// The system bus, with a limit on every call.
pub fn system_bus(patience: Duration) -> zbus::Result<Connection> {
    Builder::system()?.method_timeout(patience).build()
}

impl Logind {
    pub fn connect() -> zbus::Result<Self> {
        Ok(Self {
            bus: system_bus(PATIENCE)?,
        })
    }

    pub fn bus(&self) -> &Connection {
        &self.bus
    }

    fn call<B, R>(&self, method: &str, body: &B) -> zbus::Result<R>
    where
        B: serde::Serialize + zbus::zvariant::DynamicType,
        R: for<'d> zbus::zvariant::DynamicDeserialize<'d>,
    {
        let reply = self
            .bus
            .call_method(Some(NAME), ROOT, Some(MANAGER), method, body)?;
        reply.body().deserialize()
    }

    fn all(&self, path: &OwnedObjectPath, interface: &str) -> zbus::Result<Properties> {
        let reply = self.bus.call_method(
            Some(NAME),
            path,
            Some(PROPERTIES),
            "GetAll",
            &(format!("{NAME}.{interface}"),),
        )?;
        reply.body().deserialize()
    }

    /// The session that is on the display now.
    pub fn on_display(&self) -> Option<Facts> {
        let seat: OwnedObjectPath = self.call("GetSeat", &("seat0",)).ok()?;
        let seat = self.all(&seat, "Seat").ok()?;
        let active = seat.get("ActiveSession")?.try_clone().ok()?;
        let (id, path): (String, OwnedObjectPath) = active.try_into().ok()?;
        if id.is_empty() {
            return None;
        }
        facts(&self.all(&path, "Session").ok()?).filter(|facts| facts.id == id)
    }

    /// A session by name. `Ok(None)` when it has ended.
    pub fn session(&self, id: &str) -> zbus::Result<Option<Facts>> {
        let path: OwnedObjectPath = match self.call("GetSession", &(id,)) {
            Ok(path) => path,
            Err(zbus::Error::MethodError(name, _, _))
                if name.as_str() == "org.freedesktop.login1.NoSuchSession" =>
            {
                return Ok(None);
            }
            Err(error) => return Err(error),
        };
        Ok(facts(&self.all(&path, "Session")?))
    }

    pub fn lock(&self, id: &str) -> zbus::Result<()> {
        self.call("LockSession", &(id,))
    }

    pub fn unlock(&self, id: &str) -> zbus::Result<()> {
        self.call("UnlockSession", &(id,))
    }

    /// The session a process belongs to. Programs that the user's service manager starts belong
    /// to no session: for those it is the user's session on the display.
    pub fn session_of(&self, pid: u32, uid: u32) -> Option<String> {
        if let Ok(path) = self.call::<_, OwnedObjectPath>("GetSessionByPID", &(pid,)) {
            return text(&self.all(&path, "Session").ok()?, "Id");
        }
        let groups = std::fs::read_to_string(format!("/proc/{pid}/cgroup")).ok()?;
        if !groups.contains(&format!("/user@{uid}.service/")) {
            return None;
        }
        let path: OwnedObjectPath = self.call("GetUser", &(uid,)).ok()?;
        let display = self.all(&path, "User").ok()?;
        let display = display.get("Display")?.try_clone().ok()?;
        let (id, _): (String, OwnedObjectPath) = display.try_into().ok()?;
        (!id.is_empty()).then_some(id)
    }

    /// Keeps the machine from sleeping or blanking until the result is dropped.
    pub fn keep_awake(&self) -> Option<OwnedFd> {
        let why = (
            "idle:sleep",
            "Persi",
            "This screen is being shared",
            "block",
        );
        self.call("Inhibit", &why).ok()
    }
}
