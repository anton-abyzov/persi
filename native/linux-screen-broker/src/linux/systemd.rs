//! What the broker needs from systemd.
use super::logind::system_bus;
use std::os::linux::net::SocketAddrExt;
use std::os::unix::net::{SocketAddr, UnixDatagram};
use std::time::{Duration, Instant};
use zbus::blocking::Connection;
use zbus::zvariant::{OwnedObjectPath, OwnedValue};

pub const UNIT: &str = "persi-screen-host.service";
const NAME: &str = "org.freedesktop.systemd1";
const MANAGER: &str = "org.freedesktop.systemd1.Manager";
const STARTING: Duration = Duration::from_secs(20);
/// Longer than the unit's `TimeoutStopSec`: stopping also locks what was unlocked.
const STOPPING: Duration = Duration::from_secs(75);

/// Tells the service manager something, like `READY=1`. Does nothing outside a service.
pub fn notify(state: &str) {
    let Ok(path) = std::env::var("NOTIFY_SOCKET") else {
        return;
    };
    let address = match path.strip_prefix('@') {
        Some(name) => SocketAddr::from_abstract_name(name),
        None => SocketAddr::from_pathname(&path),
    };
    if let (Ok(socket), Ok(address)) = (UnixDatagram::unbound(), address) {
        let _ = socket.send_to_addr(state.as_bytes(), &address);
    }
}

pub struct Systemd(Connection);

impl Systemd {
    pub fn connect() -> zbus::Result<Self> {
        system_bus(Duration::from_secs(30)).map(Self)
    }

    fn call(
        &self,
        method: &str,
        body: &(impl serde::Serialize + zbus::zvariant::DynamicType),
    ) -> zbus::Result<zbus::Message> {
        self.0.call_method(
            Some(NAME),
            "/org/freedesktop/systemd1",
            Some(MANAGER),
            method,
            body,
        )
    }

    /// `active`, `activating`, `failed` and so on.
    fn state(&self) -> zbus::Result<String> {
        let path: OwnedObjectPath = self.call("LoadUnit", &(UNIT,))?.body().deserialize()?;
        let reply = self.0.call_method(
            Some(NAME),
            &path,
            Some("org.freedesktop.DBus.Properties"),
            "Get",
            &("org.freedesktop.systemd1.Unit", "ActiveState"),
        )?;
        let value: OwnedValue = reply.body().deserialize()?;
        Ok(String::try_from(value)?)
    }

    fn wait(&self, wanted: &[&str], longest: Duration) -> Result<(), String> {
        let deadline = Instant::now() + longest;
        loop {
            let state = self.state().map_err(|error| error.to_string())?;
            if wanted.contains(&state.as_str()) {
                return Ok(());
            }
            if Instant::now() > deadline {
                return Err(format!("the service is {state}"));
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// Starts the service now and at every start of the machine.
    pub fn turn_on(&self) -> Result<(), String> {
        let steps = || -> zbus::Result<()> {
            self.call("EnableUnitFiles", &([UNIT].as_slice(), false, false))?;
            self.call("Reload", &())?;
            // A service that failed too often before would refuse to start.
            let _ = self.call("ResetFailedUnit", &(UNIT,));
            self.call("StartUnit", &(UNIT, "replace"))?;
            Ok(())
        };
        steps().map_err(|error| error.to_string())?;
        self.wait(&["active"], STARTING)
    }

    /// Never starts the service again by itself. One that runs goes on.
    pub fn forget(&self) -> zbus::Result<()> {
        self.call("DisableUnitFiles", &([UNIT].as_slice(), false))?;
        self.call("Reload", &())?;
        Ok(())
    }

    pub fn stop(&self) -> Result<(), String> {
        match self.call("StopUnit", &(UNIT, "replace")) {
            Err(zbus::Error::MethodError(name, _, _))
                if name.as_str() == "org.freedesktop.systemd1.NoSuchUnit" =>
            {
                Ok(())
            }
            Err(error) => Err(error.to_string()),
            Ok(_) => self.wait(&["inactive", "failed"], STOPPING),
        }
    }
}
