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
use crate::approval::{self, Outcome};
use crate::conf::{self, Conf};
use crate::control::{Effect, Run, World, may_sign_in};
use crate::desk::Role;
use crate::frame::{self, Frame};
use crate::gate;
use crate::inbound::{self, Id, Inbound, Question};
use crate::layout::{self, Layout, Outputs, Placed};
use crate::owed::Owed;
use crate::session::{Reading, Snapshot};
use crate::unlock::{self, Attempts, Checked, Reason, Secret};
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
/// How long the graphics card may take to be closed at the end.
const GRAPHICS: Duration = Duration::from_secs(2);
const PLACED_MAX: usize = 16;

pub enum Event {
    Rules(Frame, Instant),
    RulesGone,
    Outputs(Outputs),
    Desk(Id, News),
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
    /// Checking a password for this session, already charged. With the count to go back to.
    Check(String, Attempts),
    Unlock,
    /// Locking these sessions because the viewer asked.
    Relock(Vec<String>),
    /// Locking these sessions after a run.
    LockAfter(Vec<String>),
}

struct Asked {
    id: Id,
    conn: Id,
    /// `Snapshot::generation` when it was asked.
    at: u64,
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
    leave_unlocked: bool,
    owed: Owed,
    armed: ArmedFile,
    attempts: AttemptsFile,
    desk: HashMap<Id, Connection>,
    /// `None` until the displays were looked at once.
    outputs: Option<Outputs>,
    layout: Layout,
    told_layout: Option<Value>,
    told_session: Option<Value>,
    question: Option<Asked>,
    questions: u64,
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
    let name: String = name.trim().chars().take(255).collect();
    if name.is_empty() {
        "localhost".into()
    } else {
        name
    }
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
    // The second is needed as well: the limit does not stop a program that collects crashes.
    rustix::process::setrlimit(rustix::process::Resource::Core, nothing)
        .and_then(|()| {
            rustix::process::set_dumpable_behavior(rustix::process::DumpableBehavior::NotDumpable)
        })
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
    let armed = ArmedFile::open();
    let mut broker = Broker {
        link,
        seat,
        capture,
        events,
        run: None,
        work: None,
        leave_unlocked: false,
        owed: Owed::new(armed.get(), now),
        armed,
        attempts: AttemptsFile::open(),
        desk: HashMap::new(),
        outputs: None,
        layout: Layout::default(),
        told_layout: None,
        told_session: None,
        question: None,
        questions: 0,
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
                if let Some(awake) = self.awake.as_mut().filter(|_| on) {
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
            let since = work.since;
            self.worked(job, work.result(), since);
        }
        if self.run.as_ref().is_some_and(|(run, _)| run.silent(now)) {
            self.end_run();
        }
        if let Some(asked) = &self.question
            && now.duration_since(asked.since) > polkit::LONGEST
            && !asked.question.is_cancelled()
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

    /// Reads the seat now, and acts on a change before anything is decided from it.
    fn look(&mut self) -> Reading {
        let reading = self.seat.fresh().reading;
        if self.seat.take_change() {
            self.session_changed();
        }
        reading
    }

    fn session_changed(&mut self) {
        let snapshot = self.seat.last();
        let reading = snapshot.reading.clone();
        if let Some(asked) = &self.question
            && !approval::stands(asked.at, &snapshot)
        {
            asked.question.cancel();
        }
        self.arm_sign_in(&reading);
        self.arm_duty(&reading);
        let reading = self.shown(reading);
        self.capture.look();
        self.with_run(|run, pads, say| run.observe(&reading, pads, say));
        if !gate::wake_allowed(&reading) {
            self.awake = None;
        }
        self.arrange();
        self.tell_session(&snapshot);
    }

    /// Arms the session of a sign-in that follows what was typed at the login screen from another
    /// device, whoever signed in.
    fn arm_sign_in(&mut self, reading: &Reading) {
        let Some(id) = reading.session.as_ref().filter(|_| reading.desktop) else {
            return;
        };
        if self.armed.get().login {
            self.owed.signed_in(self.run.is_some(), Instant::now());
            if !self.arm(|armed| armed.arm_session(id)) {
                self.end_run();
            }
        }
    }

    /// Writes down at once what the rules want locked when the run ends, or a crash would forget it.
    fn arm_duty(&mut self, reading: &Reading) {
        let duty = |(run, _): &(Run, Pads)| run.config.relock_on_exit;
        if !reading.user_unlocked() || !self.run.as_ref().is_some_and(duty) {
            return;
        }
        if let Some(id) = &reading.session
            && !self.arm(|armed| armed.arm_session(id))
        {
            self.end_run();
        }
    }

    /// The session as the run may see it. What an earlier run left open is not open for this one.
    fn shown(&self, reading: Reading) -> Reading {
        let locked = reading.locked.filter(|locked| *locked || !self.owed.open());
        Reading { locked, ..reading }
    }

    fn tell_session(&mut self, snapshot: &Snapshot) {
        let message = snapshot.message(!self.armed.get().is_empty());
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
        let reading = self.look();
        if self
            .run
            .as_ref()
            .is_some_and(|(run, _)| may_sign_in(line, &reading, &run.config))
            && !self.arm(ArmedFile::arm_login)
            && let Some((run, _)) = &mut self.run
        {
            // What cannot be undone later must not be done.
            run.config.login = false;
        }
        let reading = self.shown(reading);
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
        match effect.flatten() {
            Some(Effect::Relock) => self.relock(&reading),
            Some(Effect::LeaveUnlocked) => {
                // What an earlier run left open is not this one's to leave. No answer: not done.
                self.leave_unlocked = !self.owed.any();
                self.settle_leaving();
            }
            Some(Effect::Configured) => {
                let reading = self.seat.last().reading;
                self.arm_duty(&reading);
            }
            None => {}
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
        // It goes on, but nobody is left who asked.
        self.work = self.work.take().map(|(job, work)| match job {
            Job::Relock(sessions) => (Job::LockAfter(sessions), work),
            job => (job, work),
        });
        self.owed.run_ended(self.armed.get());
        self.leave_unlocked = false;
        self.run_ended = Instant::now();
        self.locked_last = None;
    }

    // Unlocking and locking.

    fn arm(&mut self, write: impl FnOnce(&mut ArmedFile) -> std::io::Result<()>) -> bool {
        write(&mut self.armed)
            .inspect_err(|error| eprintln!("cannot arm: {error}"))
            .is_ok()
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
        let reading = self.look();
        let ready = match (secret, reading.session.clone()) {
            (None, _) => Err(Reason::Malformed),
            _ if !self.may_unlock(&reading) => Err(Reason::NotLockScreen),
            _ if self.work.is_some() || self.owed.any() => Err(Reason::Busy),
            (Some(secret), Some(session)) => {
                if let Some(left) = self.attempts.pause() {
                    // The pause is for the whole machine. A device that has not failed cannot know.
                    return self.say(&unlock::paused(left));
                }
                // Charged before it is checked, so nothing that happens meanwhile makes it free.
                let before = self.attempts.charge().ok_or(Reason::Unavailable);
                before.map(|before| (secret, session, before))
            }
            _ => Err(Reason::NotLockScreen),
        };
        match ready {
            Ok((secret, session, before)) => {
                let work = Work::check(&self.seat, self.waker(), secret);
                self.work = Some((Job::Check(session, before), work));
            }
            Err(reason) => self.say(&unlock::reply(Err(reason))),
        }
    }

    fn worked(&mut self, job: Job, done: Option<Done>, since: Instant) {
        match (job, done) {
            (Job::Check(session, before), Some(Done::Checked(checked))) => {
                self.attempts.settle(checked, before);
                match checked {
                    Checked::Right => self.unlock_now(&session),
                    Checked::Wrong => self.say(&unlock::reply(Err(Reason::WrongPassword))),
                    Checked::Unavailable | Checked::NotAsked => {
                        self.say(&unlock::reply(Err(Reason::Unavailable)));
                    }
                }
            }
            (Job::Unlock, Some(Done::Unlocked(result))) => {
                if result.is_ok() {
                    self.owed.confirmed(since);
                }
                self.say(&unlock::reply(result));
            }
            (Job::Relock(sessions), done) => {
                let ok = self.locked(&sessions, done, since);
                self.say(&json!({"t": "relocked", "ok": ok}));
            }
            (Job::LockAfter(sessions), done) => {
                self.locked(&sessions, done, since);
            }
            // The thread broke. Nothing was confirmed.
            (Job::Check(..) | Job::Unlock, _) => {
                self.say(&unlock::reply(Err(Reason::Unavailable)));
            }
        }
        self.settle_leaving();
    }

    fn locked(&mut self, sessions: &[String], done: Option<Done>, since: Instant) -> bool {
        let ok = matches!(done, Some(Done::Locked(true))) && self.owed.confirmed(since);
        if ok {
            self.armed.done(sessions, false);
            if self.armed.get().sessions.is_empty() {
                self.unblock();
            }
        } else {
            eprintln!("the session could not be locked");
        }
        ok
    }

    /// Nothing is owed any more: tells an open run what it may do now.
    fn unblock(&mut self) {
        if self.owed.paid() {
            let reading = self.seat.last().reading;
            self.with_run(|run, pads, say| run.observe(&reading, pads, say));
        }
    }

    /// The password was right. Everything else is looked at again before the lock is opened.
    fn unlock_now(&mut self, session: &str) {
        self.look();
        // The run may have ended with it.
        if self.run.is_none() {
            return;
        }
        // An earlier run's sign-in came through while the password was checked.
        if self.owed.any() {
            return self.say(&unlock::reply(Err(Reason::Busy)));
        }
        let now = self.seat.last();
        let same = locker::is_locked_on_display(&now, session);
        if !same || !self.may_unlock(&now.reading) {
            return self.say(&unlock::reply(Err(Reason::NotLockScreen)));
        }
        if !self.arm(|armed| armed.arm_session(session)) {
            return self.say(&unlock::reply(Err(Reason::Unavailable)));
        }
        self.tell_session(&now);
        self.owed.unlocking(Instant::now());
        let work = Work::unlock(&self.seat, self.waker(), session.to_owned());
        self.work = Some((Job::Unlock, work));
    }

    /// Stops an unlock that is under way, and says so when a reason is given.
    fn stop_unlocking(&mut self, reason: Option<Reason>) {
        if !matches!(self.work, Some((Job::Check(..) | Job::Unlock, _))) {
            return;
        }
        let Some((job, work)) = self.work.take() else {
            return;
        };
        if let (Job::Check(_, before), Some(Done::Checked(checked))) = (job, work.cancel()) {
            self.attempts.settle(checked, before);
        }
        if let Some(reason) = reason {
            self.say(&unlock::reply(Err(reason)));
        }
    }

    /// How long a lock has to hold: an unlock that was not seen to happen may still arrive.
    fn settle(&self) -> Duration {
        if self.owed.unsure() {
            SETTLE
        } else {
            Duration::ZERO
        }
    }

    fn relock(&mut self, reading: &Reading) {
        self.stop_unlocking(Some(Reason::StillLocked));
        self.leave_unlocked = false;
        // Locking after an earlier run has more time than the viewer waits, so it starts over.
        let mut sessions = match self.work.take() {
            Some((job, work)) => {
                work.cancel();
                if matches!(job, Job::Relock(_)) {
                    self.say(&json!({"t": "relocked", "ok": false}));
                }
                self.armed.get().sessions.clone()
            }
            None => self.armed.get().sessions.clone(),
        };
        // Also what is open now: an armed session may have ended since, and another been opened.
        if let Some(id) = reading.session.as_ref().filter(|_| reading.desktop)
            && !sessions.contains(id)
        {
            sessions.push(id.clone());
        }
        if sessions.is_empty() {
            return self.say(&json!({"t": "relocked", "ok": false}));
        }
        let (list, settle) = (sessions.clone(), self.settle());
        let work = Work::lock(&self.seat, self.waker(), list, RELOCK, settle);
        self.work = Some((Job::Relock(sessions), work));
    }

    /// Forgets what was armed, once nothing is under way that could change it.
    fn settle_leaving(&mut self) {
        if self.leave_unlocked && self.work.is_none() {
            self.leave_unlocked = false;
            self.armed.disarm();
            self.unblock();
            self.say(&json!({"t": "left_unlocked"}));
        }
    }

    /// Locks what a run that is over left open. Tried until it worked, also when a new run is open.
    fn lock_what_is_armed(&mut self, now: Instant) {
        // Nobody signed in after all. What an open run typed since stays.
        if self.owed.login() && now.duration_since(self.run_ended) > SIGN_IN {
            self.owed.give_up_login();
            if self.run.is_none() {
                self.armed.done(&[], true);
            }
        }
        let waiting = |at: Instant| now.duration_since(at) < LOCK_AGAIN;
        if !self.owed.open() || self.work.is_some() || self.locked_last.is_some_and(waiting) {
            return;
        }
        self.locked_last = Some(now);
        let sessions = self.armed.get().sessions.clone();
        let (list, settle) = (sessions.clone(), self.settle());
        let work = Work::lock(&self.seat, self.waker(), list, LOCK_PATIENCE, settle);
        self.work = Some((Job::LockAfter(sessions), work));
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
        let seat = self.seat.fresh();
        let reading = &seat.reading;
        let agent = self
            .desk
            .iter()
            .find(|(_, conn)| {
                conn.role == Role::Agent && Some(&conn.peer.session) == reading.session.as_ref()
            })
            .map(|(id, conn)| (*id, conn.peer.clone()));
        self.questions += 1;
        let name = format!("persi-screen-{}", self.questions);
        let (None, true, Some((conn, peer)), Ok(asker)) = (
            &self.question,
            approval::stands(seat.generation, &seat),
            agent,
            polkit::Question::new(name),
        ) else {
            return self.link.json(frame::ANSWER, &unavailable);
        };
        self.question = Some(Asked {
            id: question.id,
            conn,
            at: seat.generation,
            since: Instant::now(),
            question: asker.clone(),
        });
        let events = self.events.clone();
        thread::spawn(move || {
            let Question {
                action,
                device,
                short_id,
                once,
                ..
            } = question;
            let outcome = asker.ask(peer.process, action, once, &device, &short_id);
            let _ = events.send(Event::Answered(outcome));
        });
    }

    fn answered(&mut self, outcome: Outcome) {
        let Some(asked) = self.question.take() else {
            return;
        };
        // The session was locked or left since, or the agent that was asked is gone.
        let stands = approval::stands(asked.at, &self.seat.fresh())
            && self.desk.contains_key(&asked.conn)
            && !asked.question.is_cancelled();
        let outcome = approval::settle(outcome, stands);
        self.link.json(
            frame::ANSWER,
            &json!({"id": asked.id, "result": outcome.name()}),
        );
    }

    // The desktop user's programs.

    fn desk_news(&mut self, id: Id, news: News) {
        match news {
            News::Opened(connection) => {
                if connection.role == Role::Agent && !self.take_agent(&connection) {
                    return;
                }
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
                    // One that makes no sense is not the same as none: then the pointer stays off.
                    let placed = placed.filter(|list| list.len() <= PLACED_MAX);
                    connection.layout = Some(placed.unwrap_or_default());
                    // A resolution may have changed with it.
                    self.capture.look();
                    return self.arrange();
                }
                let message = json!({"conn": id, "data": data});
                self.link.json(frame::DESK_MESSAGE, &message);
            }
            News::Closed => self.drop_connection(id),
        }
    }

    /// One agent at a time. One that was left over from a session that is not on the display makes
    /// room; otherwise the new one is told that it is not needed.
    fn take_agent(&mut self, new: &Connection) -> bool {
        let agents = self
            .desk
            .iter()
            .filter(|(_, conn)| conn.role == Role::Agent);
        let Some((id, session)) = agents
            .map(|(id, conn)| (*id, conn.peer.session.clone()))
            .next()
        else {
            return true;
        };
        if session != new.peer.session {
            self.drop_connection(id);
            return true;
        }
        let not_needed = Map::from_iter([("t".to_owned(), json!("not_needed"))]);
        new.send(&not_needed);
        new.close();
        false
    }

    fn drop_connection(&mut self, id: Id) {
        if let Some(connection) = self.desk.remove(&id) {
            connection.close();
            self.link.json(frame::DESK_CLOSED, &json!({"conn": id}));
            self.left(id);
        }
    }

    /// After a connection is gone.
    fn left(&mut self, id: Id) {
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
        if let Some((_, work)) = self.work.take() {
            work.cancel();
        }
        let reading = self.seat.fresh().reading;
        self.arm_sign_in(&reading);
        let sessions = self.armed.get().sessions.clone();
        let never = AtomicBool::new(false);
        if locker::lock(&self.seat, &sessions, LAST_LOCK, self.settle(), &never) {
            self.armed.done(&sessions, false);
        }
        if let Some(asked) = &self.question {
            asked.question.cancel();
        }
        self.link.close();
        let _ = child.kill();
        let _ = child.wait();
        let result = match end {
            End::Fault(why) => Err(why),
            End::Off => {
                // Both are tried. Without the first file the service does not start either. The stop
                // step still waits for a sign-in that is under way.
                let removed = setup::forget_user().map_err(|error| error.to_string());
                let forgotten = Systemd::connect().and_then(|systemd| systemd.forget());
                removed.and(forgotten.map_err(|error| error.to_string()))
            }
        };
        if !self.capture.stop(GRAPHICS) {
            eprintln!("the graphics driver hangs: {result:?}");
            // An ordinary end would run the libraries' own clean-up while they are in use.
            std::process::abort();
        }
        result
    }
}
