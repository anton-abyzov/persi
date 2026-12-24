//! The main loop. It alone decides: every other thread only brings it news or does one piece of
//! work for it.
use super::capture::Capture;
use super::desktop::{self, Connection, News};
use super::link::{self, Link};
use super::locker::{self, Done, SETTLE, Work};
use super::logind::Logind;
use super::pads::{Nudger, Pads, caps_light};
use super::polkit;
use super::seat::Seat;
use super::store::{ArmedFile, AttemptsFile};
use super::systemd::{Systemd, notify};
use super::{setup, users};
use crate::approval::Outcome;
use crate::armed::Armed;
use crate::conf::{self, Conf};
use crate::control::{Effect, Run, World};
use crate::desk::Role;
use crate::frame::{self, Frame};
use crate::gate;
use crate::inbound::{self, Id, Inbound, Question};
use crate::layout::{self, Layout, Output, Placed};
use crate::session::{Reading, Snapshot, Who};
use crate::unlock::{self, Checked, Reason, Secret};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::Path;
use std::process::Child;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, sync_channel};
use std::thread;
use std::time::{Duration, Instant};

const TICK: Duration = Duration::from_millis(250);
const READ_SEAT: Duration = Duration::from_secs(1);
const NUDGE: Duration = Duration::from_secs(10);
const ALIVE: Duration = Duration::from_secs(5);
/// How long a sign-in may still follow what was typed at the login screen in a run that ended.
const SIGN_IN: Duration = Duration::from_secs(60);
const LOCK_PATIENCE: Duration = Duration::from_secs(30);
const LOCK_AGAIN: Duration = Duration::from_secs(5);
/// At the end of the process the unit's stop step tries again, so this one need not wait long.
const LAST_LOCK: Duration = Duration::from_secs(5);
/// The viewer waits 2 seconds for a lock it asked for, but it must not fail while it is under way.
const RELOCK: Duration = Duration::from_secs(5);
const PLACED_MAX: usize = 16;

pub enum Event {
    Rules(Frame, Instant),
    RulesGone,
    Outputs(Vec<Output>),
    Desk(u32, News),
    Answered(Outcome),
    /// Something finished or changed that the loop looks at anyway.
    Wake,
}

/// Why the loop ended.
enum End {
    /// Hosting was turned off.
    Off,
    Fault(String),
}

enum Job {
    /// Checking a password for this session.
    Check(String),
    Unlock,
    Relock,
    /// Locking after a run.
    LockAfter,
}

struct Asked {
    id: Id,
    conn: u32,
    session: String,
    since: Instant,
    question: polkit::Question,
}

struct Awake {
    nudger: Nudger,
    _inhibitor: Option<zbus::zvariant::OwnedFd>,
    last: Instant,
}

struct Broker {
    link: Link,
    seat: Arc<Seat>,
    capture: Capture,
    events: SyncSender<Event>,
    run: Option<(Run, Pads)>,
    work: Option<(Job, Work)>,
    /// When an unlock was asked for that was not seen to happen.
    unsettled: Option<Instant>,
    leave_unlocked: bool,
    armed: ArmedFile,
    attempts: AttemptsFile,
    desk: HashMap<u32, Connection>,
    /// `None` until the displays were looked at once.
    outputs: Option<Vec<Output>>,
    layout: Layout,
    told_layout: Option<Value>,
    told_session: Option<Value>,
    question: Option<Asked>,
    keep_awake: bool,
    awake: Option<Awake>,
    awake_tried: Option<Instant>,
    run_ended: Instant,
    locked_last: Option<Instant>,
    read_last: Instant,
    alive_last: Instant,
}

fn host_name() -> String {
    let name = std::fs::read_to_string("/proc/sys/kernel/hostname").unwrap_or_default();
    name.trim().to_owned()
}

fn enrolled() -> Result<Conf, String> {
    let text = std::fs::read_to_string(conf::PATH).map_err(|error| error.to_string())?;
    let conf = conf::parse(&text).ok_or("the enrolled user's file is not valid")?;
    match users::by_name(&conf.user) {
        Some(entry) if entry.uid == conf.uid => Ok(conf),
        _ => Err("the enrolled user is not an account here".into()),
    }
}

/// Runs the service. Returns the exit code: 0 only when hosting was turned off.
pub fn run(app: &Path, rules: &Path) -> u8 {
    match start(app, rules) {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("{error}");
            1
        }
    }
}

fn start(app: &Path, rules: &Path) -> Result<(), String> {
    let text = |error: std::io::Error| error.to_string();
    if !rustix::process::geteuid().is_root() {
        return Err("only root can run the broker".into());
    }
    let nothing = rustix::process::Rlimit {
        current: Some(0),
        maximum: Some(0),
    };
    rustix::process::setrlimit(rustix::process::Resource::Core, nothing)
        .map_err(|error| error.to_string())?;
    let conf = enrolled()?;
    let service = users::by_name("persi-screen")
        .filter(|entry| entry.uid != 0 && entry.gid != 0 && entry.uid != conf.uid)
        .ok_or("the service's own account is missing")?;
    let bus = |error: zbus::Error| format!("system bus: {error}");
    let logind = Logind::connect().map_err(bus)?;
    let (events, inbox) = sync_channel(256);
    let waker = events.clone();
    let wake = Box::new(move || drop(waker.try_send(Event::Wake)));
    let seat = Seat::new(logind, conf.uid, wake);
    let snapshot = seat.fresh();
    seat.follow().map_err(bus)?;

    let (child, link, stream) =
        link::start_rules(app, rules, service.uid, service.gid).map_err(text)?;
    link.json(
        frame::HELLO,
        &json!({"v": 1, "uid": conf.uid, "user": conf.user, "hostname": host_name()}),
    );
    listen_to_rules(stream, events.clone());
    desktop::listen(&seat, conf.uid, &events).map_err(text)?;
    let capture = Capture::start(Arc::clone(&seat), link.clone(), events.clone());
    let now = Instant::now();
    let mut broker = Broker {
        link,
        seat,
        capture,
        events,
        run: None,
        work: None,
        unsettled: Some(now),
        leave_unlocked: false,
        armed: ArmedFile::open(),
        attempts: AttemptsFile::open(),
        desk: HashMap::new(),
        outputs: None,
        layout: Layout::default(),
        told_layout: None,
        told_session: None,
        question: None,
        keep_awake: false,
        awake: None,
        awake_tried: None,
        run_ended: now,
        locked_last: None,
        read_last: now,
        alive_last: now,
    };
    broker.tell_session(&snapshot);
    notify("READY=1");
    let end = broker.serve(&inbox);
    broker.finish(child, end)
}

fn listen_to_rules(mut stream: std::os::unix::net::UnixStream, events: SyncSender<Event>) {
    thread::spawn(move || {
        while let Some(frame) = link::next(&mut stream) {
            if events.send(Event::Rules(frame, Instant::now())).is_err() {
                return;
            }
        }
        let _ = events.send(Event::RulesGone);
    });
}

impl Broker {
    fn serve(&mut self, inbox: &Receiver<Event>) -> End {
        loop {
            let step = match inbox.recv_timeout(TICK) {
                Ok(event) => self.take(event),
                Err(RecvTimeoutError::Timeout) => Ok(()),
                Err(RecvTimeoutError::Disconnected) => Err(End::Fault("no events".into())),
            };
            if let Err(end) = step.and_then(|()| self.tend()) {
                return end;
            }
        }
    }

    fn take(&mut self, event: Event) -> Result<(), End> {
        match event {
            Event::Rules(frame, at) => {
                let message = inbound::parse(&frame).map_err(|bad| {
                    End::Fault(format!(
                        "the rules sent a bad message of type {:#04x}",
                        bad.0
                    ))
                })?;
                drop(frame);
                return self.obey(message, at);
            }
            Event::RulesGone => return Err(End::Fault("the rules went away".into())),
            Event::Outputs(outputs) => {
                self.outputs = Some(outputs);
                self.arrange();
            }
            Event::Desk(id, news) => self.desk_news(id, news),
            Event::Answered(outcome) => self.answered(outcome),
            Event::Wake => {}
        }
        Ok(())
    }

    fn obey(&mut self, message: Inbound, at: Instant) -> Result<(), End> {
        match message {
            Inbound::OpenRun => self.open_run()?,
            Inbound::Command(line) => self.command(&line, at),
            Inbound::Unlock(secret) => self.unlock(secret),
            Inbound::CloseRun => self.end_run(),
            Inbound::Picture(ask) => self.capture.picture(ask),
            Inbound::KeepAwake(on) => {
                self.keep_awake = on;
                // Asking again wakes the display again.
                if let Some(awake) = &mut self.awake {
                    awake.nudger.nudge();
                    awake.last = Instant::now();
                }
            }
            Inbound::Ask(question) => self.ask(question),
            Inbound::CancelAsk(id) => {
                if let Some(asked) = self.question.as_ref().filter(|asked| asked.id == id) {
                    asked.question.cancel();
                }
            }
            Inbound::TurnOff => return Err(End::Off),
            Inbound::DeskMessage(id, data) => {
                if self.desk.get(&id).is_some_and(|conn| !conn.send(&data)) {
                    self.drop_connection(id);
                }
            }
            Inbound::DeskClose(id) => {
                if let Some(connection) = self.desk.remove(&id) {
                    connection.close();
                    self.left(id);
                }
            }
        }
        Ok(())
    }

    /// What has to happen without anyone asking.
    fn tend(&mut self) -> Result<(), End> {
        let now = Instant::now();
        if now.duration_since(self.read_last) >= READ_SEAT {
            self.read_last = now;
            if self.seat.logind.bus().is_closed() {
                return Err(End::Fault("the system bus went away".into()));
            }
            self.seat.fresh();
        }
        if self.seat.take_change() {
            self.session_changed();
        }
        if self.work.as_ref().is_some_and(|(_, work)| work.finished())
            && let Some((job, work)) = self.work.take()
        {
            self.worked(&job, work.result());
        }
        if self.run.as_ref().is_some_and(|(run, _)| run.silent(now)) {
            self.end_run();
        }
        if let Some(asked) = &self.question
            && now.duration_since(asked.since) > polkit::LONGEST
        {
            asked.question.cancel();
        }
        self.stay_awake(now);
        self.lock_what_is_armed(now);
        if now.duration_since(self.alive_last) >= ALIVE {
            self.alive_last = now;
            // A graphics driver that hangs takes only its thread with it: then systemd starts over.
            if self.capture.alive() {
                notify("WATCHDOG=1");
            }
        }
        let snapshot = self.seat.last();
        self.tell_session(&snapshot);
        Ok(())
    }

    // The session.

    fn session_changed(&mut self) {
        let snapshot = self.seat.last();
        let reading = snapshot.reading.clone();
        // A sign-in after something was typed at the login screen from another device.
        if reading.who == Who::User
            && self.armed.get() == Some(&Armed::Login)
            && let Some(id) = &reading.session
        {
            self.arm(Armed::Session(id.clone()));
            if let Some((run, _)) = &mut self.run {
                run.used_login = false;
            }
        }
        self.capture.look();
        self.with_run(|run, pads, say| run.observe(&reading, pads, say));
        if !gate::wake_allowed(&reading) {
            self.awake = None;
        }
        self.arrange();
        self.tell_session(&snapshot);
    }

    fn tell_session(&mut self, snapshot: &Snapshot) {
        let message = snapshot.message(self.armed.get().is_some());
        if self.told_session.as_ref() != Some(&message) {
            self.link.json(frame::SESSION, &message);
            self.told_session = Some(message);
        }
    }

    fn arrange(&mut self) {
        let Some(outputs) = &self.outputs else {
            return;
        };
        let session = self.seat.last().reading.session;
        let placed = self
            .desk
            .values()
            .filter(|conn| Some(&conn.peer.session) == session.as_ref())
            .find_map(|conn| conn.layout.as_deref());
        self.layout = layout::arrange(outputs, placed);
        let message = self.layout.message();
        if self.told_layout.as_ref() != Some(&message) {
            self.link.json(frame::DISPLAYS, &message);
            self.told_layout = Some(message);
        }
    }

    // The control run.

    fn say(&self, line: &Value) {
        self.link.json(frame::LINE, line);
    }

    fn with_run<T>(
        &mut self,
        act: impl FnOnce(&mut Run, &mut Pads, &mut Vec<Value>) -> T,
    ) -> Option<T> {
        let (run, pads) = self.run.as_mut()?;
        let mut lines = Vec::new();
        let result = act(run, pads, &mut lines);
        for line in &lines {
            self.say(line);
        }
        Some(result)
    }

    fn open_run(&mut self) -> Result<(), End> {
        if self.run.is_some() {
            return Err(End::Fault("a second control run was opened".into()));
        }
        match Pads::open() {
            Ok(pads) => {
                self.run = Some((Run::new(Instant::now()), pads));
                self.say(&Run::ready());
            }
            Err(error) => {
                eprintln!("no input devices: {error}");
                self.link.json(frame::RUN_ENDED, &json!({"code": 1}));
            }
        }
        Ok(())
    }

    fn command(&mut self, line: &Map<String, Value>, at: Instant) {
        if self.run.is_none() {
            return;
        }
        let reading = self.seat.fresh().reading;
        if self.seat.take_change() {
            self.session_changed();
        }
        let (extent, busy) = (self.layout.extent, self.work.is_some());
        let effect = self.with_run(|run, pads, say| {
            let world = World {
                reading: &reading,
                extent,
                caps: caps_light(),
                busy,
                now: Instant::now(),
            };
            run.handle(line, at, &world, pads, say)
        });
        let used_login = self.run.as_ref().is_some_and(|(run, _)| run.used_login);
        if used_login && reading.who == Who::Greeter && !self.arm_login() {
            // What cannot be undone later must not be done.
            if let Some((run, _)) = &mut self.run {
                run.config.login = false;
            }
        }
        match effect.flatten() {
            Some(Effect::Relock) => self.relock(&reading),
            Some(Effect::LeaveUnlocked) => {
                self.leave_unlocked = true;
                self.settle_leaving();
            }
            Some(Effect::Configured) | None => {}
        }
    }

    /// Lets go of everything and ends the run. What was unlocked is locked by `tend`.
    fn end_run(&mut self) {
        let Some((mut run, mut pads)) = self.run.take() else {
            return;
        };
        run.release(&mut pads);
        // Dropping the devices lets go of anything that was missed.
        drop(pads);
        self.link.json(frame::RUN_ENDED, &json!({"code": 0}));
        self.stop_unlocking(None);
        let reading = self.seat.fresh().reading;
        if run.config.relock_on_exit
            && reading.user_unlocked()
            && let Some(id) = reading.session
        {
            self.arm(Armed::Session(id));
        }
        self.run_ended = Instant::now();
        self.locked_last = None;
    }

    // Unlocking and locking.

    fn arm(&mut self, armed: Armed) -> bool {
        self.armed
            .arm(armed)
            .inspect_err(|error| eprintln!("cannot arm: {error}"))
            .is_ok()
    }

    fn arm_login(&mut self) -> bool {
        // An unlocked session behind the login screen keeps its place: it is the one to lock.
        self.armed.get().is_some() || self.arm(Armed::Login)
    }

    fn waker(&self) -> impl Fn() + Send + 'static {
        let events = self.events.clone();
        move || drop(events.try_send(Event::Wake))
    }

    /// Whether this run may unlock this session now.
    fn may_unlock(&self, reading: &Reading) -> bool {
        self.run
            .as_ref()
            .is_some_and(|(run, _)| gate::unlock_allowed(reading, &run.config))
    }

    fn unlock(&mut self, secret: Option<Secret>) {
        if self.run.is_none() {
            return;
        }
        if let Some((run, _)) = &mut self.run {
            run.heard(Instant::now());
        }
        let reading = self.seat.fresh().reading;
        let refused = if secret.is_none() {
            Some(Reason::Malformed)
        } else if !self.may_unlock(&reading) {
            Some(Reason::NotLockScreen)
        } else if self.work.is_some() {
            Some(Reason::Busy)
        } else if !self.attempts.allowed() {
            Some(Reason::Unavailable)
        } else {
            None
        };
        match (refused, secret, reading.session) {
            (None, Some(secret), Some(session)) => {
                let work = Work::check(&self.seat, self.waker(), secret);
                self.work = Some((Job::Check(session), work));
            }
            (reason, ..) => {
                let reason = reason.unwrap_or(Reason::NotLockScreen);
                self.say(&unlock::reply(Err(reason)));
            }
        }
    }

    fn worked(&mut self, job: &Job, done: Option<Done>) {
        match (job, done) {
            (Job::Check(session), Some(Done::Checked(checked))) => {
                self.attempts.record(checked);
                match checked {
                    Checked::Right => self.unlock_now(session),
                    Checked::Wrong => self.say(&unlock::reply(Err(Reason::WrongPassword))),
                    Checked::Unavailable => self.say(&unlock::reply(Err(Reason::Unavailable))),
                }
            }
            (Job::Unlock, Some(Done::Unlocked(result))) => {
                if result.is_ok() {
                    self.unsettled = None;
                }
                self.say(&unlock::reply(result));
            }
            (Job::Relock | Job::LockAfter, Some(Done::Locked(ok))) => {
                if ok {
                    self.armed.disarm();
                    self.unsettled = None;
                } else {
                    eprintln!("the session could not be locked");
                }
                if matches!(job, Job::Relock) {
                    self.say(&json!({"t": "relocked", "ok": ok}));
                }
            }
            // The thread broke. Nothing was confirmed.
            (Job::Relock, _) => self.say(&json!({"t": "relocked", "ok": false})),
            (Job::LockAfter, _) => {}
            (Job::Check(_) | Job::Unlock, _) => {
                self.say(&unlock::reply(Err(Reason::Unavailable)));
            }
        }
        self.settle_leaving();
    }

    /// The password was right. Everything else is looked at again before the lock is opened.
    fn unlock_now(&mut self, session: &str) {
        let now = self.seat.fresh();
        let same = locker::is_locked_on_display(&now, session);
        if !same || !self.may_unlock(&now.reading) {
            return self.say(&unlock::reply(Err(Reason::NotLockScreen)));
        }
        if !self.arm(Armed::Session(session.to_owned())) {
            return self.say(&unlock::reply(Err(Reason::Unavailable)));
        }
        self.tell_session(&now);
        self.unsettled = Some(Instant::now());
        let work = Work::unlock(&self.seat, self.waker(), session.to_owned());
        self.work = Some((Job::Unlock, work));
    }

    /// Stops an unlock that is under way, and says so when a reason is given.
    fn stop_unlocking(&mut self, reason: Option<Reason>) {
        if !matches!(self.work, Some((Job::Check(_) | Job::Unlock, _))) {
            return;
        }
        let Some((_, work)) = self.work.take() else {
            return;
        };
        if let Some(Done::Checked(checked)) = work.cancel() {
            self.attempts.record(checked);
        }
        if let Some(reason) = reason {
            self.say(&unlock::reply(Err(reason)));
        }
    }

    /// How long a lock has to hold: an unlock that was not seen to happen may still arrive.
    fn settle(&self) -> Duration {
        match self.unsettled {
            Some(_) => SETTLE,
            None => Duration::ZERO,
        }
    }

    fn relock(&mut self, reading: &Reading) {
        self.stop_unlocking(Some(Reason::StillLocked));
        self.leave_unlocked = false;
        if let Some((job, _)) = &mut self.work {
            // Already locking: this answer goes to the one who asked.
            *job = Job::Relock;
            return;
        }
        let session = match self.armed.get() {
            Some(Armed::Session(id)) => Some(id.clone()),
            _ => reading.session.clone().filter(|_| reading.who == Who::User),
        };
        let Some(session) = session else {
            return self.say(&json!({"t": "relocked", "ok": false}));
        };
        let settle = self.settle();
        let work = Work::lock(&self.seat, self.waker(), session, RELOCK, settle);
        self.work = Some((Job::Relock, work));
    }

    /// Forgets what was armed, once nothing is under way that could change it.
    fn settle_leaving(&mut self) {
        if self.leave_unlocked && self.work.is_none() {
            self.leave_unlocked = false;
            self.armed.disarm();
            self.say(&json!({"t": "left_unlocked"}));
        }
    }

    /// Locks what a run that is over left open. Tried until it worked.
    fn lock_what_is_armed(&mut self, now: Instant) {
        if self.run.is_some() || self.work.is_some() {
            return;
        }
        self.leave_unlocked = false;
        let waiting = |at: Instant| now.duration_since(at) < LOCK_AGAIN;
        match self.armed.get() {
            Some(Armed::Session(id)) if !self.locked_last.is_some_and(waiting) => {
                let id = id.clone();
                self.locked_last = Some(now);
                let settle = self.settle();
                let work = Work::lock(&self.seat, self.waker(), id, LOCK_PATIENCE, settle);
                self.work = Some((Job::LockAfter, work));
            }
            // Nobody signed in after all.
            Some(Armed::Login) if now.duration_since(self.run_ended) > SIGN_IN => {
                self.armed.disarm();
            }
            _ => {}
        }
    }

    // Keeping the display awake.

    fn stay_awake(&mut self, now: Instant) {
        if !self.keep_awake {
            self.awake = None;
            self.awake_tried = None;
            return;
        }
        if let Some(awake) = &mut self.awake {
            if now.duration_since(awake.last) >= NUDGE
                && gate::wake_allowed(&self.seat.fresh().reading)
            {
                awake.nudger.nudge();
                awake.last = now;
            }
            return;
        }
        let tried = self.awake_tried;
        if tried.is_some_and(|at| now.duration_since(at) < NUDGE)
            || !gate::wake_allowed(&self.seat.fresh().reading)
        {
            return;
        }
        match Nudger::open() {
            Ok(mut nudger) => {
                nudger.nudge();
                self.awake = Some(Awake {
                    nudger,
                    _inhibitor: self.seat.logind.keep_awake(),
                    last: now,
                });
            }
            Err(error) => {
                eprintln!("cannot wake the display: {error}");
                self.awake_tried = Some(now);
            }
        }
    }

    // Asking a person.

    fn ask(&mut self, question: Question) {
        let answer = |outcome: Outcome| json!({"id": question.id, "result": outcome.name()});
        let unavailable = answer(Outcome::Unavailable);
        let reading = self.seat.fresh().reading;
        let agent = self
            .desk
            .iter()
            .find(|(_, conn)| {
                conn.role == Role::Agent && Some(&conn.peer.session) == reading.session.as_ref()
            })
            .map(|(id, conn)| (*id, conn.peer.clone()));
        let (None, true, Some((conn, peer)), Ok(asker)) = (
            &self.question,
            reading.who == Who::User,
            agent,
            polkit::Question::new(),
        ) else {
            return self.link.json(frame::ANSWER, &unavailable);
        };
        self.question = Some(Asked {
            id: question.id.clone(),
            conn,
            session: peer.session,
            since: Instant::now(),
            question: asker.clone(),
        });
        let events = self.events.clone();
        thread::spawn(move || {
            let Question {
                action,
                device,
                short_id,
                ..
            } = question;
            let outcome = asker.ask(peer.process, action, &device, &short_id);
            let _ = events.send(Event::Answered(outcome));
        });
    }

    fn answered(&mut self, outcome: Outcome) {
        let Some(asked) = self.question.take() else {
            return;
        };
        // Someone else's session is on the display now, or the agent that was asked is gone.
        let reading = self.seat.fresh().reading;
        let same = reading.who == Who::User
            && reading.session.as_ref() == Some(&asked.session)
            && self.desk.contains_key(&asked.conn);
        let outcome = match outcome {
            Outcome::Approved if !same => Outcome::Denied,
            other => other,
        };
        self.link.json(
            frame::ANSWER,
            &json!({"id": asked.id, "result": outcome.name()}),
        );
    }

    // The desktop user's programs.

    fn desk_news(&mut self, id: u32, news: News) {
        match news {
            News::Opened(connection) => {
                let role = connection.role.name();
                self.desk.insert(id, connection);
                self.link
                    .json(frame::DESK_OPEN, &json!({"conn": id, "role": role}));
            }
            News::Said(mut data) => {
                let Some(connection) = self.desk.get_mut(&id) else {
                    return;
                };
                if connection.role == Role::Agent && data.get("t") == Some(&json!("layout")) {
                    let displays = data.remove("displays").unwrap_or_default();
                    let placed: Option<Vec<Placed>> = serde_json::from_value(displays).ok();
                    connection.layout = placed.filter(|list| list.len() <= PLACED_MAX);
                    return self.arrange();
                }
                let message = json!({"conn": id, "data": data});
                self.link.json(frame::DESK_MESSAGE, &message);
            }
            News::Closed => self.drop_connection(id),
        }
    }

    fn drop_connection(&mut self, id: u32) {
        if let Some(connection) = self.desk.remove(&id) {
            connection.close();
            self.link.json(frame::DESK_CLOSED, &json!({"conn": id}));
            self.left(id);
        }
    }

    /// After a connection is gone.
    fn left(&mut self, id: u32) {
        if let Some(asked) = self.question.as_ref().filter(|asked| asked.conn == id) {
            asked.question.cancel();
        }
        self.arrange();
    }

    /// The end of the process, whatever led to it: lets go, locks, and stops the rules.
    fn finish(mut self, mut child: Child, end: End) -> Result<(), String> {
        notify("STOPPING=1");
        self.end_run();
        self.awake = None;
        if let Some(asked) = &self.question {
            asked.question.cancel();
        }
        if let Some((_, work)) = self.work.take() {
            work.cancel();
        }
        let _ = self.seat.fresh();
        if let Some(Armed::Session(id)) = self.armed.get().cloned() {
            let never = AtomicBool::new(false);
            if locker::lock(&self.seat, &id, LAST_LOCK, self.settle(), &never) {
                self.armed.disarm();
            }
        }
        self.link.close();
        let _ = child.kill();
        let _ = child.wait();
        match end {
            End::Fault(why) => Err(why),
            End::Off => {
                // Both are tried. Without the first file the service does not start either.
                let removed = setup::forget_user().map_err(|error| error.to_string());
                let forgotten = Systemd::connect().and_then(|systemd| systemd.forget());
                removed.and(forgotten.map_err(|error| error.to_string()))
            }
        }
    }
}
