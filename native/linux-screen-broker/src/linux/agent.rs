//! `agent`: runs in the desktop session, tells the broker how the displays are arranged, and starts
//! the windows program when the rules want it. It has no rights of its own.
use super::desktop::SOCKET;
use crate::conf;
use crate::desk::{Lines, object};
use crate::layout::Placed;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::thread;
use std::time::{Duration, Instant};
use zbus::blocking::{Connection, MessageIterator, connection::Builder};
use zbus::zvariant::OwnedValue;

const LOOK: Duration = Duration::from_secs(1);
/// What lasted this long worked: the next wait is a short one again.
const STEADY: Duration = Duration::from_secs(60);
/// The longest wait before the broker is tried again. It lets no agent in while another session is in
/// front, and after a remote sign-in the rules wait 45 seconds for the banner.
const AGAIN: Duration = Duration::from_secs(10);
/// How long the windows program has to end by itself.
const ENDING: Duration = Duration::from_secs(5);

const NAME: &str = "org.gnome.Mutter.DisplayConfig";
const OBJECT: &str = "/org/gnome/Mutter/DisplayConfig";

type Monitor = (String, String, String, String);
type Mode = (
    String,
    i32,
    i32,
    f64,
    f64,
    Vec<f64>,
    HashMap<String, OwnedValue>,
);
type Logical = (
    i32,
    i32,
    f64,
    u32,
    bool,
    Vec<Monitor>,
    HashMap<String, OwnedValue>,
);
type State = (
    u32,
    Vec<(Monitor, Vec<Mode>, HashMap<String, OwnedValue>)>,
    Vec<Logical>,
    HashMap<String, OwnedValue>,
);

enum Event {
    Line(Vec<u8>),
    Gone,
}

/// GNOME's arrangement. `None` on another desktop, where the broker does without.
fn arrangement(bus: &Connection) -> Option<Vec<Placed>> {
    let reply = bus
        .call_method(Some(NAME), OBJECT, Some(NAME), "GetCurrentState", &())
        .ok()?;
    let (_, _, logical, properties): State = reply.body().deserialize().ok()?;
    let mode = properties.get("layout-mode");
    let scaled = mode.and_then(|mode| u32::try_from(mode).ok()) == Some(1);
    let placed = logical
        .into_iter()
        .flat_map(|(x, y, scale, transform, primary, monitors, _)| {
            monitors.into_iter().map(move |(connector, ..)| Placed {
                connector,
                x,
                y,
                scale,
                transform,
                primary,
                logical: scaled,
            })
        });
    Some(placed.collect())
}

/// Sets `moved` whenever the arrangement changes.
fn follow_monitors(bus: &Connection, moved: Arc<AtomicBool>) -> zbus::Result<()> {
    let rule = zbus::MatchRule::builder()
        .msg_type(zbus::message::Type::Signal)
        .interface(NAME)?
        .member("MonitorsChanged")?
        .build();
    let signals = MessageIterator::for_match_rule(rule, bus, Some(8))?;
    thread::spawn(move || {
        for _ in signals.flatten() {
            moved.store(true, Ordering::Release);
        }
    });
    Ok(())
}

fn read_lines(mut stream: UnixStream, events: Sender<Event>) {
    thread::spawn(move || {
        let mut lines = Lines::default();
        let mut bytes = [0u8; 4096];
        while let Ok(count @ 1..) = stream.read(&mut bytes) {
            let Ok(complete) = lines.push(&bytes[..count]) else {
                break;
            };
            for line in complete {
                if events.send(Event::Line(line)).is_err() {
                    return;
                }
            }
        }
        let _ = events.send(Event::Gone);
    });
}

/// A broker that let go may have said why, so what it sent is still read before the end is seen.
fn say(stream: &mut UnixStream, message: &Value) {
    if stream.write_all(format!("{message}\n").as_bytes()).is_err() {
        let _ = stream.shutdown(std::net::Shutdown::Both);
    }
}

/// A wait that doubles each time, up to a minute.
struct Wait(Duration);

impl Wait {
    const FIRST: Duration = Duration::from_secs(1);

    fn new() -> Self {
        Self(Self::FIRST)
    }

    fn next(&mut self) -> Duration {
        let now = self.0;
        self.0 = (now * 2).min(Duration::from_secs(60));
        now
    }
}

/// The windows program, kept running while it is wanted. It inherits the desktop's own settings
/// (`DISPLAY`, `XAUTHORITY`, `WAYLAND_DISPLAY`, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`).
struct Windows {
    app: PathBuf,
    wanted: bool,
    child: Option<(Child, Instant)>,
    /// Asked to end, and when it is ended by force.
    ending: Option<(Child, Instant)>,
    wait: Wait,
    not_before: Instant,
}

impl Windows {
    fn new(app: &Path) -> Self {
        Self {
            app: app.to_owned(),
            wanted: false,
            child: None,
            ending: None,
            wait: Wait::new(),
            not_before: Instant::now(),
        }
    }

    fn tend(&mut self) {
        if let Some((child, until)) = &mut self.ending {
            if matches!(child.try_wait(), Ok(None)) {
                if Instant::now() > *until {
                    let _ = child.kill();
                }
                return;
            }
            self.ending = None;
        }
        if !self.wanted {
            return self.stop();
        }
        if let Some((child, started)) = &mut self.child {
            if matches!(child.try_wait(), Ok(None)) {
                return;
            }
            // One that ran for a while did not fail to start.
            if started.elapsed() > STEADY {
                self.wait = Wait::new();
            }
            self.child = None;
            self.not_before = Instant::now() + self.wait.next();
        }
        if Instant::now() < self.not_before {
            return;
        }
        let child = Command::new("/proc/self/exe")
            .arg("start-windows")
            .arg(&self.app)
            .arg(std::process::id().to_string())
            .stdin(Stdio::null())
            .spawn();
        match child {
            Ok(child) => self.child = Some((child, Instant::now())),
            Err(error) => {
                eprintln!("windows: {error}");
                self.not_before = Instant::now() + self.wait.next();
            }
        }
    }

    fn stop(&mut self) {
        if let Some((child, _)) = self.child.take() {
            let _ = rustix::process::kill_process(
                rustix::process::Pid::from_child(&child),
                rustix::process::Signal::TERM,
            );
            self.ending = Some((child, Instant::now() + ENDING));
        }
        self.wait = Wait::new();
        self.not_before = Instant::now();
    }
}

/// The `start-windows` step: becomes the windows program, which the kernel ends with the agent.
/// `agent` is the process that started this step. Returns only when it failed.
pub fn become_windows(app: &Path, agent: u32) -> io::Error {
    let ending = Some(rustix::process::Signal::TERM);
    if let Err(error) = rustix::process::set_parent_process_death_signal(ending) {
        return error.into();
    }
    // The agent may have ended just before that.
    if std::os::unix::process::parent_id() != agent {
        return io::Error::other("the agent is gone");
    }
    // At a sign-out the display goes first, and the windows program aborts on that. That is not a
    // fault to report to the person. The kernel starts no crash handler for 1; it does for 0.
    // Where this may not be set, a report is all that follows.
    let quiet = rustix::process::Rlimit {
        current: Some(1),
        maximum: Some(1),
    };
    let _ = rustix::process::setrlimit(rustix::process::Resource::Core, quiet);
    Command::new(app)
        .args(["--screen-share-windows", "--ozone-platform=x11"])
        .env_remove("ELECTRON_RUN_AS_NODE")
        .exec()
}

impl Drop for Windows {
    fn drop(&mut self) {
        self.wanted = false;
        self.stop();
        while self.ending.is_some() {
            self.tend();
            thread::sleep(Duration::from_millis(20));
        }
    }
}

/// After an update this program's file is another one. `None`: it is still the same. Otherwise the
/// new file, or nothing when it is gone.
fn replaced() -> Option<Option<PathBuf>> {
    let link = std::fs::read_link("/proc/self/exe").ok()?;
    let path = PathBuf::from(link.to_str()?.strip_suffix(" (deleted)")?);
    Some(path.exists().then_some(path))
}

/// Whether hosting is on for this user.
fn is_mine() -> bool {
    let text = std::fs::read_to_string(conf::PATH).ok();
    let conf = text.as_deref().and_then(conf::parse);
    conf.is_some_and(|conf| conf.uid == rustix::process::getuid().as_raw())
}

#[derive(PartialEq)]
enum Left {
    /// Another agent does the work.
    NotNeeded,
    Closed,
}

fn serve(
    stream: &mut UnixStream,
    inbox: &Receiver<Event>,
    bus: Option<&Connection>,
    moved: &AtomicBool,
    windows: &mut Windows,
) -> Left {
    moved.store(true, Ordering::Release);
    say(stream, &json!({"t": "hello", "v": 1, "role": "agent"}));
    let (mut wait, mut ask_at) = (Wait::new(), Instant::now());
    loop {
        if Instant::now() >= ask_at
            && let Some(bus) = bus
            && moved.swap(false, Ordering::AcqRel)
        {
            match arrangement(bus) {
                Some(displays) => {
                    wait = Wait::new();
                    say(stream, &json!({"t": "layout", "displays": displays}));
                }
                // The desktop may still be starting, or be one that does not tell.
                None => {
                    moved.store(true, Ordering::Release);
                    ask_at = Instant::now() + wait.next();
                }
            }
        }
        windows.tend();
        match inbox.recv_timeout(LOOK) {
            Ok(Event::Line(line)) => {
                let line = object(&line).unwrap_or_default();
                match line.get("t").and_then(Value::as_str) {
                    Some("windows_needed") => {
                        windows.wanted = line.get("on") == Some(&json!(true));
                    }
                    Some("not_needed") => return Left::NotNeeded,
                    _ => {}
                }
            }
            Ok(Event::Gone) | Err(RecvTimeoutError::Disconnected) => return Left::Closed,
            Err(RecvTimeoutError::Timeout) => {}
        }
    }
}

fn session_bus(moved: &Arc<AtomicBool>) -> Option<Connection> {
    let builder = Builder::session().ok()?;
    let bus = builder
        .method_timeout(Duration::from_secs(5))
        .build()
        .ok()?;
    follow_monitors(&bus, Arc::clone(moved)).ok()?;
    Some(bus)
}

/// Runs until the desktop session ends or this agent is not needed.
pub fn run(app: &Path) {
    let moved = Arc::new(AtomicBool::new(true));
    let mut bus = None;
    let mut wait = Wait::new();
    loop {
        if is_mine()
            && let Ok(mut stream) = UnixStream::connect(SOCKET)
            && let Ok(reading) = stream.try_clone()
        {
            if bus.as_ref().is_none_or(Connection::is_closed) {
                bus = session_bus(&moved);
            }
            let (events, inbox) = channel();
            read_lines(reading, events);
            let connected = Instant::now();
            let mut windows = Windows::new(app);
            let left = serve(&mut stream, &inbox, bus.as_ref(), &moved, &mut windows);
            let _ = stream.shutdown(std::net::Shutdown::Both);
            if left == Left::NotNeeded {
                return;
            }
            if connected.elapsed() > STEADY {
                wait = Wait::new();
            }
        }
        match replaced() {
            Some(Some(new)) => {
                let error = Command::new(new).args(std::env::args_os().skip(1)).exec();
                eprintln!("agent: {error}");
                return;
            }
            Some(None) => return,
            None => {}
        }
        thread::sleep(wait.next().min(AGAIN));
    }
}
