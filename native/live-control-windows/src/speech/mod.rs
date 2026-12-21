//! Speech: the microphone, local and cloud recognition and the spoken voice (design section 10).
//!
//! - `listen` turns the microphone on and off ([`listen_action`], the Mac's `ListenTurn`).
//!   Opening it says `mute` `on: false`, ending it `mute` `on: true`; while it listens, no buffer
//!   for 2 s says `mic` `silent` ([`mic::MicWatch`]).
//! - [`Engine`] is the Mac's speech queue: the endpoint ([`SpeechEndpoint`], the Mac's
//!   thresholds) opens and ends utterances, 0.35 s of preroll keeps the first word, each
//!   utterance gets one recognizer segment, partials carry its text and exactly one final ends
//!   it. The first quiet after words says `quiet`. Persi's own voice pauses it: open utterances
//!   end as cancels and listening comes back 0.6 s after the line ends.
//! - The recognizer is the desktop's hello choice ([`hello`]): Parakeet on this PC
//!   (`parakeet-v3`, the default, [`local`]) or OpenAI (`openai-realtime`, [`cloud`]) with the
//!   secret `speechKey` brings. A choice that cannot run says `speechFallback` once
//!   (`not_built`, `model_missing`, `model_failed`) and typed requests keep working; nothing
//!   falls back to a cloud service.
//! - `permissions` `request` `microphone` opens and closes one capture and answers a fresh
//!   report; `voiceCheck` is the Mac's inline practice: `practice` signals, then the report.
//!
//! Module state shared between threads is behind a lock here: the companion runs the handlers,
//! one speech thread owns the microphone, the engine and the cloud link, and the notices thread
//! calls the hooks. The pure parts build and are tested on every OS.

pub mod cloud;
pub mod local;
pub mod mic;
pub mod voice;

use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::path::Path;
use std::sync::Mutex;

/// The hello capabilities speech serves whatever loads: `listen` (the mic answers, and says so
/// when nothing can hear), `micWatch`, `quiet` and `cloudSpeech` (a secret is taken and used
/// when the desktop chose OpenAI). `speech` and `localSpeech` depend on what loads at `hello`:
/// [`hello`] adds them.
pub const CAPABILITIES: &[&str] = &["micWatch", "quiet", "listen", "cloudSpeech"];

/// Audio kept before an utterance starts, so its first word is heard: 0.35 s.
pub const PREROLL: usize = 5600;
/// An utterance whose audio ended and whose recognizer never answered is a cancel after this.
pub const EXPIRE_AFTER: f64 = 2.0;
/// Listening comes back this long after Persi's line ends.
pub const RESUME_AFTER: f64 = 0.6;

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ---------------------------------------------------------------------------------------------
// The endpoint

/// What the endpoint saw in one buffer.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum EndpointEvent {
    Start(f64),
    End(f64),
}

/// Where speech starts and ends, from buffer levels in dBFS (the Mac's `SpeechEndpoint`, with
/// its thresholds). An utterance is at most 20 s: a person who keeps talking starts the next one.
#[derive(Clone, Debug)]
pub struct SpeechEndpoint {
    floor: f32,
    speaking: bool,
    spoke_until: Option<f64>,
    started_at: Option<f64>,
    above: Option<f64>,
    startup_peak: f32,
    startup_fall: f32,
    below: Option<f64>,
    spike: bool,
    previous: f32,
    voice: f32,
    quiet_floor: f32,
    began: f64,
    steady_from: Option<f64>,
    steady_low: f32,
    steady_high: f32,
    quiet_pending: bool,
    quiet_sent: bool,
    last_end: &'static str,
}

impl Default for SpeechEndpoint {
    fn default() -> Self {
        SpeechEndpoint {
            floor: -60.0,
            speaking: false,
            spoke_until: None,
            started_at: None,
            above: None,
            startup_peak: -100.0,
            startup_fall: 0.0,
            below: None,
            spike: false,
            previous: -100.0,
            voice: -100.0,
            quiet_floor: -100.0,
            began: 0.0,
            steady_from: None,
            steady_low: 0.0,
            steady_high: 0.0,
            quiet_pending: false,
            quiet_sent: false,
            last_end: "silence",
        }
    }
}

impl SpeechEndpoint {
    pub const CALIBRATION: f64 = 0.3;
    pub const ATTACK: f64 = 0.08;
    pub const SILENCE: f64 = 0.45;
    pub const CAP: f64 = 20.0;
    pub const STEADY: f64 = 0.75;
    pub const STEADY_SPREAD: f32 = 6.0;
    pub const STEADY_BELOW: f32 = 10.0;
    pub const OVER_NOISE: f32 = 8.0;

    pub fn threshold(&self) -> f32 {
        (self.floor + 12.0).max(-52.0)
    }

    pub fn release(&self) -> f32 {
        (self.floor + 7.0)
            .max(-58.0)
            .max((self.voice - 24.0).min(-44.0))
    }

    pub fn speaking(&self) -> bool {
        self.speaking
    }

    /// When the last utterance's sound fell below the release level, before the silence wait.
    pub fn spoke_until(&self) -> Option<f64> {
        self.spoke_until
    }

    /// Why the last utterance ended: `silence`, `noise` or `cap`.
    pub fn last_end(&self) -> &'static str {
        self.last_end
    }

    pub fn reset(&mut self) {
        *self = SpeechEndpoint::default();
    }

    fn measure_startup(&mut self, raw: f32) {
        let db = if raw.is_finite() {
            raw.max(-100.0)
        } else {
            -100.0
        };
        self.startup_peak = self.startup_peak.max(db);
        self.startup_fall = self.startup_fall.max(self.startup_peak - db);
    }

    /// One buffer's level at `t`; `slices` are the levels of its parts, for a sound that began
    /// during calibration.
    pub fn feed(&mut self, raw: f32, t: f64, slices: &[f32]) -> Option<EndpointEvent> {
        let level = if raw.is_finite() {
            raw.max(-100.0)
        } else {
            -100.0
        };
        let event = self.step(level, t, slices);
        self.previous = level;
        event
    }

    fn step(&mut self, level: f32, t: f64, slices: &[f32]) -> Option<EndpointEvent> {
        let start = *self.started_at.get_or_insert(t);
        if !self.speaking && t - start < Self::CALIBRATION && level <= self.threshold() {
            if level > -90.0 {
                self.floor += (level - self.floor) * 0.3;
            }
            self.above = None;
            return None;
        }
        if !self.speaking {
            if level <= self.threshold() {
                if level > -90.0 {
                    self.floor += (level - self.floor) * 0.1;
                }
                self.above = None;
                return None;
            }
            let first = self.above.unwrap_or(t);
            if first - start < Self::CALIBRATION {
                if self.above.is_none() {
                    self.startup_peak = -100.0;
                    self.startup_fall = 0.0;
                }
                if self.startup_fall <= Self::STEADY_SPREAD {
                    if slices.is_empty() {
                        self.measure_startup(level);
                    } else {
                        for &db in slices {
                            self.measure_startup(db);
                        }
                    }
                }
                if self.startup_fall <= Self::STEADY_SPREAD {
                    self.above = Some(first);
                    if t - first >= Self::CALIBRATION {
                        self.floor = level;
                        self.above = None;
                    }
                    return None;
                }
            }
            self.above = Some(first);
            if t - first < Self::ATTACK {
                return None;
            }
            self.speaking = true;
            self.began = first;
            self.voice = self.previous.min(level);
            self.spike = false;
            self.above = None;
            self.below = None;
            self.steady_from = None;
            self.quiet_pending = false;
            self.quiet_sent = false;
            return Some(EndpointEvent::Start(first));
        }
        self.voice = self.voice.max(self.previous.min(level));
        if t - self.began >= Self::CAP {
            return Some(self.finish(t, "cap", t));
        }
        if let Some(ended) = self.steady_noise(level, t) {
            return Some(ended);
        }
        if level >= self.release() {
            if self.below.is_some() {
                if self.spike || level >= self.release() + 6.0 {
                    self.below = None;
                }
                self.spike = true;
            }
            return None;
        }
        self.spike = false;
        self.quiet_floor = match self.below {
            None => level,
            Some(_) => self.quiet_floor + (level - self.quiet_floor) * 0.2,
        };
        let quiet = *self.below.get_or_insert(t);
        self.signal_quiet();
        if t - quiet < Self::SILENCE {
            return None;
        }
        self.speaking = false;
        self.below = None;
        self.spoke_until = Some(quiet);
        self.last_end = "silence";
        if self.quiet_floor > -90.0 {
            self.floor = self.floor.max(self.quiet_floor);
        }
        self.voice = -100.0;
        Some(EndpointEvent::End(t))
    }

    /// True once per utterance, at the first quiet after speech.
    pub fn take_quiet(&mut self) -> bool {
        std::mem::take(&mut self.quiet_pending)
    }

    fn signal_quiet(&mut self) {
        if !self.quiet_sent {
            self.quiet_sent = true;
            self.quiet_pending = true;
        }
    }

    /// A steady level well under the peak, held long enough, is a fan or a hum: it ends the
    /// utterance.
    fn steady_noise(&mut self, level: f32, t: f64) -> Option<EndpointEvent> {
        if level > self.voice - Self::STEADY_BELOW {
            self.steady_from = None;
            return None;
        }
        let Some(from) = self.steady_from else {
            self.steady_from = Some(t);
            self.steady_low = level;
            self.steady_high = level;
            return None;
        };
        self.steady_low = self.steady_low.min(level);
        self.steady_high = self.steady_high.max(level);
        if self.steady_high - self.steady_low > Self::STEADY_SPREAD {
            self.steady_from = Some(t);
            self.steady_low = level;
            self.steady_high = level;
            return None;
        }
        if t - from >= 0.25 {
            self.signal_quiet();
        }
        if t - from < Self::STEADY {
            return None;
        }
        let noise = self.steady_high;
        let event = self.finish(t, "noise", from);
        self.floor = self.floor.max(noise - (12.0 - Self::OVER_NOISE));
        Some(event)
    }

    fn finish(&mut self, t: f64, reason: &'static str, until: f64) -> EndpointEvent {
        self.speaking = false;
        self.below = None;
        self.above = None;
        self.steady_from = None;
        self.spoke_until = Some(until);
        self.last_end = reason;
        self.voice = -100.0;
        EndpointEvent::End(t)
    }
}

// ---------------------------------------------------------------------------------------------
// The listen decision

/// What a `listen` request does (the Mac's `ListenTurn.Request`, without the typed draft this
/// helper never holds).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ListenAction {
    /// The mic already listens: Persi's line ends and listening resumes after its tail.
    Keep,
    Enable,
    /// The microphone is not allowed.
    Missing,
    Off,
    /// The shortcut stops a mic that stays on; the words already spoken still give their final.
    Stop,
    /// The shortcut while Persi speaks: the line ends and the mic listens now.
    Interrupt,
    /// The shortcut on a mic asked for and not started yet.
    Cancel,
}

/// The Mac's `ListenTurn.request`. `listening` is the Mac's `listeningEnabled`: the mic is on,
/// a mic still finishing its last words included. `resuming`: Persi's line ended and listening
/// waits out its tail.
#[allow(clippy::too_many_arguments)]
pub fn listen_action(
    on: bool,
    shortcut: bool,
    listening: bool,
    requested: bool,
    starting: bool,
    paused: bool,
    speaking: bool,
    resuming: bool,
    missing: bool,
    has_reason: bool,
) -> ListenAction {
    // A desktop refusal reason stands even when a local grant is missing.
    if !on && has_reason {
        return ListenAction::Off;
    }
    if missing {
        return ListenAction::Missing;
    }
    if !on {
        return ListenAction::Off;
    }
    if shortcut {
        // Persi's line plays, or it just ended and listening waits out its tail: the press
        // means "listen now", never "stop".
        if paused && (speaking || resuming) && listening {
            return ListenAction::Interrupt;
        }
        if starting || (requested && !listening) {
            return ListenAction::Cancel;
        }
        if listening {
            return ListenAction::Stop;
        }
    } else if listening {
        return ListenAction::Keep;
    }
    ListenAction::Enable
}

/// What the speech thread does with a [`ListenAction`] (the arms of the Mac's `listen`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MicStep {
    /// Persi's line ends; listening resumes after its tail.
    Yield,
    /// The line ends and its tail is skipped: a line still playing listens after its tail, a
    /// press in the tail listens at once.
    Interrupt,
    /// The mic opens.
    Enable,
    /// The open utterance's audio ends now; the mic turns off once its final is out.
    Finish,
    /// The mic is already finishing for a refusal: the first reason stands.
    Continue,
    /// The mic turns off now; every open utterance ends as a cancel.
    End,
}

/// The Mac's `listen` arms: `.stop` finishes the words already spoken, and a second press while
/// they finish stops at once (`turn.owed != nil`); `.off` finishes only for a desktop refusal
/// reason on a mic that is on, and a plain off ends at once.
pub fn mic_step(action: ListenAction, listening: bool, finishing: bool, reason: bool) -> MicStep {
    match action {
        ListenAction::Keep => MicStep::Yield,
        ListenAction::Interrupt => MicStep::Interrupt,
        ListenAction::Enable => MicStep::Enable,
        ListenAction::Stop if listening && !finishing => MicStep::Finish,
        ListenAction::Off if reason && listening && finishing => MicStep::Continue,
        ListenAction::Off if reason && listening => MicStep::Finish,
        _ => MicStep::End,
    }
}

/// What a runtime notice does to speech.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoticeEffect {
    /// A `cancel`: a voice check ends. Listening stays on, as on the Mac, whose cancel only
    /// silences Persi's voice (speech/voice.rs purges it); a plan built on partial words is
    /// replanned from the same utterance.
    EndCheck,
    /// The stop: the check ends, the mic and the cloud link close and the speech thread ends.
    Stop,
    /// The pill's mic button: a mic that stays on, on or off.
    Microphone,
    None,
}

pub fn notice_effect(notice: &crate::runtime::Notice) -> NoticeEffect {
    match notice {
        crate::runtime::Notice::Cancel => NoticeEffect::EndCheck,
        crate::runtime::Notice::Stop => NoticeEffect::Stop,
        crate::runtime::Notice::Microphone => NoticeEffect::Microphone,
        crate::runtime::Notice::State(_) => NoticeEffect::None,
    }
}

// ---------------------------------------------------------------------------------------------
// The choice

/// The desktop's speech choice, from `hello`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Choice {
    /// Parakeet on this PC, with the model folder the desktop sent.
    Local { model: Option<String> },
    /// OpenAI, with the secret `speechKey` brings.
    Cloud,
    /// A backend this helper does not have.
    Other(String),
}

impl Choice {
    /// No `speechBackend`, or Parakeet, is the local model: the Windows default.
    pub fn of(backend: Option<&str>, model: Option<&str>) -> Choice {
        match backend {
            None | Some(local::BACKEND) => Choice::Local {
                model: model.map(String::from),
            },
            Some(cloud::BACKEND) => Choice::Cloud,
            Some(other) => Choice::Other(other.into()),
        }
    }

    pub fn backend(&self) -> &str {
        match self {
            Choice::Local { .. } => local::BACKEND,
            Choice::Cloud => cloud::BACKEND,
            Choice::Other(id) => id,
        }
    }
}

/// What `hello` adds for speech.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Hello {
    /// Every capability speech serves for this choice, in the protocol's order.
    pub capabilities: Vec<&'static str>,
    /// The `speechFallback` to send after the reply: the backend and the reason.
    pub fallback: Option<(String, &'static str)>,
}

/// The choice, its capabilities and its fallback, given what loads (pure).
pub fn hello_for(
    choice: &Choice,
    library: Result<(), local::LoadError>,
    model_complete: bool,
) -> Hello {
    let local_ready = local::fallback_reason(library, model_complete).is_none();
    let mut served: Vec<&'static str> = CAPABILITIES.to_vec();
    if local_ready {
        served.push("localSpeech");
    }
    let fallback = match choice {
        Choice::Local { .. } => {
            local::fallback_reason(library, model_complete).map(|r| (local::BACKEND.into(), r))
        }
        Choice::Cloud => None,
        Choice::Other(id) => Some((id.clone(), "not_built")),
    };
    // `speech`: something here can hear (the local model, or OpenAI once its secret comes).
    let hears = match choice {
        Choice::Local { .. } => local_ready,
        Choice::Cloud => true,
        Choice::Other(_) => false,
    };
    if hears {
        served.push("speech");
    }
    let capabilities = crate::protocol::CAPABILITIES
        .iter()
        .copied()
        .filter(|c| served.contains(c))
        .collect();
    Hello {
        capabilities,
        fallback,
    }
}

/// The desktop's choice, recorded by [`hello`]. `None` before it: a session that never told
/// speech its hello listens with the default, and a `speechKey` then means OpenAI.
static CHOICE: Mutex<Option<Choice>> = Mutex::new(None);

/// The recorded choice, or the default.
pub fn choice() -> Choice {
    lock(&CHOICE)
        .clone()
        .unwrap_or(Choice::Local { model: None })
}

#[cfg_attr(not(windows), allow(dead_code))]
fn choose_cloud_for_key() {
    let mut c = lock(&CHOICE);
    if c.is_none() {
        *c = Some(Choice::Cloud);
    }
}

/// The fallback still to send, once: recorded by [`hello`], sent by [`greeted`] or by the first
/// `listen`.
static FALLBACK: Mutex<Option<(String, &'static str)>> = Mutex::new(None);
static FALLBACK_SENT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn fallback_event(from: &str, reason: &str) -> Value {
    json!({"event": "speechFallback", "from": from, "reason": reason})
}

/// For dispatch's `hello`: records the desktop's choice and gives what speech adds, in the
/// protocol's order. Loading the library is quick; the model loads after the reply
/// ([`greeted`]), since `hello` has 5 s and the model can take longer.
pub fn hello(request: &crate::protocol::Request) -> Hello {
    let backend = request.get("speechBackend").and_then(Value::as_str);
    let model = request.get("speechModel").and_then(Value::as_str);
    let choice = Choice::of(backend, model);
    let complete = model.is_some_and(|m| local::model_complete(Path::new(m)));
    let library = if complete {
        local::library()
    } else {
        // Without a model the library is not loaded: `model_missing` needs only the files,
        // `not_built` only a helper without the engine.
        local::library_present()
    };
    let out = hello_for(&choice, library, complete);
    *lock(&CHOICE) = Some(choice);
    *lock(&FALLBACK) = out.fallback.clone();
    FALLBACK_SENT.store(false, std::sync::atomic::Ordering::SeqCst);
    out
}

/// Takes the fallback still to send, once per hello.
#[cfg_attr(not(windows), allow(dead_code))]
fn take_fallback() -> Option<Value> {
    let fallback = lock(&FALLBACK).take()?;
    if FALLBACK_SENT.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return None;
    }
    Some(fallback_event(&fallback.0, fallback.1))
}

/// A fallback found after `hello` (a `listen` that finds nothing can hear, a model that fails to
/// load), unless one was already sent since the last hello: the pill can say why the mic stays
/// off even when hello recorded nothing.
#[cfg_attr(not(windows), allow(dead_code))]
fn late_fallback(from: &str, reason: &'static str) -> Option<Value> {
    lock(&FALLBACK).take();
    (!FALLBACK_SENT.swap(true, std::sync::atomic::Ordering::SeqCst))
        .then(|| fallback_event(from, reason))
}

/// Why nothing can hear for `choice`, given what loads (pure): `None` when something can.
pub fn unheard_reason(
    choice: &Choice,
    library: Result<(), local::LoadError>,
    model_complete: bool,
) -> Option<&'static str> {
    match choice {
        Choice::Local { model } => {
            local::fallback_reason(library, model.is_some() && model_complete)
        }
        Choice::Cloud => None,
        Choice::Other(_) => Some("not_built"),
    }
}

// ---------------------------------------------------------------------------------------------
// The engine

/// What hears the utterances.
pub enum Recognizer {
    /// Nothing can hear: every utterance ends as a cancel.
    None,
    /// The local model, one decode at a time.
    Local(Box<dyn local::Decoder>),
    /// OpenAI; its deliveries come in through [`Engine::cloud_event`].
    Cloud(cloud::Link),
}

/// A decoder that takes nothing: the local model while it loads. Segments wait for the real one.
pub struct NoDecoder;

impl local::Decoder for NoDecoder {
    fn submit(&mut self, _job: u64, _samples: Vec<f32>) -> bool {
        false
    }

    fn take(&mut self) -> Option<(u64, Option<String>)> {
        None
    }
}

enum Segment {
    None,
    Local(local::LocalSegment),
    Cloud(cloud::CloudSegment),
}

struct Utterance {
    segment: Segment,
    revision: u64,
    sent: String,
    heard: bool,
    broken: bool,
    /// The segment's final text, once it gave one (empty for a failure).
    final_text: Option<String>,
    /// When its audio ended.
    ended: Option<f64>,
    spoke_until: Option<f64>,
    end: &'static str,
    first_sent: Option<std::time::Instant>,
}

impl Utterance {
    fn new(segment: Segment) -> Utterance {
        let broken = matches!(segment, Segment::None);
        Utterance {
            segment,
            revision: 0,
            sent: String::new(),
            heard: false,
            broken,
            final_text: None,
            ended: None,
            spoke_until: None,
            end: "silence",
            first_sent: None,
        }
    }

    fn answered(&self) -> bool {
        self.final_text.is_some() || matches!(self.segment, Segment::None)
    }
}

fn ms_ago(then: Option<f64>, now: f64, max: f64) -> Option<i64> {
    let then = then?;
    if !then.is_finite() || !now.is_finite() {
        return None;
    }
    let ms = ((now - then) * 1000.0).round().max(0.0);
    (ms <= max).then_some(ms as i64)
}

fn instant_ago(then: Option<std::time::Instant>) -> Option<i64> {
    then.map(|t| (t.elapsed().as_secs_f64() * 1000.0).round().min(120_000.0) as i64)
}

/// One listening run: 16 kHz audio in, `partial`, `quiet`, `final` and `speechFallback` out
/// (the Mac's speech queue and `SpeechUtterances`, one recognizer segment per utterance). Every
/// method returns the events to send, in order.
pub struct Engine {
    endpoint: SpeechEndpoint,
    recognizer: Recognizer,
    preroll: VecDeque<f32>,
    open: BTreeMap<u64, Utterance>,
    current: Option<u64>,
    count: u64,
    closing: bool,
}

impl Engine {
    pub fn new(recognizer: Recognizer) -> Engine {
        Engine {
            endpoint: SpeechEndpoint::default(),
            recognizer,
            preroll: VecDeque::with_capacity(PREROLL),
            open: BTreeMap::new(),
            current: None,
            count: 0,
            closing: false,
        }
    }

    /// The local model loaded: utterances waiting for it decode now.
    pub fn set_decoder(&mut self, decoder: Box<dyn local::Decoder>) {
        if let Recognizer::Local(slot) = &mut self.recognizer {
            *slot = decoder;
        }
    }

    /// Speech is going on now.
    pub fn speaking(&self) -> bool {
        self.endpoint.speaking()
    }

    /// No utterance is open or owes its final.
    pub fn drained(&self) -> bool {
        self.open.is_empty()
    }

    /// One chunk of 16 kHz mono audio, heard at `t` seconds.
    pub fn audio(&mut self, samples: &[f32], t: f64) -> Vec<Value> {
        let mut out = Vec::new();
        let level = mic::level_db(samples);
        let slices: Vec<f32> = samples.chunks(160).map(mic::level_db).collect();
        let event = self.endpoint.feed(level, t, &slices);
        if matches!(event, Some(EndpointEvent::Start(_))) && !self.closing {
            self.start(&mut out, t);
        }
        if self.endpoint.take_quiet()
            && let Some(n) = self.current
            && let Some(u) = self.open.get(&n)
            && u.revision >= 1
        {
            out.push(json!({"event": "quiet", "utterance": n, "revision": u.revision}));
        }
        match self.current {
            Some(n) => {
                let reports = self.append(n, samples);
                self.apply(&mut out, n, reports, t);
            }
            None => {
                self.preroll.extend(samples.iter().copied());
                let extra = self.preroll.len().saturating_sub(PREROLL);
                self.preroll.drain(..extra);
            }
        }
        if matches!(event, Some(EndpointEvent::End(_))) {
            let (until, end) = (self.endpoint.spoke_until(), self.endpoint.last_end());
            self.end_audio(&mut out, until, end, t);
        }
        out.extend(self.tick(t));
        out
    }

    /// Time passes: decodes that finished, segments' deadlines and utterances that expired.
    pub fn tick(&mut self, t: f64) -> Vec<Value> {
        let mut out = Vec::new();
        let keys: Vec<u64> = self.open.keys().copied().collect();
        match &mut self.recognizer {
            Recognizer::Local(decoder) => {
                Self::decoded(&mut self.open, &mut out, decoder.as_mut());
                for &n in &keys {
                    if let Some(Utterance {
                        segment: Segment::Local(s),
                        ..
                    }) = self.open.get_mut(&n)
                    {
                        let reports = s.pump(decoder.as_mut());
                        Self::apply_to(&mut self.open, &mut out, n, reports);
                    }
                }
                // A decoder that answers at once (a test's) answers what the pump just gave it.
                Self::decoded(&mut self.open, &mut out, decoder.as_mut());
            }
            Recognizer::Cloud(link) => {
                link.tick();
                for &n in &keys {
                    if let Some(Utterance {
                        segment: Segment::Cloud(s),
                        ..
                    }) = self.open.get_mut(&n)
                    {
                        let reports: Vec<local::Report> =
                            s.tick(link, t).into_iter().map(report_of).collect();
                        Self::apply_to(&mut self.open, &mut out, n, reports);
                    }
                }
            }
            Recognizer::None => {}
        }
        for n in keys {
            let Some(u) = self.open.get(&n) else {
                continue;
            };
            if u.ended.is_some_and(|e| t - e >= EXPIRE_AFTER) {
                self.close(&mut out, n, true, t);
            } else if u.ended.is_some() && u.answered() {
                let cancel = u.broken;
                self.close(&mut out, n, cancel, t);
            }
        }
        out
    }

    /// Every decode that finished, to the segment that waits for it.
    fn decoded(
        open: &mut BTreeMap<u64, Utterance>,
        out: &mut Vec<Value>,
        decoder: &mut dyn local::Decoder,
    ) {
        while let Some((job, text)) = decoder.take() {
            let owner = open.iter_mut().find_map(|(n, u)| match &mut u.segment {
                Segment::Local(s) if s.waiting_for() == Some(job) => Some((*n, s)),
                _ => None,
            });
            if let Some((n, segment)) = owner {
                let reports = segment.decoded(job, text, decoder);
                Self::apply_to(open, out, n, reports);
            }
        }
    }

    /// One delivery of the cloud link for a turn.
    pub fn cloud_event(
        &mut self,
        turn: cloud::TurnId,
        event: cloud::LinkEvent,
        t: f64,
    ) -> Vec<Value> {
        let mut out = Vec::new();
        let Recognizer::Cloud(link) = &self.recognizer else {
            return out;
        };
        let owner = self
            .open
            .iter_mut()
            .find_map(|(n, u)| match &mut u.segment {
                Segment::Cloud(s) if s.turn() == turn => Some((*n, s)),
                _ => None,
            });
        if let Some((n, segment)) = owner {
            let reports: Vec<local::Report> = segment
                .event(link, event)
                .into_iter()
                .map(report_of)
                .collect();
            self.apply(&mut out, n, reports, t);
        }
        out.extend(self.tick(t));
        out
    }

    /// Listening pauses or stops at once (Persi speaks, a cancel): every open utterance ends as
    /// a cancel.
    pub fn cancel_all(&mut self, t: f64) -> Vec<Value> {
        let mut out = Vec::new();
        self.current = None;
        self.closing = false;
        self.endpoint.reset();
        self.preroll.clear();
        let keys: Vec<u64> = self.open.keys().copied().collect();
        for n in keys {
            self.close(&mut out, n, true, t);
        }
        out
    }

    /// The mic is about to turn off: the open utterance's audio ends now and no new one opens.
    /// The words already spoken still give their final; [`Engine::drained`] says when.
    pub fn finish(&mut self, t: f64) -> Vec<Value> {
        let mut out = Vec::new();
        self.closing = true;
        self.endpoint.reset();
        if self.current.is_some() {
            self.end_audio(&mut out, None, "finish", t);
        }
        out.extend(self.tick(t));
        out
    }

    fn start(&mut self, out: &mut Vec<Value>, t: f64) {
        self.count += 1;
        let n = self.count;
        let preroll: Vec<f32> = self.preroll.drain(..).collect();
        let (segment, reports) = match &mut self.recognizer {
            Recognizer::None => (Segment::None, Vec::new()),
            Recognizer::Local(_) => (
                Segment::Local(local::LocalSegment::new(&preroll)),
                Vec::new(),
            ),
            Recognizer::Cloud(link) => {
                let (segment, reports) = cloud::CloudSegment::new(link, &preroll);
                (
                    Segment::Cloud(segment),
                    reports.into_iter().map(report_of).collect(),
                )
            }
        };
        self.open.insert(n, Utterance::new(segment));
        self.current = Some(n);
        self.apply(out, n, reports, t);
    }

    fn append(&mut self, n: u64, samples: &[f32]) -> Vec<local::Report> {
        let Some(u) = self.open.get_mut(&n) else {
            return Vec::new();
        };
        match (&mut u.segment, &mut self.recognizer) {
            (Segment::Local(s), Recognizer::Local(decoder)) => s.append(samples, decoder.as_mut()),
            (Segment::Cloud(s), Recognizer::Cloud(link)) => {
                s.append(link, samples);
                if u.first_sent.is_none() {
                    u.first_sent = link.first_sent(s.turn());
                }
            }
            _ => {}
        }
        Vec::new()
    }

    fn end_audio(&mut self, out: &mut Vec<Value>, until: Option<f64>, end: &'static str, t: f64) {
        let Some(n) = self.current.take() else {
            return;
        };
        let Some(u) = self.open.get_mut(&n) else {
            return;
        };
        u.ended = Some(t);
        u.spoke_until = until;
        u.end = end;
        let reports = match (&mut u.segment, &mut self.recognizer) {
            (Segment::Local(s), Recognizer::Local(decoder)) => s.end_audio(decoder.as_mut()),
            (Segment::Cloud(s), Recognizer::Cloud(link)) => {
                let reports = s.end_audio(link, t);
                if u.first_sent.is_none() {
                    u.first_sent = link.first_sent(s.turn());
                }
                reports.into_iter().map(report_of).collect()
            }
            _ => Vec::new(),
        };
        self.apply(out, n, reports, t);
    }

    fn apply(&mut self, out: &mut Vec<Value>, n: u64, reports: Vec<local::Report>, t: f64) {
        Self::apply_to(&mut self.open, out, n, reports);
        if let Some(u) = self.open.get(&n)
            && u.ended.is_some()
            && u.answered()
        {
            let cancel = u.broken;
            self.close(out, n, cancel, t);
        }
    }

    fn apply_to(
        open: &mut BTreeMap<u64, Utterance>,
        out: &mut Vec<Value>,
        n: u64,
        reports: Vec<local::Report>,
    ) {
        let Some(u) = open.get_mut(&n) else {
            return;
        };
        for report in reports {
            match report {
                local::Report::Partial(text) => {
                    if !text.is_empty() {
                        u.heard = true;
                    }
                    if u.ended.is_none() && !u.broken && !text.is_empty() && text != u.sent {
                        u.revision += 1;
                        u.sent = text.clone();
                        out.push(json!({
                            "event": "partial", "utterance": n, "revision": u.revision, "text": text,
                        }));
                    }
                }
                local::Report::Final(text) => {
                    // An empty final after words: the words were never resolved, a cancel.
                    if text.is_empty() && u.heard {
                        u.broken = true;
                    }
                    if !text.is_empty() {
                        u.heard = true;
                    }
                    u.final_text = Some(text);
                }
                local::Report::Failed => {
                    u.broken = true;
                    u.final_text = Some(String::new());
                }
            }
        }
    }

    /// The utterance's one final, a cancel when `cancel`; for OpenAI, its fallback note first.
    fn close(&mut self, out: &mut Vec<Value>, n: u64, cancel: bool, t: f64) {
        let Some(mut u) = self.open.remove(&n) else {
            return;
        };
        if self.current == Some(n) {
            self.current = None;
        }
        match (&mut u.segment, &self.recognizer) {
            (Segment::Local(s), _) if !s.done() => s.cancel(),
            (Segment::Cloud(s), Recognizer::Cloud(link)) if !s.done() => s.cancel(link),
            _ => {}
        }
        let text = if cancel || u.broken {
            String::new()
        } else {
            u.final_text.clone().unwrap_or_default()
        };
        let changed = !text.is_empty() && text != u.sent;
        let revision = (u.revision + u64::from(changed)).max(1);
        let mut event =
            json!({"event": "final", "utterance": n, "revision": revision, "text": text});
        if !text.is_empty() {
            if let Some(ago) = ms_ago(u.spoke_until, t, 60_000.0) {
                event["audioEndMsAgo"] = ago.into();
            }
            event["end"] = u.end.into();
        }
        if let Segment::Cloud(s) = &u.segment {
            if !text.is_empty() {
                event["speech"] = cloud::BACKEND.into();
                if let Some(ms) = instant_ago(u.first_sent) {
                    event["firstSentMsAgo"] = ms.into();
                }
                if let Some(ms) = instant_ago(s.first_partial()) {
                    event["firstPartialMsAgo"] = ms.into();
                }
            }
            // The note goes first, so the desktop ties it to the state change the final starts.
            if let Some(reason) = s.fallback()
                && (!text.is_empty() || reason == "lost")
            {
                out.push(fallback_event(cloud::BACKEND, reason));
            }
        }
        out.push(event);
    }
}

fn report_of(report: cloud::SegmentReport) -> local::Report {
    match report {
        cloud::SegmentReport::Partial(text) => local::Report::Partial(text),
        cloud::SegmentReport::Final(text) => local::Report::Final(text),
        cloud::SegmentReport::Failed => local::Report::Failed,
    }
}

// ---------------------------------------------------------------------------------------------
// The voice check

/// The Mac's `AgentVoiceCheck` and `VoiceCheckHearing`, as far as the inline check needs them.
pub mod practice {
    /// With no sound at all the check ends after `QUIET` seconds; once sound starts it has
    /// `LONGEST`.
    pub const QUIET: f64 = 8.0;
    pub const LONGEST: f64 = 18.0;
    /// The whole check.
    pub const UNTIL: f64 = 55.0;
    pub const SAID_MAX: usize = 600;
    /// What the inline `reply` check says when it heard words.
    pub const HEARD: &str = "Yes, I can hear you.";

    /// The level as the meter shows it, 0 to 100.
    pub fn meter(db: f32) -> i64 {
        if db.is_finite() {
            ((db + 56.0) * 2.3).clamp(0.0, 100.0).round() as i64
        } else {
            0
        }
    }

    /// The words so far, as one bounded line.
    pub fn said(words: &str) -> String {
        format!("said:{}", super::local::line(words, SAID_MAX))
    }

    /// Only a final changes the scene; the words never choose anything else.
    pub fn scene(words: &str) -> &'static str {
        let lower = words.to_lowercase();
        let parts: Vec<&str> = lower
            .split(|c: char| !c.is_alphanumeric())
            .filter(|p| !p.is_empty())
            .collect();
        if parts.is_empty() {
            return "missed";
        }
        let phrase = parts.join(" ");
        let scenes: [(&str, &[&str]); 3] = [
            ("sunset", &["sunset", "sun set", "dusk"]),
            ("night", &["night", "nighttime", "night time", "midnight"]),
            ("day", &["day", "daytime", "day time", "morning", "sunrise"]),
        ];
        let lead = [
            "",
            "make it ",
            "make it a ",
            "show ",
            "show me ",
            "change it to ",
            "switch to ",
            "turn it to ",
            "turn it into ",
        ];
        for (scene, names) in scenes {
            for name in names {
                for prefix in lead {
                    let command = format!("{prefix}{name}");
                    if phrase == command
                        || phrase == format!("please {command}")
                        || phrase == format!("{command} please")
                        || phrase == format!("can you {command}")
                    {
                        return scene;
                    }
                }
            }
        }
        "heard"
    }

    /// Listening ran out with no final: sound that gave no words, or no sound at all.
    pub fn timed_out(sound: bool) -> &'static str {
        if sound { "missed" } else { "silence" }
    }
}

// ---------------------------------------------------------------------------------------------
// The session's speech, on Windows

/// For runtime.rs, after the hello reply: starts hearing the session's notices (the pill's mic
/// button before any `listen`, and a cancel or the stop silencing Persi's voice), sends the
/// fallback hello recorded and loads the local model in the background, so it is ready for the
/// first words. A load that fails says `model_failed`.
#[cfg(windows)]
pub fn greeted(events: &crate::runtime::Events) {
    win::hear(events);
    if let Some(event) = take_fallback() {
        events.emit(event);
    }
    if let Choice::Local { model: Some(model) } = choice()
        && local::library().is_ok()
        && local::model_complete(Path::new(&model))
    {
        let events = events.clone();
        local::prepare(&model, move || {
            if let Some(event) = late_fallback(local::BACKEND, "model_failed") {
                events.emit(event);
            }
        });
    }
}

/// Persi's voice starts or stops: listening pauses, and comes back 0.6 s after it ends.
pub fn speaking(on: bool) {
    #[cfg(windows)]
    win::speaking(on);
    #[cfg(not(windows))]
    let _ = on;
}

/// runtime.rs routes here, on the companion: `listen` (after `start`), `speechKey` (in every
/// phase after `hello`), and `permissions` `voiceCheck` and `request` `microphone`.
#[cfg(windows)]
pub fn handle(
    session: &mut crate::runtime::Session,
    request: &crate::protocol::Request,
) -> crate::runtime::Reply {
    win::handle(session, request)
}

#[cfg(windows)]
mod win {
    use super::{
        Choice, Engine, MicStep, NoticeEffect, Recognizer, choice, choose_cloud_for_key, cloud,
        late_fallback, local, lock, mic, practice, take_fallback, unheard_reason,
    };
    use crate::protocol::Request;
    use crate::runtime::{Events, Later, Reply, Session, error};
    use serde_json::{Value, json};
    use std::path::Path;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
    use std::time::{Duration, Instant};

    /// A cloud link of the voice check's own, with the session's secret, and its deliveries.
    type Fork = Option<(cloud::Link, Receiver<cloud::Delivery>)>;

    /// What the speech thread is told. Holds the secret: never `Debug`.
    enum Input {
        Mic(u64, mic::MicEvent),
        Listen {
            on: bool,
            shortcut: bool,
            reason: bool,
            forget_key: bool,
            answer: Sender<bool>,
        },
        Key {
            secret: String,
            model: String,
        },
        /// A voice check asks for a link with the session's secret; none without one. Read in
        /// order after every earlier `speechKey`.
        Fork(Sender<Fork>),
        Speaking(bool),
        Microphone,
        Stop,
    }

    /// The running speech thread, with its number: a thread that ends clears only its own.
    static THREAD: Mutex<Option<(u64, Sender<Input>)>> = Mutex::new(None);
    static THREADS: AtomicU64 = AtomicU64::new(0);
    /// A voice check runs; a cancel or the stop ends it.
    static CHECKING: AtomicBool = AtomicBool::new(false);
    static CHECK_CANCELLED: AtomicBool = AtomicBool::new(false);

    /// How often the speech thread looks at its deadlines with no input.
    const TICK: Duration = Duration::from_millis(20);
    /// How long a `listen` waits for the microphone to open or fail.
    const OPEN_WAIT: Duration = Duration::from_millis(1000);

    fn report(id: i64) -> Value {
        json!({
            "id": id,
            "op": "permissions",
            "permissions": mic::with_microphone(crate::access::report()),
        })
    }

    /// The speech thread, started on first use with the session's events and hooks.
    fn thread(events: &Events) -> Option<Sender<Input>> {
        let mut slot = lock(&THREAD);
        if let Some((_, tx)) = slot.as_ref() {
            return Some(tx.clone());
        }
        let number = THREADS.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = mpsc::channel::<Input>();
        let own = tx.clone();
        let ev = events.clone();
        std::thread::Builder::new()
            .name("persi-speech".into())
            .spawn(move || Speech::new(ev, own).run(rx, number))
            .ok()?;
        *slot = Some((number, tx.clone()));
        drop(slot);
        // hello registered it already (greeted); again here, so a thread is never without it.
        hear(events);
        Some(tx)
    }

    /// The speech thread's input, when it runs.
    fn running() -> Option<Sender<Input>> {
        lock(&THREAD).as_ref().map(|(_, tx)| tx.clone())
    }

    /// The session's notices for speech, from `hello` on. A cancel or the stop ends a voice
    /// check and silences Persi's voice, including the check's own spoken reply, which no `say`
    /// registered voice.rs's hook for. The stop ends the speech thread. The pill's mic button
    /// starts the speech thread when nothing started it yet: a click before the first `listen`
    /// is a mic that turns on, never a click that is lost.
    pub(super) fn hear(events: &Events) {
        let session = events.clone();
        events.on("speech", move |notice| match super::notice_effect(notice) {
            // Listening stays on through a cancel.
            NoticeEffect::EndCheck => {
                CHECK_CANCELLED.store(true, Ordering::SeqCst);
                super::voice::cut();
            }
            NoticeEffect::Stop => {
                CHECK_CANCELLED.store(true, Ordering::SeqCst);
                super::voice::cut();
                if let Some(tx) = running() {
                    let _ = tx.send(Input::Stop);
                }
            }
            NoticeEffect::Microphone => {
                if !session.stopping()
                    && let Some(tx) = thread(&session)
                {
                    let _ = tx.send(Input::Microphone);
                }
            }
            NoticeEffect::None => {}
        });
    }

    pub(super) fn speaking(on: bool) {
        if let Some(tx) = running() {
            let _ = tx.send(Input::Speaking(on));
        }
    }

    pub(super) fn handle(session: &mut Session, request: &Request) -> Reply {
        let id = request.id;
        let op = request.op.as_str();
        let text = |k: &str| request.get(k).and_then(Value::as_str).map(String::from);
        let flag = |k: &str| request.get(k).and_then(Value::as_bool) == Some(true);
        match op {
            "listen" => {
                let Some(tx) = thread(&session.events()) else {
                    return Some(error(id, op, "internal"));
                };
                let (answer, heard) = mpsc::channel();
                let sent = tx.send(Input::Listen {
                    on: flag("on"),
                    shortcut: flag("shortcut"),
                    reason: request.get("reason").is_some(),
                    forget_key: flag("forgetKey"),
                    answer,
                });
                if sent.is_err() {
                    return Some(error(id, op, "internal"));
                }
                let listening = heard
                    .recv_timeout(OPEN_WAIT + Duration::from_millis(500))
                    .unwrap_or(false);
                Some(json!({"id": id, "op": op, "listening": listening}))
            }
            "speechKey" => {
                let (Some(secret), Some(model)) = (text("secret"), text("model")) else {
                    return Some(error(id, op, "bad_request"));
                };
                choose_cloud_for_key();
                let Some(tx) = thread(&session.events()) else {
                    return Some(error(id, op, "internal"));
                };
                // Before the reply: once the desktop reads ok, the next turn uses this secret.
                if tx.send(Input::Key { secret, model }).is_err() {
                    return Some(error(id, op, "internal"));
                }
                Some(json!({"id": id, "op": op, "ok": true}))
            }
            "permissions" => match request.get("action").and_then(Value::as_str) {
                Some("request") => {
                    let Some(later) = session.later() else {
                        return Some(error(id, op, "busy"));
                    };
                    let spawned = std::thread::Builder::new()
                        .name("persi-speech-request".into())
                        .spawn(move || {
                            // One capture opens and closes; its proof is the report's state.
                            let _ = mic::probe();
                            later.answer(report(id));
                        });
                    if spawned.is_err() {
                        return Some(error(id, op, "internal"));
                    }
                    None
                }
                Some("voiceCheck") => {
                    // As on the Mac: only before a session, and one at a time.
                    if session.live().is_some() || CHECKING.swap(true, Ordering::SeqCst) {
                        return Some(error(id, op, "busy"));
                    }
                    let Some(later) = session.later_exclusive() else {
                        CHECKING.store(false, Ordering::SeqCst);
                        return Some(error(id, op, "busy"));
                    };
                    // Registers the cancel and stop hooks before the check runs.
                    let speech = thread(&session.events());
                    CHECK_CANCELLED.store(false, Ordering::SeqCst);
                    let events = session.events();
                    let reply = text("inline").as_deref() == Some("reply");
                    let spawned = std::thread::Builder::new()
                        .name("persi-speech-check".into())
                        .spawn(move || {
                            check(&events, later, reply, speech);
                            CHECKING.store(false, Ordering::SeqCst);
                        });
                    if spawned.is_err() {
                        CHECKING.store(false, Ordering::SeqCst);
                    }
                    None
                }
                _ => Some(error(id, op, "unsupported")),
            },
            _ => Some(error(id, op, "unsupported")),
        }
    }

    /// What the local model can hear with now.
    enum LocalDecoder {
        Ready(Box<dyn local::Decoder>),
        /// Still loading: the words wait for it.
        Loading,
        /// It failed to load, or no thread could start to decode on: nothing can hear.
        Failed,
    }

    /// The local model's decoder, when it is loaded; starts loading it when it is not.
    fn local_decoder(model: &str, events: &Events) -> LocalDecoder {
        if local::status() == local::Status::Idle {
            let events = events.clone();
            local::prepare(model, move || {
                if let Some(event) = late_fallback(local::BACKEND, "model_failed") {
                    events.emit(event);
                }
            });
        }
        match local::recognizer(Duration::ZERO) {
            Some(recognizer) => {
                match local::DecodeThread::spawn(move |samples| Some(recognizer.decode(samples))) {
                    Some(decoder) => LocalDecoder::Ready(Box::new(decoder)),
                    None => LocalDecoder::Failed,
                }
            }
            None => match local::status() {
                // Ready a moment after it was asked: the next tick takes it.
                local::Status::Loading | local::Status::Ready => LocalDecoder::Loading,
                local::Status::Idle | local::Status::Failed => LocalDecoder::Failed,
            },
        }
    }

    /// The speech thread: the microphone, the engine and the cloud link.
    struct Speech {
        events: Events,
        own: Sender<Input>,
        started: Instant,
        link: Option<cloud::Link>,
        deliveries: Option<Receiver<cloud::Delivery>>,
        capture: Option<mic::Capture>,
        /// Which capture its events are from.
        generation: u64,
        engine: Option<Engine>,
        /// The local model is still loading for this run.
        waiting_for_model: bool,
        /// The mic was asked for and has not opened yet, with the listen still to answer.
        opening: Option<(Sender<bool>, Instant)>,
        opened: bool,
        watch: mic::MicWatch,
        /// Persi speaks, and when listening comes back after it.
        voice: bool,
        resume_at: Option<f64>,
        /// The mic turns off once the open utterance's final is out, or by this time.
        finishing: Option<f64>,
    }

    impl Speech {
        fn new(events: Events, own: Sender<Input>) -> Speech {
            Speech {
                events,
                own,
                started: Instant::now(),
                link: None,
                deliveries: None,
                capture: None,
                generation: 0,
                engine: None,
                waiting_for_model: false,
                opening: None,
                opened: false,
                watch: mic::MicWatch::default(),
                voice: false,
                resume_at: None,
                finishing: None,
            }
        }

        fn now(&self) -> f64 {
            self.started.elapsed().as_secs_f64()
        }

        fn emit_all(&self, events: Vec<Value>) {
            for event in events {
                self.events.emit(event);
            }
        }

        /// The mic is on: listening, or finishing the words already spoken (the Mac's
        /// `listeningEnabled`). Every listen decision reads this.
        fn mic_on(&self) -> bool {
            self.capture.is_some() && self.engine.is_some()
        }

        /// The mic listens for new words: what a `listen` reply says.
        fn listening(&self) -> bool {
            self.mic_on() && self.finishing.is_none()
        }

        /// Persi's line ended and listening waits out its tail.
        fn tail(&self, t: f64) -> bool {
            self.resume_at.is_some_and(|at| t < at)
        }

        fn run(mut self, rx: Receiver<Input>, number: u64) {
            loop {
                let input = rx.recv_timeout(TICK);
                let t = self.now();
                match input {
                    Ok(Input::Stop) | Err(RecvTimeoutError::Disconnected) => break,
                    Ok(input) => self.input(input, t),
                    Err(RecvTimeoutError::Timeout) => {}
                }
                if self.events.stopping() {
                    break;
                }
                self.tick(t);
            }
            let t = self.now();
            self.close_mic(false, t);
            if let Some(link) = self.link.take() {
                link.close();
            }
            // Only its own: a newer thread's place is never cleared by an older one ending.
            let mut slot = lock(&THREAD);
            if slot.as_ref().is_some_and(|(n, _)| *n == number) {
                slot.take();
            }
        }

        fn input(&mut self, input: Input, t: f64) {
            match input {
                Input::Mic(generation, event) if generation == self.generation => {
                    self.mic(event, t)
                }
                Input::Mic(..) => {}
                Input::Listen {
                    on,
                    shortcut,
                    reason,
                    forget_key,
                    answer,
                } => self.listen(on, shortcut, reason, forget_key, answer, t),
                Input::Key { secret, model } => {
                    let link = self.link();
                    link.set_key(secret, model);
                }
                Input::Fork(reply) => {
                    let fork = self
                        .link
                        .as_ref()
                        .filter(|link| link.holds_secret())
                        .map(cloud::Link::fork);
                    let _ = reply.send(fork);
                }
                Input::Speaking(on) => self.speaking(on, t),
                Input::Microphone => {
                    // The pill's mic button: a mic that stays on, on or off. A mic finishing
                    // its last words is on, so the click turns it off at once.
                    let (answer, _) = mpsc::channel();
                    let on = !self.mic_on();
                    self.listen(on, false, false, false, answer, t);
                }
                Input::Stop => {}
            }
        }

        fn link(&mut self) -> cloud::Link {
            if let Some(link) = &self.link {
                return link.clone();
            }
            let languages = cloud::languages(locale().as_deref());
            let (link, deliveries) =
                cloud::Link::new(cloud::Endpoint::production(), cloud::connector(), languages);
            self.link = Some(link.clone());
            self.deliveries = Some(deliveries);
            link
        }

        fn listen(
            &mut self,
            on: bool,
            shortcut: bool,
            reason: bool,
            forget_key: bool,
            answer: Sender<bool>,
            t: f64,
        ) {
            // Before anything else: a refused secret is never used again.
            if forget_key && let Some(link) = &self.link {
                link.forget();
            }
            let tail = self.tail(t);
            // Windows has no prompt and its privacy switch can change at any time, so a denied
            // proof never stands in for a try: every listen opens the mic, and a refused capture
            // turns it off again and records `denied` (mic.rs).
            let action = super::listen_action(
                on,
                shortcut,
                self.mic_on(),
                self.opening.is_some(),
                self.opening.is_some(),
                self.voice || tail,
                self.voice,
                tail,
                false,
                reason,
            );
            match super::mic_step(action, self.mic_on(), self.finishing.is_some(), reason) {
                MicStep::Yield => {
                    // Persi's line ends; listening resumes after its tail.
                    super::voice::interrupt();
                    let _ = answer.send(self.listening() && self.opened);
                }
                MicStep::Interrupt => {
                    if self.voice {
                        // The line ends; its end starts the tail (`speaking` off).
                        super::voice::interrupt();
                    } else {
                        // A press in the tail listens at once.
                        self.resume_at = Some(t);
                    }
                    let _ = answer.send(self.listening() && self.opened);
                }
                MicStep::Enable => self.enable(answer, t),
                MicStep::Finish => {
                    // Words already spoken still give their final.
                    if let Some(engine) = &mut self.engine {
                        let out = engine.finish(t);
                        self.emit_all(out);
                    }
                    self.finishing = Some(t + super::EXPIRE_AFTER);
                    let _ = answer.send(false);
                }
                MicStep::Continue => {
                    let _ = answer.send(false);
                }
                MicStep::End => {
                    self.end(t);
                    let _ = answer.send(false);
                }
            }
        }

        /// Opens the mic with the chosen recognizer, or says why nothing can hear.
        fn enable(&mut self, answer: Sender<bool>, t: f64) {
            if let Some(event) = take_fallback() {
                self.events.emit(event);
            }
            // An old capture closes first, its open utterances as cancels, so closing it never
            // undoes the OpenAI warm-up below.
            self.close_mic(false, t);
            let chosen = choice();
            let complete = match &chosen {
                Choice::Local { model: Some(m) } => local::model_complete(Path::new(m)),
                _ => false,
            };
            // As at hello: without a model the library is not loaded.
            let library = if complete {
                local::library()
            } else {
                local::library_present()
            };
            let reason = unheard_reason(&chosen, library, complete);
            let recognizer = match (&chosen, reason) {
                (Choice::Local { model: Some(model) }, None) => {
                    match local_decoder(model, &self.events) {
                        LocalDecoder::Ready(decoder) => Some(Recognizer::Local(decoder)),
                        LocalDecoder::Failed => None,
                        LocalDecoder::Loading => {
                            // Still loading: the mic opens and the words wait for it.
                            self.waiting_for_model = true;
                            Some(Recognizer::Local(Box::new(super::NoDecoder)))
                        }
                    }
                }
                (Choice::Cloud, None) => {
                    let link = self.link();
                    link.warm();
                    Some(Recognizer::Cloud(link))
                }
                _ => None,
            };
            let Some(recognizer) = recognizer else {
                // Nothing can hear: the mic stays off, typing works, and the pill says why.
                if let Some(event) =
                    late_fallback(chosen.backend(), reason.unwrap_or("model_failed"))
                {
                    self.events.emit(event);
                }
                let _ = answer.send(false);
                return;
            };
            self.engine = Some(Engine::new(recognizer));
            self.finishing = None;
            self.generation += 1;
            let generation = self.generation;
            let sink = self.own.clone();
            let Some(capture) = mic::Capture::start(move |event| {
                let _ = sink.send(Input::Mic(generation, event));
            }) else {
                // No thread for the mic: nothing listens, and no later listen thinks it does.
                self.close_mic(false, t);
                let _ = answer.send(false);
                return;
            };
            self.capture = Some(capture);
            self.opened = false;
            self.opening = Some((answer, Instant::now()));
            self.watch.reset(Some(t));
        }

        fn mic(&mut self, event: mic::MicEvent, t: f64) {
            match event {
                mic::MicEvent::Opened => {
                    self.opened = true;
                    if let Some((answer, _)) = self.opening.take() {
                        let _ = answer.send(true);
                    }
                    self.events.emit(json!({"event": "mute", "on": false}));
                }
                mic::MicEvent::Audio(samples) => {
                    if self.watch.buffer(t) {
                        self.events
                            .emit(json!({"event": "mic", "state": "flowing"}));
                    }
                    // Persi's own voice is not a request.
                    if self.voice || self.resume_at.is_some_and(|at| t < at) {
                        return;
                    }
                    self.resume_at = None;
                    if let Some(engine) = &mut self.engine {
                        let out = engine.audio(&samples, t);
                        self.emit_all(out);
                    }
                }
                mic::MicEvent::Failed(_) => {
                    if let Some((answer, _)) = self.opening.take() {
                        let _ = answer.send(false);
                    }
                    self.end(t);
                }
            }
        }

        fn speaking(&mut self, on: bool, t: f64) {
            if on {
                self.voice = true;
                self.resume_at = None;
                // Open utterances end as cancels: the line is not the person's.
                if let Some(engine) = &mut self.engine {
                    let out = engine.cancel_all(t);
                    self.emit_all(out);
                }
            } else if self.voice {
                self.voice = false;
                self.resume_at = Some(t + super::RESUME_AFTER);
            }
            // A pause is not a silence: a warning sent before it is cleared, as the Mac does
            // when its engine stops for a spoken reply.
            self.clear_silent();
            self.watch.reset(self.capture.as_ref().map(|_| t));
        }

        /// The desktop and the pill hold one mic-silent warning: once listening ends or pauses,
        /// a warning that was sent is taken back (the Mac's `micSilent(false)`).
        fn clear_silent(&mut self) {
            if self.watch.silent() {
                self.events
                    .emit(json!({"event": "mic", "state": "flowing"}));
            }
        }

        /// The mic turns off now; every open utterance ends as a cancel.
        fn end(&mut self, t: f64) {
            self.close_mic(true, t);
        }

        /// Closes the capture, the engine and the cloud link. Every utterance still owed its
        /// final gets it here, as a cancel: no path drops one.
        fn close_mic(&mut self, say: bool, t: f64) {
            if let Some(mut engine) = self.engine.take() {
                let out = engine.cancel_all(t);
                self.emit_all(out);
            }
            let was = self.capture.take().is_some();
            self.finishing = None;
            self.waiting_for_model = false;
            self.generation += 1;
            if let Some((answer, _)) = self.opening.take() {
                let _ = answer.send(false);
            }
            self.clear_silent();
            self.watch.reset(None);
            if let Some(link) = &self.link {
                link.close();
            }
            if was && say {
                self.events.emit(json!({"event": "mute", "on": true}));
            }
            self.opened = false;
        }

        fn tick(&mut self, t: f64) {
            // The cloud link's deliveries: key loss is said whether or not the mic is on.
            let mut deliveries = Vec::new();
            if let Some(rx) = &self.deliveries {
                while let Ok(d) = rx.try_recv() {
                    deliveries.push(d);
                }
            }
            for delivery in deliveries {
                match delivery {
                    cloud::Delivery::KeyLost(reason) => self
                        .events
                        .emit(json!({"event": "speechKeyLost", "reason": reason})),
                    cloud::Delivery::Turn(turn, event) => {
                        if let Some(engine) = &mut self.engine {
                            let out = engine.cloud_event(turn, event, t);
                            self.emit_all(out);
                        }
                    }
                }
            }
            if self.waiting_for_model {
                match local::status() {
                    local::Status::Ready => {
                        let decoder = match choice() {
                            Choice::Local { model: Some(model) } => {
                                local_decoder(&model, &self.events)
                            }
                            _ => LocalDecoder::Failed,
                        };
                        match decoder {
                            LocalDecoder::Ready(decoder) => {
                                if let Some(engine) = &mut self.engine {
                                    engine.set_decoder(decoder);
                                }
                                self.waiting_for_model = false;
                            }
                            LocalDecoder::Loading => {}
                            LocalDecoder::Failed => {
                                // The model loaded and nothing can decode with it: the mic
                                // turns off rather than listen to words nothing will hear.
                                self.waiting_for_model = false;
                                if let Some(event) = late_fallback(local::BACKEND, "model_failed") {
                                    self.events.emit(event);
                                }
                                self.end(t);
                            }
                        }
                    }
                    local::Status::Failed | local::Status::Idle => {
                        // model_failed was said by the loader: nothing can hear.
                        self.waiting_for_model = false;
                        self.end(t);
                    }
                    local::Status::Loading => {}
                }
            }
            if let Some(engine) = &mut self.engine {
                let out = engine.tick(t);
                self.emit_all(out);
            }
            if let Some((_, since)) = &self.opening
                && since.elapsed() >= OPEN_WAIT
                && let Some((answer, _)) = self.opening.take()
            {
                // Not proven open yet: the reply says so. A slow device that opens later still
                // says `mute` `on: false` then.
                let _ = answer.send(self.opened);
            }
            if self.capture.is_some() && !self.voice && self.watch.tick(t) {
                self.events.emit(json!({"event": "mic", "state": "silent"}));
            }
            if let Some(until) = self.finishing
                && (t >= until || self.engine.as_ref().is_none_or(Engine::drained))
            {
                self.end(t);
            }
        }
    }

    /// The two-letter code of this PC's display language, if any.
    fn locale() -> Option<String> {
        use windows::Win32::Globalization::GetUserDefaultLocaleName;
        let mut buffer = [0u16; 85];
        // SAFETY: the buffer outlives the call and its length is what it holds.
        let n = unsafe { GetUserDefaultLocaleName(&mut buffer) };
        if n <= 1 {
            return None;
        }
        let name = String::from_utf16_lossy(&buffer[..(n as usize - 1)]);
        Some(name.split('-').next()?.to_string())
    }

    /// A cancel or the stop ended the check: its request is answered `stopped`, as the Mac's
    /// `abortPending` (a no-op when the runtime answered it first), never dropped as `internal`.
    fn stopped(later: Later) {
        let id = later.id();
        later.answer(error(id, "permissions", "stopped"));
    }

    /// What the check hears with: the session's choice. The local model when it is chosen and
    /// loads, OpenAI with the session's secret on a link of the check's own when it is chosen.
    fn check_recognizer(
        speech: Option<Sender<Input>>,
        cancelled: &dyn Fn() -> bool,
        started: Instant,
    ) -> Option<(Recognizer, Fork)> {
        match choice() {
            Choice::Local { model: Some(model) }
                if local::library().is_ok() && local::model_complete(Path::new(&model)) =>
            {
                if local::status() == local::Status::Idle {
                    local::prepare(&model, || {});
                }
                // The model loads in a second or two; the check has 55 s.
                while local::status() == local::Status::Loading
                    && !cancelled()
                    && started.elapsed() < Duration::from_secs(20)
                {
                    let _ = local::recognizer(Duration::from_millis(250));
                }
                let recognizer = local::recognizer(Duration::ZERO)?;
                let decoder =
                    local::DecodeThread::spawn(move |samples| Some(recognizer.decode(samples)))?;
                Some((Recognizer::Local(Box::new(decoder)), None))
            }
            Choice::Cloud => {
                let (reply, answer) = mpsc::channel();
                speech?.send(Input::Fork(reply)).ok()?;
                let (link, deliveries) = answer.recv_timeout(Duration::from_secs(1)).ok()??;
                link.warm();
                Some((Recognizer::Cloud(link.clone()), Some((link, deliveries))))
            }
            _ => None,
        }
    }

    /// The inline voice check: listens once with the session's recognizer, signals what it
    /// hears, and answers the permissions report. Windows has no practice panel, so the panel
    /// form runs as the silent inline one.
    fn check(events: &Events, later: Later, reply: bool, speech: Option<Sender<Input>>) {
        let id = later.id();
        let signal = |s: Value| events.emit(json!({"event": "practice", "signal": s}));
        let cancelled = || CHECK_CANCELLED.load(Ordering::SeqCst) || events.stopping();
        let started = Instant::now();
        let now = || started.elapsed().as_secs_f64();
        let chosen = check_recognizer(speech, &cancelled, started);
        // The check's own link closes however the check ends.
        let close = |fork: &Fork| {
            if let Some((link, _)) = fork {
                link.close();
            }
        };
        if cancelled() {
            if let Some((_, fork)) = &chosen {
                close(fork);
            }
            stopped(later);
            return;
        }
        let Some((recognizer, fork)) = chosen else {
            signal("noRecognizer".into());
            later.answer(report(id));
            return;
        };
        let mut engine = Engine::new(recognizer);
        let (tx, rx) = mpsc::channel();
        let Some(capture) = mic::Capture::start(move |event| {
            let _ = tx.send(event);
        }) else {
            close(&fork);
            signal("noMicrophone".into());
            later.answer(report(id));
            return;
        };
        let mut capture = Some(capture);
        let mut sound = false;
        let mut listen_until = practice::QUIET;
        let mut metered = -1.0;
        let mut heard: Option<String> = None;
        let outcome: Option<&'static str> = loop {
            if cancelled() {
                capture.take();
                close(&fork);
                stopped(later);
                return;
            }
            let t = now();
            if t >= practice::UNTIL {
                break None;
            }
            if t >= listen_until {
                break Some(practice::timed_out(sound));
            }
            let mut out = match rx.recv_timeout(TICK) {
                Ok(mic::MicEvent::Opened) => {
                    signal("listening".into());
                    Vec::new()
                }
                Ok(mic::MicEvent::Audio(samples)) => {
                    if t - metered >= 0.1 {
                        metered = t;
                        signal(practice::meter(mic::level_db(&samples)).into());
                    }
                    let out = engine.audio(&samples, t);
                    if engine.speaking() && !sound {
                        sound = true;
                        listen_until = practice::LONGEST;
                    }
                    out
                }
                Ok(mic::MicEvent::Failed(mic::MicFailure::Denied)) => break Some("noPermission"),
                Ok(mic::MicEvent::Failed(_)) | Err(RecvTimeoutError::Disconnected) => {
                    break Some("noMicrophone");
                }
                Err(RecvTimeoutError::Timeout) => engine.tick(t),
            };
            // OpenAI's answers for the check's turns. A refused secret fails its turn, which
            // ends the check as missed; the session's link says the key is lost on its own.
            if let Some((_, deliveries)) = &fork {
                while let Ok(delivery) = deliveries.try_recv() {
                    if let cloud::Delivery::Turn(turn, event) = delivery {
                        out.extend(engine.cloud_event(turn, event, t));
                    }
                }
            }
            for event in out {
                let words = event.get("text").and_then(Value::as_str).unwrap_or("");
                match event.get("event").and_then(Value::as_str) {
                    Some("partial") if !words.is_empty() => {
                        signal("recognizing".into());
                        signal(practice::said(words).into());
                    }
                    Some("final") => heard = Some(words.to_string()),
                    _ => {}
                }
            }
            if heard.is_some() {
                break None;
            }
        };
        // Every ending releases the microphone before it reports.
        capture.take();
        close(&fork);
        match (outcome, heard) {
            (Some(outcome), _) => signal(outcome.into()),
            (None, Some(words)) => {
                let scene = practice::scene(&words);
                if scene != "missed" {
                    signal(practice::said(&words).into());
                }
                signal(scene.into());
                // A cancel or the stop cuts the reply at once (the speech hook purges the
                // voice): that is the check ending, not a playback that failed.
                if scene != "missed"
                    && reply
                    && !cancelled()
                    && !super::voice::speak_blocking(practice::HEARD, Duration::from_secs(10))
                    && !cancelled()
                {
                    signal("playbackFailed".into());
                }
            }
            (None, None) => signal(practice::timed_out(sound).into()),
        }
        if cancelled() {
            stopped(later);
        } else {
            later.answer(report(id));
        }
    }
}
