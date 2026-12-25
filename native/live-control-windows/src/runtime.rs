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
//! - **Companion** (`persi-session-companion`, only once speech, voice, panels or the text
//!   window serves something): runs the requests of [`Lane::Companion`] with a `Session` of its
//!   own, beside the worker (see "Where a handler runs").
//! - **Notices** (`persi-session-notices`, from the first notice): calls the modules' hooks in
//!   order ([`Notice`]).
//! - **Pipe writer** (pipe.rs): every record goes through one [`Sink`], the `PipeWriter`.
//!
//! # The seam for the modules
//!
//! `apps`, `layout`, `winlist`, `gestures`, `share`, `overlay/panels`, `overlay/text_window`,
//! `speech` and `speech/voice` each have one handler, already registered here:
//!
//! ```text
//! pub type Handler = fn(&mut Session, &Request) -> Reply;   // Reply = Option<serde_json::Value>
//! pub fn handle(session: &mut runtime::Session, request: &Request) -> runtime::Reply
//! ```
//!
//! | Module | Ops | Act verbs |
//! | --- | --- | --- |
//! | apps | `apps`, `folders`, `facts` with `openBundle` | `open`, `openFolder`, `openFile`, `visit` |
//! | layout | | `arrange`, `window`, `place` |
//! | winlist | `windowTargets`, `selectWindow` | |
//! | gestures | `hitTest`; `waitChange` with `region` or `element` | `drag`, `draw` |
//! | overlay/panels | `confirm`, `handoff`, `showInput` | |
//! | overlay/text_window | `textWindow` | |
//! | speech | `listen`, `speechKey`; `permissions` `voiceCheck` and `request` `microphone` | |
//! | speech/voice | `say` (the start's `speak` flag is `session.speak()`) | |
//! | share | `start` whose share is an app (see "One-app share") | |
//!
//! The runtime serves only the whole-frame `waitChange`; its `region` and `element` forms need
//! `waitTarget`, which gestures.rs names once it serves them. The speech `permissions` actions go
//! to speech.rs only once `speech::CAPABILITIES` is not empty; until then the permissions thread
//! answers them `unsupported` as before. `labels` stays `unsupported` (not routed here).
//!
//! While a module's `CAPABILITIES` is empty its handler answers `unsupported`, and dispatch.rs
//! keeps its requests from the session anyway (`module_of`), so nothing changes until the module
//! names what it serves end to end. Then dispatch.rs routes it and `hello` lists it, with no
//! edit here.
//!
//! A handler returns `Some(reply)` with the whole reply (`id`, `op` and the body) or an
//! [`error`]; the runtime writes it unless a `cancel` or the stop already answered the request.
//! It returns `None` only after taking a [`Later`] (its module answers from its own thread) or
//! after writing the reply itself. An act verb's handler owns every check of its verb, in this
//! order: `guide_mode` (`session.mode()`), the look (`session.look`), the person, the safety
//! rules, then the posting gate. Acts and starts never defer: they answer on the worker.
//!
//! ## Where a handler runs
//!
//! - The **worker** runs every request that needs capture, UI Automation, the observations or
//!   a one-app share's scope, one at a time in arrival order: `start`, `observe`, `act`,
//!   `waitChange`, `fly`, `ink`, `facts`, `confirm`, `handoff`, `hitTest`, `apps`, `folders`,
//!   `windowTargets`, `selectWindow`. A long wait there (a panel's answer, a folder search)
//!   takes a [`Later`] and runs on the module's own thread, so the worker moves on.
//! - The **companion** runs `listen`, `speechKey`, `say`, `textWindow`, `showInput` and the
//!   speech `permissions` actions ([`lane_of`]), so a talk key, a spoken reply or the typing
//!   field never waits behind an act, a `waitChange` (up to 10 s) or a start. Its `Session` has
//!   no capture, no UI Automation, no observations and no scope: `look` answers
//!   `unknown_observation`, `grab` fails and `scene` fails closed (`secure_input`), and a share
//!   never refuses these ops. State a module shares between the two threads lives in the
//!   module, behind a lock. Its thread starts only once speech, voice, panels or the text window
//!   serves something, so this build runs no companion thread.
//!
//! ## What a handler may use
//!
//! - **Events**: `session.emit(json!({"event": ...}))` writes one event through the pipe writer.
//!   It must pass the protocol's event reader; one that does not is dropped. Nothing is written
//!   after the `stop` event. For a module's own threads, `session.events()` gives an [`Events`]:
//!   cloneable and `Send`, with the same `emit`.
//! - **Later replies**: `session.later()` gives a [`Later`] for the running request; return
//!   `None` and answer it from your thread with `later.answer(reply)` (a `say` when the voice
//!   ends, a `confirm` on the person's click). It stays owed until then; `later.owed()` turns
//!   false once a cancel or the stop answered it. Dropped unanswered, it is answered `internal`.
//!   `session.later_exclusive()` is the same for a voice check, which runs alone: every other
//!   request but `cancel` is `busy` until it is answered, as on the Mac.
//! - **Notices**: `events.on(name, hook)` registers one hook per module name (a second call
//!   replaces it; `events.off(name)` removes it). It hears every [`Notice`] on the notices thread
//!   and must return quickly. `Cancel`: end in-flight work on your threads (a listen, speech
//!   output, a drag's pacing, an open panel) within [`NOTICE_WITHIN`], and answer a [`Later`]
//!   that has a cancel answer (`confirm` `cancel`) before returning; every one still owed after
//!   the hooks is answered `stopped`, as the Mac's `abortPending`. `Stop`: the one stop path
//!   runs, once; end your threads (the microphone, panel windows) beside the release, within
//!   [`RELEASE_WITHIN`]. `Microphone`: the pill's microphone button. `State`: each `state`
//!   while the session runs (`state`, `label`, `transcript`, `recipient`). Work on the worker
//!   itself ends through `session.cancelled()` instead.
//! - **The observation and its frame map**: `session.look(id, op, obs)` gives the [`Look`] an
//!   `obs` id names, or the `unknown_observation` / `stale_observation` error to return. A look
//!   holds `display`, `map` (a `displays::FrameMap`: `map.to_physical(x, y)` turns frame pixels
//!   into physical pixels, `map.to_frame(x, y)` back), `table` (the UI Automation elements by
//!   their `n`), `front` (the window in front when it was taken) and `facts_only` (a `facts`
//!   look, which never authorizes a pointer or key step). `session.keep_facts_look(display,
//!   front, inputs)` keeps a frameless look and returns its `obs` (a launch's app identity);
//!   `inputs` is `session.inputs()` read before the scene, so input made meanwhile counts.
//! - **Frames**: `session.display()` is the display a look covers now (the share's, else the one
//!   `displays::current` picks); `session.grab()` and `session.grab_after(seq, timeout)` give
//!   its newest masked frame from the share or the display capturer; `session.capturer()` is the
//!   display capturer (none in a one-app share); `session.policy()` is the exclusion mask.
//! - **The overlay**: `session.overlay()` gives the overlay handle (`fly`, `ink`, `pill`,
//!   `hide_mark`, `windows`), shared without a lock: a `cancel` ends a flight
//!   (`abort_flight`) and clears fading ink before it answers, and the pill's clicks reach the
//!   events thread on a forwarding thread of their own. Its thread runs only overlay/mod.rs's
//!   commands, so a panel or the text window
//!   makes its windows on a thread of its own, with the overlay styles (layered, topmost, tool
//!   window, no activate) and `WDA_EXCLUDEFROMCAPTURE` set and read back (`overlay::affinity`)
//!   before it shows, and ends that thread on `Notice::Stop`. This process's windows are masked
//!   from frames by pid as well (`mask::Policy::helper`).
//! - **Tagged input through the ledger**: `session.live()` gives the running [`Live`]: `input`
//!   posts tagged SendInput steps, records every down in the held ledger and waits for the hook
//!   acknowledgement (`Input::act`, `hold_button`, `hold_key`); a stop or cancel releases exactly
//!   what the ledger holds. Post SendInput only while holding `session.posting()`: it is `None`
//!   when a `cancel` or a stop came after the request began, and then nothing may post. Pass
//!   its `guard` to `Input::act_guarded`, `hold_button_guarded` or `hold_key_guarded`: every
//!   SendInput batch reads it again (the stop, the cancel count read when the request began, the
//!   cancel line, the takeover and the person's input), so a cancel mid-act ends the act at its
//!   next batch. The stop waits for that gate before its last release, so hold it only for
//!   bounded posting, never across a call that can hang. A step that posts no input (a UI Automation call) checks
//!   `session.cancelled()` instead and holds no gate.
//! - **Safety before acting**: `session.scene()` reads the input desktop, the front window's
//!   integrity level (no window in front, or an unreadable one, counts as elevated), the app it
//!   shows (a Store app's, not its frame host's: `mask::window_app`), protected and Persi apps,
//!   terminals (by app id or console window class), a focused password field (an unreadable
//!   focus counts as one; `scene_with` judges a focus already read, so a reply carries the very
//!   element the check passed) and, in a one-app share, whether the shared app is away or
//!   another app is in front; [`act_refusal`] turns it into the refusal to answer, given the
//!   kind of [`Step`] and the window under a pointer step (`session.target_at(point)`). The
//!   person comes first: refuse `person_input` when `session.person_since(look.inputs)`, then
//!   `paused` while `live.hooks.paused()` and `person_input` until `session.person_quiet()`,
//!   before any safety read. Both read the person's approval when the runtime took one for the
//!   act (`session.approval()`: bound to no key, click or scroll since, as on the Mac), and
//!   `session.posting()` then skips the quiet check, never the takeover. Looks use [`withheld`].
//! - **The session**: `session.mode()` (`guide`, `act` or `dry-run`) and `session.speak()`.
//!
//! ## One-app share
//!
//! dispatch.rs lets a `start` whose share is an app reach the session once share.rs names
//! `dispatch::ONE_APP_SHARE` in its `CAPABILITIES` (never listed in `hello`). Then:
//!
//! 1. **Start.** Before hooks, overlays or capture start, `Session::start` calls
//!    `share::handle(session, request)` with the start request. It checks the share (the app
//!    runs, its image path matches, it has a visible window) and installs its [`Scope`] with
//!    `session.set_scope(..)`, then returns `None` so the start goes on; or it returns
//!    `Some(error)` to refuse the start, which the runtime writes after putting the phase back.
//!    `None` with no scope fails the start `internal`. In a one-app share the runtime makes no
//!    display capture at all: the scope's first frame proves capture works, and a start that
//!    does not open drops the scope and its captures. A new grant while running must name the
//!    same share, otherwise `bad_request`, as on the Mac.
//! 2. **Frames.** `observe`, `facts`, the whole-frame `waitChange` and the grid sampled before
//!    input read `Scope::display` and `Scope::grab` / `Scope::grab_after` instead of the
//!    display capturer: the shared app's windows on black at their screen positions, the
//!    display's size and bounds, with Persi's and protected windows over them masked. Encoding,
//!    the frame map, staleness and the luma grid are the display's code, unchanged.
//! 3. **Seeing and acting.** `Scope::away` feeds the scene: `shared_app_away` and `other_app`
//!    are withheld in the Mac's order, and an act is refused `other_app`; `Scope::admits` marks a
//!    pointer step over another app's window `other_app` too.
//! 4. **Leaving the app.** Before any module runs a worker request (every op but `start`), and
//!    before the observation check of an act, the runtime asks `Scope::refuse`: launch, files, folders, visit, place, a pair `arrange`,
//!    `handoff` and chords that leave the app are refused there with the reply the scope gives
//!    (an act `refused` `other_app`, `apps` and `folders` empty, `facts` with `openBundle`
//!    withheld `other_app`), as the Mac's `AgentShare.permits`. Every other request goes on.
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
//! only dispatch's own `stopped` answers to requests read after it do, as on the Mac. The
//! modules hear [`Notice::Stop`] beside the release, within the same 1.5 s.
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
use std::sync::{Arc, Condvar, Mutex, MutexGuard, mpsc};
use std::time::{Duration, Instant};

/// The longest the stop path waits for the release before it reports `released: false`.
pub const RELEASE_WITHIN: Duration = Duration::from_millis(1500);
/// The longest a `cancel` waits for the modules' hooks to hear [`Notice::Cancel`].
pub const NOTICE_WITHIN: Duration = Duration::from_millis(250);
/// The longest the stop path waits for the pipe writer before it exits.
pub const FLUSH_WITHIN: Duration = Duration::from_millis(300);
/// The longest a `cancel` waits for an act that was running to answer, so the cancel itself
/// answers within 2 s. A typed run ends within about 0.5 s and a pointer step within 1.2 s.
pub const CANCEL_WAIT: Duration = Duration::from_millis(1500);
/// How long a `cancel` waits for the overlays to end a flight and clear fading ink before it
/// answers.
pub const OVERLAY_SYNC: Duration = Duration::from_millis(300);
/// The longest a `wait` step lasts: the protocol's own bound, which the reader already enforces.
pub const MAX_WAIT_MS: f64 = crate::protocol::MAX_WAIT_MS;
/// An observation older than this is stale (Mac rule).
pub const STALE_AFTER: Duration = Duration::from_secs(120);
/// Observations kept for `act`, `fly`, `ink` and `waitChange`.
pub const KEEP_LOOKS: usize = 8;
/// How often the permission report is read for changes, on a thread of its own.
pub const PERMISSION_POLL: Duration = Duration::from_secs(1);
/// How often the events thread checks the input desktop: the secure desktop ends any step.
pub const DESKTOP_POLL: Duration = Duration::from_millis(200);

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

/// The requests the session has not answered, and the act the worker runs. Whoever takes an
/// entry out answers it: the session with its result, a module with its [`Later`], or a
/// `cancel` or the stop with `stopped`.
#[derive(Debug, Default)]
pub struct Pending {
    entries: BTreeMap<i64, String>,
    /// The act the worker runs: it answers itself after a cancel. Only acts, so the companion
    /// never takes the place of a running act here.
    running: Option<i64>,
    /// Cancels read but not answered yet: no later request begins before they release.
    cancels: BTreeSet<i64>,
    /// Requests a module answers later from its own thread.
    deferred: BTreeSet<i64>,
    /// A deferred request that runs alone (a voice check): every other request is `busy`.
    exclusive: Option<i64>,
}

impl Pending {
    pub fn add(&mut self, id: i64, op: &str) {
        self.entries.insert(id, op.to_string());
    }

    /// Takes one entry out, with its deferral.
    fn take(&mut self, id: i64) -> Option<String> {
        self.deferred.remove(&id);
        if self.exclusive == Some(id) {
            self.exclusive = None;
        }
        self.entries.remove(&id)
    }

    /// The running request stays owed after its handler returns, for its module to answer.
    /// False for an act or a start (they answer on the worker), twice, or once answered.
    pub fn defer(&mut self, id: i64, exclusive: bool) -> bool {
        let deferrable = self
            .entries
            .get(&id)
            .is_some_and(|op| op != "act" && op != "start");
        if !deferrable || !self.deferred.insert(id) {
            return false;
        }
        if exclusive {
            self.exclusive = Some(id);
        }
        true
    }

    /// Whether a voice check runs: every other request is `busy`.
    pub fn exclusive_owed(&self) -> bool {
        self.exclusive
            .is_some_and(|id| self.entries.contains_key(&id))
    }

    /// The session's handler returned `id` without a reply: it is no longer owed, unless its
    /// module answers it later.
    pub fn done(&mut self, id: i64) {
        if self.running == Some(id) {
            self.running = None;
        }
        if !self.deferred.contains(&id) {
            self.take(id);
        }
    }

    /// After a cancel `before` reached the modules: answers `stopped` every deferred request
    /// before it (and a voice check whatever its id) that its module did not answer, as the
    /// Mac's `abortPending` ends an abort that did not answer.
    pub fn settle_deferred(&mut self, before: i64) -> Vec<Value> {
        let ids: Vec<i64> = self
            .deferred
            .iter()
            .copied()
            .filter(|id| *id < before || self.exclusive == Some(*id))
            .collect();
        ids.into_iter()
            .filter_map(|id| self.take(id).map(|op| error(id, &op, "stopped")))
            .collect()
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

    /// The session starts `id`. False when a cancel already answered it.
    pub fn begin(&mut self, id: i64) -> bool {
        match self.entries.get(&id) {
            Some(op) => {
                if op == "act" {
                    self.running = Some(id);
                }
                true
            }
            None => false,
        }
    }

    /// The session (or a module's [`Later`]) answers `id`. True when its reply is still owed.
    pub fn finish(&mut self, id: i64) -> bool {
        if self.running == Some(id) {
            self.running = None;
        }
        self.take(id).is_some()
    }

    /// A `cancel` with id `before`: answers every earlier request the worker has not finished,
    /// as the Mac helper's `abortPending` does. An act that is running answers itself once its
    /// input ends, with its real outcome. A start is answered `cancelled`. A deferred request
    /// waits for its module's cancel hook ([`Pending::settle_deferred`]).
    pub fn abort_before(&mut self, before: i64, t: f64) -> Vec<Value> {
        let ids: Vec<i64> = self.entries.range(..before).map(|(id, _)| *id).collect();
        let mut out = Vec::new();
        for id in ids {
            let op = self.entries[&id].clone();
            if (op == "act" && self.running == Some(id)) || self.deferred.contains(&id) {
                continue;
            }
            self.take(id);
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
            let Some(op) = self.take(id) else {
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
        self.deferred.clear();
        self.exclusive = None;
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
    /// One app shared: it has no visible window now ([`Away::Gone`]).
    pub shared_away: bool,
    /// One app shared: another app is in front ([`Away::OtherApp`]).
    pub other_app: bool,
}

/// Why the shared app of a one-app share cannot be seen or used now ([`Scope`]'s `away`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Away {
    /// It has no visible window: `shared_app_away`.
    Gone,
    /// Another app is in front, a protected one too: `other_app`.
    OtherApp,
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
    if s.shared_away {
        return Some("shared_app_away");
    }
    if s.persi_front {
        return Some("persi_front");
    }
    // With one app shared, any other app in front is just that, a protected one too (Mac rule).
    if s.other_app {
        return Some("other_app");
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
    /// One app shared: the window belongs to another app.
    pub other_app: bool,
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

/// How long an approved step waits for its act (the Mac's 15 s).
pub const APPROVAL_FOR: Duration = Duration::from_secs(15);

/// A step the person approved on the confirmation panel: that command on that look, until the
/// deadline, with the person's presses when they approved (overlay/panels.rs `confirm`).
#[derive(Clone, Debug, PartialEq)]
pub struct Approval {
    pub obs: String,
    pub command: Value,
    pub until: Instant,
    pub presses: u64,
}

/// The person part of an act's admission (the Mac's `admitInput`). Without an approval, any
/// input since the look refuses it. With one, only a key, click or scroll since the approval
/// does (the pointer went to the panel and back), and the act must be exactly the approved
/// command on the approved look within [`APPROVAL_FOR`].
pub fn admit_person(
    approval: Option<&Approval>,
    obs: &str,
    command: &Value,
    now: Instant,
    inputs: (u64, u64),
    presses: u64,
) -> Option<&'static str> {
    match approval {
        None => (inputs.0 != inputs.1).then_some("person_input"),
        Some(a) if presses != a.presses => Some("person_input"),
        Some(a) if a.obs != obs || a.command != *command || now > a.until => Some("not_approved"),
        Some(_) => None,
    }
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
    // One app shared: the app gone, another app in front, or a pointer step over another app's
    // window, before Persi and protected apps as the Mac's share check.
    if s.shared_away || s.other_app || target.is_some_and(|t| t.other_app) {
        return Some(Refusal::Refused("other_app"));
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

/// Whether the permission report lets a session start in `mode`: every mode needs the screen
/// and Input Monitoring (the takeover and the double Escape stop read the hooks, Guide too),
/// and Act and Dry run also need Accessibility (`protocol.ts` readiness).
pub fn ready(mode: &str, permissions: &Value) -> bool {
    let is = |name: &str, state: &str| permissions.get(name).and_then(Value::as_str) == Some(state);
    let screen = is("screen", "granted");
    let hooks = is("inputMonitoring", "granted") || is("inputMonitoring", "notRequired");
    match mode {
        "guide" => screen && hooks,
        _ => screen && hooks && is("accessibility", "granted"),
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

/// The last [`KEEP_LOOKS`] observations of each kind by id (`o1`, `o2`, ...). Every key takes a
/// short look, so those are counted apart: a long answer must not lose the picture it was
/// planned on.
#[derive(Debug)]
pub struct Looks<T> {
    next: u64,
    kept: VecDeque<(String, bool, T)>,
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
    /// `short`: taken before one step, never the picture a plan was made on.
    pub fn add(&mut self, look: T, short: bool) -> String {
        self.next += 1;
        let id = format!("o{}", self.next);
        self.kept.push_back((id.clone(), short, look));
        let same: Vec<usize> = (0..self.kept.len())
            .filter(|&at| self.kept[at].1 == short)
            .collect();
        if same.len() > KEEP_LOOKS {
            self.kept.remove(same[0]);
        }
        id
    }

    pub fn get(&self, id: &str) -> Option<&T> {
        self.kept
            .iter()
            .find(|(k, _, _)| k == id)
            .map(|(_, _, v)| v)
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
// Lanes, module notices and later replies

/// The session thread a request runs on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lane {
    /// One at a time in arrival order, with capture, UI Automation and the observations.
    Worker,
    /// Beside the worker, so a talk key, a spoken reply or a panel never waits behind an act, a
    /// `waitChange` or a start. No capture, UI Automation or observations.
    Companion,
}

/// Where a request of `op` runs. `permissions` reaches the session's lanes only for its speech
/// actions ([`speech_permission`]).
pub fn lane_of(op: &str) -> Lane {
    match op {
        "listen" | "speechKey" | "say" | "textWindow" | "showInput" | "permissions" => {
            Lane::Companion
        }
        _ => Lane::Worker,
    }
}

/// Whether a module serves anything: then its requests reach it.
pub fn serves(capabilities: &[&str]) -> bool {
    !capabilities.is_empty()
}

/// Whether a `permissions` request goes to speech.rs: `voiceCheck`, and `request` for the
/// microphone, once speech serves something. Every other action, and these before then, stays
/// on the permissions thread.
pub fn speech_permission(request: &Request, speech_served: bool) -> bool {
    let action = request.get("action").and_then(Value::as_str);
    let name = request.get("name").and_then(Value::as_str);
    speech_served
        && (action == Some("voiceCheck")
            || (action == Some("request") && name == Some("microphone")))
}

/// What the runtime tells the modules that registered with [`Events::on`].
#[derive(Clone, Debug, PartialEq)]
pub enum Notice {
    /// A `cancel` was read: end in-flight work on your own threads within [`NOTICE_WITHIN`], and
    /// answer a [`Later`] that has a cancel answer before returning. Every one still owed after
    /// the hooks is answered `stopped`.
    Cancel,
    /// The one stop path runs, once: end your threads beside the release, within
    /// [`RELEASE_WITHIN`]. Every request still owed is answered `stopped` after it.
    Stop,
    /// The pill's microphone button was clicked.
    Microphone,
    /// A `state` while the session runs: its `state`, `label`, `transcript` and `recipient`.
    State(Value),
}

type Hook = Arc<dyn Fn(&Notice) + Send + Sync>;
type Delivery = (Notice, mpsc::Sender<()>);

/// The modules' hooks and the one thread that calls them, in order.
#[derive(Default)]
pub(crate) struct Notices {
    hooks: Arc<Mutex<Vec<(&'static str, Hook)>>>,
    tx: Mutex<Option<mpsc::Sender<Delivery>>>,
}

impl Notices {
    fn on(&self, name: &'static str, hook: Hook) {
        let mut hooks = lock(&self.hooks);
        match hooks.iter_mut().find(|(n, _)| *n == name) {
            Some(slot) => slot.1 = hook,
            None => hooks.push((name, hook)),
        }
    }

    fn off(&self, name: &'static str) {
        lock(&self.hooks).retain(|(n, _)| *n != name);
    }

    /// Hands `notice` to every hook on the notices thread. The receiver hears once they all
    /// returned, and is closed at once when the thread cannot run. `None`: no hook to wait for.
    fn send(&self, notice: Notice) -> Option<mpsc::Receiver<()>> {
        if lock(&self.hooks).is_empty() {
            return None;
        }
        let (ack, done) = mpsc::channel();
        let mut tx = lock(&self.tx);
        if tx.is_none() {
            let (sender, deliveries) = mpsc::channel::<Delivery>();
            let hooks = self.hooks.clone();
            let thread = std::thread::Builder::new()
                .name("persi-session-notices".into())
                .spawn(move || {
                    for (notice, ack) in deliveries {
                        let now: Vec<Hook> = lock(&hooks).iter().map(|(_, h)| h.clone()).collect();
                        for hook in now {
                            hook(&notice);
                        }
                        let _ = ack.send(());
                    }
                });
            if thread.is_ok() {
                *tx = Some(sender);
            }
        }
        let sent = tx.as_ref().is_some_and(|t| t.send((notice, ack)).is_ok());
        if !sent {
            // The thread is gone (a hook panicked): the next notice starts another.
            *tx = None;
        }
        Some(done)
    }

    /// No more notices: the thread ends and the hooks, and what they hold, are let go.
    fn close(&self) {
        lock(&self.tx).take();
        lock(&self.hooks).clear();
    }
}

/// Waits until `deadline` for a notice's hooks; true when they all returned in time.
fn heard(done: Option<mpsc::Receiver<()>>, deadline: Instant) -> bool {
    done.is_none_or(|rx| {
        rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .is_ok()
    })
}

/// A module's handle on the session for its own threads: cloneable and `Send`.
#[derive(Clone)]
pub struct Events {
    shared: Arc<Shared>,
}

impl Events {
    /// Writes one event through the pipe writer. It must pass the protocol's event reader (one
    /// that does not is dropped); nothing is written after the `stop` event.
    pub fn emit(&self, event: Value) {
        self.shared.send(&event);
    }

    /// The person approved `command` on `obs` on the confirmation panel (overlay/panels.rs):
    /// the next act may run that step. Nothing off Windows.
    pub fn approve(&self, obs: &str, command: &Value) {
        #[cfg(windows)]
        win::approve(&self.shared, None, obs, command);
        #[cfg(not(windows))]
        let _ = (obs, command);
    }

    /// As [`Events::approve`], for the `confirm` request `id` the panel answers: nothing is
    /// recorded once a `cancel` or the stop came after that request. False then (and off
    /// Windows), so the panel answers `cancel` instead of `approve`.
    pub fn approve_confirm(&self, id: i64, obs: &str, command: &Value) -> bool {
        #[cfg(windows)]
        {
            win::approve(&self.shared, Some(id), obs, command)
        }
        #[cfg(not(windows))]
        {
            let _ = (id, obs, command);
            false
        }
    }

    /// Ends an approval not used yet: a new confirmation begins.
    pub fn forget_approval(&self) {
        #[cfg(windows)]
        win::forget_approval(&self.shared);
    }

    /// Registers `hook` under `name` for every [`Notice`], replacing an earlier hook of that
    /// name. Hooks run on the notices thread in registration order and must return quickly.
    pub fn on(&self, name: &'static str, hook: impl Fn(&Notice) + Send + Sync + 'static) {
        self.shared.notices.on(name, Arc::new(hook));
    }

    /// Removes the hook registered under `name`.
    pub fn off(&self, name: &'static str) {
        self.shared.notices.off(name);
    }

    /// Whether the stop has begun: end your loops.
    pub fn stopping(&self) -> bool {
        self.shared.latch.tripped()
    }
}

/// A request its module answers later, from its own thread (`Session::later`). It stays owed
/// until then: a cancel tells the modules ([`Notice::Cancel`]) and then answers it `stopped`, the
/// stop answers it `stopped`, and a reply after either is dropped. Dropped unanswered, it is
/// answered `internal`, so the desktop never waits forever.
pub struct Later {
    shared: Arc<Shared>,
    id: i64,
    op: String,
    answered: bool,
}

impl Later {
    pub fn id(&self) -> i64 {
        self.id
    }

    /// False once a cancel or the stop answered it: end the work.
    pub fn owed(&self) -> bool {
        lock(&self.shared.pending).contains(self.id)
    }

    /// Answers it with the whole reply (`id`, `op` and the body), unless a cancel or the stop
    /// already did.
    pub fn answer(mut self, reply: Value) {
        self.answered = true;
        self.shared.finish(self.id, &reply);
    }
}

impl Drop for Later {
    fn drop(&mut self) {
        if !self.answered {
            self.shared
                .finish(self.id, &error(self.id, &self.op, "internal"));
        }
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
    /// The modules' hooks.
    notices: Notices,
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

    /// One request for the session: `busy` while a voice check runs and for a second act or
    /// observe; otherwise owed from now on, and a start moves the phase from ready to starting.
    #[cfg_attr(not(windows), allow(dead_code))]
    fn admit(&self, id: i64, op: &str) -> Result<(), Value> {
        let mut pending = lock(&self.pending);
        // A voice check runs alone, as on the Mac: every other request waits for its end.
        if pending.exclusive_owed() {
            return Err(error(id, op, "busy"));
        }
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
    fn finish(&self, id: i64, reply: &Value) {
        let mut pending = lock(&self.pending);
        if pending.finish(id) {
            self.send(reply);
        }
        drop(pending);
        self.answered.notify_all();
    }

    /// Keeps the running request `id` owed after its handler returns, for its module to answer
    /// from its own thread. `None` for an act or a start, twice, or once answered.
    #[cfg_attr(not(windows), allow(dead_code))]
    fn defer(self: &Arc<Self>, id: i64, op: &str, exclusive: bool) -> Option<Later> {
        lock(&self.pending).defer(id, exclusive).then(|| Later {
            shared: self.clone(),
            id,
            op: op.to_string(),
            answered: false,
        })
    }

    /// The part of a `cancel` `id` that reaches the modules: their hooks hear
    /// [`Notice::Cancel`] (until `deadline`, at most [`NOTICE_WITHIN`]), then every deferred
    /// request before it they did not answer is answered `stopped`.
    #[cfg_attr(not(windows), allow(dead_code))]
    fn cancel_modules(&self, id: i64, deadline: Instant) {
        heard(
            self.notices.send(Notice::Cancel),
            (Instant::now() + NOTICE_WITHIN).min(deadline),
        );
        let mut pending = lock(&self.pending);
        for reply in pending.settle_deferred(id) {
            self.send(&reply);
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
        // The modules end their threads (the microphone, panels) beside the release, within
        // the same bound, so the path still ends within 2 s.
        let began = Instant::now();
        let notified = self.notices.send(Notice::Stop);
        let release = self.release_for_stop();
        heard(notified, began + RELEASE_WITHIN);
        self.notices.close();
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
            notices: Notices::default(),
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

    /// The modules' handle on this session, as `Session::events` gives it.
    pub fn events(&self) -> Events {
        Events {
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
pub use self::win::{Front, Handler, Live, Look, Reply, Scope, Session};

#[cfg(windows)]
mod win {
    use super::*;
    use crate::capture::{self, CaptureError, Capturer, Frame};
    use crate::displays::{self, Display, FrameMap, Rect};
    use crate::hooks::{self, Hooks, helper_time};
    use crate::input::{self, ActReply, Input};
    use crate::mask::{self, Policy};
    use crate::overlay::{Overlay, OverlayEvent, WindowInfo};
    use crate::uia::{Focused, Table, Uia};
    use crate::{access, integrity, keys, protocol, session};
    use std::sync::atomic::{AtomicI64, AtomicU64};
    use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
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

    /// Every op the session serves, by its handler, as dispatch.rs `module_of` names the module.
    /// A module's arm is here before it serves anything; dispatch.rs keeps its requests away
    /// until it names its capabilities.
    fn handler(request: &Request) -> Option<Handler> {
        let targeted = request.get("region").is_some() || request.get("element").is_some();
        Some(match request.op.as_str() {
            "start" => Session::start,
            "observe" => Session::observe,
            "act" => Session::act,
            // The region and element forms are gestures.rs's (`waitTarget`).
            "waitChange" if targeted => crate::gestures::handle,
            "waitChange" => Session::wait_change,
            "fly" => Session::fly,
            "ink" => Session::ink,
            // A launch's app identity is apps.rs's (`openBundle` needs `apps`).
            "facts" if request.get("openBundle").is_some() => crate::apps::handle,
            "facts" => Session::facts,
            "apps" | "folders" => crate::apps::handle,
            "hitTest" => crate::gestures::handle,
            "windowTargets" | "selectWindow" => crate::winlist::handle,
            "confirm" | "handoff" | "showInput" => crate::overlay::panels::handle,
            "textWindow" => crate::overlay::text_window::handle,
            // `permissions` arrives here only for its speech actions (`speech_permission`).
            "listen" | "speechKey" | "permissions" => crate::speech::handle,
            "say" => crate::speech::voice::handle,
            _ => return None,
        })
    }

    /// The module of an act verb the runtime does not serve itself. Its handler owns every
    /// check of the verb (see the seam above).
    fn act_handler(verb: &str) -> Option<Handler> {
        Some(match verb {
            "open" | "openFolder" | "openFile" | "visit" => crate::apps::handle,
            "arrange" | "window" | "place" => crate::layout::handle,
            "drag" | "draw" => crate::gestures::handle,
            _ => return None,
        })
    }

    /// A one-app share, built by share.rs and installed at `start` with `Session::set_scope`.
    /// The runtime asks it at the points the seam above names; everything else is the same as
    /// a screen share. It lives in the worker's `Session` and every method runs on the worker,
    /// so it needs no `Send`.
    pub trait Scope {
        /// Refuses a request that would leave the shared app, before its module runs, with the
        /// whole reply (an act `refused` `other_app`, `apps` and `folders` empty, `facts` with
        /// `openBundle` withheld `other_app`, a `handoff`). `None` lets it run. Asked for every
        /// worker op but `start`; the companion's ops are never refused.
        fn refuse(&self, request: &Request) -> Option<Value>;
        /// Why the shared app cannot be seen or used with `front` in front, or `None`.
        fn away(&self, front: Option<&Front>) -> Option<Away>;
        /// Whether a window of process `pid` is the shared app's (a pointer step's target).
        fn admits(&self, pid: u32) -> bool;
        /// The display the shared frame covers.
        fn display(&mut self) -> Option<Display>;
        /// The shared app's windows on black at their screen positions: the display's size and
        /// bounds, with Persi's and protected windows over them masked, numbered like a display
        /// capture's frames (`seq` from 1).
        fn grab(&mut self) -> Result<Frame, CaptureError>;
        /// A frame newer than `seq` within `timeout`, for `waitChange`.
        fn grab_after(&mut self, seq: u64, timeout: Duration) -> Result<Frame, CaptureError>;
    }

    pub(crate) enum Signal {
        Hooks(hooks::Event),
        Session(session::Signal),
        State(String, Option<String>),
        /// A click on the pill, from the overlay forwarding thread.
        Overlay(OverlayEvent),
    }

    /// The parts of a running session other threads reach.
    pub struct Live {
        pub hooks: Arc<Hooks>,
        pub input: Arc<Input>,
        /// Shared without a lock (overlay/mod.rs): a flight never holds up a cancel or the pill.
        pub overlay: Overlay,
        _watcher: session::Watcher,
    }

    /// The posting gate held for one act, with the guard its batches read.
    pub struct Posting<'a> {
        _gate: MutexGuard<'a, ()>,
        pub guard: input::Guard<'a>,
    }

    #[derive(Default)]
    pub(crate) struct Hub {
        jobs: Mutex<Option<Sender<Request>>>,
        /// The companion's requests ([`Lane::Companion`]).
        quick: Mutex<Option<Sender<Request>>>,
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
        /// The step the person approved on the confirmation panel, for the next act only.
        approval: Mutex<Option<Approval>>,
        /// The running session's mode and `speak` flag, for both lanes (empty before a start).
        mode: Mutex<String>,
        speak: AtomicBool,
        threads: Mutex<Vec<JoinHandle<()>>>,
        /// The events thread's release when the secure desktop took input. It holds the
        /// session's input, so the teardown joins it before it drops `live`, on any thread.
        letting_go: Mutex<Option<JoinHandle<()>>>,
        /// What the teardown waits for now (a thread's name, or the session's parts), for a
        /// test that finds the session still up to say why.
        tearing: Mutex<Option<String>>,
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

    /// Whether a module of the companion's lane serves anything: only then does its thread run,
    /// and only then does dispatch hand it a request.
    fn companion_served() -> bool {
        [
            crate::speech::CAPABILITIES,
            crate::speech::voice::CAPABILITIES,
            crate::overlay::panels::CAPABILITIES,
            crate::overlay::text_window::CAPABILITIES,
        ]
        .into_iter()
        .any(serves)
    }

    /// Starts the worker, the companion (once its lane serves something) and the control
    /// thread; the events thread starts at `hello`.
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
        if companion_served() {
            let (quick, quick_rx) = mpsc::channel::<Request>();
            *lock(&shared.hub.quick) = Some(quick);
            let s = shared.clone();
            threads.extend(named("persi-session-companion", move || {
                Session::new(s).run(quick_rx)
            }));
        }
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
        let thread = named("persi-session-events", move || events(s, rx));
        lock(&shared.hub.threads).extend(thread);
        // The permission report probes UI Automation and may install the hooks for a moment:
        // it runs here, never on the events thread, so a stop or a pill click is never late.
        let s = shared.clone();
        let thread = named("persi-session-access", move || {
            watch_permissions(&s, permissions)
        });
        lock(&shared.hub.threads).extend(thread);
        // After the reply: a speech fallback the hello recorded goes out, and the local model
        // starts loading (it may take longer than the hello's 5 s).
        if serves(crate::speech::CAPABILITIES) {
            crate::speech::greeted(&Events {
                shared: shared.clone(),
            });
        }
    }

    /// Sends a `permissions` event whenever the report changes, every [`PERMISSION_POLL`],
    /// until the stop.
    fn watch_permissions(shared: &Arc<Shared>, mut known: Value) {
        capture::com_init();
        let mut polled = Instant::now();
        while !shared.latch.tripped() {
            std::thread::sleep(Duration::from_millis(50));
            if polled.elapsed() < PERMISSION_POLL {
                continue;
            }
            polled = Instant::now();
            let report = access::report();
            if report != known && !shared.latch.tripped() {
                known = report.clone();
                shared.send(&json!({"event": "permissions", "permissions": report}));
            }
        }
    }

    /// The person approved `command` on `obs` on the confirmation panel: the next act may be
    /// that step, bound to no press since, and the click on the panel starts no quiet interval.
    /// `request`: the `confirm` that asked, which a `cancel` or the stop after it voids. Read
    /// under the approval's lock, which a cancel's [`forget_approval`] takes after it moved the
    /// cancel line, so an approval never outlives a cancel that came after its confirmation.
    /// False when nothing was recorded.
    pub(super) fn approve(
        shared: &Arc<Shared>,
        request: Option<i64>,
        obs: &str,
        command: &Value,
    ) -> bool {
        let Some(live) = shared.hub.live() else {
            return false;
        };
        let mut approval = lock(&shared.hub.approval);
        let voided =
            request.is_some_and(|id| shared.hub.cancelled_before.load(Ordering::SeqCst) > id);
        if shared.latch.tripped() || voided {
            return false;
        }
        *approval = Some(Approval {
            obs: obs.to_string(),
            command: command.clone(),
            until: Instant::now() + APPROVAL_FOR,
            presses: live.hooks.presses(),
        });
        drop(approval);
        live.hooks.forgive();
        true
    }

    /// Ends an approval: a new confirmation, a new look, a cancel.
    pub(super) fn forget_approval(shared: &Arc<Shared>) {
        lock(&shared.hub.approval).take();
    }

    /// One request dispatch handed to the session.
    pub(super) fn submit(shared: &Arc<Shared>, request: Request) {
        let (id, op) = (request.id, request.op.clone());
        match op.as_str() {
            "state" => return state(shared, &request),
            "permissions" if !speech_permission(&request, serves(crate::speech::CAPABILITIES)) => {
                if lock(&shared.pending).exclusive_owed() {
                    // A voice check runs alone.
                    return shared.send(&error(id, "permissions", "busy"));
                }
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
        let lane = match lane_of(&op) {
            Lane::Worker => &shared.hub.jobs,
            Lane::Companion => &shared.hub.quick,
        };
        let sent = lock(lane)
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
        // The text window shows the transcript; nothing waits for the modules here.
        let _ = shared
            .notices
            .send(Notice::State(Value::Object(request.value.clone())));
    }

    fn pointer() -> Option<(f64, f64)> {
        input::cursor().map(|(x, y)| (f64::from(x), f64::from(y)))
    }

    /// `permissions`: `check` reads the report; `openPane` opens the microphone's Settings page;
    /// `reveal` is not served; `request` for the microphone and `voiceCheck` go to speech.rs
    /// ([`speech_permission`]), and `request` for anything else is `unsupported`: Windows asks
    /// no grant for it.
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
        let deadline = Instant::now() + CANCEL_WAIT;
        forget_approval(shared);
        if let Some(live) = &live {
            live.hooks.set_working(false, None);
            // Before the reply: a flight ends where the mark is (its `fly` answers `landed:
            // false`) and the marks that fade go, while `stay` marks remain as on the Mac.
            // Bounded: an overlay thread that does not answer never holds the cancel.
            live.overlay.abort_flight();
            live.overlay.clear_fading();
            live.overlay.sync(OVERLAY_SYNC);
        }
        // The modules end their own work (a listen, speech output, an open panel) and answer
        // what they can; their deferred requests still owed are answered `stopped`.
        shared.cancel_modules(id, deadline);
        let mut pending = lock(&shared.pending);
        while pending.owed_before(id) {
            // Again and again: an act that read Input's cancel count just after the reader's
            // interruption still sees it change, and ends typing or its wait at the next run;
            // a `fly` that passed its cancel check just before the cancel and sent its flight
            // after the first abort is aborted here.
            if let Some(live) = &live {
                live.input.interrupt();
                live.overlay.abort_flight();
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
        if let Some(live) = &live {
            // Every earlier request is answered now, so its flight or fading mark is on screen
            // or gone: a mark an `ink` that passed its cancel check drew after the first clear
            // goes too, before the answer (bounded as above).
            live.overlay.abort_flight();
            live.overlay.clear_fading();
            live.overlay.sync(OVERLAY_SYNC);
        }
        let release = match &live {
            Some(live) => live.input.release_held(),
            None => nothing_held(),
        };
        shared.send(&cancel_reply(id, &release));
        shared.close_cancel(id);
        if !release.released {
            shared.stop("error");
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
        lock(&shared.hub.quick).take();
        lock(&shared.hub.control).take();
        shared.notices.close();
        lock(&shared.hub.signals).take();
        lock(&shared.hub.signal_rx).take();
        let threads: Vec<JoinHandle<()>> = lock(&shared.hub.threads).drain(..).collect();
        let me = std::thread::current().id();
        let tearing = |what: Option<&str>| *lock(&shared.hub.tearing) = what.map(str::to_string);
        for t in threads {
            if t.thread().id() != me {
                tearing(t.thread().name().or(Some("an unnamed thread")));
                let _ = t.join();
            }
        }
        // After the events thread ended (or here, on it): no new one starts, and this one ends
        // once `Input::cancel` returns.
        let left = lock(&shared.hub.letting_go).take();
        if let Some(t) = left {
            tearing(Some("persi-session-desktop"));
            let _ = t.join();
        }
        // Dropped under the lock: `running()` reads false only once hooks, input and the
        // overlays are gone.
        tearing(Some("hooks, input, overlays and the watcher to drop"));
        let mut slot = lock(&shared.hub.live);
        drop(slot.take());
        drop(slot);
        tearing(None);
    }

    /// The events thread: hook and session signals, the pill, its buttons and the permission
    /// poll.
    /// It never waits on the overlays or on input, so a stop is read within 50 ms.
    fn events(shared: Arc<Shared>, rx: Receiver<Signal>) {
        let mut polled = Instant::now();
        let mut shown: (String, Option<String>) = ("idle".into(), None);
        let mut paused = false;
        let painter = pill_painter(&shared);
        let pill = |state: &str, label: Option<&str>| {
            let _ = painter.send((state.to_string(), label.map(str::to_string)));
        };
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
                Ok(Signal::Overlay(OverlayEvent::Stop)) => stop = Some("stop_button"),
                // For speech.rs; nothing waits for it here.
                Ok(Signal::Overlay(OverlayEvent::Microphone)) => {
                    let _ = shared.notices.send(Notice::Microphone);
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
            if let Some(reason) = stop {
                shared.stop(reason);
                break;
            }
            if polled.elapsed() >= DESKTOP_POLL {
                polled = Instant::now();
                // The secure desktop took input: end any step and let go of what it holds.
                let mut letting_go = lock(&shared.hub.letting_go);
                if letting_go.as_ref().is_none_or(JoinHandle::is_finished)
                    && !shared.latch.tripped()
                    && !session::on_default_desktop()
                    && let Some(live) = shared.hub.live()
                {
                    if let Some(done) = letting_go.take() {
                        let _ = done.join();
                    }
                    *letting_go = named("persi-session-desktop", move || {
                        // What could not be let go ends the session, and its stop names what
                        // may still be down (the ledger keeps it), as a failed `cancel` does.
                        // Through the events thread: the stop's teardown joins this thread.
                        if !live.input.cancel().released {
                            live.hooks.emit(hooks::Event::Stop("error"));
                        }
                    });
                }
            }
        }
        // A teardown on another thread joins this thread, then the release it started.
        let left = lock(&shared.hub.letting_go).take();
        if let Some(t) = left {
            let _ = t.join();
        }
    }

    /// The pill's own thread: shows the newest state asked for. A pill waits for the overlay
    /// thread, which may be busy with a flight, so the events thread never draws it itself.
    ///
    /// It ends on the stop's latch, read every 50 ms, and never waits for its sender to go: the
    /// events thread holds that sender, and a stop the events thread runs itself (a lock, the
    /// pill's Stop, a hook's stop) joins this thread in the teardown while the sender is alive.
    fn pill_painter(shared: &Arc<Shared>) -> Sender<(String, Option<String>)> {
        let (tx, rx) = mpsc::channel::<(String, Option<String>)>();
        let s = shared.clone();
        let thread = named("persi-session-pill", move || {
            loop {
                let mut next = match rx.recv_timeout(Duration::from_millis(50)) {
                    Ok(next) => next,
                    Err(RecvTimeoutError::Timeout) if !s.latch.tripped() => continue,
                    Err(_) => break,
                };
                while let Ok(newer) = rx.try_recv() {
                    next = newer;
                }
                if s.latch.tripped() {
                    break;
                }
                let (Some(live), Some(display)) = (s.hub.live(), displays::current()) else {
                    continue;
                };
                let _ = live.overlay.pill(&display, &next.0, next.1.as_deref());
            }
        });
        lock(&shared.hub.threads).extend(thread);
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

    /// The window in front now, by the app it shows (a Store app's, not its frame host's), or
    /// `Err` when no window is in front or its process cannot be read: the scene fails closed on
    /// it (`elevated_front`). Windows reports no window in front for a moment while activation
    /// moves, so that is read again for up to 50 ms first.
    fn front_now() -> Result<Front, ()> {
        let mut hwnd = HWND::default();
        for attempt in 0..5 {
            if attempt > 0 {
                std::thread::sleep(Duration::from_millis(10));
            }
            // SAFETY: no arguments.
            hwnd = unsafe { GetForegroundWindow() };
            if !hwnd.is_invalid() {
                break;
            }
        }
        if hwnd.is_invalid() {
            return Err(());
        }
        let (pid, app) = mask::window_app(hwnd).ok_or(())?;
        Ok(Front {
            hwnd: hwnd.0 as isize,
            pid,
            name: app_name(&app),
            app,
        })
    }

    /// A console or terminal window by its class, whatever process owns it.
    fn terminal_window(hwnd: HWND) -> bool {
        mask::TERMINAL_CLASSES.contains(&mask::class_name(hwnd).as_str())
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

    /// One lane of the session: the worker's runs one request at a time on one thread and owns
    /// capture, UI Automation and the observations; the companion's has none of them.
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
        /// Input's cancel count read when that request began, before its handler ran.
        epoch: u64,
        capture_ok: bool,
        /// A one-app share's scope, from `start`.
        scope: Option<Box<dyn Scope>>,
        /// The running session's share, so a new grant cannot change it.
        share: Option<Value>,
        /// The person's approval the running act holds (taken by `act` for that act only).
        approved: Option<Approval>,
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
                epoch: 0,
                capture_ok: false,
                scope: None,
                share: None,
                approved: None,
            }
        }

        fn run(mut self, jobs: Receiver<Request>) {
            capture::com_init();
            for request in jobs {
                let id = request.id;
                self.request = id;
                if !self.shared.begin(id, &request.op) {
                    continue;
                }
                // Read again until it holds: a check that failed once (Windows Graphics Capture
                // not ready yet at sign-in) does not withhold every later look.
                if !self.capture_ok {
                    self.capture_ok =
                        capture::supported() && session::session_id().is_some_and(|i| i != 0);
                }
                // The companion sees the session the worker started.
                self.live = self.shared.hub.live();
                // Read before the handler: a cancel or the stop after this moves it.
                self.epoch = self.live.as_ref().map_or(0, |l| l.input.epoch());
                // A one-app share refuses what would leave the app before any module runs.
                let refused = match (&self.scope, request.op.as_str()) {
                    (Some(scope), op) if op != "start" => scope.refuse(&request),
                    _ => None,
                };
                let reply = match (refused, handler(&request)) {
                    (Some(refused), _) => Some(refused),
                    (None, Some(handle)) => handle(&mut self, &request),
                    (None, None) => Some(error(id, &request.op, "unsupported")),
                };
                match reply {
                    Some(reply) => self.shared.finish(id, &reply),
                    None => {
                        // The handler answered, a cancel did, or its module answers later: make
                        // sure nothing else stays owed.
                        lock(&self.shared.pending).done(id);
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

        /// The handle a module keeps for its own threads: events and notices.
        pub fn events(&self) -> Events {
            Events {
                shared: self.shared.clone(),
            }
        }

        /// The running request stays owed after the handler returns `None`; its module answers
        /// it with the [`Later`]. `None` for an act or a start, or when already taken.
        pub fn later(&self) -> Option<Later> {
            self.defer(false)
        }

        /// As `later`, for a voice check: every other request but `cancel` is `busy` until it is
        /// answered.
        pub fn later_exclusive(&self) -> Option<Later> {
            self.defer(true)
        }

        fn defer(&self, exclusive: bool) -> Option<Later> {
            let op = lock(&self.shared.pending)
                .entries
                .get(&self.request)
                .cloned()?;
            self.shared.defer(self.request, &op, exclusive)
        }

        /// The running session's input, hooks and overlay.
        pub fn live(&self) -> Option<&Live> {
            self.live.as_deref()
        }

        /// The overlay handle of the running session; shared, never locked.
        pub fn overlay(&self) -> Option<&Overlay> {
            self.live.as_deref().map(|l| &l.overlay)
        }

        /// `guide`, `act` or `dry-run`: the running session's mode (`guide` before a start).
        pub fn mode(&self) -> String {
            let mode = lock(&self.shared.hub.mode).clone();
            if mode.is_empty() {
                "guide".into()
            } else {
                mode
            }
        }

        /// The start's `speak` flag: spoken replies are on for this session.
        pub fn speak(&self) -> bool {
            self.shared.hub.speak.load(Ordering::SeqCst)
        }

        fn set_mode(&mut self, mode: &str, speak: bool) {
            self.mode = mode.to_string();
            *lock(&self.shared.hub.mode) = mode.to_string();
            self.shared.hub.speak.store(speak, Ordering::SeqCst);
        }

        /// Installs a one-app share's scope: only from `share::handle` during a start, before
        /// the session opens. False otherwise, and the scope is dropped.
        pub fn set_scope(&mut self, scope: Box<dyn Scope>) -> bool {
            let opening = self.live.is_none() && lock(&self.shared.pending).has("start");
            if opening {
                self.scope = Some(scope);
            }
            opening
        }

        /// The one-app share's scope, or `None` for a screen share.
        pub fn scope(&self) -> Option<&dyn Scope> {
            self.scope.as_deref()
        }

        /// The display a look covers now: the share's, else the one `displays::current` picks.
        pub fn display(&mut self) -> Option<Display> {
            match self.scope.as_mut() {
                Some(scope) => scope.display(),
                None => displays::current(),
            }
        }

        /// The display capturer: `None` before a start, on the companion and in a one-app share.
        pub fn capturer(&mut self) -> Option<&mut Capturer> {
            self.capturer.as_mut()
        }

        /// The newest masked frame: the share's, else the display capturer's.
        pub fn grab(&mut self) -> Result<Frame, CaptureError> {
            match (self.scope.as_mut(), self.capturer.as_mut()) {
                (Some(scope), _) => scope.grab(),
                (None, Some(capturer)) => capturer.grab(),
                (None, None) => Err(CaptureError::Api("no capture".into())),
            }
        }

        /// A frame newer than `seq` within `timeout`, from the same source as `grab`.
        pub fn grab_after(&mut self, seq: u64, timeout: Duration) -> Result<Frame, CaptureError> {
            match (self.scope.as_mut(), self.capturer.as_mut()) {
                (Some(scope), _) => scope.grab_after(seq, timeout),
                (None, Some(capturer)) => capturer.grab_after(seq, timeout),
                (None, None) => Err(CaptureError::Api("no capture".into())),
            }
        }

        /// The person's inputs counted so far (0 before a start): read it before reading what a
        /// look shows, so an act refuses any input made after that.
        pub fn inputs(&self) -> u64 {
            self.live.as_ref().map_or(0, |l| l.hooks.inputs())
        }

        /// Keeps a frameless look of `display` with `front` in front, and returns its `obs`.
        /// `inputs` is [`Session::inputs`] read before the scene was. It never authorizes a
        /// pointer or key step (`facts_only`).
        pub fn keep_facts_look(&mut self, display: Display, front: Front, inputs: u64) -> String {
            let map = display.frame_map();
            let look = Look {
                display,
                map,
                table: None,
                front,
                inputs,
                created: Instant::now(),
                displays: self.shared.hub.displays.load(Ordering::SeqCst),
                facts_only: true,
            };
            self.looks.add(look, true)
        }

        /// The posting gate and the guard every SendInput batch of the running request reads,
        /// or `None` when a cancel or the stop came after this request. An approved act's guard
        /// forgives the person's trip to the panel and back, never a key, click or scroll since
        /// the approval and never the takeover (`input::person_quiet`).
        pub fn posting(&self) -> Option<Posting<'_>> {
            self.posting_with(self.approved.as_ref().map(|a| a.presses))
        }

        /// As [`Session::posting`]; `approved` is the presses counted at the person's approval
        /// of this act on the confirmation panel, or `None` for an act nobody approved.
        pub fn posting_with(&self, approved: Option<u64>) -> Option<Posting<'_>> {
            let gate = lock(&self.shared.hub.gate);
            (!self.cancelled()).then_some(Posting {
                _gate: gate,
                guard: input::Guard {
                    epoch: self.epoch,
                    line: Some((&self.shared.hub.cancelled_before, self.request)),
                    approved,
                },
            })
        }

        /// The person's approval the running act holds: the step they approved on the panel,
        /// bound to no key, click or scroll since `presses`.
        pub fn approval(&self) -> Option<&Approval> {
            self.approved.as_ref()
        }

        /// Whether the person acted since a look that counted `look_inputs`, so its step must
        /// not post: any input since the look, or for an approved act a key, click or scroll
        /// since the approval (the pointer went to the panel and back, as on the Mac).
        pub fn person_since(&self, look_inputs: u64) -> bool {
            let Some(live) = self.live.as_deref() else {
                return true;
            };
            match &self.approved {
                Some(a) => live.hooks.presses() != a.presses,
                None => live.hooks.inputs() != look_inputs,
            }
        }

        /// 1.5 s without the person's input, or for an approved act no press since the approval
        /// (stricter, as on the Mac). Never while paused.
        pub fn person_quiet(&self) -> bool {
            let Some(live) = self.live.as_deref() else {
                return false;
            };
            match &self.approved {
                Some(a) => !live.hooks.paused() && live.hooks.presses() == a.presses,
                None => live.hooks.quiet(),
            }
        }

        /// Takes the approval for the running act, as the Mac's act does: only for a step that
        /// may post (not a dry run, not Guide mode) on a current look of a frame, so a `wait`,
        /// a dry run or an act refused for its look leaves it. `Err` answers the act: a press
        /// since the approval (`person_input`), another step, look or a late one
        /// (`not_approved`), or another app in front now (`stale_target` `front_changed`).
        /// `Ok(true)` when it binds the act ([`Session::approval`]).
        fn take_approval(
            &mut self,
            id: i64,
            obs: &str,
            command: &Value,
            simulate: bool,
        ) -> Result<bool, Value> {
            self.approved = None;
            if simulate || self.mode == "guide" {
                return Ok(false);
            }
            let (look_inputs, look_pid) = match self.look(id, "act", obs) {
                Ok(l) if !l.facts_only => (l.inputs, l.front.pid),
                _ => return Ok(false),
            };
            let Some(live) = self.live.clone() else {
                return Ok(false);
            };
            let Some(held) = lock(&self.shared.hub.approval).take() else {
                return Ok(false);
            };
            let t = helper_time;
            if let Some(reason) = admit_person(
                Some(&held),
                obs,
                command,
                Instant::now(),
                (live.hooks.inputs(), look_inputs),
                live.hooks.presses(),
            ) {
                return Err(act_reply(id, "refused", Some(reason), t()));
            }
            // After an approval the step goes only to the app it was approved in.
            if front_now().ok().map(|f| f.pid) != Some(look_pid) {
                return Err(act_reply(id, "stale_target", Some("front_changed"), t()));
            }
            self.approved = Some(held);
            Ok(true)
        }

        /// Whether a cancel or the stop came after the running request: it must not post, and
        /// unless it is an act, the cancel already answered it.
        pub fn cancelled(&self) -> bool {
            self.shared.hub.cancelled_before.load(Ordering::SeqCst) > self.request
        }

        /// The focused element's `IsPassword` now, or `None` when UI Automation cannot read the
        /// focus (a hung or unreachable provider, or no client): [`secure_focus`] fails closed.
        pub fn focus_is_password(&self) -> Option<bool> {
            self.focused().map(|f| f.is_secure)
        }

        /// The focus as a reply carries it: `null` when unread, and in a one-app share unless
        /// UI Automation says the shared app draws it.
        fn focused_json(&self, focused: Option<&Focused>) -> Value {
            let Some(f) = focused else {
                return Value::Null;
            };
            if let Some(scope) = &self.scope
                && !f.pid.is_some_and(|pid| scope.admits(pid))
            {
                return Value::Null;
            }
            f.json()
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
            let focused = self.focused();
            self.scene_with(focused.as_ref())
        }

        /// The focused element now, or `None` when UI Automation cannot read it.
        pub fn focused(&self) -> Option<Focused> {
            self.uia.as_ref().and_then(Uia::focused)
        }

        /// As [`Session::scene`], judged on a focus already read, so a reply can serialize the
        /// very element the secure input check passed.
        pub fn scene_with(&self, focused: Option<&Focused>) -> (Scene, Option<Front>) {
            let default_desktop = session::on_default_desktop();
            let read = front_now();
            let unreadable = read.is_err();
            let front = read.ok();
            let own = integrity::own_level();
            // No window in front, or one whose process cannot be read, counts as elevated.
            let front_elevated = unreadable
                || front
                    .as_ref()
                    .is_some_and(|f| integrity::blocks(own, integrity::process_level(f.pid)));
            let secure_input =
                default_desktop && !front_elevated && secure_focus(focused.map(|f| f.is_secure));
            let (persi_front, denied_front, terminal_front) = match &front {
                Some(f) => {
                    let persi = self.is_persi(f.pid, &f.app);
                    (
                        persi,
                        !persi && protocol::is_denied_windows_app(&f.app),
                        protocol::is_windows_terminal_app(&f.app)
                            || terminal_window(HWND(f.hwnd as *mut _)),
                    )
                }
                None => (false, false, false),
            };
            let away = self.scope.as_ref().and_then(|s| s.away(front.as_ref()));
            let scene = Scene {
                capture: self.capture_ok,
                default_desktop,
                front_elevated,
                secure_input,
                persi_front,
                denied_front,
                terminal_front,
                shared_away: away == Some(Away::Gone),
                other_app: away == Some(Away::OtherApp),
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
                // No window there: never the shared app of a one-app share.
                return Target {
                    other_app: self.scope.is_some(),
                    ..Target::default()
                };
            }
            // SAFETY: as above.
            let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
            let root = if root.is_invalid() { hwnd } else { root };
            // By the app it shows (a Store app's, not its frame host's); unreadable counts as
            // elevated.
            let Some((pid, app)) = mask::window_app(root) else {
                return Target {
                    elevated: true,
                    other_app: self.scope.is_some(),
                    ..Target::default()
                };
            };
            let persi = self.is_persi(pid, &app);
            Target {
                elevated: integrity::blocks(integrity::own_level(), integrity::process_level(pid)),
                persi,
                denied: !persi && protocol::is_denied_windows_app(&app),
                terminal: protocol::is_windows_terminal_app(&app) || terminal_window(root),
                other_app: self.scope.as_ref().is_some_and(|s| !s.admits(pid)),
            }
        }

        // --- Capture --------------------------------------------------------------------

        /// What frames mask: this helper's and Persi's windows and every protected app.
        pub fn policy(&self) -> Policy {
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

        /// The newest masked frame of `display`, starting its capture when needed; in a one-app
        /// share the scope's frame of its own display.
        fn frame(&mut self, display: &Display) -> Result<Frame, &'static str> {
            if let Some(scope) = self.scope.as_mut() {
                return scope.grab().map_err(|e| match e {
                    CaptureError::Unsupported => "no_permission",
                    _ => "no_frame",
                });
            }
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
            if let Ok(frame) = self.grab() {
                self.remember(&frame);
            }
        }

        // --- Handlers -------------------------------------------------------------------

        fn start(&mut self, request: &Request) -> Reply {
            let reply = self.open(request);
            if self.live.is_none() {
                // A start that did not open the session keeps no share and no window capture.
                self.scope = None;
            }
            reply
        }

        fn open(&mut self, request: &Request) -> Reply {
            let id = request.id;
            let mode = request
                .get("mode")
                .and_then(Value::as_str)
                .unwrap_or("guide")
                .to_string();
            let speak = request.get("speak") == Some(&Value::Bool(true));
            let report = access::report();
            if self.live.is_some() {
                // A new grant while running: the same share, a mode the permissions allow.
                if request.get("share") != self.share.as_ref() {
                    return Some(error(id, "start", "bad_request"));
                }
                if !ready(&mode, &report) {
                    return Some(error(id, "start", "no_permission"));
                }
                self.set_mode(&mode, speak);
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
            self.scope = None;
            let app = request
                .get("share")
                .and_then(|s| s.get("kind"))
                .and_then(Value::as_str)
                == Some("app");
            if app {
                // share.rs checks the shared app and installs its scope before anything starts.
                if let Some(refusal) = crate::share::handle(self, request) {
                    shared.abandon_start(id);
                    return Some(refusal);
                }
                if self.scope.is_none() {
                    return fail("internal");
                }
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
            // The first frame, masked: capture and the exclusion mask work. A one-app share
            // makes no display capture: the scope's own first frame proves it.
            let first = if let Some(scope) = self.scope.as_mut() {
                scope.grab()
            } else {
                let capturer = match Capturer::new(display, self.policy()) {
                    Ok(c) => c,
                    Err(CaptureError::Unsupported) => return fail("no_permission"),
                    Err(_) => return fail("internal"),
                };
                self.capturer.insert(capturer).grab()
            };
            match first {
                Ok(frame) => self.remember(&frame),
                Err(_) => {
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
            let Some(clicks) = overlay.take_events() else {
                return fail("internal");
            };
            let live = Arc::new(Live {
                hooks,
                input,
                overlay,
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
            *lock(&self.shared.hub.mode) = mode.clone();
            self.shared.hub.speak.store(speak, Ordering::SeqCst);
            self.mode = mode;
            self.share = request.get("share").cloned();
            self.shared.set_phase(Phase::Started);
            if self.scope.is_none() {
                // A screen share builds the app index now, as the Mac does, so the first `open`
                // finds installed apps (a one-app share never opens another app).
                crate::apps::warm();
            }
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
            // The pill's clicks reach the events thread on a thread of their own, so a Stop
            // click is read within 100 ms whatever the overlays are doing.
            let (shared, overlay_signals) =
                (self.shared.clone(), lock(&self.shared.hub.signals).clone());
            let thread = overlay_signals.and_then(|signals| {
                named("persi-session-overlay", move || {
                    loop {
                        match clicks.recv_timeout(Duration::from_millis(100)) {
                            Ok(event) => {
                                if signals.send(Signal::Overlay(event)).is_err() {
                                    break;
                                }
                            }
                            Err(RecvTimeoutError::Timeout) if !shared.latch.tripped() => {}
                            Err(_) => break,
                        }
                    }
                })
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
            // A new look ends an approval: it was for the step on the frame it was shown on.
            forget_approval(&self.shared);
            let (scene, _) = self.scene();
            if let Some(reason) = withheld(&scene) {
                return withheld_reply(reason);
            }
            let Some(display) = self.display() else {
                return withheld_reply("no_display");
            };
            // Before the pixels, as on the Mac: an act planned on this frame refuses any input
            // the person made while it was taken and read.
            let inputs = self.inputs();
            let frame = match self.frame(&display) {
                Ok(f) => f,
                Err(reason) => return withheld_reply(reason),
            };
            // Everything is read again once the frame is taken: the desktop, the window in
            // front, the shared app and the focus may have changed meanwhile. The focus is read
            // once, so the reply carries the very element the secure input check passed (a
            // focus that cannot be read counts as a password field).
            let focused = self.focused();
            let (scene, front) = self.scene_with(focused.as_ref());
            if let Some(reason) = withheld(&scene) {
                return withheld_reply(reason);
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
            let focused = self.focused_json(focused.as_ref());
            let reply_front = front.clone();
            let look = Look {
                display,
                map,
                table,
                front: front.unwrap_or_default(),
                inputs,
                created: Instant::now(),
                displays: self.shared.hub.displays.load(Ordering::SeqCst),
                facts_only: false,
            };
            let short = request.get("elements") == Some(&Value::Bool(false));
            let obs = self.looks.add(look, short);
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
            let front_only = request.get("frontOnly").and_then(Value::as_bool) == Some(true);
            // Before anything is read: input made meanwhile counts against the look.
            let inputs = self.inputs();
            // One focus read: the secure input check and the reply see the same element.
            let focused = self.focused();
            let (scene, front) = self.scene_with(focused.as_ref());
            if let Some(reason) = withheld(&scene) {
                return Some(json!({"id": id, "op": "facts", "withheld": reason}));
            }
            let Some(display) = self.display() else {
                return Some(json!({"id": id, "op": "facts", "withheld": "no_display"}));
            };
            let map = display.frame_map();
            let reply_front = front.clone();
            let obs = self.keep_facts_look(display, front.unwrap_or_default(), inputs);
            if front_only {
                // `openContext`: only the identity of the app in front, as the Mac's
                // `appIdentity` gives it; no pointer, window or focus.
                let app = match reply_front.as_ref() {
                    Some(f) => json!({"name": "", "bundleId": f.app, "pid": f.pid}),
                    None => json!({"name": "", "bundleId": "", "pid": 0}),
                };
                return Some(json!({
                    "id": id,
                    "op": "facts",
                    "obs": obs,
                    "t": helper_time(),
                    "app": app,
                    "cursor": Value::Null,
                    "window": Value::Null,
                    "focused": Value::Null,
                }));
            }
            Some(json!({
                "id": id,
                "op": "facts",
                "obs": obs,
                "t": helper_time(),
                "cursor": cursor_json(&map),
                "app": app_json(reply_front.as_ref()),
                "window": reply_front.as_ref().map_or(Value::Null, |f| window_json(f.hwnd)),
                "focused": self.focused_json(focused.as_ref()),
            }))
        }

        fn act(&mut self, request: &Request) -> Reply {
            let reply = self.act_step(request);
            // An approval binds this one act.
            self.approved = None;
            reply
        }

        fn act_step(&mut self, request: &Request) -> Reply {
            let id = request.id;
            let null = Value::Null;
            let command = request.get("command").unwrap_or(&null);
            let verb = command.get("verb").and_then(Value::as_str).unwrap_or("");
            let obs = request.get("obs").and_then(Value::as_str).unwrap_or("");
            let simulate = request.get("dryRun").and_then(Value::as_bool) == Some(true)
                || self.mode == "dry-run";
            if let Some(handle) = act_handler(verb) {
                // A module's verb: its handler owns every check, `guide_mode` first. The
                // person's approval binds it as it binds an inline step: taken here once its
                // look is a current frame's, then read through `person_since`, `person_quiet`
                // and `posting`.
                if let Err(reply) = self.take_approval(id, obs, command, simulate) {
                    return Some(reply);
                }
                return handle(self, request);
            }
            if self.mode == "guide" {
                return Some(error(id, "act", "guide_mode"));
            }
            let Some(step) = step_of(verb) else {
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
            // The approval, taken only now that the step is known to be one that may post on a
            // current look: it binds the step to no press since the approval.
            if let Err(reply) = self.take_approval(id, obs, command, simulate) {
                return Some(reply);
            }
            if !simulate && self.person_since(inputs) {
                // The person moved, typed or clicked since the frame (or, after an approval,
                // pressed anything since it): the screen may differ.
                return Some(act_reply(id, "refused", Some("person_input"), t()));
            }
            // The person is in control: every verb, the element verbs included, waits for the
            // takeover to end and for 1.5 s of quiet. An approved step was answered on the panel
            // and is bound to no press since, which is stricter than the quiet.
            if let Some(reason) = person_refusal(live.hooks.paused(), self.person_quiet(), simulate)
            {
                return Some(act_reply(id, "refused", Some(reason), t()));
            }
            // One focus read: the secure input check and a typed text's later lines compare it.
            let focused = self.focused();
            let (scene, front) = self.scene_with(focused.as_ref());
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
            if verb == "type" {
                let text = command.get("text").and_then(Value::as_str).unwrap_or("");
                let lines = keys::lines(text);
                if lines.len() > 1 {
                    let reply = self.type_lines(text, &lines, focused.as_ref(), front_pid, &live);
                    return Some(reply.json(id));
                }
            }
            let Some(posting) = self.posting() else {
                return Some(act_reply(id, "stopped", None, t()));
            };
            Some(
                live.input
                    .act_guarded(command, &to_physical, &posting.guard)
                    .json(id),
            )
        }

        /// A `type` whose text goes on after a line break, a line at a time. A line break can
        /// move the focus (a login form submits the user name and focuses the password field),
        /// so before each later line, outside the posting gate, the focus must still be the one
        /// the act was checked on (readable, no password field, the same app, role and name)
        /// and the scene must still let keys in, as the Mac's `stillFocused` reads it before
        /// every segment. Otherwise the act ends `unknown_effect` (`focus_changed`, or the
        /// scene's reason); every line still goes through the posting gate and its guard.
        fn type_lines(
            &self,
            text: &str,
            lines: &[&str],
            before: Option<&Focused>,
            front_pid: u32,
            live: &Live,
        ) -> ActReply {
            // The whole text is judged before any of it posts, as a single `type` is.
            let plan = keys::plan(text);
            if plan.iter().any(|s| matches!(s, keys::Segment::Tab)) {
                return ActReply::new("refused", Some("focus_key_in_text"), helper_time());
            }
            if keys::typing_budget_ms(&plan) > keys::MAX_TYPING_MS {
                return ActReply::new("refused", Some("text_too_long"), helper_time());
            }
            // Typed text has no point to map.
            let no_point = |_: f64, _: f64| -> Option<(i32, i32)> { None };
            let halted = || {
                if self.shared.latch.tripped() {
                    "stopped"
                } else {
                    "cancelled"
                }
            };
            let mut typed: Option<ActReply> = None;
            for line in lines {
                if let Some(first) = &typed {
                    std::thread::sleep(Duration::from_millis(input::SETTLE_MS));
                    if self.cancelled() {
                        let next = ActReply::new("stopped", None, helper_time());
                        return input::after_posted(first, next, halted());
                    }
                    if let Some(reason) = self.line_refusal(before, front_pid) {
                        let next = ActReply::new("refused", Some(reason), helper_time());
                        return input::after_posted(first, next, halted());
                    }
                }
                let piece = json!({"verb": "type", "text": line});
                let reply = match self.posting() {
                    Some(posting) => live.input.act_guarded(&piece, &no_point, &posting.guard),
                    None => ActReply::new("stopped", None, helper_time()),
                };
                let reply = match &typed {
                    None => reply,
                    Some(first) => input::after_posted(first, reply, halted()),
                };
                if reply.outcome != "done" {
                    return reply;
                }
                typed = Some(reply);
            }
            typed.unwrap_or_else(|| ActReply::new("done", None, helper_time()))
        }

        /// Why typing must not go on after a line break, or `None` ([`Session::type_lines`]).
        fn line_refusal(&self, before: Option<&Focused>, front_pid: u32) -> Option<&'static str> {
            let now = self.focused();
            let (scene, front) = self.scene_with(now.as_ref());
            let front_changed = front.as_ref().map(|f| f.pid) != Some(front_pid);
            if let Some(Refusal::Refused(reason) | Refusal::Stale(reason)) =
                act_refusal(&scene, Step::Keys, None, front_changed)
            {
                return Some(reason);
            }
            (!crate::uia::same_focus(before, now.as_ref())).then_some("focus_changed")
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
                if self.scope.is_none() && self.capturer.is_none() {
                    return lost();
                }
                let left = deadline.saturating_duration_since(Instant::now());
                // The share's frames in a one-app share, else the display capturer's.
                let got = match seq {
                    None => self.grab(),
                    Some(s) => self.grab_after(s, left.min(Duration::from_millis(100))),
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
                // A `facts` look has no frame to point into.
                Ok(l) if l.facts_only => return Some(error(id, "fly", "unknown_observation")),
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
            if self.cancelled() {
                return Some(json!({"id": id, "op": "fly", "landed": false}));
            }
            // A cancel aborts the flight (`landed: false`) without waiting for this call.
            let landed = live
                .overlay
                .fly(&display, map.to_physical(x, y), true)
                .map(|f| f.landed)
                .unwrap_or(false);
            Some(json!({"id": id, "op": "fly", "landed": landed}))
        }

        fn ink(&mut self, request: &Request) -> Reply {
            let id = request.id;
            let obs = request.get("obs").and_then(Value::as_str).unwrap_or("");
            let (display, map) = match self.look(id, "ink", obs) {
                // A `facts` look has no frame to draw on.
                Ok(l) if l.facts_only => return Some(error(id, "ink", "unknown_observation")),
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
            let overlay = &live.overlay;
            let drawn = if ink.shape == Shape::Clear {
                overlay.clear_ink();
                true
            } else if self.cancelled() {
                false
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
                .map(|l| l.overlay.windows())
                .unwrap_or_default()
        }

        /// Test only: whether a started session's hooks, input and overlays are up. False once
        /// the stop's teardown dropped them.
        pub fn running(&self) -> bool {
            self.shared.hub.live().is_some()
        }

        /// Test only: what the stop's teardown waits for now, `None` before it or once done.
        pub fn tearing_down(&self) -> Option<String> {
            lock(&self.shared.hub.tearing).clone()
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
    fn an_approval_binds_one_step_to_no_press_since() {
        let now = Instant::now();
        let click = json!({"verb": "click", "x": 10, "y": 20, "button": "left", "count": 1});
        let a = Approval {
            obs: "o3".into(),
            command: click.clone(),
            until: now + APPROVAL_FOR,
            presses: 7,
        };
        // Without one, any input since the look refuses.
        assert_eq!(admit_person(None, "o3", &click, now, (5, 5), 9), None);
        assert_eq!(
            admit_person(None, "o3", &click, now, (6, 5), 9),
            Some("person_input")
        );
        // With one, moves since the look are fine; a press since the approval is not.
        assert_eq!(admit_person(Some(&a), "o3", &click, now, (9, 5), 7), None);
        assert_eq!(
            admit_person(Some(&a), "o3", &click, now, (9, 5), 8),
            Some("person_input")
        );
        // Only that step, on that look, in time.
        let other = json!({"verb": "click", "x": 11, "y": 20, "button": "left", "count": 1});
        assert_eq!(
            admit_person(Some(&a), "o3", &other, now, (5, 5), 7),
            Some("not_approved")
        );
        assert_eq!(
            admit_person(Some(&a), "o4", &click, now, (5, 5), 7),
            Some("not_approved")
        );
        let late = now + APPROVAL_FOR + Duration::from_millis(1);
        assert_eq!(
            admit_person(Some(&a), "o3", &click, late, (5, 5), 7),
            Some("not_approved")
        );
        assert!(
            crate::protocol::encode(
                &json!({"id": 1, "op": "act", "outcome": "refused", "reason": "not_approved", "t": 1.0}),
                crate::protocol::Platform::Windows
            )
            .is_some()
        );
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
        assert!(
            !ready("guide", &no_hooks),
            "Guide still needs the hooks for the takeover and the Escape stop"
        );
    }

    #[test]
    fn keeps_eight_looks_and_ages_them() {
        let mut looks = Looks::default();
        let ids: Vec<String> = (0..10).map(|n| looks.add(n, false)).collect();
        assert_eq!(ids[0], "o1");
        assert_eq!(looks.get("o1"), None);
        assert_eq!(looks.get("o2"), None);
        assert_eq!(looks.get("o3"), Some(&2));
        assert_eq!(looks.get("o10"), Some(&9));
        // A long answer's short looks never push its picture out, and are forgotten themselves.
        let short: Vec<String> = (10..20).map(|n| looks.add(n, true)).collect();
        assert_eq!(looks.get("o10"), Some(&9));
        assert_eq!(looks.get(&short[1]), None);
        assert_eq!(looks.get(&short[2]), Some(&12));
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
        // On Windows speech may greet between the hello and the stop (`speechFallback`).
        assert_eq!(records[0]["op"], "hello");
        let stop = records
            .iter()
            .position(|r| r["event"] == "stop")
            .expect("a stop event");
        assert_eq!(records[stop + 1..], [error(2, "observe", "stopped")]);
    }

    /// A request whose handler returned and left its module to answer it.
    fn deferred(shared: &Arc<Shared>, id: i64, op: &str, exclusive: bool) -> Later {
        assert!(shared.admit(id, op).is_ok());
        assert!(shared.begin(id, op));
        let later = shared.defer(id, op, exclusive).expect("deferred");
        lock(&shared.pending).done(id);
        later
    }

    #[test]
    fn a_module_answers_later_from_its_own_thread() {
        let (runtime, rx) = host_runtime();
        let shared = runtime.shared.clone();
        let later = deferred(&shared, 2, "listen", false);
        assert!(later.owed(), "still owed after its handler returned");
        assert!(shared.defer(2, "listen", false).is_none(), "once");
        let listening = json!({"id": 2, "op": "listen", "listening": true});
        let reply = listening.clone();
        std::thread::spawn(move || later.answer(reply))
            .join()
            .unwrap();
        assert_eq!(records(&rx), [listening]);
        // Dropped unanswered: `internal`, so the desktop never waits forever.
        drop(deferred(&shared, 3, "textWindow", false));
        assert_eq!(records(&rx), [error(3, "textWindow", "internal")]);
        // An act and a start answer on the worker.
        assert!(shared.admit(4, "act").is_ok());
        assert!(shared.defer(4, "act", false).is_none());
        // A handler that returned nothing and deferred nothing owes nothing more.
        assert!(shared.admit(5, "hitTest").is_ok());
        lock(&shared.pending).done(5);
        assert!(!lock(&shared.pending).contains(5));
    }

    #[test]
    fn a_cancel_tells_the_modules_then_answers_what_they_left_stopped() {
        let (runtime, rx) = host_runtime();
        let shared = runtime.shared.clone();
        let panel = Arc::new(Mutex::new(Some(deferred(&shared, 3, "confirm", false))));
        let listen = deferred(&shared, 4, "listen", false);
        let held = panel.clone();
        runtime.events().on("panels", move |notice| {
            if *notice == Notice::Cancel
                && let Some(later) = lock(&held).take()
            {
                later.answer(json!({"id": 3, "op": "confirm", "answer": "cancel"}));
            }
        });
        shared.cancel_modules(6, Instant::now() + Duration::from_secs(1));
        assert_eq!(
            records(&rx),
            [
                json!({"id": 3, "op": "confirm", "answer": "cancel"}),
                error(4, "listen", "stopped")
            ],
            "the module's own answer first, as the Mac's dismissConfirm"
        );
        assert!(!listen.owed());
        listen.answer(json!({"id": 4, "op": "listen", "listening": false}));
        assert!(
            records(&rx).is_empty(),
            "a reply after the cancel is dropped"
        );
        // A voice check runs alone until it ends, and a cancel ends it.
        let check = deferred(&shared, 10, "permissions", true);
        assert_eq!(shared.admit(11, "listen"), Err(error(11, "listen", "busy")));
        assert_eq!(
            shared.admit(12, "observe"),
            Err(error(12, "observe", "busy"))
        );
        shared.cancel_modules(13, Instant::now() + Duration::from_secs(1));
        assert_eq!(records(&rx), [error(10, "permissions", "stopped")]);
        assert!(shared.admit(14, "listen").is_ok());
        drop(check);
        assert!(records(&rx).is_empty(), "answered once");
    }

    #[test]
    fn hooks_hear_notices_in_order_and_the_stop_before_its_event() {
        let (runtime, rx) = host_runtime();
        let shared = runtime.shared.clone();
        let events = runtime.events();
        let log = Arc::new(Mutex::new(Vec::new()));
        for (name, tag) in [("speech", "old"), ("panels", "panels"), ("speech", "new")] {
            let log = log.clone();
            events.on(name, move |notice| {
                lock(&log).push(format!("{tag} {notice:?}"))
            });
        }
        let state = Notice::State(json!({"state": "listening"}));
        let soon = || Instant::now() + Duration::from_secs(1);
        assert!(heard(shared.notices.send(state.clone()), soon()));
        assert_eq!(
            *lock(&log),
            [format!("new {state:?}"), format!("panels {state:?}")],
            "a name replaces its hook in place"
        );
        events.off("panels");
        events.off("speech");
        assert!(shared.notices.send(Notice::Microphone).is_none());
        // The stop: the hooks hear it while it runs, before the owed requests and the event.
        let emitter = events.clone();
        events.on("speech", move |notice| {
            if *notice == Notice::Stop && emitter.stopping() {
                emitter.emit(json!({"event": "takeover"}));
            }
        });
        let later = deferred(&shared, 2, "listen", false);
        runtime.stopper().stop("escape");
        let all = records(&rx);
        assert_eq!(all.len(), 3, "{all:?}");
        assert_eq!(all[0], json!({"event": "takeover"}));
        assert_eq!(all[1], error(2, "listen", "stopped"));
        assert_eq!(all[2]["event"], "stop");
        drop(later);
        assert!(records(&rx).is_empty());
        assert!(
            shared.notices.send(Notice::Stop).is_none(),
            "the stop let go of the hooks"
        );
    }

    #[test]
    fn a_stuck_module_cannot_hold_the_stop_past_two_seconds() {
        // Waits out the release bound (1.5 s) on purpose: that bound is what this proves.
        let (runtime, rx) = host_runtime();
        let shared = runtime.shared.clone();
        let (unstick, stuck) = mpsc::channel::<()>();
        let stuck = Mutex::new(stuck);
        runtime.events().on("speech", move |notice| {
            if *notice == Notice::Stop {
                let _ = lock(&stuck).recv();
            }
        });
        let later = deferred(&shared, 2, "listen", false);
        let begun = Instant::now();
        runtime.stopper().stop("escape");
        assert!(begun.elapsed() < Duration::from_secs(2));
        let all = records(&rx);
        assert_eq!(all.len(), 2, "{all:?}");
        assert_eq!(all[0], error(2, "listen", "stopped"));
        assert_eq!(all[1]["event"], "stop");
        later.answer(json!({"id": 2, "op": "listen", "listening": false}));
        assert!(records(&rx).is_empty());
        drop(unstick);
    }

    #[test]
    fn a_one_app_share_withholds_and_refuses_in_the_mac_order() {
        let all = Scene {
            capture: true,
            default_desktop: true,
            ..Scene::default()
        };
        let away = Scene {
            shared_away: true,
            persi_front: true,
            other_app: true,
            denied_front: true,
            ..all.clone()
        };
        assert_eq!(withheld(&away), Some("shared_app_away"));
        let typing = Scene {
            secure_input: true,
            ..away.clone()
        };
        assert_eq!(withheld(&typing), Some("secure_input"));
        let other = Scene {
            shared_away: false,
            ..away.clone()
        };
        assert_eq!(withheld(&other), Some("persi_front"));
        let protected = Scene {
            persi_front: false,
            ..other.clone()
        };
        assert_eq!(
            withheld(&protected),
            Some("other_app"),
            "a protected app too"
        );
        // Acts: after an administrator window, before Persi and the protected apps.
        let refused = |s: &Scene, t: Option<&Target>| act_refusal(s, Step::Pointer, t, false);
        assert_eq!(refused(&away, None), Some(Refusal::Refused("other_app")));
        let admin = Scene {
            front_elevated: true,
            ..away.clone()
        };
        assert_eq!(
            refused(&admin, None),
            Some(Refusal::Refused("elevated_target"))
        );
        let elsewhere = Target {
            other_app: true,
            persi: true,
            denied: true,
            ..Target::default()
        };
        assert_eq!(
            refused(&all, Some(&elsewhere)),
            Some(Refusal::Refused("other_app"))
        );
        assert_eq!(act_refusal(&away, Step::Wait, None, false), None);
        for v in [
            json!({"id": 1, "op": "observe", "withheld": "shared_app_away"}),
            json!({"id": 2, "op": "observe", "withheld": "other_app"}),
            act_reply(3, "refused", Some("other_app"), 1.0),
        ] {
            assert!(encodes(&v), "{v}");
        }
    }

    #[test]
    fn speech_and_the_input_panel_run_beside_the_worker() {
        for op in [
            "listen",
            "speechKey",
            "say",
            "textWindow",
            "showInput",
            "permissions",
        ] {
            assert_eq!(lane_of(op), Lane::Companion, "{op}");
        }
        // A share refuses these, and only the worker's session knows the share.
        for op in [
            "start",
            "observe",
            "act",
            "waitChange",
            "confirm",
            "handoff",
            "apps",
            "hitTest",
        ] {
            assert_eq!(lane_of(op), Lane::Worker, "{op}");
        }
        let request = |line: &str| {
            crate::protocol::parse_request(line, crate::protocol::Platform::Windows).unwrap()
        };
        let check =
            request(r#"{"id":1,"op":"permissions","action":"voiceCheck","name":"microphone"}"#);
        let mic = request(r#"{"id":2,"op":"permissions","action":"request","name":"microphone"}"#);
        let screen = request(r#"{"id":3,"op":"permissions","action":"request","name":"screen"}"#);
        assert!(speech_permission(&check, true) && speech_permission(&mic, true));
        assert!(!speech_permission(&screen, true));
        assert!(
            speech_permission(&check, serves(crate::speech::CAPABILITIES)),
            "speech.rs serves the voice check and the microphone request"
        );
    }
}
