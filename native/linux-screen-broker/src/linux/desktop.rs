//! The socket for the enrolled user's own programs: the session agent, the windows and the settings.
use super::broker::Event;
use super::polkit::Process;
use super::seat::Seat;
use crate::desk::{self, CONNECTIONS_MAX, Lines, Role};
use crate::inbound::Id;
use crate::layout::Placed;
use crate::session::Who;
use rustix::net::{SendFlags, send, sockopt::socket_peercred};
use serde_json::{Map, Value};
use std::fs::Permissions;
use std::io::{self, Read};
use std::net::Shutdown;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::SyncSender;
use std::thread;
use std::time::Duration;

pub const SOCKET: &str = "/run/persi-screen/app.sock";
/// How long a new connection has to say what it is.
const HELLO: Duration = Duration::from_secs(5);

/// The program at the other end, checked when it connected.
#[derive(Clone, Debug)]
pub struct Peer {
    pub process: Process,
    /// The session that was on the display then.
    pub session: String,
}

pub struct Connection {
    pub role: Role,
    pub peer: Peer,
    /// The desktop's arrangement, which only an agent sends. Empty when it made no sense.
    pub layout: Option<Vec<Placed>>,
    stream: UnixStream,
}

pub enum News {
    Opened(Connection),
    Said(Map<String, Value>),
    Closed,
}

impl Connection {
    /// Sends one message without ever waiting. `false`: the program does not read and is let go.
    pub fn send(&self, message: &Map<String, Value>) -> bool {
        let Some(line) = desk::line(message) else {
            return false;
        };
        let flags = SendFlags::DONTWAIT | SendFlags::NOSIGNAL;
        send(&self.stream, &line, flags).is_ok_and(|sent| sent == line.len())
    }

    pub fn close(&self) {
        let _ = self.stream.shutdown(Shutdown::Both);
    }
}

fn peer(stream: &UnixStream, enrolled: u32) -> Option<Process> {
    let credentials = socket_peercred(stream).ok()?;
    let uid = credentials.uid.as_raw();
    let pid = u32::try_from(credentials.pid.as_raw_nonzero().get()).ok()?;
    if uid != enrolled {
        return None;
    }
    Process::read(pid, uid)
}

/// The session on the display, when it is the enrolled user's. The peer is not asked for its own:
/// desktops start programs under the user's service manager, outside of any session.
fn session(seat: &Seat) -> Option<String> {
    let now = seat.fresh().reading;
    now.session.filter(|_| now.who == Who::User)
}

/// Reads one connection until it ends. Returns quietly when it never became one.
fn serve(
    id: Id,
    mut stream: UnixStream,
    process: Process,
    seat: &Seat,
    events: &SyncSender<Event>,
) {
    let Some(session) = session(seat) else {
        return;
    };
    let mut lines = Lines::default();
    let mut bytes = [0u8; 4096];
    let mut open = false;
    if stream.set_read_timeout(Some(HELLO)).is_err() {
        return;
    }
    let tell = |news| events.send(Event::Desk(id, news)).is_ok();
    'reading: loop {
        let count = match stream.read(&mut bytes) {
            Ok(0) => break,
            Ok(count) => count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        let Ok(complete) = lines.push(&bytes[..count]) else {
            break;
        };
        for line in complete {
            let news = if open {
                desk::object(&line).map(News::Said)
            } else {
                let ours = stream.try_clone().ok();
                desk::hello(&line).zip(ours).map(|(role, stream)| {
                    News::Opened(Connection {
                        role,
                        peer: Peer {
                            process,
                            session: session.clone(),
                        },
                        layout: None,
                        stream,
                    })
                })
            };
            let Some(news) = news else {
                break 'reading;
            };
            if !open && stream.set_read_timeout(None).is_err() {
                break 'reading;
            }
            open = true;
            if !tell(news) {
                break 'reading;
            }
        }
    }
    let _ = stream.shutdown(Shutdown::Both);
    if open {
        tell(News::Closed);
    }
}

/// Opens the socket and serves whoever may connect.
pub fn listen(seat: &Arc<Seat>, enrolled: u32, events: &SyncSender<Event>) -> io::Result<()> {
    super::store::remove(Path::new(SOCKET))?;
    let listener = UnixListener::bind(SOCKET)?;
    // Everyone may connect. Who may stay is decided from what the kernel says of the peer.
    std::fs::set_permissions(SOCKET, Permissions::from_mode(0o666))?;
    let (seat, events) = (Arc::clone(seat), events.clone());
    thread::spawn(move || {
        let next = AtomicU64::new(1);
        let count = Arc::new(AtomicUsize::new(0));
        for stream in listener.incoming() {
            let Ok(stream) = stream else {
                thread::sleep(Duration::from_millis(200));
                continue;
            };
            let Some(process) = peer(&stream, enrolled) else {
                continue;
            };
            if count.load(Ordering::Acquire) >= CONNECTIONS_MAX {
                continue;
            }
            count.fetch_add(1, Ordering::AcqRel);
            let id = Id(next.fetch_add(1, Ordering::Relaxed));
            let (seat, events, count) = (Arc::clone(&seat), events.clone(), Arc::clone(&count));
            thread::spawn(move || {
                serve(id, stream, process, &seat, &events);
                count.fetch_sub(1, Ordering::AcqRel);
            });
        }
    });
    Ok(())
}
