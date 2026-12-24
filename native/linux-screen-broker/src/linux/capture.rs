//! The thread that takes pictures. It alone holds the graphics card, and only while pictures are
//! asked for or a new session's first picture is awaited.
use super::broker::Event;
use super::gl::Painter;
use super::kms::{self, Card, Scene};
use super::link::Link;
use super::seat::{self, Seat};
use super::store::DrawnFile;
use crate::frame;
use crate::hold::{Hold, Turn};
use crate::inbound::PictureAsk;
use crate::layout::Outputs;
use crate::picture;
use jpeg_encoder::{ColorType, Encoder, SamplingFactor};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, sync_channel};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// The card is closed when no picture was asked for in this long.
const IDLE: Duration = Duration::from_secs(10);
/// How often a display is looked at while the last session's picture may still be on it.
const LOOK: Duration = Duration::from_millis(250);
/// How often connectors are compared while nothing happens.
const REST: Duration = Duration::from_secs(2);
/// How often drawing is tried again where it failed.
const AGAIN: Duration = Duration::from_secs(30);
/// Several devices may each wait for one picture. More than this is a fault.
const WAITING: usize = 16;
const DISPLAYS_MAX: usize = 16;

pub enum Job {
    Picture(PictureAsk),
    /// The session or the desktop's arrangement changed.
    Look,
}

/// Handle to the capture thread.
pub struct Capture {
    jobs: SyncSender<Job>,
    beat: Arc<AtomicU64>,
    started: Instant,
    link: Link,
    thread: JoinHandle<()>,
}

impl Capture {
    pub fn start(seat: Arc<Seat>, link: Link, events: SyncSender<Event>) -> Self {
        let (jobs, inbox) = sync_channel(WAITING);
        let beat = Arc::new(AtomicU64::new(0));
        let started = Instant::now();
        let (sending, beating) = (link.clone(), Arc::clone(&beat));
        // Made in the thread itself: the graphics handles never leave it.
        let thread = thread::spawn(move || {
            let thread = Thread {
                seat,
                link: sending,
                events,
                beat: beating,
                started,
                eye: None,
                hold: Hold::default(),
                drawn: DrawnFile::open(),
                outputs: Outputs::default(),
                told: false,
                broken: false,
                tried: started,
                signature: String::new(),
                asked: None,
                switched: started,
                looked: None,
            };
            thread.run(&inbox);
        });
        Self {
            jobs,
            beat,
            started,
            link,
            thread,
        }
    }

    pub fn picture(&self, ask: PictureAsk) {
        if let Err(error) = self.jobs.try_send(Job::Picture(ask))
            && let std::sync::mpsc::TrySendError::Full(Job::Picture(ask)) = error
        {
            answer(&self.link, &ask, "refused", 0);
        }
    }

    pub fn look(&self) {
        let _ = self.jobs.try_send(Job::Look);
    }

    /// Ends the thread and closes the card. The graphics libraries clean up when the process ends and
    /// must not be in use then. `false`: the driver hangs.
    pub fn stop(self, patience: Duration) -> bool {
        drop(self.jobs);
        let until = Instant::now() + patience;
        while !self.thread.is_finished() {
            if Instant::now() > until {
                return false;
            }
            thread::sleep(Duration::from_millis(5));
        }
        let _ = self.thread.join();
        true
    }

    /// Whether the thread still goes around. A graphics driver can hang.
    pub fn alive(&self) -> bool {
        let silent = self.started.elapsed().as_secs() - self.beat.load(Ordering::Relaxed);
        silent < 25
    }
}

/// The open card and everything made from it. The painter goes first.
struct Eye {
    painter: Option<Painter>,
    card: Card,
}

struct Thread {
    seat: Arc<Seat>,
    link: Link,
    events: SyncSender<Event>,
    beat: Arc<AtomicU64>,
    started: Instant,
    eye: Option<Eye>,
    hold: Hold,
    drawn: DrawnFile,
    outputs: Outputs,
    /// Whether the outputs were reported once.
    told: bool,
    /// The graphics libraries cannot draw here.
    broken: bool,
    /// When drawing was last tried where it failed.
    tried: Instant,
    signature: String,
    asked: Option<Instant>,
    switched: Instant,
    looked: Option<Instant>,
}

/// An answer without a picture.
fn answer(link: &Link, ask: &PictureAsk, kind: &str, generation: u64) {
    let header = json!({"id": ask.id, "kind": kind, "generation": generation});
    send(link, header, &[]);
}

fn send(link: &Link, header: Value, jpeg: &[u8]) {
    let header = header.to_string();
    let size = (header.len() as u16).to_be_bytes();
    link.send(frame::PICTURE, &[&size, header.as_bytes(), jpeg]);
}

fn encode(pixels: &[u8], size: (u32, u32), quality: u8) -> Result<Vec<u8>, String> {
    let mut jpeg = Vec::with_capacity(512 * 1024);
    let mut encoder = Encoder::new(&mut jpeg, quality);
    encoder.set_sampling_factor(SamplingFactor::R_4_2_0);
    encoder
        .encode(pixels, size.0 as u16, size.1 as u16, ColorType::Rgba)
        .map_err(|error| error.to_string())?;
    Ok(jpeg)
}

/// Milliseconds with one decimal, at most ten minutes.
fn ms(since: Instant) -> f64 {
    let ms = since.elapsed().as_secs_f64() * 1000.0;
    ((ms * 10.0).round() / 10.0).min(600_000.0)
}

impl Thread {
    fn run(mut self, inbox: &Receiver<Job>) {
        self.refresh();
        self.resume();
        let mut pixels = Vec::new();
        loop {
            self.beat
                .store(self.started.elapsed().as_secs(), Ordering::Relaxed);
            let watching = self.hold.waiting() && self.switched.elapsed() < IDLE;
            let rest = if watching { LOOK } else { REST };
            let mut look = false;
            match inbox.recv_timeout(rest) {
                Ok(Job::Picture(ask)) => {
                    self.asked = Some(Instant::now());
                    self.picture(&ask, &mut pixels);
                    self.asked = Some(Instant::now());
                }
                Ok(Job::Look) => look = true,
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
            if look {
                // The desktop may have changed a display's resolution, which sysfs does not tell.
                self.refresh();
            }
            self.watch();
            self.mend();
            let wanted = self.asked.is_some_and(|at| at.elapsed() < IDLE);
            if !wanted && !(self.hold.waiting() && self.switched.elapsed() < IDLE) {
                self.eye = None;
                pixels = Vec::new();
            }
        }
    }

    fn open(&mut self) -> Option<&mut Eye> {
        if self.eye.is_none() {
            self.eye = Card::find().map(|card| Eye {
                card,
                painter: None,
            });
        }
        self.eye.as_mut()
    }

    /// Reads which displays there are and reports a change.
    fn refresh(&mut self) {
        let before = std::mem::take(&mut self.outputs);
        let mut shown = self
            .open()
            .map(|eye| eye.card.outputs(&before.shown))
            .unwrap_or_default();
        shown.truncate(DISPLAYS_MAX);
        let card = self.eye.as_ref().map(|eye| eye.card.name());
        let lit = kms::cards_with_displays();
        self.outputs = Outputs {
            elsewhere: lit.iter().any(|name| Some(name.as_str()) != card),
            unsupported: self.broken || (shown.is_empty() && !lit.is_empty()),
            shown,
        };
        if self.outputs != before || !self.told {
            self.told = true;
            let _ = self.events.send(Event::Outputs(self.outputs.clone()));
        }
    }

    /// Notices new displays and looks for the new session's first picture after a switch.
    fn watch(&mut self) {
        let signature = kms::signature();
        if signature != self.signature {
            // Another card may be the right one now.
            self.eye = None;
            self.refresh();
            self.signature = signature;
        }
        let turn = self.seat.turn();
        let anyone = turn.session.is_some();
        self.turn(turn);
        let names: Vec<_> = self.outputs.shown.iter().map(|o| o.id.clone()).collect();
        self.hold.only(&names);
        self.note();
        // Later, the next picture that is asked for looks by itself.
        let soon = self.switched.elapsed() < IDLE;
        let due = self.looked.is_none_or(|at| at.elapsed() >= LOOK);
        if self.hold.waiting() && soon && due && anyone {
            self.looked = Some(Instant::now());
            for name in names {
                self.look(&name);
            }
        }
    }

    /// Goes on from what the service's last run saw, if the same session stayed on the display.
    fn resume(&mut self) {
        let turn = self.seat.turn();
        self.hold.turn(turn.clone());
        if self.seat.turn() == turn
            && let (Some(mark), Some(eye)) = (self.drawn.get(), &self.eye)
        {
            self.hold.resume(mark, eye.card.name());
        }
        self.note();
    }

    /// Starts over when another turn began.
    fn turn(&mut self, turn: Turn) {
        if self.hold.turn(turn) {
            self.switched = Instant::now();
            self.looked = None;
            self.drawn.set(None);
        }
    }

    /// Writes down where the session was seen to draw.
    fn note(&mut self) {
        // Without an open card nothing was looked at since.
        if let Some(eye) = &self.eye {
            self.drawn.set(self.hold.mark(eye.card.name()));
        }
    }

    /// Tries to draw again. Viewers are turned away while that fails, so no picture is asked for that
    /// would find out that it works by now.
    fn mend(&mut self) {
        if !self.broken || self.tried.elapsed() < AGAIN {
            return;
        }
        self.tried = Instant::now();
        if self.open().is_some() {
            let _ = self.ready();
        }
    }

    /// Reads what a display shows. `None` when that may not be shown, or not yet.
    ///
    /// The session is read before and after. A framebuffer that was read while the old session was
    /// still there must not pass for the first one of the new session: the old session's very last
    /// frame would then look like something new.
    fn look(&mut self, display: &str) -> Option<Scene> {
        for _ in 0..3 {
            let before = self.seat.turn();
            self.turn(before.clone());
            let scene = self.open()?.card.scene(display);
            if self.seat.turn() == before {
                let framebuffer = scene.as_ref().and_then(Scene::primary);
                let shown = self.hold.look(display, framebuffer);
                self.note();
                return scene.filter(|_| shown);
            }
        }
        None
    }

    fn picture(&mut self, ask: &PictureAsk, pixels: &mut Vec<u8>) {
        let begun = Instant::now();
        let before = self.seat.fresh();
        if !ask.want.fits(&before.reading) {
            return answer(&self.link, ask, "refused", before.generation);
        }
        let Some(size) = self.grab(ask, pixels) else {
            return answer(&self.link, ask, "none", before.generation);
        };
        let after = self.seat.fresh();
        let grab = ms(begun);
        if !picture::may_leave(ask.want, &before, &after) {
            return answer(&self.link, ask, "refused", after.generation);
        }
        let digest = picture::digest(pixels, size.0, size.1);
        if ask.previous_digest.as_deref() == Some(&digest) {
            return answer(&self.link, ask, "same", after.generation);
        }
        let begun = Instant::now();
        let encoded = picture::within_budget(ask.jpeg_quality(), picture::BUDGET, |quality| {
            encode(pixels, size, quality)
        });
        let encode = ms(begun);
        let Ok(Some((jpeg, quality))) = encoded else {
            eprintln!("a picture could not be encoded");
            return answer(&self.link, ask, "none", after.generation);
        };
        let header = json!({
            "id": ask.id, "kind": "frame", "width": size.0, "height": size.1, "digest": digest,
            "generation": after.generation, "grabMs": grab, "encodeMs": encode,
            "nonBlack": picture::is_lit(picture::non_black(pixels, size.0, size.1)),
            "quality": quality,
        });
        send(&self.link, header, &jpeg);
    }

    /// Notices a display that has another resolution than was reported.
    fn compare(&mut self, display: &str, scene: &Scene) {
        let known = self.outputs.shown.iter().find(|o| o.id == display);
        if known.is_none_or(|known| (known.width, known.height) != (scene.width, scene.height)) {
            self.refresh();
        }
    }

    /// Leaves a display's pixels in `pixels`. `None` when there is nothing to show, or nothing that
    /// may be shown yet.
    fn grab(&mut self, ask: &PictureAsk, pixels: &mut Vec<u8>) -> Option<(u32, u32)> {
        // The desktop may free a framebuffer between finding and sharing it: then look again.
        for _ in 0..3 {
            let scene = self.look(&ask.display)?;
            self.compare(&ask.display, &scene);
            let size = picture::fit_within(scene.width, scene.height, ask.edge());
            match self.paint(&scene, size, pixels) {
                // The framebuffer's number could have gone to another session's meanwhile. Other
                // switches than one away and back are found by `may_leave`.
                Ok(()) if self.hold.recorded(seat::record().as_deref()) => return Some(size),
                Ok(()) => {}
                Err(error) => {
                    eprintln!("picture: {error}");
                    if let Some(eye) = &mut self.eye {
                        eye.painter = None;
                    }
                }
            }
        }
        self.eye = None;
        None
    }

    /// Makes the painter when there is none, and reports whether that works here.
    fn ready(&mut self) -> Result<(), String> {
        let eye = self.eye.as_mut().ok_or("no card")?;
        if eye.painter.is_some() {
            return Ok(());
        }
        let node = eye.card.render_node().map_err(|error| error.to_string())?;
        let mut painter = Painter::open(node);
        if painter.as_ref().is_ok_and(Painter::is_software) {
            // To draw on the processor Mesa maps the picture's memory, which the kernel allows only
            // through the card. Through the render node it gets none and crashes reading it.
            drop(painter);
            let node = eye.card.card_node().map_err(|error| error.to_string());
            painter = node.and_then(Painter::open);
        }
        if self.broken != painter.is_err() {
            self.broken = painter.is_err();
            self.tried = Instant::now();
            self.outputs.unsupported = self.broken;
            let _ = self.events.send(Event::Outputs(self.outputs.clone()));
        }
        eye.painter = Some(painter?);
        Ok(())
    }

    fn paint(
        &mut self,
        scene: &Scene,
        size: (u32, u32),
        pixels: &mut Vec<u8>,
    ) -> Result<(), String> {
        self.ready()?;
        let eye = self.eye.as_mut().ok_or("no card")?;
        let painter = eye.painter.as_mut().ok_or("no painter")?;
        let memory = scene
            .planes
            .iter()
            .map(|plane| eye.card.share(plane.framebuffer))
            .collect::<Result<Vec<_>, _>>()?;
        painter.paint(scene, &memory, size, pixels)
    }
}
