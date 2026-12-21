//! The session of the Windows helper: the threads, the order of replies, cancel, and the one
//! stop path (design sections 5, 7.2 and 7.3).
//!
//! # Threads
//!
//! - **Reader** (the caller of [`Runtime::receive`], `main`'s pipe loop): parses each line with
//!   dispatch.rs and answers what needs no session at once. `state` is applied here (the takeover
//!   working flag) and passed on for the pill. A `cancel` answers every earlier request that has
//!   not begun here, and ends input in flight. It never waits on capture or input, so a `cancel`
//!   or a `state` is read while an act runs.
//! - **Worker** (`persi-session-worker`): runs `start`, `observe`, `act`, `waitChange`, `fly`,
//!   `ink` and `facts` one at a time, in arrival order. It owns everything that must stay on one
//!   thread: the capture session, the UI Automation client and the observations. It begins no
//!   request until every `cancel` read before it has released (bounded), so a later step never
//!   posts before an earlier cancel's release.
//! - **Control** (`persi-session-control`): finishes each `cancel` in order. It waits at most
//!   [`CANCEL_WAIT`] for an act that was running to answer, ending its input again and again;
//!   an act that still runs then is answered `unknown_effect` (`cancelled`), as the Mac helper
//!   answers an act that tried to post. Then it releases every held key and button and answers.
//! - **Events** (`persi-session-events`, from `hello`): writes `takeover`, `idle` and
//!   `permissions` events, polls the permission report every second, lets go of held input when
//!   the secure desktop takes it, and starts the stop on a double Escape, a lost hook, the pill's
//!   Stop button, lock, sleep or user switch. It never waits on the overlays or on input.
//! - **Pill** (`persi-session-pill`, from `hello`): shows the newest pill state the events thread
//!   asks for (`state`, paused, the Escape hint), so a busy overlay never delays a stop.
//! - **Hooks** (hooks.rs, from `start`): the low level hooks on their own thread with a message
//!   loop. Raw Input stays off: in the same process it silences the hooks (hooks.rs).
//! - **Session watcher** (session.rs, from `start`): a hidden window for `WM_WTSSESSION_CHANGE`,
//!   `WM_POWERBROADCAST`, `WM_DISPLAYCHANGE` and `WM_DPICHANGED`.
//! - **Overlay** (overlay/, from `start`): the mark, the ink and the pill on their own thread.
//! - **Pipe writer** (pipe.rs): every record goes through one [`Sink`], the `PipeWriter`.
//!
//! # The seam for modules not built yet
//!
//! `apps`, `layout`, `winlist`, `gestures`, `share`, `overlay/panels`, `overlay/text_window`,
//! `speech` and `speech/voice` still declare no capability, so dispatch.rs answers their ops
//! `unsupported` through `module_of`. Each one plugs in the same way:
//!
//! ```text
//! pub type Handler = fn(&mut Session, &Request) -> Reply;   // Reply = Option<serde_json::Value>
//! ```
//!
//! 1. Write `pub fn handle(session: &mut runtime::Session, request: &Request) -> runtime::Reply`
//!    in the module. Return `Some(reply)` with the whole reply (`id`, `op` and the body), or an
//!    error from [`error`]; the runtime writes it unless a `cancel` already answered the request.
//!    Return `None` only when the handler wrote its reply itself.
//! 2. Register it with one arm in `handler` (an op) or in `Session::act` (an act verb), for
//!    example `"apps" => crate::apps::handle,`.
//! 3. Name the capabilities it serves in its `CAPABILITIES`; dispatch.rs then routes its ops to
//!    the session and lists them in `hello`.
//!
//! What a handler may use, all on the worker thread:
//!
//! - **Events**: `session.emit(json!({"event": ...}))` writes one event through the pipe writer.
//!   It must pass the protocol's event reader; one that does not is dropped.
//! - **The observation and its frame map**: `session.look(id, op, obs)` gives the [`Look`] an
//!   `obs` id names, or the `unknown_observation` / `stale_observation` error to return. A look
//!   holds `display`, `map` (a `displays::FrameMap`: `map.to_physical(x, y)` turns frame pixels
//!   into physical pixels, `map.to_frame(x, y)` back), `table` (the UI Automation elements by
//!   their `n`), `front` (the window in front when it was taken) and `facts_only` (a `facts`
//!   look, which never authorizes an effect).
//! - **Tagged input through the ledger**: `session.live()` gives the running [`Live`]: `input`
//!   posts tagged SendInput steps, records every down in the held ledger and waits for the hook
//!   acknowledgement (`Input::act`, `hold_button`, `hold_key`); a stop or cancel releases exactly
//!   what the ledger holds. Post SendInput only while holding `session.posting()`: it is `None`
//!   when a `cancel` or a stop came after the request began, and then nothing may post. The stop
//!   waits for that gate before its last release, so hold it only for bounded posting, never
//!   across a call that can hang. A step that posts no input (a UI Automation call) checks
//!   `session.cancelled()` instead and holds no gate.
//! - **Safety before acting**: `session.scene()` reads the input desktop, the front window's
//!   integrity level, protected and Persi apps, terminals and a focused password field (an
//!   unreadable focus counts as one); [`act_refusal`] turns it into the refusal to answer, given
//!   the kind of [`Step`] and the window under a pointer step (`session.target_at(point)`). The
//!   person comes first: refuse `paused` while `live.hooks.paused()` and `person_input` until
//!   `live.hooks.quiet()`, before any safety read. Looks use [`withheld`].
//!
//! # Stopping
//!
//! Every stop reason (double Escape, the pill's Stop button, lock, sleep, user switch, a lost
//! hook, the end of stdin or of the pipe, the parent's exit) goes through [`Stopper::stop`]: a
//! latch lets the first caller run it, once. It releases every held key and button through the
//! ledger on a helper thread, waits for an act admitted before the stop to leave the posting
//! gate and releases again, all within 1.5 s; answers every request still owed (`stopped`);
//! writes `{event: "stop", reason, released}` with `released` from those releases (`false` when
//! they could not be proven in time); flushes the pipe for at most 0.3 s and exits. Later callers
//! wait for it. The whole path ends within 2 s. No session reply or event follows the stop event;
//! only dispatch's own `stopped` answers to requests read after it do, as on the Mac.
//!
//! Decision logic (admission, abort bookkeeping, replies, safety, the luma grid, staleness) is
//! pure and tested on every OS; Windows calls stay in the `win` part.

use crate::dispatch::{self, Dispatch, Phase, Route};
use crate::input::Released;
use crate::overlay::ink::{Ink, Shape};
use crate::protocol::Request;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// The longest the stop path waits for the release before it reports `released: false`.
pub const RELEASE_WITHIN: Duration = Duration::from_millis(1500);
/// The longest the stop path waits for the pipe writer before it exits.
pub const FLUSH_WITHIN: Duration = Duration::from_millis(300);
/// The longest a `cancel` waits for an act that was running to answer, so the cancel itself
/// answers within 2 s. A typed run ends within about 0.5 s and a pointer step within 1.2 s.
pub const CANCEL_WAIT: Duration = Duration::from_millis(1500);
/// The longest a `wait` step lasts.
pub const MAX_WAIT_MS: f64 = 60_000.0;
/// An observation older than this is stale (Mac rule).
pub const STALE_AFTER: Duration = Duration::from_secs(120);
/// Observations kept for `act`, `fly`, `ink` and `waitChange`.
pub const KEEP_LOOKS: usize = 8;
/// How often the permission report is read for changes.
pub const PERMISSION_POLL: Duration = Duration::from_secs(1);

/// Where replies and events go: the pipe writer in the helper, a channel in tests.
pub trait Sink: Send + Sync {
    /// Queues one newline-terminated record.
    fn send(&self, record: Vec<u8>);
    /// Waits until every queued record was written or abandoned.
    fn flush(&self, timeout: Duration) -> bool;
}

impl Sink for crate::pipe::PipeWriter {
    fn send(&self, record: Vec<u8>) {
        crate::pipe::PipeWriter::send(self, record);
    }

    fn flush(&self, timeout: Duration) -> bool {
        crate::pipe::PipeWriter::flush(self, timeout)
    }
}

/// What ends the process after the stop event: `std::process::exit(0)` in the helper. A test
/// records the call instead, and the runtime then tears its threads down.
pub type Exit = Box<dyn Fn() + Send + Sync>;

#[derive(Clone, Copy, Debug, Default)]
pub struct Options {
    /// Persi's process, from `--parent-pid`: its windows are masked and count as Persi.
    pub parent_pid: Option<u32>,
    /// Test only: this process's own windows count as an ordinary app's, so a test can drive
    /// scratch windows in the same process. The helper never sets it.
    pub own_windows_ordinary: bool,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ---------------------------------------------------------------------------------------------
// Replies

pub fn error(id: i64, op: &str, code: &str) -> Value {
    dispatch::error(id, op, code)
}

/// An `act` reply without times.
pub fn act_reply(id: i64, outcome: &str, reason: Option<&str>, t: f64) -> Value {
    let mut out = Map::new();
    out.insert("id".into(), id.into());
    out.insert("op".into(), "act".into());
    out.insert("outcome".into(), outcome.into());
    out.insert("t".into(), json!(t));
    if let Some(reason) = reason {
        out.insert("reason".into(), reason.into());
    }
    Value::Object(out)
}

/// The `cancel` reply. A cancel always ends what was in flight, so `stopped` is true; `released`
/// is what the ledger's release proved.
pub fn cancel_reply(id: i64, release: &Released) -> Value {
    Released {
        stopped: true,
        ..release.clone()
    }
    .json(id)
}

/// The `stop` event. `None`: the release did not finish in time, so nothing is proven.
pub fn stop_event(reason: &str, release: Option<&Released>) -> Value {
    match release {
        Some(r) => r.stop_event(reason),
        None => json!({"event": "stop", "reason": reason, "released": false}),
    }
}

/// Nothing was held: what a release reports with no input layer.
pub fn nothing_held() -> Released {
    Released {
        stopped: true,
        released: true,
        held: Vec::new(),
    }
}

/// Two releases of one ledger as one report: released only when both proved it, with what
/// either left down (at most 16 labels).
pub fn merge_released(first: &Released, second: &Released) -> Released {
    let mut held = first.held.clone();
    for label in &second.held {
        if !held.contains(label) {
            held.push(label.clone());
        }
    }
    held.truncate(16);
    Released {
        stopped: first.stopped || second.stopped,
        released: first.released && second.released,
        held,
    }
}

// ---------------------------------------------------------------------------------------------
// Requests in flight

/// The requests the worker has not answered, and the one it runs. Whoever takes an entry out
/// answers it: the worker with its result, or a `cancel` with `stopped`.
#[derive(Debug, Default)]
pub struct Pending {
    entries: BTreeMap<i64, String>,
    running: Option<i64>,
    /// Cancels read but not answered yet: no later request begins before they release.
    cancels: BTreeSet<i64>,
}

impl Pending {
    pub fn add(&mut self, id: i64, op: &str) {
        self.entries.insert(id, op.to_string());
    }

    /// Whether a request of this op waits or runs (a second `act` or `observe` is `busy`).
    pub fn has(&self, op: &str) -> bool {
        self.entries.values().any(|o| o == op)
    }

    /// Whether a `start` other than `id` waits or runs: then the phase stays `Starting`.
    pub fn starts_besides(&self, id: i64) -> bool {
        self.entries.iter().any(|(k, op)| *k != id && op == "start")
    }

    pub fn contains(&self, id: i64) -> bool {
        self.entries.contains_key(&id)
    }

    /// A `cancel` was read: requests after it wait for its release.
    pub fn open_cancel(&mut self, id: i64) {
        self.cancels.insert(id);
    }

    /// The cancel released and answered.
    pub fn close_cancel(&mut self, id: i64) {
        self.cancels.remove(&id);
    }

    /// Whether a cancel read before request `id` has not released yet.
    pub fn cancel_open_before(&self, id: i64) -> bool {
        self.cancels.range(..id).next().is_some()
    }

    /// The worker starts `id`. False when a cancel already answered it.
    pub fn begin(&mut self, id: i64) -> bool {
        let here = self.entries.contains_key(&id);
        if here {
            self.running = Some(id);
        }
        here
    }

    /// The worker is done with `id`. True when its reply is still owed.
    pub fn finish(&mut self, id: i64) -> bool {
        if self.running == Some(id) {
            self.running = None;
        }
        self.entries.remove(&id).is_some()
    }

    /// A `cancel` with id `before`: answers every earlier request the worker has not finished,
    /// as the Mac helper's `abortPending` does. An act that is running answers itself once its
    /// input ends, with its real outcome. A start is answered `cancelled`.
    pub fn abort_before(&mut self, before: i64, t: f64) -> Vec<Value> {
        let ids: Vec<i64> = self.entries.range(..before).map(|(id, _)| *id).collect();
        let mut out = Vec::new();
        for id in ids {
            let op = self.entries[&id].clone();
            if op == "act" && self.running == Some(id) {
                continue;
            }
            self.entries.remove(&id);
            out.push(match op.as_str() {
                "act" => act_reply(id, "stopped", None, t),
                "start" => error(id, &op, "cancelled"),
                _ => error(id, &op, "stopped"),
            });
        }
        out
    }

    /// A cancel's wait ran out: what still runs before `before` (an act whose step does not end,
    /// such as a UI Automation call in a hung app) is answered now, `unknown_effect`
    /// (`cancelled`) as the Mac helper answers an act that tried to post. Its own reply is
    /// dropped when it comes.
    pub fn give_up_before(&mut self, before: i64, t: f64) -> Vec<Value> {
        let ids: Vec<i64> = self.entries.range(..before).map(|(id, _)| *id).collect();
        let mut out = Vec::new();
        for id in ids {
            let Some(op) = self.entries.remove(&id) else {
                continue;
            };
            out.push(match op.as_str() {
                "act" => act_reply(id, "unknown_effect", Some("cancelled"), t),
                "start" => error(id, &op, "cancelled"),
                _ => error(id, &op, "stopped"),
            });
        }
        out
    }

    /// The stop: answers every request still owed, the running one too, so nothing is answered
    /// after the `stop` event. A start is answered `stopped`, as the Mac helper's stop does.
    pub fn abort_all(&mut self, t: f64) -> Vec<Value> {
        self.running = None;
        self.cancels.clear();
        std::mem::take(&mut self.entries)
            .into_iter()
            .map(|(id, op)| match op.as_str() {
                "act" => act_reply(id, "stopped", None, t),
                _ => error(id, &op, "stopped"),
            })
            .collect()
    }

    /// Whether anything before `before` is still owed.
    pub fn owed_before(&self, before: i64) -> bool {
        self.entries.range(..before).next().is_some()
    }
}

// ---------------------------------------------------------------------------------------------
// Safety

/// What the helper reads before a look or an act.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Scene {
    /// Screen capture is possible here (supported, not session 0).
    pub capture: bool,
    /// Input goes to the `Default` desktop.
    pub default_desktop: bool,
    /// The front window's process is at a higher integrity level, or unreadable.
    pub front_elevated: bool,
    /// The focused element is a password field, or the focus could not be read (fail closed).
    pub secure_input: bool,
    /// Persi or this helper is in front.
    pub persi_front: bool,
    /// A protected app is in front (`WINDOWS_DENIED_APP_IDS`).
    pub denied_front: bool,
    /// A terminal or shell is in front.
    pub terminal_front: bool,
}

/// Whether the focus counts as secure input: a password field, or a focus UI Automation could
/// not read (a hung or unreachable provider), since a password field cannot be ruled out then.
/// `read` is the focused element's `IsPassword`, `None` when unreadable.
pub fn secure_focus(read: Option<bool>) -> bool {
    read.is_none_or(|is_password| is_password)
}

/// Why a frame is withheld, in this order, or `None`.
pub fn withheld(s: &Scene) -> Option<&'static str> {
    if !s.default_desktop {
        return Some("secure_desktop");
    }
    if !s.capture {
        return Some("no_permission");
    }
    if s.front_elevated {
        return Some("elevated_front");
    }
    if s.secure_input {
        return Some("secure_input");
    }
    if s.persi_front {
        return Some("persi_front");
    }
    if s.denied_front {
        return Some("denied_app");
    }
    None
}

/// The kind of an act step, for the safety rules.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    /// `move`: no press, no key.
    Move,
    /// `click`, `scroll`.
    Pointer,
    /// `type`, `press`.
    Keys,
    /// `pressElement`, `focusElement`.
    Element,
    /// `typeElement`.
    ElementKeys,
    /// `wait`.
    Wait,
}

/// The step an act verb is, or `None` for a verb the session does not serve.
pub fn step_of(verb: &str) -> Option<Step> {
    Some(match verb {
        "move" => Step::Move,
        "click" | "scroll" => Step::Pointer,
        "type" | "press" => Step::Keys,
        "pressElement" | "focusElement" => Step::Element,
        "typeElement" => Step::ElementKeys,
        "wait" => Step::Wait,
        _ => return None,
    })
}

/// The window under a pointer step's point.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Target {
    pub elevated: bool,
    pub persi: bool,
    pub denied: bool,
    pub terminal: bool,
}

/// What an act is answered instead of posting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// `refused` with this reason.
    Refused(&'static str),
    /// `stale_target` with this reason.
    Stale(&'static str),
}

/// The person's control comes before any safety read: `paused` after a takeover, then
/// `person_input` until 1.5 s of quiet (simulated steps skip the quiet), in the order
/// `Input::act` uses, so every verb answers alike. `None` when the step may go on.
pub fn person_refusal(paused: bool, quiet: bool, simulate: bool) -> Option<&'static str> {
    if paused {
        return Some("paused");
    }
    if !simulate && !quiet {
        return Some("person_input");
    }
    None
}

/// The safety rules before an act posts (design 7.2, the Mac helper's act checks), or `None`.
/// `front_changed`: the app in front is not the one the observation saw.
pub fn act_refusal(
    s: &Scene,
    step: Step,
    target: Option<&Target>,
    front_changed: bool,
) -> Option<Refusal> {
    if step == Step::Wait {
        return None;
    }
    if !s.default_desktop {
        return Some(Refusal::Refused("secure_desktop"));
    }
    if s.front_elevated || target.is_some_and(|t| t.elevated) {
        return Some(Refusal::Refused("elevated_target"));
    }
    if s.persi_front {
        return Some(Refusal::Refused("persi_front"));
    }
    if s.denied_front {
        return Some(Refusal::Refused("denied_app"));
    }
    if let Some(t) = target {
        if t.persi {
            return Some(Refusal::Refused("persi_target"));
        }
        if t.denied {
            return Some(Refusal::Refused("denied_app"));
        }
    }
    let keys = matches!(step, Step::Keys | Step::ElementKeys);
    // In a terminal a click can paste and a key runs a command: only a plain move goes there.
    if step != Step::Move && (s.terminal_front || target.is_some_and(|t| t.terminal)) {
        return Some(Refusal::Refused("terminal"));
    }
    // The front app's own password field (or a focus that cannot be read): no key may go in.
    // `secure_input_held` and its holder name a background app, which Windows does not have.
    if keys && s.secure_input {
        return Some(Refusal::Refused("secure_input"));
    }
    if keys && front_changed {
        return Some(Refusal::Stale("front_changed"));
    }
    None
}

/// Whether the permission report lets a session start in `mode`: every mode needs the screen,
/// Act and Dry run also need Accessibility and Input Monitoring (`protocol.ts` readiness).
pub fn ready(mode: &str, permissions: &Value) -> bool {
    let is = |name: &str, state: &str| permissions.get(name).and_then(Value::as_str) == Some(state);
    let screen = is("screen", "granted");
    match mode {
        "guide" => screen,
        _ => {
            screen
                && is("accessibility", "granted")
                && (is("inputMonitoring", "granted") || is("inputMonitoring", "notRequired"))
        }
    }
}

/// Whether an ink mark lies inside a frame of `width` by `height` (the Mac's `shape.fits`).
pub fn ink_fits(ink: &Ink, width: f64, height: f64) -> bool {
    let inside = |x: f64, y: f64| x >= 0.0 && y >= 0.0 && x < width && y < height;
    let strokes_inside =
        |strokes: &[Vec<(f64, f64)>]| strokes.iter().all(|s| s.iter().all(|&(x, y)| inside(x, y)));
    match &ink.shape {
        Shape::Point { x, y } => inside(*x, *y),
        Shape::Highlight { x, y, w, h } => inside(*x, *y) && x + w <= width && y + h <= height,
        Shape::Circle { x, y, r } => inside(x - r, y - r) && inside(x + r, y + r),
        Shape::Arrow { x1, y1, x2, y2 } => inside(*x1, *y1) && inside(*x2, *y2),
        Shape::Text { x, y, strokes, .. } => inside(*x, *y) && strokes_inside(strokes),
        Shape::Path { strokes, .. } => strokes_inside(strokes),
        Shape::Clear => true,
    }
}

// ---------------------------------------------------------------------------------------------
// Observations

/// The last [`KEEP_LOOKS`] observations by id (`o1`, `o2`, ...).
#[derive(Debug)]
pub struct Looks<T> {
    next: u64,
    kept: VecDeque<(String, T)>,
}

impl<T> Default for Looks<T> {
    fn default() -> Self {
        Looks {
            next: 0,
            kept: VecDeque::new(),
        }
    }
}

impl<T> Looks<T> {
    pub fn add(&mut self, look: T) -> String {
        self.next += 1;
        let id = format!("o{}", self.next);
        self.kept.push_back((id.clone(), look));
        while self.kept.len() > KEEP_LOOKS {
            self.kept.pop_front();
        }
        id
    }

    pub fn get(&self, id: &str) -> Option<&T> {
        self.kept.iter().find(|(k, _)| k == id).map(|(_, v)| v)
    }

    pub fn clear(&mut self) {
        self.kept.clear();
    }
}

/// An observation is stale after 120 s, or once its display changed.
pub fn stale(age: Duration, same_display: bool) -> bool {
    age > STALE_AFTER || !same_display
}

/// Coarse brightness of a frame for `waitChange`, the Mac helper's `LumaGrid`: 16 by 12 cells,
/// each the mean of 3 by 3 samples.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LumaGrid {
    cells: Vec<u8>,
}

impl LumaGrid {
    pub const COLUMNS: usize = 16;
    pub const ROWS: usize = 12;

    /// Samples a BGRA buffer; `None` when it is too small or shorter than its size says.
    pub fn sample(bgra: &[u8], width: usize, height: usize, stride: usize) -> Option<LumaGrid> {
        if width < Self::COLUMNS
            || height < Self::ROWS
            || stride < width * 4
            || bgra.len() < stride * (height - 1) + width * 4
        {
            return None;
        }
        let mut cells = Vec::with_capacity(Self::COLUMNS * Self::ROWS);
        for row in 0..Self::ROWS {
            for column in 0..Self::COLUMNS {
                let mut sum = 0usize;
                for sy in 0..3 {
                    for sx in 0..3 {
                        let x = column * width / Self::COLUMNS
                            + (sx * 2 + 1) * width / (Self::COLUMNS * 6);
                        let y =
                            row * height / Self::ROWS + (sy * 2 + 1) * height / (Self::ROWS * 6);
                        let i = y.min(height - 1) * stride + x.min(width - 1) * 4;
                        let (b, g, r) = (
                            usize::from(bgra[i]),
                            usize::from(bgra[i + 1]),
                            usize::from(bgra[i + 2]),
                        );
                        sum += (r * 54 + g * 183 + b * 19) >> 8;
                    }
                }
                cells.push((sum / 9) as u8);
            }
        }
        Some(LumaGrid { cells })
    }

    /// A change: one cell moved by 24 or more, or the mean moved by 2.5 or more.
    pub fn changed(&self, other: &LumaGrid) -> bool {
        if self.cells.len() != other.cells.len() || self.cells.is_empty() {
            return true;
        }
        let mut total = 0usize;
        for (a, b) in self.cells.iter().zip(&other.cells) {
            let d = (i32::from(*a) - i32::from(*b)).unsigned_abs() as usize;
            if d >= 24 {
                return true;
            }
            total += d;
        }
        total as f64 / self.cells.len() as f64 >= 2.5
    }
}

// ---------------------------------------------------------------------------------------------
// The stop latch

/// Lets one caller run the stop and the others wait for it.
#[derive(Debug, Default)]
pub struct Latch {
    tripped: AtomicBool,
    done: Mutex<bool>,
    finished: Condvar,
}

impl Latch {
    /// True for the first caller only.
    pub fn trip(&self) -> bool {
        !self.tripped.swap(true, Ordering::SeqCst)
    }

    pub fn tripped(&self) -> bool {
        self.tripped.load(Ordering::SeqCst)
    }

    /// The stop ran.
    pub fn finish(&self) {
        *lock(&self.done) = true;
        self.finished.notify_all();
    }

    /// Waits up to `limit` for the stop to finish; true when it did.
    pub fn wait(&self, limit: Duration) -> bool {
        let deadline = Instant::now() + limit;
        let mut done = lock(&self.done);
        while !*done {
            let Some(left) = deadline.checked_duration_since(Instant::now()) else {
                return false;
            };
            done = self
                .finished
                .wait_timeout(done, left)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        true
    }
}

// ---------------------------------------------------------------------------------------------
// The runtime

pub(crate) struct Shared {
    sink: Arc<dyn Sink>,
    exit: Exit,
    #[cfg_attr(not(windows), allow(dead_code))]
    options: Options,
    phase: Mutex<Phase>,
    latch: Latch,
    pending: Mutex<Pending>,
    answered: Condvar,
    /// The stop event was written: no session reply or event may follow it.
    stop_sent: Mutex<bool>,
    #[cfg(windows)]
    hub: win::Hub,
}

impl Shared {
    /// Writes one session reply or event, as the desktop reads it; dropped once the stop event
    /// was written (the Mac helper's `emit` guard), so nothing of the session follows it.
    fn send(&self, value: &Value) {
        if let Some(record) = dispatch::encode(value) {
            let sent = lock(&self.stop_sent);
            if !*sent {
                self.sink.send(record);
            }
        }
    }

    /// Writes one of dispatch's own replies: after the stop too, as the Mac helper answers a
    /// request read while it stops `stopped`.
    fn send_reply(&self, value: &Value) {
        if let Some(record) = dispatch::encode(value) {
            self.sink.send(record);
        }
    }

    /// Writes the stop event, the last session record.
    fn send_stop(&self, value: &Value) {
        let mut sent = lock(&self.stop_sent);
        if !*sent && let Some(record) = dispatch::encode(value) {
            self.sink.send(record);
        }
        *sent = true;
    }

    /// One request for the worker: `busy` for a second act or observe; otherwise owed from now
    /// on, and a start moves the phase from ready to starting.
    #[cfg_attr(not(windows), allow(dead_code))]
    fn admit(&self, id: i64, op: &str) -> Result<(), Value> {
        let mut pending = lock(&self.pending);
        if (op == "act" || op == "observe") && pending.has(op) {
            return Err(error(id, op, "busy"));
        }
        if op == "start" {
            self.change_phase(Phase::Ready, Phase::Starting);
        }
        pending.add(id, op);
        Ok(())
    }

    /// The first part of a `cancel` `id`, on the reader's thread so no later request begins
    /// before it: opens the cancel, answers every earlier request that has not begun (a start
    /// `cancelled`, and the phase back to ready as the Mac helper's `cancelStart` does), and
    /// tells whether an earlier act still runs.
    #[cfg_attr(not(windows), allow(dead_code))]
    fn open_cancel(&self, id: i64, t: f64) -> bool {
        let mut pending = lock(&self.pending);
        pending.open_cancel(id);
        let replies = pending.abort_before(id, t);
        if replies.iter().any(|r| r["op"] == "start") && !pending.has("start") {
            self.change_phase(Phase::Starting, Phase::Ready);
        }
        for reply in &replies {
            self.send(reply);
        }
        let running = pending.owed_before(id);
        drop(pending);
        self.answered.notify_all();
        running
    }

    /// The cancel `id` released and answered: requests after it may begin.
    #[cfg_attr(not(windows), allow(dead_code))]
    fn close_cancel(&self, id: i64) {
        lock(&self.pending).close_cancel(id);
        self.answered.notify_all();
    }

    /// The worker may begin `id`: false when a cancel or the stop already answered it (a start
    /// answered so leaves the phase at ready). First it waits, bounded, for every cancel read
    /// before `id` to release, so no later step posts before that release.
    #[cfg_attr(not(windows), allow(dead_code))]
    fn begin(&self, id: i64, op: &str) -> bool {
        let deadline = Instant::now() + CANCEL_WAIT + RELEASE_WITHIN;
        let mut pending = lock(&self.pending);
        while pending.cancel_open_before(id) && !self.latch.tripped() {
            let Some(left) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            pending = self
                .answered
                .wait_timeout(pending, left)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        let begun = pending.begin(id);
        if !begun && op == "start" && !pending.has("start") {
            self.change_phase(Phase::Starting, Phase::Ready);
        }
        begun
    }

    /// A start `id` that will not open the session: back to ready, unless a later start waits.
    #[cfg_attr(not(windows), allow(dead_code))]
    fn abandon_start(&self, id: i64) {
        let pending = lock(&self.pending);
        if !pending.starts_besides(id) {
            self.change_phase(Phase::Starting, Phase::Ready);
        }
    }

    fn phase(&self) -> Phase {
        *lock(&self.phase)
    }

    #[cfg_attr(not(windows), allow(dead_code))]
    fn set_phase(&self, phase: Phase) {
        let mut p = lock(&self.phase);
        if *p != Phase::Stopped {
            *p = phase;
        }
    }

    /// Moves from `from` to `to` only; a stop or another change since is kept.
    #[cfg_attr(not(windows), allow(dead_code))]
    fn change_phase(&self, from: Phase, to: Phase) {
        let mut p = lock(&self.phase);
        if *p == from {
            *p = to;
        }
    }

    /// Answers `id` with `reply` unless a cancel already did.
    #[cfg_attr(not(windows), allow(dead_code))]
    fn finish(&self, id: i64, reply: &Value) {
        let mut pending = lock(&self.pending);
        if pending.finish(id) {
            self.send(reply);
        }
        drop(pending);
        self.answered.notify_all();
    }

    /// Releases everything held for the stop; `None` when it did not finish in time.
    fn release_for_stop(self: &Arc<Self>) -> Option<Released> {
        #[cfg(windows)]
        {
            win::release_for_stop(self)
        }
        #[cfg(not(windows))]
        {
            Some(Released {
                stopped: false,
                ..nothing_held()
            })
        }
    }

    /// The one stop path: once, released through the ledger, the event, the flush, the exit.
    fn stop(self: &Arc<Self>, reason: &'static str) {
        if !self.latch.trip() {
            // Another trigger runs it; the process ends within its 2 s.
            self.latch
                .wait(RELEASE_WITHIN + FLUSH_WITHIN + Duration::from_millis(200));
            return;
        }
        *lock(&self.phase) = Phase::Stopped;
        let release = self.release_for_stop();
        {
            let mut pending = lock(&self.pending);
            for reply in pending.abort_all(crate::hooks::helper_time()) {
                self.send(&reply);
            }
        }
        self.answered.notify_all();
        self.send_stop(&stop_event(reason, release.as_ref()));
        self.sink.flush(FLUSH_WITHIN);
        self.latch.finish();
        (self.exit)();
        // Reached only when the exit returns, as in a test: end the session's threads.
        #[cfg(windows)]
        win::teardown(self);
    }
}

/// The session: dispatch on the reader's side and the threads behind it.
pub struct Runtime {
    shared: Arc<Shared>,
    dispatch: Dispatch,
}

impl Drop for Runtime {
    /// The reader is gone: the session ends as on the end of the pipe. The helper never gets
    /// here (its stop exits the process); a test that unwinds does, and lets go of every key.
    fn drop(&mut self) {
        if !self.shared.latch.tripped() {
            self.shared.stop("pipe_closed");
        }
    }
}

/// Starts the one stop path from any thread.
#[derive(Clone)]
pub struct Stopper {
    shared: Arc<Shared>,
}

impl Stopper {
    /// Stops the session with a protocol stop reason. In the helper it does not return.
    pub fn stop(&self, reason: &'static str) {
        self.shared.stop(reason);
    }

    /// Whether a stop has begun.
    pub fn stopping(&self) -> bool {
        self.shared.latch.tripped()
    }
}

impl Runtime {
    pub fn new(sink: Arc<dyn Sink>, exit: Exit, options: Options) -> Runtime {
        Self::with_dispatch(sink, exit, options, Dispatch::new())
    }

    /// As `new`, with a dispatch of its own (tests give it the Windows capability list).
    pub fn with_dispatch(
        sink: Arc<dyn Sink>,
        exit: Exit,
        options: Options,
        dispatch: Dispatch,
    ) -> Runtime {
        let shared = Arc::new(Shared {
            sink,
            exit,
            options,
            phase: Mutex::new(Phase::Ready),
            latch: Latch::default(),
            pending: Mutex::new(Pending::default()),
            answered: Condvar::new(),
            stop_sent: Mutex::new(false),
            #[cfg(windows)]
            hub: win::Hub::default(),
        });
        #[cfg(windows)]
        win::spawn(&shared);
        Runtime { shared, dispatch }
    }

    pub fn stopper(&self) -> Stopper {
        Stopper {
            shared: self.shared.clone(),
        }
    }

    /// Whether `hello` has been answered.
    pub fn greeted(&self) -> bool {
        self.dispatch.greeted()
    }

    /// Where the session is.
    pub fn phase(&self) -> Phase {
        self.shared.phase()
    }

    /// One request line from the desktop.
    pub fn receive(&mut self, line: &[u8]) {
        let phase = self.shared.phase();
        match self.dispatch.route(line, phase) {
            None => {}
            Some(Route::Reply(reply)) => {
                self.shared.send_reply(&reply);
                #[cfg(windows)]
                if reply.get("op").and_then(Value::as_str) == Some("hello")
                    && reply.get("permissions").is_some()
                {
                    win::greeted(&self.shared, reply["permissions"].clone());
                }
            }
            Some(Route::Session(request)) => self.session(request),
        }
    }

    #[cfg(windows)]
    fn session(&mut self, request: Request) {
        win::submit(&self.shared, request);
    }

    /// Off Windows the session serves nothing, so dispatch hands it nothing; answer the same.
    #[cfg(not(windows))]
    fn session(&mut self, request: Request) {
        if request.op != "state" {
            self.shared
                .send_reply(&error(request.id, &request.op, "unsupported"));
        }
    }
}

#[cfg(windows)]
pub use self::win::{Handler, Live, Look, Reply, Session};

#[cfg(windows)]
mod win {
    use super::*;
    use crate::capture::{self, CaptureError, Capturer, Frame};
    use crate::displays::{self, Display, FrameMap, Rect};
    use crate::hooks::{self, Hooks, helper_time};
    use crate::input::{self, Input};
    use crate::mask::{self, Policy};
    use crate::overlay::{Overlay, OverlayEvent, WindowInfo};
    use crate::uia::{Table, Uia};
    use crate::{access, integrity, protocol, session};
    use std::sync::atomic::{AtomicI64, AtomicU64};
    use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
    use std::thread::JoinHandle;
    use windows::Win32::Foundation::{HWND, POINT};
    use windows::Win32::Graphics::Gdi::HMONITOR;
    use windows::Win32::UI::WindowsAndMessaging::{
        GA_ROOT, GetAncestor, GetForegroundWindow, GetWindowTextW, WindowFromPoint,
    };

    /// A module's answer: the whole reply, or `None` when the handler wrote it itself.
    pub type Reply = Option<Value>;
    /// The one signature every module of the session implements.
    pub type Handler = fn(&mut Session, &Request) -> Reply;

    /// Every op the session serves, by its handler. A later module adds one arm here.
    fn handler(request: &Request) -> Option<Handler> {
        Some(match request.op.as_str() {
            "start" => Session::start,
            "observe" => Session::observe,
            "act" => Session::act,
            "waitChange" => Session::wait_change,
            "fly" => Session::fly,
            "ink" => Session::ink,
            "facts" => Session::facts,
            _ => return None,
        })
    }

    pub(crate) enum Signal {
        Hooks(hooks::Event),
        Session(session::Signal),
        State(String, Option<String>),
    }

    /// The parts of a running session other threads reach.
    pub struct Live {
        pub hooks: Arc<Hooks>,
        pub input: Arc<Input>,
        pub overlay: Mutex<Overlay>,
        _watcher: session::Watcher,
    }

    #[derive(Default)]
    pub(crate) struct Hub {
        jobs: Mutex<Option<Sender<Request>>>,
        control: Mutex<Option<Sender<Request>>>,
        signals: Mutex<Option<Sender<Signal>>>,
        signal_rx: Mutex<Option<Receiver<Signal>>>,
        live: Mutex<Option<Arc<Live>>>,
        /// The newest cancel's id (`i64::MAX` after the stop): a request with a smaller id must
        /// not post, and a cancel answers it.
        cancelled_before: AtomicI64,
        /// Bumped by every display change: observations before it are stale.
        displays: AtomicU64,
        /// Held while SendInput posts (bounded), so the stop can wait for an act admitted before
        /// it and release once more after it.
        gate: Mutex<()>,
        threads: Mutex<Vec<JoinHandle<()>>>,
    }

    impl Hub {
        fn live(&self) -> Option<Arc<Live>> {
            lock(&self.live).clone()
        }

        fn signal(&self, s: Signal) {
            if let Some(tx) = lock(&self.signals).as_ref() {
                let _ = tx.send(s);
            }
        }
    }

    fn named(name: &str, f: impl FnOnce() + Send + 'static) -> Option<JoinHandle<()>> {
        std::thread::Builder::new().name(name.into()).spawn(f).ok()
    }

    /// Starts the worker and the control thread; the events thread starts at `hello`.
    pub(super) fn spawn(shared: &Arc<Shared>) {
        let (jobs, job_rx) = mpsc::channel::<Request>();
        let (control, control_rx) = mpsc::channel::<Request>();
        let (signals, signal_rx) = mpsc::channel::<Signal>();
        *lock(&shared.hub.jobs) = Some(jobs);
        *lock(&shared.hub.control) = Some(control);
        *lock(&shared.hub.signals) = Some(signals);
        *lock(&shared.hub.signal_rx) = Some(signal_rx);
        let mut threads = lock(&shared.hub.threads);
        let s = shared.clone();
        threads.extend(named("persi-session-worker", move || {
            Session::new(s).run(job_rx)
        }));
        let s = shared.clone();
        threads.extend(named("persi-session-control", move || {
            for request in control_rx {
                if s.latch.tripped() {
                    break;
                }
                cancel(&s, &request);
            }
        }));
    }

    /// After `hello`: the events thread, with the report hello gave as the first known state.
    pub(super) fn greeted(shared: &Arc<Shared>, permissions: Value) {
        let Some(rx) = lock(&shared.hub.signal_rx).take() else {
            return;
        };
        let s = shared.clone();
        let thread = named("persi-session-events", move || events(s, rx, permissions));
        lock(&shared.hub.threads).extend(thread);
    }

    /// One request dispatch handed to the session.
    pub(super) fn submit(shared: &Arc<Shared>, request: Request) {
        let (id, op) = (request.id, request.op.clone());
        match op.as_str() {
            "state" => return state(shared, &request),
            "permissions" => {
                let s = shared.clone();
                let _ = named("persi-session-permissions", move || {
                    let reply = permissions(&request);
                    s.send(&reply);
                });
                return;
            }
            "cancel" => {
                // Here, before any later line is read: earlier requests can no longer post, the
                // queued ones are answered, and a running act's input ends at its next check.
                shared.hub.cancelled_before.fetch_max(id, Ordering::SeqCst);
                if shared.open_cancel(id, helper_time())
                    && let Some(live) = shared.hub.live()
                {
                    live.input.interrupt();
                }
                let sent = lock(&shared.hub.control)
                    .as_ref()
                    .is_some_and(|tx| tx.send(request).is_ok());
                if !sent {
                    shared.close_cancel(id);
                }
                return;
            }
            _ => {}
        }
        if let Err(busy) = shared.admit(id, &op) {
            return shared.send(&busy);
        }
        let sent = lock(&shared.hub.jobs)
            .as_ref()
            .is_some_and(|tx| tx.send(request).is_ok());
        if !sent {
            if op == "start" {
                shared.abandon_start(id);
            }
            shared.finish(id, &error(id, &op, "stopped"));
        }
    }

    /// `state`: the takeover working flag now, the pill on the events thread.
    fn state(shared: &Arc<Shared>, request: &Request) {
        let state = request
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or("idle")
            .to_string();
        let label = request
            .get("label")
            .and_then(Value::as_str)
            .map(str::to_string);
        if let Some(live) = shared.hub.live() {
            live.hooks.set_working(state == "working", pointer());
        }
        shared.hub.signal(Signal::State(state, label));
    }

    fn pointer() -> Option<(f64, f64)> {
        input::cursor().map(|(x, y)| (f64::from(x), f64::from(y)))
    }

    /// `permissions`: `check` reads the report; `openPane` opens the microphone's Settings page;
    /// `request`, `reveal` and `voiceCheck` are not served (speech is not built).
    fn permissions(request: &Request) -> Value {
        let id = request.id;
        let report = || json!({"id": id, "op": "permissions", "permissions": access::report()});
        match request.get("action").and_then(Value::as_str) {
            Some("check") => report(),
            Some("openPane") => {
                let name = request.get("name").and_then(Value::as_str).unwrap_or("");
                match access::open_pane(name) {
                    Some(true) => report(),
                    Some(false) => error(id, "permissions", "internal"),
                    None => error(id, "permissions", "unsupported"),
                }
            }
            _ => error(id, "permissions", "unsupported"),
        }
    }

    /// The rest of a `cancel` (the reader already answered what had not begun): waits at most
    /// [`CANCEL_WAIT`] for an earlier act that runs, then releases every held key and button
    /// and answers. Later requests wait for it, so its release never meets their input.
    fn cancel(shared: &Arc<Shared>, request: &Request) {
        let id = request.id;
        let live = shared.hub.live();
        let mut ink_left = false;
        if let Some(live) = &live {
            live.hooks.set_working(false, None);
            // A flight or a mark being drawn holds the overlays; the ink is cleared after the
            // reply then, so the reply never waits for it.
            match live.overlay.try_lock() {
                Ok(overlay) => overlay.clear_ink(),
                Err(_) => ink_left = true,
            }
        }
        let deadline = Instant::now() + CANCEL_WAIT;
        let mut pending = lock(&shared.pending);
        while pending.owed_before(id) {
            // Again and again: an act that read Input's cancel count just after the reader's
            // interruption still sees it change, and ends typing or its wait at the next run.
            if let Some(live) = &live {
                live.input.interrupt();
            }
            let Some(left) = deadline.checked_duration_since(Instant::now()) else {
                // A step that does not end (a UI Automation call in a hung app): answered now,
                // so the cancel never waits on it and answers after every earlier request.
                for reply in pending.give_up_before(id, helper_time()) {
                    shared.send(&reply);
                }
                break;
            };
            pending = shared
                .answered
                .wait_timeout(pending, left.min(Duration::from_millis(10)))
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        drop(pending);
        let release = match &live {
            Some(live) => live.input.release_held(),
            None => nothing_held(),
        };
        shared.send(&cancel_reply(id, &release));
        shared.close_cancel(id);
        if !release.released {
            return shared.stop("error");
        }
        if let (true, Some(live)) = (ink_left, &live) {
            lock(&live.overlay).clear_ink();
        }
    }

    /// The release of the stop path, on a thread of its own, bounded by [`RELEASE_WITHIN`].
    /// `Input::stop` keeps any new act from posting and lets go of what the ledger holds. An act
    /// admitted before the stop may still post its step, so once it leaves the posting gate the
    /// ledger is released again. When it does not leave in time, nothing is proven.
    pub(super) fn release_for_stop(shared: &Arc<Shared>) -> Option<Released> {
        shared
            .hub
            .cancelled_before
            .store(i64::MAX, Ordering::SeqCst);
        let Some(live) = shared.hub.live() else {
            return Some(Released {
                stopped: false,
                ..nothing_held()
            });
        };
        let limit = Instant::now() + RELEASE_WITHIN.saturating_sub(Duration::from_millis(100));
        let (tx, rx) = mpsc::channel();
        let input = live.input.clone();
        let s = shared.clone();
        let started = named("persi-session-release", move || {
            let first = input.stop();
            loop {
                let gate = match s.hub.gate.try_lock() {
                    Ok(gate) => Some(gate),
                    Err(std::sync::TryLockError::Poisoned(p)) => Some(p.into_inner()),
                    Err(std::sync::TryLockError::WouldBlock) => None,
                };
                if gate.is_some() {
                    let _ = tx.send(merge_released(&first, &input.release_held()));
                    return;
                }
                if Instant::now() >= limit {
                    let _ = tx.send(Released {
                        released: false,
                        ..first
                    });
                    return;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
        });
        started?;
        rx.recv_timeout(RELEASE_WITHIN).ok()
    }

    /// Ends the session's threads once the stop ran and the exit returned (tests only).
    pub(super) fn teardown(shared: &Arc<Shared>) {
        lock(&shared.hub.jobs).take();
        lock(&shared.hub.control).take();
        lock(&shared.hub.signals).take();
        lock(&shared.hub.signal_rx).take();
        let threads: Vec<JoinHandle<()>> = lock(&shared.hub.threads).drain(..).collect();
        let me = std::thread::current().id();
        for t in threads {
            if t.thread().id() != me {
                let _ = t.join();
            }
        }
        // Dropped under the lock: `running()` reads false only once hooks, input and the
        // overlays are gone.
        let mut slot = lock(&shared.hub.live);
        drop(slot.take());
        drop(slot);
    }

    /// The events thread: hook and session signals, the pill, its buttons and the permission
    /// poll.
    /// It never waits on the overlays or on input, so a stop is read within 50 ms.
    fn events(shared: Arc<Shared>, rx: Receiver<Signal>, mut known: Value) {
        capture::com_init();
        let mut polled = Instant::now();
        let mut shown: (String, Option<String>) = ("idle".into(), None);
        let mut paused = false;
        let painter = pill_painter(&shared);
        let pill = |state: &str, label: Option<&str>| {
            let _ = painter.send((state.to_string(), label.map(str::to_string)));
        };
        let mut letting_go: Option<JoinHandle<()>> = None;
        while !shared.latch.tripped() {
            let mut stop = None;
            match rx.recv_timeout(Duration::from_millis(50)) {
                Ok(Signal::Hooks(hooks::Event::Takeover)) => {
                    shared.send(&json!({"event": "takeover"}));
                    paused = true;
                    pill("paused", None);
                }
                Ok(Signal::Hooks(hooks::Event::Idle)) => {
                    shared.send(&json!({"event": "idle"}));
                    paused = false;
                    pill(&shown.0, shown.1.as_deref());
                }
                Ok(Signal::Hooks(hooks::Event::Escape)) => {
                    pill(&shown.0, Some("Press Esc again to stop"));
                }
                Ok(Signal::Hooks(hooks::Event::Stop(reason))) => stop = Some(reason),
                Ok(Signal::Session(session::Signal::Stop(reason))) => stop = Some(reason),
                Ok(Signal::Session(session::Signal::DisplayChanged)) => {
                    shared.hub.displays.fetch_add(1, Ordering::SeqCst);
                }
                Ok(Signal::State(state, label)) => {
                    shown = (state, label);
                    if !paused {
                        pill(&shown.0, shown.1.as_deref());
                    }
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
            if stop.is_none()
                && let Some(live) = shared.hub.live()
                && let Ok(overlay) = live.overlay.try_lock()
            {
                while let Ok(event) = overlay.events().try_recv() {
                    if event == OverlayEvent::Stop {
                        stop = Some("stop_button");
                    }
                }
            }
            if let Some(reason) = stop {
                shared.stop(reason);
                break;
            }
            if polled.elapsed() >= PERMISSION_POLL {
                polled = Instant::now();
                let report = access::report();
                if report != known {
                    known = report.clone();
                    shared.send(&json!({"event": "permissions", "permissions": report}));
                }
                // The secure desktop took input: end any step and let go of what it holds.
                if !session::on_default_desktop()
                    && letting_go.as_ref().is_none_or(JoinHandle::is_finished)
                    && let Some(live) = shared.hub.live()
                {
                    letting_go = named("persi-session-desktop", move || {
                        let _ = live.input.cancel();
                    });
                }
            }
        }
    }

    /// The pill's own thread: shows the newest state asked for. A pill waits for the overlay
    /// thread, which may be busy with a flight, so the events thread never draws it itself.
    fn pill_painter(shared: &Arc<Shared>) -> Sender<(String, Option<String>)> {
        let (tx, rx) = mpsc::channel::<(String, Option<String>)>();
        let s = shared.clone();
        let _ = named("persi-session-pill", move || {
            while let Ok(mut next) = rx.recv() {
                while let Ok(newer) = rx.try_recv() {
                    next = newer;
                }
                if s.latch.tripped() {
                    break;
                }
                let (Some(live), Some(display)) = (s.hub.live(), displays::current()) else {
                    continue;
                };
                let _ = lock(&live.overlay).pill(&display, &next.0, next.1.as_deref());
            }
        });
        tx
    }

    /// The window in front.
    #[derive(Clone, Debug, Default)]
    pub struct Front {
        pub hwnd: isize,
        pub pid: u32,
        /// The app id (`msedge.exe`), empty when unreadable.
        pub app: String,
        /// The app's name as people read it.
        pub name: String,
    }

    /// One observation.
    pub struct Look {
        pub display: Display,
        pub map: FrameMap,
        pub table: Option<Table>,
        pub front: Front,
        /// The person's inputs counted when it was taken: an act refuses once they moved.
        pub inputs: u64,
        pub created: Instant,
        displays: u64,
        /// A `facts` look: no frame, never authorizes an effect.
        pub facts_only: bool,
    }

    /// `notepad.exe` as `Notepad`.
    fn app_name(app: &str) -> String {
        let stem = app.strip_suffix(".exe").unwrap_or(app);
        let mut chars = stem.chars();
        match chars.next() {
            Some(c) => c.to_uppercase().chain(chars).collect(),
            None => String::new(),
        }
    }

    fn front_now() -> Option<Front> {
        // SAFETY: no arguments.
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.is_invalid() {
            return None;
        }
        let pid = integrity::window_pid(hwnd)?;
        let app = mask::app_id(pid).unwrap_or_default();
        Some(Front {
            hwnd: hwnd.0 as isize,
            pid,
            name: app_name(&app),
            app,
        })
    }

    fn window_json(hwnd: isize) -> Value {
        let mut buf = [0u16; 512];
        // SAFETY: the buffer outlives the call; a stale handle reads as no title.
        let n = unsafe { GetWindowTextW(HWND(hwnd as *mut _), &mut buf) };
        let raw = String::from_utf16_lossy(&buf[..n.clamp(0, 512) as usize]);
        json!({
            "id": (hwnd as usize as u64) & 0xFFFF_FFFF,
            "title": crate::uia::clean_name(&raw, 200),
        })
    }

    fn app_json(front: Option<&Front>) -> Value {
        match front {
            Some(f) => json!({"name": f.name, "bundleId": f.app, "pid": f.pid}),
            None => json!({"name": "", "bundleId": "", "pid": 0}),
        }
    }

    fn cursor_json(map: &FrameMap) -> Value {
        match input::cursor().and_then(|(x, y)| map.to_frame(x, y)) {
            Some((x, y)) => json!({"x": x, "y": y}),
            None => Value::Null,
        }
    }

    fn frame_time(frame: &Frame) -> f64 {
        let ms = frame.arrived.elapsed().as_secs_f64() * 1000.0;
        ((helper_time() - ms).max(0.0) * 10.0).round() / 10.0
    }

    /// The worker: everything that runs one request at a time on one thread.
    pub struct Session {
        shared: Arc<Shared>,
        uia: Option<Uia>,
        capturer: Option<Capturer>,
        looks: Looks<Look>,
        grids: VecDeque<(f64, LumaGrid)>,
        live: Option<Arc<Live>>,
        mode: String,
        /// The id of the request running now.
        request: i64,
        capture_ok: bool,
    }

    impl Session {
        fn new(shared: Arc<Shared>) -> Session {
            Session {
                shared,
                uia: None,
                capturer: None,
                looks: Looks::default(),
                grids: VecDeque::new(),
                live: None,
                mode: "guide".into(),
                request: 0,
                capture_ok: false,
            }
        }

        fn run(mut self, jobs: Receiver<Request>) {
            capture::com_init();
            self.capture_ok = capture::supported() && session::session_id().is_some_and(|i| i != 0);
            for request in jobs {
                let id = request.id;
                self.request = id;
                if !self.shared.begin(id, &request.op) {
                    continue;
                }
                let reply = match handler(&request) {
                    Some(handle) => handle(&mut self, &request),
                    None => Some(error(id, &request.op, "unsupported")),
                };
                match reply {
                    Some(reply) => self.shared.finish(id, &reply),
                    None => {
                        // The handler answered, or a cancel did: make sure nothing stays owed.
                        lock(&self.shared.pending).finish(id);
                        self.shared.answered.notify_all();
                    }
                }
            }
        }

        // --- What modules use -------------------------------------------------------------

        /// Writes one event through the pipe writer.
        pub fn emit(&self, event: Value) {
            self.shared.send(&event);
        }

        /// The running session's input, hooks and overlay.
        pub fn live(&self) -> Option<&Live> {
            self.live.as_deref()
        }

        /// The posting gate, or `None` when a cancel or the stop came after this request.
        pub fn posting(&self) -> Option<MutexGuard<'_, ()>> {
            let gate = lock(&self.shared.hub.gate);
            (!self.cancelled()).then_some(gate)
        }

        /// Whether a cancel or the stop came after the running request: it must not post, and
        /// unless it is an act, the cancel already answered it.
        pub fn cancelled(&self) -> bool {
            self.shared.hub.cancelled_before.load(Ordering::SeqCst) > self.request
        }

        /// The focused element's `IsPassword` now, or `None` when UI Automation cannot read the
        /// focus (a hung or unreachable provider, or no client): [`secure_focus`] fails closed.
        pub fn focus_is_password(&self) -> Option<bool> {
            self.uia
                .as_ref()
                .and_then(Uia::focused)
                .map(|f| f.is_secure)
        }

        /// The observation `obs`, or the error to answer `op` with.
        pub fn look(&self, id: i64, op: &str, obs: &str) -> Result<&Look, Value> {
            let look = self
                .looks
                .get(obs)
                .ok_or_else(|| error(id, op, "unknown_observation"))?;
            let now = displays::describe(HMONITOR(look.display.handle as *mut _));
            let same = look.displays == self.shared.hub.displays.load(Ordering::SeqCst)
                && now.as_ref() == Some(&look.display);
            if stale(look.created.elapsed(), same) {
                return Err(error(id, op, "stale_observation"));
            }
            Ok(look)
        }

        fn is_persi(&self, pid: u32, app: &str) -> bool {
            let own = !self.shared.options.own_windows_ordinary && pid == std::process::id();
            own || self.shared.options.parent_pid == Some(pid)
                || protocol::WINDOWS_PERSI_APP_IDS.contains(&app)
        }

        /// What the safety rules read now, and the window in front.
        pub fn scene(&self) -> (Scene, Option<Front>) {
            let default_desktop = session::on_default_desktop();
            let front = front_now();
            let own = integrity::own_level();
            let front_elevated = front
                .as_ref()
                .is_some_and(|f| integrity::blocks(own, integrity::process_level(f.pid)));
            let secure_input =
                default_desktop && !front_elevated && secure_focus(self.focus_is_password());
            let (persi_front, denied_front, terminal_front) = match &front {
                Some(f) => {
                    let persi = self.is_persi(f.pid, &f.app);
                    (
                        persi,
                        !persi && protocol::is_denied_windows_app(&f.app),
                        protocol::is_windows_terminal_app(&f.app),
                    )
                }
                None => (false, false, false),
            };
            let scene = Scene {
                capture: self.capture_ok,
                default_desktop,
                front_elevated,
                secure_input,
                persi_front,
                denied_front,
                terminal_front,
            };
            (scene, front)
        }

        /// The window under a physical point, for a pointer step.
        pub fn target_at(&self, point: (i32, i32)) -> Target {
            // SAFETY: plain window queries.
            let hwnd = unsafe {
                WindowFromPoint(POINT {
                    x: point.0,
                    y: point.1,
                })
            };
            if hwnd.is_invalid() {
                return Target::default();
            }
            // SAFETY: as above.
            let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
            let root = if root.is_invalid() { hwnd } else { root };
            let Some(pid) = integrity::window_pid(root) else {
                return Target {
                    elevated: true,
                    ..Target::default()
                };
            };
            let app = mask::app_id(pid).unwrap_or_default();
            let persi = self.is_persi(pid, &app);
            Target {
                elevated: integrity::blocks(integrity::own_level(), integrity::process_level(pid)),
                persi,
                denied: !persi && protocol::is_denied_windows_app(&app),
                terminal: protocol::is_windows_terminal_app(&app),
            }
        }

        // --- Capture --------------------------------------------------------------------

        fn policy(&self) -> Policy {
            let parent = self.shared.options.parent_pid;
            if self.shared.options.own_windows_ordinary {
                Policy {
                    pids: parent.into_iter().collect(),
                    windows: Vec::new(),
                    protected_apps: true,
                }
            } else {
                Policy::helper(std::process::id(), parent)
            }
        }

        /// The newest masked frame of `display`, starting its capture when needed.
        fn frame(&mut self, display: &Display) -> Result<Frame, &'static str> {
            if self.capturer.as_ref().map(Capturer::display) != Some(display) {
                self.capturer = None;
                match Capturer::new(display.clone(), self.policy()) {
                    Ok(c) => self.capturer = Some(c),
                    Err(CaptureError::Unsupported) => return Err("no_permission"),
                    Err(_) => return Err("no_frame"),
                }
            }
            let Some(capturer) = self.capturer.as_mut() else {
                return Err("no_frame");
            };
            match capturer.grab() {
                Ok(frame) => Ok(frame),
                Err(CaptureError::DisplayChanged) => {
                    self.capturer = None;
                    Err("no_frame")
                }
                Err(_) => Err("no_frame"),
            }
        }

        fn remember(&mut self, frame: &Frame) {
            let grid = LumaGrid::sample(
                &frame.bgra,
                frame.width as usize,
                frame.height as usize,
                frame.stride,
            );
            if let Some(grid) = grid {
                self.grids.push_back((frame_time(frame), grid));
                while self.grids.len() > 64 {
                    self.grids.pop_front();
                }
            }
        }

        /// A grid of the screen just before input posts, for the change wait after it.
        fn sample_before_input(&mut self) {
            let frame = self.capturer.as_mut().map(Capturer::grab);
            if let Some(Ok(frame)) = frame {
                self.remember(&frame);
            }
        }

        // --- Handlers -------------------------------------------------------------------

        fn start(&mut self, request: &Request) -> Reply {
            let id = request.id;
            let mode = request
                .get("mode")
                .and_then(Value::as_str)
                .unwrap_or("guide")
                .to_string();
            let report = access::report();
            if self.live.is_some() {
                // A new grant while running: the same share, a mode the permissions allow.
                if !ready(&mode, &report) {
                    return Some(error(id, "start", "no_permission"));
                }
                self.mode = mode;
                return Some(json!({"id": id, "op": "start", "started": true}));
            }
            let shared = self.shared.clone();
            let fail = |code: &str| {
                shared.abandon_start(id);
                Some(error(id, "start", code))
            };
            if !ready(&mode, &report) {
                return fail("no_permission");
            }
            let Ok((hooks, hook_events)) = Hooks::install() else {
                return fail("no_permission");
            };
            // The session's own hooks prove Input Monitoring: the report stops probing for it.
            access::hooks_installed();
            let hooks = Arc::new(hooks);
            let input = Arc::new(Input::new(hooks.clone()));
            let Ok(overlay) = Overlay::start() else {
                return fail("internal");
            };
            if self.uia.is_none() {
                self.uia = Uia::new().ok();
            }
            if self.uia.is_none() {
                return fail("internal");
            }
            let Some(display) = displays::current() else {
                return fail("internal");
            };
            self.capturer = None;
            let capturer = match Capturer::new(display, self.policy()) {
                Ok(c) => c,
                Err(CaptureError::Unsupported) => return fail("no_permission"),
                Err(_) => return fail("internal"),
            };
            self.capturer = Some(capturer);
            // The first frame, masked: capture and the exclusion mask work.
            let first = self.capturer.as_mut().map(Capturer::grab);
            match first {
                Some(Ok(frame)) => self.remember(&frame),
                _ => {
                    self.capturer = None;
                    return fail("internal");
                }
            }
            let signals = lock(&self.shared.hub.signals).clone();
            let Some(signals) = signals else {
                return fail("stopped");
            };
            let watch = signals.clone();
            let watcher = match session::Watcher::start(move |s| {
                let _ = watch.send(Signal::Session(s));
            }) {
                Ok(w) => w,
                Err(_) => return fail("internal"),
            };
            let live = Arc::new(Live {
                hooks,
                input,
                overlay: Mutex::new(overlay),
                _watcher: watcher,
            });
            let mut pending = lock(&self.shared.pending);
            if self.shared.latch.tripped() || !pending.finish(id) {
                // A stop began (it answers the start), or a cancel answered it and put the phase
                // back to ready: undo it, and leave the phase to a later start that waits.
                if !pending.has("start") {
                    self.shared.change_phase(Phase::Starting, Phase::Ready);
                }
                drop(pending);
                self.capturer = None;
                self.shared.answered.notify_all();
                return None;
            }
            *lock(&self.shared.hub.live) = Some(live.clone());
            self.live = Some(live);
            self.mode = mode;
            self.shared.set_phase(Phase::Started);
            let shared = self.shared.clone();
            let thread = named("persi-session-hooks", move || {
                loop {
                    match hook_events.recv_timeout(Duration::from_millis(100)) {
                        Ok(event) => {
                            if signals.send(Signal::Hooks(event)).is_err() {
                                break;
                            }
                        }
                        Err(RecvTimeoutError::Timeout) if !shared.latch.tripped() => {}
                        Err(_) => break,
                    }
                }
            });
            lock(&self.shared.hub.threads).extend(thread);
            self.shared
                .send(&json!({"id": id, "op": "start", "started": true}));
            drop(pending);
            self.shared.answered.notify_all();
            None
        }

        fn observe(&mut self, request: &Request) -> Reply {
            let id = request.id;
            let withheld_reply =
                |reason: &str| Some(json!({"id": id, "op": "observe", "withheld": reason}));
            let (scene, front) = self.scene();
            if let Some(reason) = withheld(&scene) {
                return withheld_reply(reason);
            }
            let Some(display) = displays::current() else {
                return withheld_reply("no_display");
            };
            let frame = match self.frame(&display) {
                Ok(f) => f,
                Err(reason) => return withheld_reply(reason),
            };
            // Focus may have moved to a password field while the frame was taken; a focus that
            // cannot be read is treated as one.
            if secure_focus(self.focus_is_password()) {
                return withheld_reply("secure_input");
            }
            let (w, h) = display.frame_size();
            let Ok(jpeg) = capture::jpeg(&frame, w, h) else {
                return withheld_reply("no_frame");
            };
            self.remember(&frame);
            let map = display.frame_map();
            let want = request.get("elements") == Some(&Value::Bool(true));
            let table = match (&front, self.uia.as_ref()) {
                (Some(f), Some(uia)) if want => uia.elements(HWND(f.hwnd as *mut _)).ok(),
                _ => None,
            };
            let elements = table
                .as_ref()
                .map(|t| elements_json(t, &map))
                .unwrap_or_default();
            let focused = self
                .uia
                .as_ref()
                .and_then(Uia::focused)
                .map(|f| f.json())
                .unwrap_or(Value::Null);
            let inputs = self.live.as_ref().map(|l| l.hooks.inputs()).unwrap_or(0);
            let reply_front = front.clone();
            let obs = self.looks.add(Look {
                display,
                map,
                table,
                front: front.unwrap_or_default(),
                inputs,
                created: Instant::now(),
                displays: self.shared.hub.displays.load(Ordering::SeqCst),
                facts_only: false,
            });
            Some(json!({
                "id": id,
                "op": "observe",
                "obs": obs,
                "frame": capture::frame_value(&jpeg, w, h),
                "t": helper_time(),
                "cursor": cursor_json(&map),
                "app": app_json(reply_front.as_ref()),
                "window": reply_front.as_ref().map_or(Value::Null, |f| window_json(f.hwnd)),
                "focused": focused,
                "elements": elements,
            }))
        }

        fn facts(&mut self, request: &Request) -> Reply {
            let id = request.id;
            let (scene, front) = self.scene();
            if let Some(reason) = withheld(&scene) {
                return Some(json!({"id": id, "op": "facts", "withheld": reason}));
            }
            let Some(display) = displays::current() else {
                return Some(json!({"id": id, "op": "facts", "withheld": "no_display"}));
            };
            let map = display.frame_map();
            let focused = self
                .uia
                .as_ref()
                .and_then(Uia::focused)
                .map(|f| f.json())
                .unwrap_or(Value::Null);
            let inputs = self.live.as_ref().map(|l| l.hooks.inputs()).unwrap_or(0);
            let reply_front = front.clone();
            let obs = self.looks.add(Look {
                display,
                map,
                table: None,
                front: front.unwrap_or_default(),
                inputs,
                created: Instant::now(),
                displays: self.shared.hub.displays.load(Ordering::SeqCst),
                facts_only: true,
            });
            Some(json!({
                "id": id,
                "op": "facts",
                "obs": obs,
                "t": helper_time(),
                "cursor": cursor_json(&map),
                "app": app_json(reply_front.as_ref()),
                "window": reply_front.as_ref().map_or(Value::Null, |f| window_json(f.hwnd)),
                "focused": focused,
            }))
        }

        fn act(&mut self, request: &Request) -> Reply {
            let id = request.id;
            let null = Value::Null;
            let command = request.get("command").unwrap_or(&null);
            let verb = command.get("verb").and_then(Value::as_str).unwrap_or("");
            let obs = request.get("obs").and_then(Value::as_str).unwrap_or("");
            let dry = request
                .get("dryRun")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if self.mode == "guide" {
                return Some(error(id, "act", "guide_mode"));
            }
            let simulate = dry || self.mode == "dry-run";
            let Some(step) = step_of(verb) else {
                // A later module's verb registers here, e.g. `"open" => crate::apps::act(..)`.
                return Some(error(id, "act", "unsupported"));
            };
            let (map, front_pid, inputs, facts_only) = match self.look(id, "act", obs) {
                Ok(l) => (l.map, l.front.pid, l.inputs, l.facts_only),
                Err(e) => return Some(e),
            };
            if facts_only {
                return Some(error(id, "act", "unknown_observation"));
            }
            let (fw, fh) = (f64::from(map.frame_width), f64::from(map.frame_height));
            let point = match (
                command.get("x").and_then(Value::as_f64),
                command.get("y").and_then(Value::as_f64),
            ) {
                (Some(x), Some(y)) => {
                    if x >= fw || y >= fh {
                        return Some(error(id, "act", "bad_request"));
                    }
                    Some(map.to_physical(x, y))
                }
                _ => None,
            };
            let n = command.get("n").and_then(Value::as_u64).map(|n| n as u32);
            if let Some(n) = n {
                let listed = self
                    .looks
                    .get(obs)
                    .and_then(|l| l.table.as_ref())
                    .is_some_and(|t| t.elements.iter().any(|e| e.n == n));
                if !listed {
                    return Some(error(id, "act", "bad_request"));
                }
            }
            let t = helper_time;
            if step == Step::Wait {
                // As on the Mac: a wait posts nothing, so it is answered after its delay before
                // any takeover or safety check, in a dry run too.
                let ms = command.get("ms").and_then(Value::as_f64).unwrap_or(0.0);
                return Some(self.wait(id, ms));
            }
            let Some(live) = self.live.clone() else {
                return Some(error(id, "act", "not_started"));
            };
            if !simulate && live.hooks.inputs() != inputs {
                // The person moved, typed or clicked since the frame: the screen may differ.
                return Some(act_reply(id, "refused", Some("person_input"), t()));
            }
            // The person is in control: every verb, the element verbs included, waits for the
            // takeover to end and for 1.5 s of quiet.
            if let Some(reason) = person_refusal(live.hooks.paused(), live.hooks.quiet(), simulate)
            {
                return Some(act_reply(id, "refused", Some(reason), t()));
            }
            let (scene, front) = self.scene();
            let target = point
                .filter(|_| matches!(step, Step::Pointer | Step::Move))
                .map(|p| self.target_at(p));
            let front_changed = front.as_ref().map(|f| f.pid) != Some(front_pid);
            match act_refusal(&scene, step, target.as_ref(), front_changed) {
                Some(Refusal::Refused(reason)) => {
                    return Some(act_reply(id, "refused", Some(reason), t()));
                }
                Some(Refusal::Stale(reason)) => {
                    return Some(act_reply(id, "stale_target", Some(reason), t()));
                }
                None => {}
            }
            if simulate {
                return Some(act_reply(id, "done", None, t()));
            }
            self.sample_before_input();
            if matches!(step, Step::Element | Step::ElementKeys) {
                // UI Automation posts no input and can block in a hung app, so an element verb
                // never holds the posting gate the stop waits for; a cancel or stop since it
                // began still keeps it from running.
                if self.cancelled() {
                    return Some(act_reply(id, "stopped", None, t()));
                }
                let (Some(uia), Some(table), Some(n)) = (
                    self.uia.as_ref(),
                    self.looks.get(obs).and_then(|l| l.table.as_ref()),
                    n,
                ) else {
                    return Some(error(id, "act", "bad_request"));
                };
                let post = t();
                let (outcome, reason) = match verb {
                    "pressElement" => uia.press(table, n),
                    "focusElement" => uia.focus(table, n),
                    _ => {
                        let text = command.get("text").and_then(Value::as_str).unwrap_or("");
                        uia.type_into(table, n, text)
                    }
                };
                let mut reply = act_reply(id, outcome, reason, t());
                if outcome != "refused" && outcome != "stale_target" {
                    reply["postT"] = json!(post);
                }
                return Some(reply);
            }
            let to_physical = move |x: f64, y: f64| -> Option<(i32, i32)> {
                (x >= 0.0 && y >= 0.0 && x < fw && y < fh).then(|| map.to_physical(x, y))
            };
            let Some(_gate) = self.posting() else {
                return Some(act_reply(id, "stopped", None, t()));
            };
            Some(live.input.act(command, &to_physical).json(id))
        }

        /// A `wait` step: `done` after `ms`, `stopped` as soon as a cancel or the stop comes.
        fn wait(&self, id: i64, ms: f64) -> Value {
            let end = Instant::now() + Duration::from_millis(ms.clamp(0.0, MAX_WAIT_MS) as u64);
            loop {
                if self.cancelled() {
                    return act_reply(id, "stopped", None, helper_time());
                }
                let left = end.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return act_reply(id, "done", None, helper_time());
                }
                std::thread::sleep(left.min(Duration::from_millis(10)));
            }
        }

        fn wait_change(&mut self, request: &Request) -> Reply {
            let id = request.id;
            let after = request.get("after").and_then(Value::as_f64).unwrap_or(0.0);
            let timeout = request
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            if let Some(obs) = request.get("obs").and_then(Value::as_str)
                && let Err(e) = self.look(id, "waitChange", obs)
            {
                return Some(e);
            }
            let lost = || {
                Some(
                    json!({"id": id, "op": "waitChange", "changed": false, "t": helper_time(), "lost": true}),
                )
            };
            let Some(base) = self
                .grids
                .iter()
                .rev()
                .find(|(t, _)| *t <= after)
                .map(|(_, g)| g.clone())
            else {
                return lost();
            };
            let deadline = Instant::now() + Duration::from_millis(timeout);
            let mut seq = None;
            loop {
                if self.cancelled() {
                    // A cancel or the stop answered it.
                    return None;
                }
                let Some(capturer) = self.capturer.as_mut() else {
                    return lost();
                };
                let left = deadline.saturating_duration_since(Instant::now());
                let got = match seq {
                    None => capturer.grab(),
                    Some(s) => capturer.grab_after(s, left.min(Duration::from_millis(100))),
                };
                match got {
                    Ok(frame) => {
                        seq = Some(frame.seq);
                        let at = frame_time(&frame);
                        let grid = LumaGrid::sample(
                            &frame.bgra,
                            frame.width as usize,
                            frame.height as usize,
                            frame.stride,
                        );
                        if at > after && grid.as_ref().is_some_and(|g| g.changed(&base)) {
                            return Some(
                                json!({"id": id, "op": "waitChange", "changed": true, "t": at}),
                            );
                        }
                    }
                    Err(CaptureError::Timeout | CaptureError::Unstable) => {}
                    Err(_) => return lost(),
                }
                if Instant::now() >= deadline {
                    return Some(
                        json!({"id": id, "op": "waitChange", "changed": false, "t": helper_time()}),
                    );
                }
            }
        }

        fn fly(&mut self, request: &Request) -> Reply {
            let id = request.id;
            let obs = request.get("obs").and_then(Value::as_str).unwrap_or("");
            let (display, map) = match self.look(id, "fly", obs) {
                Ok(l) => (l.display.clone(), l.map),
                Err(e) => return Some(e),
            };
            let x = request.get("x").and_then(Value::as_f64).unwrap_or(0.0);
            let y = request.get("y").and_then(Value::as_f64).unwrap_or(0.0);
            if x >= f64::from(map.frame_width) || y >= f64::from(map.frame_height) {
                return Some(error(id, "fly", "bad_request"));
            }
            let Some(live) = self.live.clone() else {
                return Some(error(id, "fly", "not_started"));
            };
            let landed = lock(&live.overlay)
                .fly(&display, map.to_physical(x, y), true)
                .map(|f| f.landed)
                .unwrap_or(false);
            Some(json!({"id": id, "op": "fly", "landed": landed}))
        }

        fn ink(&mut self, request: &Request) -> Reply {
            let id = request.id;
            let obs = request.get("obs").and_then(Value::as_str).unwrap_or("");
            let (display, map) = match self.look(id, "ink", obs) {
                Ok(l) => (l.display.clone(), l.map),
                Err(e) => return Some(e),
            };
            let Some(ink) = Ink::from_wire(&Value::Object(request.value.clone())) else {
                return Some(error(id, "ink", "bad_request"));
            };
            if !ink_fits(
                &ink,
                f64::from(map.frame_width),
                f64::from(map.frame_height),
            ) {
                return Some(error(id, "ink", "bad_request"));
            }
            if let (Some(n), Shape::Point { x, y }) =
                (request.get("target").and_then(Value::as_u64), &ink.shape)
            {
                let on_it = self
                    .looks
                    .get(obs)
                    .and_then(|l| l.table.as_ref())
                    .and_then(|t| t.elements.iter().find(|e| u64::from(e.n) == n))
                    .and_then(|e| map.rect_to_frame(&Rect::new(e.left, e.top, e.width, e.height)))
                    .is_some_and(|(l, tp, w, h)| {
                        let (l, tp, w, h) =
                            (f64::from(l), f64::from(tp), f64::from(w), f64::from(h));
                        *x >= l - 1.0 && *x <= l + w + 1.0 && *y >= tp - 1.0 && *y <= tp + h + 1.0
                    });
                if !on_it {
                    return Some(error(id, "ink", "bad_request"));
                }
            }
            let Some(live) = self.live.clone() else {
                return Some(error(id, "ink", "not_started"));
            };
            let overlay = lock(&live.overlay);
            let drawn = if ink.shape == Shape::Clear {
                overlay.clear_ink();
                true
            } else {
                matches!(overlay.ink(&display, &map, &ink), Ok(Some(_)))
            };
            Some(json!({"id": id, "op": "ink", "drawn": drawn, "t": helper_time()}))
        }
    }

    fn elements_json(table: &Table, map: &FrameMap) -> Vec<Value> {
        let to_frame = |x: i32, y: i32| {
            (
                f64::from(x - map.bounds.left) * map.sx,
                f64::from(y - map.bounds.top) * map.sy,
            )
        };
        table
            .elements
            .iter()
            .filter(|e| {
                !Rect::new(e.left, e.top, e.width, e.height)
                    .intersect(&map.bounds)
                    .is_empty()
            })
            .map(|e| e.json(&to_frame))
            .collect()
    }

    impl Runtime {
        /// Test only: the overlay windows of the running session.
        pub fn overlay_windows(&self) -> Vec<WindowInfo> {
            self.shared
                .hub
                .live()
                .map(|l| lock(&l.overlay).windows())
                .unwrap_or_default()
        }

        /// Test only: whether a started session's hooks, input and overlays are up. False once
        /// the stop's teardown dropped them.
        pub fn running(&self) -> bool {
            self.shared.hub.live().is_some()
        }

        /// Test only: what the ledger holds now.
        pub fn held(&self) -> Vec<String> {
            self.shared
                .hub
                .live()
                .map(|l| l.input.held())
                .unwrap_or_default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    struct Channel(Mutex<mpsc::Sender<Vec<u8>>>);

    impl Sink for Channel {
        fn send(&self, record: Vec<u8>) {
            let _ = lock(&self.0).send(record);
        }
        fn flush(&self, _: Duration) -> bool {
            true
        }
    }

    fn released(held: &[&str]) -> Released {
        Released {
            stopped: false,
            released: held.is_empty(),
            held: held.iter().map(|s| s.to_string()).collect(),
        }
    }

    fn encodes(v: &Value) -> bool {
        crate::protocol::encode(v, crate::protocol::Platform::Windows).is_some()
    }

    #[test]
    fn replies_pass_the_desktop_readers() {
        let cancel = cancel_reply(4, &released(&[]));
        assert_eq!(
            cancel,
            json!({"id": 4, "op": "cancel", "stopped": true, "released": true})
        );
        assert!(encodes(&cancel));
        let kept = cancel_reply(5, &released(&["key:16", "button:left"]));
        assert_eq!(kept["released"], false);
        assert_eq!(kept["stopped"], true);
        assert_eq!(kept["held"], json!(["key:16", "button:left"]));
        assert!(encodes(&kept));
        let stop = stop_event("pipe_closed", Some(&released(&[])));
        assert_eq!(
            stop,
            json!({"event": "stop", "reason": "pipe_closed", "released": true})
        );
        assert!(encodes(&stop));
        let late = stop_event("quit", None);
        assert_eq!(
            late,
            json!({"event": "stop", "reason": "quit", "released": false})
        );
        assert!(encodes(&late));
        let unproven = stop_event(
            "escape",
            Some(&Released {
                stopped: true,
                released: false,
                held: Vec::new(),
            }),
        );
        assert_eq!(unproven["released"], false);
        assert!(encodes(&unproven), "released false with nothing named");
        for reason in [
            "elevated_target",
            "secure_desktop",
            "secure_input",
            "terminal",
            "person_input",
            "paused",
        ] {
            assert!(
                encodes(&act_reply(8, "refused", Some(reason), 1.0)),
                "{reason}"
            );
        }
        assert!(encodes(&act_reply(9, "stopped", None, 1.0)));
        assert!(encodes(&act_reply(
            9,
            "unknown_effect",
            Some("cancelled"),
            1.0
        )));
        for reason in protocol_withheld() {
            assert!(
                encodes(&json!({"id": 10, "op": "observe", "withheld": reason})),
                "{reason}"
            );
        }
    }

    fn protocol_withheld() -> Vec<&'static str> {
        let all = Scene {
            capture: true,
            default_desktop: true,
            ..Scene::default()
        };
        let mut out = Vec::new();
        for s in [
            Scene {
                default_desktop: false,
                ..all.clone()
            },
            Scene {
                capture: false,
                ..all.clone()
            },
            Scene {
                front_elevated: true,
                ..all.clone()
            },
            Scene {
                secure_input: true,
                ..all.clone()
            },
            Scene {
                persi_front: true,
                ..all.clone()
            },
            Scene {
                denied_front: true,
                ..all.clone()
            },
        ] {
            out.push(withheld(&s).expect("withheld"));
        }
        out
    }

    #[test]
    fn withholds_in_order() {
        assert_eq!(
            protocol_withheld(),
            [
                "secure_desktop",
                "no_permission",
                "elevated_front",
                "secure_input",
                "persi_front",
                "denied_app"
            ]
        );
        let clear = Scene {
            capture: true,
            default_desktop: true,
            terminal_front: true,
            ..Scene::default()
        };
        assert_eq!(withheld(&clear), None, "a terminal may be seen");
        let both = Scene {
            default_desktop: false,
            front_elevated: true,
            secure_input: true,
            ..clear
        };
        assert_eq!(withheld(&both), Some("secure_desktop"));
    }

    #[test]
    fn refuses_unsafe_acts() {
        let ok = Scene {
            capture: true,
            default_desktop: true,
            ..Scene::default()
        };
        let all = [
            Step::Move,
            Step::Pointer,
            Step::Keys,
            Step::Element,
            Step::ElementKeys,
        ];
        for step in all {
            assert_eq!(act_refusal(&ok, step, None, false), None, "{step:?}");
            assert_eq!(
                act_refusal(
                    &Scene {
                        default_desktop: false,
                        ..ok.clone()
                    },
                    step,
                    None,
                    false
                ),
                Some(Refusal::Refused("secure_desktop"))
            );
            assert_eq!(
                act_refusal(
                    &Scene {
                        front_elevated: true,
                        ..ok.clone()
                    },
                    step,
                    None,
                    false
                ),
                Some(Refusal::Refused("elevated_target"))
            );
            assert_eq!(
                act_refusal(
                    &Scene {
                        persi_front: true,
                        ..ok.clone()
                    },
                    step,
                    None,
                    false
                ),
                Some(Refusal::Refused("persi_front"))
            );
            assert_eq!(
                act_refusal(
                    &Scene {
                        denied_front: true,
                        ..ok.clone()
                    },
                    step,
                    None,
                    false
                ),
                Some(Refusal::Refused("denied_app"))
            );
        }
        let elevated = Target {
            elevated: true,
            ..Target::default()
        };
        assert_eq!(
            act_refusal(&ok, Step::Pointer, Some(&elevated), false),
            Some(Refusal::Refused("elevated_target")),
            "an administrator window under the point"
        );
        let persi = Target {
            persi: true,
            ..Target::default()
        };
        assert_eq!(
            act_refusal(&ok, Step::Pointer, Some(&persi), false),
            Some(Refusal::Refused("persi_target"))
        );
        // Terminals: a move may go there, nothing that presses or types.
        let terminal = Scene {
            terminal_front: true,
            ..ok.clone()
        };
        assert_eq!(act_refusal(&terminal, Step::Move, None, false), None);
        for step in [Step::Pointer, Step::Keys, Step::Element, Step::ElementKeys] {
            assert_eq!(
                act_refusal(&terminal, step, None, false),
                Some(Refusal::Refused("terminal")),
                "{step:?}"
            );
        }
        let under = Target {
            terminal: true,
            ..Target::default()
        };
        assert_eq!(
            act_refusal(&ok, Step::Pointer, Some(&under), false),
            Some(Refusal::Refused("terminal"))
        );
        // A focused password field in the app in front: keys refused `secure_input` (no
        // holder: that names a background app), clicks may move focus away.
        let secure = Scene {
            secure_input: true,
            ..ok.clone()
        };
        assert_eq!(
            act_refusal(&secure, Step::Keys, None, false),
            Some(Refusal::Refused("secure_input"))
        );
        assert_eq!(
            act_refusal(&secure, Step::ElementKeys, None, false),
            Some(Refusal::Refused("secure_input"))
        );
        assert_eq!(act_refusal(&secure, Step::Pointer, None, false), None);
        assert_eq!(act_refusal(&secure, Step::Element, None, false), None);
        assert_eq!(
            act_refusal(&ok, Step::Keys, None, true),
            Some(Refusal::Stale("front_changed"))
        );
        assert_eq!(act_refusal(&ok, Step::Pointer, None, true), None);
        // A wait never posts.
        let worst = Scene {
            default_desktop: false,
            front_elevated: true,
            ..ok
        };
        assert_eq!(act_refusal(&worst, Step::Wait, None, true), None);
        assert_eq!(step_of("open"), None);
        assert_eq!(step_of("typeElement"), Some(Step::ElementKeys));
    }

    #[test]
    fn cancel_answers_what_waits_and_leaves_a_running_act_to_answer() {
        let mut p = Pending::default();
        p.add(3, "observe");
        p.add(4, "act");
        p.add(5, "waitChange");
        p.add(9, "act");
        assert!(p.has("act"));
        assert!(p.begin(3));
        assert!(p.finish(3), "the worker answers its own result");
        assert!(!p.finish(3), "once");
        assert!(p.begin(4));
        let replies = p.abort_before(8, 2.5);
        assert_eq!(replies, [error(5, "waitChange", "stopped")]);
        assert!(p.owed_before(8), "the running act still answers");
        assert!(p.finish(4));
        assert!(!p.owed_before(8));
        assert!(p.contains(9), "a later request is not touched");
        // A queued act is answered stopped; a running observe is answered and its result dropped.
        let mut p = Pending::default();
        p.add(10, "start");
        p.add(11, "act");
        assert!(p.begin(10));
        let replies = p.abort_before(12, 1.0);
        assert_eq!(
            replies,
            [
                error(10, "start", "cancelled"),
                act_reply(11, "stopped", None, 1.0)
            ]
        );
        assert!(!p.finish(10), "the start's own reply is dropped");
        assert!(!p.begin(11), "an aborted act never runs");
        for v in &replies {
            assert!(encodes(v));
        }
    }

    #[test]
    fn a_cancel_that_waits_too_long_answers_the_running_act_as_uncertain() {
        let mut p = Pending::default();
        p.add(4, "act");
        p.add(9, "observe");
        assert!(p.begin(4));
        assert!(
            p.abort_before(6, 1.0).is_empty(),
            "a running act answers itself"
        );
        assert_eq!(
            p.give_up_before(6, 3.0),
            [act_reply(4, "unknown_effect", Some("cancelled"), 3.0)]
        );
        assert!(!p.owed_before(6));
        assert!(!p.finish(4), "the act's late reply is dropped");
        assert!(p.contains(9), "a later request is not touched");
        assert!(encodes(&p.give_up_before(10, 1.0)[0]));
    }

    #[test]
    fn the_stop_answers_a_start_stopped_and_closes_every_cancel() {
        let mut p = Pending::default();
        p.add(2, "start");
        p.add(3, "act");
        p.open_cancel(5);
        assert!(p.cancel_open_before(6));
        assert!(!p.cancel_open_before(5), "a cancel never waits for itself");
        assert_eq!(
            p.abort_all(1.0),
            [
                error(2, "start", "stopped"),
                act_reply(3, "stopped", None, 1.0)
            ]
        );
        assert!(!p.cancel_open_before(6));
    }

    #[test]
    fn the_person_comes_first_paused_then_quiet() {
        assert_eq!(person_refusal(true, false, false), Some("paused"));
        assert_eq!(
            person_refusal(true, true, true),
            Some("paused"),
            "a dry run too"
        );
        assert_eq!(person_refusal(false, false, false), Some("person_input"));
        assert_eq!(
            person_refusal(false, false, true),
            None,
            "a dry run posts nothing"
        );
        assert_eq!(person_refusal(false, true, false), None);
    }

    #[test]
    fn an_unreadable_focus_counts_as_a_password_field() {
        assert!(secure_focus(Some(true)));
        assert!(!secure_focus(Some(false)));
        assert!(secure_focus(None), "fail closed");
    }

    #[test]
    fn two_releases_report_as_one() {
        let clean = released(&[]);
        let stuck = released(&["key:16"]);
        assert!(merge_released(&clean, &clean).released);
        let both = merge_released(&stuck, &released(&["button:left", "key:16"]));
        assert!(!both.released);
        assert_eq!(both.held, ["key:16", "button:left"]);
        let late = merge_released(&clean, &stuck);
        assert!(!late.released, "an act that posted after the first release");
        assert_eq!(late.held, ["key:16"]);
    }

    fn host_runtime() -> (Runtime, mpsc::Receiver<Vec<u8>>) {
        let (tx, rx) = mpsc::channel();
        let runtime = Runtime::with_dispatch(
            Arc::new(Channel(Mutex::new(tx))),
            Box::new(|| {}),
            Options::default(),
            Dispatch::with_capabilities(Vec::new()),
        );
        (runtime, rx)
    }

    fn records(rx: &mpsc::Receiver<Vec<u8>>) -> Vec<Value> {
        rx.try_iter()
            .map(|r| serde_json::from_slice(&r).unwrap())
            .collect()
    }

    #[test]
    fn a_cancel_during_the_start_puts_the_phase_back_to_ready() {
        // The worker loses the race: the cancel answers the start before the worker begins it.
        let (runtime, rx) = host_runtime();
        let shared = runtime.shared.clone();
        assert!(shared.admit(2, "start").is_ok());
        assert_eq!(runtime.phase(), Phase::Starting);
        assert!(!shared.open_cancel(3, 1.0), "nothing earlier runs");
        assert_eq!(
            runtime.phase(),
            Phase::Ready,
            "as the Mac helper's cancelStart"
        );
        assert_eq!(records(&rx), [error(2, "start", "cancelled")]);
        // A new start is read before the worker reaches the old one.
        shared.close_cancel(3);
        assert!(shared.admit(4, "start").is_ok());
        assert_eq!(runtime.phase(), Phase::Starting);
        assert!(!shared.begin(2, "start"), "the old start never runs");
        assert_eq!(runtime.phase(), Phase::Starting, "the new start keeps it");
        // The new start fails: back to ready, unless yet another start waits.
        assert!(shared.begin(4, "start"));
        shared.abandon_start(4);
        assert_eq!(runtime.phase(), Phase::Ready);
        // The worker loses the race alone: nothing reset the phase but its own skip.
        assert!(shared.admit(6, "start").is_ok());
        lock(&shared.pending).abort_before(7, 1.0);
        assert!(!shared.begin(6, "start"));
        assert_eq!(runtime.phase(), Phase::Ready);
        // A second act or observe is busy.
        assert!(shared.admit(8, "act").is_ok());
        assert_eq!(shared.admit(9, "act"), Err(error(9, "act", "busy")));
    }

    #[test]
    fn a_later_request_begins_only_after_an_earlier_cancel_released() {
        let (runtime, _rx) = host_runtime();
        let shared = runtime.shared.clone();
        assert!(shared.admit(1, "act").is_ok());
        assert!(shared.begin(1, "act"));
        assert!(shared.open_cancel(2, 1.0), "the act still runs");
        assert!(shared.admit(3, "observe").is_ok());
        let closer = {
            let shared = shared.clone();
            std::thread::spawn(move || {
                // The act answers, then the cancel releases and answers.
                shared.finish(1, &act_reply(1, "done", None, 1.0));
                shared.close_cancel(2);
            })
        };
        assert!(shared.begin(3, "observe"), "begins once the cancel closed");
        assert!(!lock(&shared.pending).cancel_open_before(3));
        closer.join().unwrap();
    }

    #[test]
    fn nothing_of_the_session_follows_the_stop_event() {
        let (runtime, rx) = host_runtime();
        let shared = runtime.shared.clone();
        runtime.stopper().stop("escape");
        shared.send(&json!({"event": "takeover"}));
        shared.send(&cancel_reply(5, &released(&[])));
        let all = records(&rx);
        assert_eq!(all.len(), 1, "{all:?}");
        assert_eq!(all[0]["event"], "stop");
    }

    #[test]
    fn readiness_follows_the_mode() {
        let all = json!({"screen": "granted", "accessibility": "granted", "inputMonitoring": "granted", "microphone": "missing", "speech": "notRequired"});
        assert!(ready("act", &all));
        assert!(ready("dry-run", &all));
        let mut no_ax = all.clone();
        no_ax["accessibility"] = "restricted".into();
        assert!(!ready("act", &no_ax));
        assert!(ready("guide", &no_ax), "Guide only looks");
        let mut no_screen = all.clone();
        no_screen["screen"] = "restricted".into();
        assert!(!ready("guide", &no_screen));
        let mut no_hooks = all;
        no_hooks["inputMonitoring"] = "restricted".into();
        assert!(!ready("act", &no_hooks));
    }

    #[test]
    fn keeps_eight_looks_and_ages_them() {
        let mut looks = Looks::default();
        let ids: Vec<String> = (0..10).map(|n| looks.add(n)).collect();
        assert_eq!(ids[0], "o1");
        assert_eq!(looks.get("o1"), None);
        assert_eq!(looks.get("o2"), None);
        assert_eq!(looks.get("o3"), Some(&2));
        assert_eq!(looks.get("o10"), Some(&9));
        looks.clear();
        assert_eq!(looks.get("o10"), None);
        assert!(!stale(Duration::from_secs(119), true));
        assert!(stale(Duration::from_secs(121), true));
        assert!(stale(Duration::from_secs(1), false), "the display changed");
    }

    fn solid(w: usize, h: usize, bgr: [u8; 3]) -> Vec<u8> {
        (0..w * h)
            .flat_map(|_| [bgr[0], bgr[1], bgr[2], 255])
            .collect()
    }

    #[test]
    fn the_luma_grid_sees_a_change_and_ignores_noise() {
        let (w, h) = (320, 240);
        let grey = solid(w, h, [128, 128, 128]);
        let a = LumaGrid::sample(&grey, w, h, w * 4).unwrap();
        assert!(!a.changed(&a.clone()));
        let mut noise = grey.clone();
        noise[0] = 131;
        assert!(!LumaGrid::sample(&noise, w, h, w * 4).unwrap().changed(&a));
        // A white box over one cell.
        let mut boxed = grey.clone();
        for y in 0..20 {
            for x in 0..20 {
                let i = (y * w + x) * 4;
                boxed[i..i + 3].copy_from_slice(&[255, 255, 255]);
            }
        }
        assert!(LumaGrid::sample(&boxed, w, h, w * 4).unwrap().changed(&a));
        // The whole screen a little darker.
        let darker = solid(w, h, [124, 124, 124]);
        assert!(LumaGrid::sample(&darker, w, h, w * 4).unwrap().changed(&a));
        assert!(LumaGrid::sample(&grey, 8, 8, 32).is_none(), "too small");
        assert!(
            LumaGrid::sample(&grey[..100], w, h, w * 4).is_none(),
            "too short"
        );
    }

    #[test]
    fn ink_must_fit_the_frame() {
        let read = |v: Value| Ink::from_wire(&v).unwrap();
        let point = read(json!({"shape": "point", "geometry": {"x": 10, "y": 10}}));
        assert!(ink_fits(&point, 100.0, 100.0));
        assert!(!ink_fits(&point, 10.0, 100.0));
        let circle = read(json!({"shape": "circle", "geometry": {"x": 50, "y": 50, "r": 40}}));
        assert!(ink_fits(&circle, 100.0, 100.0));
        assert!(!ink_fits(&circle, 80.0, 100.0));
        let clear = read(json!({"shape": "clear", "geometry": {}}));
        assert!(ink_fits(&clear, 1.0, 1.0));
    }

    #[test]
    fn the_stop_runs_once_under_concurrent_triggers_and_ends_within_two_seconds() {
        let (tx, rx) = mpsc::channel();
        let exits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = exits.clone();
        let runtime = Runtime::with_dispatch(
            Arc::new(Channel(Mutex::new(tx))),
            Box::new(move || {
                counted.fetch_add(1, Ordering::SeqCst);
            }),
            Options::default(),
            Dispatch::with_capabilities(Vec::new()),
        );
        let begun = Instant::now();
        let threads: Vec<_> = [
            "pipe_closed",
            "quit",
            "escape",
            "stop_button",
            "lock",
            "sleep",
        ]
        .into_iter()
        .map(|reason| {
            let s = runtime.stopper();
            std::thread::spawn(move || s.stop(reason))
        })
        .collect();
        for t in threads {
            t.join().unwrap();
        }
        assert!(begun.elapsed() < Duration::from_secs(2));
        assert_eq!(exits.load(Ordering::SeqCst), 1, "one exit");
        let records: Vec<Value> = rx
            .try_iter()
            .map(|r| serde_json::from_slice(&r).unwrap())
            .collect();
        assert_eq!(records.len(), 1, "one stop event: {records:?}");
        assert_eq!(records[0]["event"], "stop");
        assert_eq!(records[0]["released"], true, "nothing was held");
        assert_eq!(runtime.phase(), Phase::Stopped);
        assert!(runtime.stopper().stopping());
    }

    #[test]
    fn after_the_stop_every_request_is_stopped() {
        let (tx, rx) = mpsc::channel();
        let mut runtime = Runtime::with_dispatch(
            Arc::new(Channel(Mutex::new(tx))),
            Box::new(|| {}),
            Options::default(),
            Dispatch::with_capabilities(Vec::new()),
        );
        runtime.receive(br#"{"id":1,"op":"hello","version":7,"mode":"act"}"#);
        runtime.stopper().stop("pipe_closed");
        runtime.receive(br#"{"id":2,"op":"observe","elements":false}"#);
        let records: Vec<Value> = rx
            .try_iter()
            .map(|r| serde_json::from_slice(&r).unwrap())
            .collect();
        assert_eq!(records[0]["op"], "hello");
        assert_eq!(records[1]["event"], "stop");
        assert_eq!(records[2], error(2, "observe", "stopped"));
    }
}
