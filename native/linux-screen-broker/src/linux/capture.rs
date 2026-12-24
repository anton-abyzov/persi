//! The thread that takes pictures. It alone holds the graphics card, and only while pictures are
//! asked for or a new session's first picture is awaited.
use super::broker::Event;
use super::gl::Painter;
use super::kms::{self, Card, Scene};
use super::link::Link;
use super::seat::Seat;
use crate::frame;
use crate::hold::Hold;
use crate::inbound::PictureAsk;
use crate::layout::Output;
use crate::picture;
use crate::session::Snapshot;
use jpeg_encoder::{ColorType, Encoder, SamplingFactor};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, sync_channel};
use std::thread;
use std::time::{Duration, Instant};

/// The card is closed when no picture was asked for in this long.
const IDLE: Duration = Duration::from_secs(10);
/// How often a display is looked at while the last session's picture may still be on it.
const LOOK: Duration = Duration::from_millis(250);
const LOOK_LATER: Duration = Duration::from_secs(2);
/// How often connectors are compared while nothing happens.
const REST: Duration = Duration::from_secs(2);
/// Several devices may each wait for one picture. More than this is a fault.
const WAITING: usize = 16;

pub enum Job {
    Picture(PictureAsk),
    /// The session changed.
    Look,
}

/// Handle to the capture thread.
pub struct Capture {
    jobs: SyncSender<Job>,
    beat: Arc<AtomicU64>,
    started: Instant,
    link: Link,
}

impl Capture {
    pub fn start(seat: Arc<Seat>, link: Link, events: SyncSender<Event>) -> Self {
        let (jobs, inbox) = sync_channel(WAITING);
        let beat = Arc::new(AtomicU64::new(0));
        let started = Instant::now();
        let (sending, beating) = (link.clone(), Arc::clone(&beat));
        // Made in the thread itself: the graphics handles never leave it.
        thread::spawn(move || {
            let thread = Thread {
                seat,
                link: sending,
                events,
                beat: beating,
                started,
                eye: None,
                hold: Hold::default(),
                outputs: Vec::new(),
                signature: String::new(),
                asked: None,
                switched: started,
                switches: 0,
                looked: None,
            };
            thread.run(&inbox);
        });
        Self {
            jobs,
            beat,
            started,
            link,
        }
    }

    pub fn picture(&self, ask: PictureAsk) {
        if let Err(error) = self.jobs.try_send(Job::Picture(ask))
            && let std::sync::mpsc::TrySendError::Full(Job::Picture(ask)) = error
        {
            let (snapshot, none) = (Snapshot::default(), Times::default());
            answer(&self.link, &ask, "refused", &snapshot, &none);
        }
    }

    pub fn look(&self) {
        let _ = self.jobs.try_send(Job::Look);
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

#[derive(Default)]
struct Times {
    grab: f64,
    encode: f64,
}

struct Thread {
    seat: Arc<Seat>,
    link: Link,
    events: SyncSender<Event>,
    beat: Arc<AtomicU64>,
    started: Instant,
    eye: Option<Eye>,
    hold: Hold,
    outputs: Vec<Output>,
    signature: String,
    asked: Option<Instant>,
    switched: Instant,
    switches: u64,
    looked: Option<Instant>,
}

/// An answer without a picture.
fn answer(link: &Link, ask: &PictureAsk, kind: &str, seat: &Snapshot, times: &Times) {
    send(link, header(ask, kind, (0, 0), None, seat, times), &[]);
}

fn header(
    ask: &PictureAsk,
    kind: &str,
    size: (u32, u32),
    digest: Option<&str>,
    seat: &Snapshot,
    times: &Times,
) -> Value {
    let tenths = |ms: f64| (ms * 10.0).round() / 10.0;
    json!({
        "id": ask.id, "kind": kind, "width": size.0, "height": size.1, "digest": digest,
        "generation": seat.generation, "nonBlack": 0.0, "grabMs": tenths(times.grab),
        "encodeMs": tenths(times.encode), "quality": ask.jpeg_quality(),
    })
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

fn ms(since: Instant) -> f64 {
    since.elapsed().as_secs_f64() * 1000.0
}

impl Thread {
    fn run(mut self, inbox: &Receiver<Job>) {
        self.refresh();
        let mut pixels = Vec::new();
        loop {
            self.beat
                .store(self.started.elapsed().as_secs(), Ordering::Relaxed);
            let watching = self.hold.waiting() && self.switched.elapsed() < IDLE;
            let rest = if watching { LOOK } else { REST };
            match inbox.recv_timeout(rest) {
                Ok(Job::Picture(ask)) => {
                    self.asked = Some(Instant::now());
                    self.picture(&ask, &mut pixels);
                    self.asked = Some(Instant::now());
                }
                Ok(Job::Look) | Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
            self.watch();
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
        self.outputs = self
            .open()
            .map(|eye| eye.card.outputs(&before))
            .unwrap_or_default();
        if self.outputs != before || self.signature.is_empty() {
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
        let seat = self.seat.fresh();
        if seat.switches != self.switches {
            self.switches = seat.switches;
            self.switched = Instant::now();
            self.looked = None;
        }
        self.hold.session(seat.switches);
        let names: Vec<_> = self.outputs.iter().map(|o| o.id.clone()).collect();
        self.hold.only(&names);
        let often = if self.switched.elapsed() < IDLE {
            LOOK
        } else {
            LOOK_LATER
        };
        let due = self.looked.is_none_or(|at| at.elapsed() >= often);
        if self.hold.waiting() && due {
            self.looked = Some(Instant::now());
            for name in names {
                let scene = self.open().and_then(|eye| eye.card.scene(&name));
                self.look(&name, scene.as_ref());
            }
        }
    }

    /// Looks at a display for the hold. The session is read again first: a picture that changed
    /// because of a switch nobody was told of yet must not count for the old session.
    fn look(&mut self, display: &str, scene: Option<&Scene>) -> bool {
        self.hold.session(self.seat.fresh().switches);
        self.hold.look(display, scene.and_then(Scene::primary))
    }

    fn picture(&mut self, ask: &PictureAsk, pixels: &mut Vec<u8>) {
        let mut times = Times::default();
        let begun = Instant::now();
        let before = self.seat.fresh();
        if !ask.want.fits(&before.reading) {
            return answer(&self.link, ask, "refused", &before, &times);
        }
        let Some(size) = self.grab(ask, pixels) else {
            return answer(&self.link, ask, "none", &before, &times);
        };
        let after = self.seat.fresh();
        times.grab = ms(begun);
        if !picture::may_leave(ask.want, &before, &after) {
            return answer(&self.link, ask, "refused", &after, &times);
        }
        let digest = picture::digest(pixels, size.0, size.1);
        let lit = picture::non_black(pixels, size.0, size.1);
        if ask.previous_digest.as_deref() == Some(&digest) {
            let mut header = header(ask, "same", size, Some(&digest), &after, &times);
            header["nonBlack"] = lit.into();
            return send(&self.link, header, &[]);
        }
        let begun = Instant::now();
        let encoded = picture::within_budget(ask.jpeg_quality(), picture::BUDGET, |quality| {
            encode(pixels, size, quality)
        });
        times.encode = ms(begun);
        let Ok(Some((jpeg, quality))) = encoded else {
            eprintln!("a picture could not be encoded");
            return answer(&self.link, ask, "none", &after, &times);
        };
        let mut header = header(ask, "frame", size, Some(&digest), &after, &times);
        header["nonBlack"] = lit.into();
        header["quality"] = quality.into();
        send(&self.link, header, &jpeg);
    }

    /// Leaves a display's pixels in `pixels`. `None` when there is nothing to show, or nothing that
    /// may be shown yet.
    fn grab(&mut self, ask: &PictureAsk, pixels: &mut Vec<u8>) -> Option<(u32, u32)> {
        // The desktop may free a framebuffer between finding and sharing it: then look again.
        for _ in 0..3 {
            let scene = self.open()?.card.scene(&ask.display);
            if !self.look(&ask.display, scene.as_ref()) {
                return None;
            }
            let scene = scene?;
            let size = picture::fit_within(scene.width, scene.height, ask.edge());
            match self.paint(&scene, size, pixels) {
                Ok(()) => return Some(size),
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

    fn paint(
        &mut self,
        scene: &Scene,
        size: (u32, u32),
        pixels: &mut Vec<u8>,
    ) -> Result<(), String> {
        let eye = self.eye.as_mut().ok_or("no card")?;
        let painter = match &mut eye.painter {
            Some(painter) => painter,
            empty => {
                let node = eye.card.render_node().map_err(|error| error.to_string())?;
                empty.insert(Painter::open(node)?)
            }
        };
        let memory = scene
            .planes
            .iter()
            .map(|plane| eye.card.share(plane.framebuffer))
            .collect::<Result<Vec<_>, _>>()?;
        painter.paint(scene, &memory, size, pixels)
    }
}
