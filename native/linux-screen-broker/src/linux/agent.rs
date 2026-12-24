//! `agent`: runs in the desktop session, tells the broker how the displays are arranged, and starts
//! the windows program when the rules want it. It has no rights of its own.
use super::desktop::SOCKET;
use crate::conf;
use crate::desk::{Lines, object};
use crate::layout::Placed;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::thread;
use std::time::{Duration, Instant};
use zbus::blocking::{Connection, MessageIterator, connection::Builder};
use zbus::zvariant::OwnedValue;

const RETRY: Duration = Duration::from_secs(3);
const LOOK: Duration = Duration::from_secs(1);
/// A windows program that ends by itself is started again, but not in a tight loop.
const RESTART: Duration = Duration::from_secs(5);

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

fn say(stream: &mut UnixStream, message: &Value) -> bool {
    stream.write_all(format!("{message}\n").as_bytes()).is_ok()
}

/// The windows program, kept running while it is wanted.
struct Windows {
    app: PathBuf,
    wanted: bool,
    child: Option<Child>,
    started: Option<Instant>,
}

impl Windows {
    fn tend(&mut self) {
        if !self.wanted {
            return self.stop();
        }
        if let Some(child) = &mut self.child {
            if matches!(child.try_wait(), Ok(None)) {
                return;
            }
            self.child = None;
        }
        if self.started.is_some_and(|at| at.elapsed() < RESTART) {
            return;
        }
        self.started = Some(Instant::now());
        self.child = Command::new(&self.app)
            .args(["--screen-share-windows", "--ozone-platform=x11"])
            .stdin(Stdio::null())
            .spawn()
            .inspect_err(|error| eprintln!("windows: {error}"))
            .ok();
    }

    fn stop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        self.started = None;
    }
}

impl Drop for Windows {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Whether hosting is on for this user.
fn is_mine() -> bool {
    let text = std::fs::read_to_string(conf::PATH).ok();
    let conf = text.as_deref().and_then(conf::parse);
    conf.is_some_and(|conf| conf.uid == rustix::process::getuid().as_raw())
}

fn serve(
    stream: &mut UnixStream,
    inbox: &Receiver<Event>,
    bus: Option<&Connection>,
    moved: &AtomicBool,
    windows: &mut Windows,
) {
    moved.store(true, Ordering::Release);
    if !say(stream, &json!({"t": "hello", "v": 1, "role": "agent"})) {
        return;
    }
    loop {
        if moved.swap(false, Ordering::AcqRel)
            && let Some(displays) = bus.and_then(arrangement)
            && !say(stream, &json!({"t": "layout", "displays": displays}))
        {
            return;
        }
        windows.tend();
        match inbox.recv_timeout(LOOK) {
            Ok(Event::Line(line)) => {
                if let Some(line) = object(&line)
                    && line.get("t") == Some(&json!("windows_needed"))
                {
                    windows.wanted = line.get("on") == Some(&json!(true));
                }
            }
            Ok(Event::Gone) | Err(RecvTimeoutError::Disconnected) => return,
            Err(RecvTimeoutError::Timeout) => {}
        }
    }
}

/// Runs until the desktop session ends.
pub fn run(app: &Path) -> ! {
    let bus = Builder::session()
        .and_then(|builder| builder.method_timeout(Duration::from_secs(5)).build())
        .ok();
    let moved = Arc::new(AtomicBool::new(true));
    if let Some(bus) = &bus {
        let _ = follow_monitors(bus, Arc::clone(&moved));
    }
    loop {
        if is_mine()
            && let Ok(mut stream) = UnixStream::connect(SOCKET)
            && let Ok(reading) = stream.try_clone()
        {
            let (events, inbox) = channel();
            read_lines(reading, events);
            let mut windows = Windows {
                app: app.to_owned(),
                wanted: false,
                child: None,
                started: None,
            };
            serve(&mut stream, &inbox, bus.as_ref(), &moved, &mut windows);
            let _ = stream.shutdown(std::net::Shutdown::Both);
        }
        thread::sleep(RETRY);
    }
}
