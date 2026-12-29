//! Pointer and keyboard input with SendInput: `act` move, click, scroll, type, press and wait,
//! `cancel`, and the ledger of every key and button this helper holds down.
//!
//! The rules follow the macOS helper (LiveInput.swift):
//!
//! - Every event carries this helper's tag (`hooks::tag`), so the hooks never count it as the
//!   person's input, and every step answers `done` only when the helper's own hooks saw all of
//!   its events within 400 ms (the low level hook, or Raw Input for keys; see hooks.rs).
//!   Otherwise the step is `unknown_effect` (`ack_timeout`),
//!   which the desktop never retries. Two missed acknowledgements in a row end the session
//!   (`tap_lost`).
//! - No act posts while the person is in control: `paused` after a takeover, `person_input`
//!   until 1.5 s of quiet. A [`Guard`] carries what one act must re-check: the stop, the cancel
//!   count read before the act began, the runtime's cancel line, the takeover and the person's
//!   input. It is read under the state lock when the act begins and again immediately before
//!   every SendInput batch (between a move and its click or scroll, and after each typed run's
//!   settle pause), so a cancel, a stop or a takeover that lands mid-act ends it at the next
//!   batch. Releases are never gated.
//! - Text goes as Unicode packets in runs of at most 16 UTF-16 units, costed first with the
//!   desktop's formula and refused when over budget.
//! - The ledger records each down as SendInput reports it inserted, and every exit path releases
//!   exactly those, newest first, never a key the person holds. A key or button that still reads
//!   down after its up went in stays in the ledger, so every later release (the stop's included)
//!   lets it go again and reports `released: false` until Windows reads it up. Posting and
//!   releasing share one lock, so after a stop no new down slips in behind the release.
//! - Buttons are logical in the protocol (`left` is the primary click) and physical in
//!   SendInput and GetAsyncKeyState. With the buttons swapped, `left` presses the physical right
//!   button; the ledger keeps the physical button each down pressed, and its up and its
//!   key-state read use that one.
//!
//! Coordinates arrive in frame pixels and the caller's map turns them into physical pixels of the
//! virtual screen (design section 4). The pointer is read back after every move.
//!
//! The pure parts build and test on every OS; posting is Windows only.

use serde_json::{Map, Value, json};

/// The hello capabilities this module serves on Windows: `act` move, click, scroll, type, press
/// and wait, and `cancel`, through runtime.rs. Not `chords`. dispatch.rs lists only what a
/// module names here.
pub const CAPABILITIES: &[&str] = &["input"];

/// How long a step waits for the hook to see its events.
pub const ACK_MS: u64 = 400;
/// The pause after each typed run, so the app in front takes it before the next one.
pub const SETTLE_MS: u64 = 60;
/// Pixels per wheel notch (`WHEEL_DELTA`, 120 units). Three lines of about 16 px each at 100
/// percent; T-05 on the `win` machine measures the real factor.
pub const PX_PER_NOTCH: f64 = 48.0;
const WHEEL_DELTA: f64 = 120.0;

/// One mouse button.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Button {
    Left,
    Right,
    Middle,
}

impl Button {
    pub fn parse(name: &str) -> Option<Button> {
        match name {
            "left" => Some(Button::Left),
            "right" => Some(Button::Right),
            "middle" => Some(Button::Middle),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Button::Left => "left",
            Button::Right => "right",
            Button::Middle => "middle",
        }
    }

    /// The physical button SendInput presses for this protocol button. The protocol's buttons
    /// are logical (`left` is the primary click, as on the Mac), and SendInput's are physical:
    /// Windows swaps injected buttons as it swaps the mouse's, so with the buttons swapped
    /// (`SM_SWAPBUTTON`) the primary click is the physical right button.
    pub fn physical(self, swapped: bool) -> Button {
        match (self, swapped) {
            (Button::Left, true) => Button::Right,
            (Button::Right, true) => Button::Left,
            (b, _) => b,
        }
    }

    /// The virtual key of this physical button (`VK_LBUTTON`, `VK_RBUTTON`, `VK_MBUTTON`).
    /// GetAsyncKeyState reads physical buttons, never swapped, so this is the key that reads
    /// down while SendInput holds this button.
    pub fn vk(self) -> u16 {
        match self {
            Button::Left => 0x01,
            Button::Right => 0x02,
            Button::Middle => 0x04,
        }
    }
}

/// Something this helper pressed and has not released.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Held {
    Key {
        vk: u16,
        extended: bool,
    },
    /// A Unicode packet down without its up.
    Unit(u16),
    /// A mouse button: `button` as the protocol names it, `physical` the one SendInput pressed
    /// ([`Button::physical`]). Its up and its key-state read use `physical`, so a swap of the
    /// buttons while it is held never lets go of, or reads, the other one.
    Button {
        button: Button,
        physical: Button,
    },
}

impl Held {
    /// The protocol button `button`, pressed with the buttons swapped or not.
    pub fn button(button: Button, swapped: bool) -> Held {
        Held::Button {
            button,
            physical: button.physical(swapped),
        }
    }

    /// The protocol form: `key:<code>` or `button:left|right|middle`.
    pub fn label(self) -> String {
        match self {
            Held::Key { vk, .. } => format!("key:{vk}"),
            Held::Unit(_) => "key:231".into(),
            Held::Button { button, .. } => format!("button:{}", button.name()),
        }
    }

    /// The virtual key Windows reads this by, or `None` for a Unicode packet, which has no key
    /// of its own (its up was inserted or it was not).
    pub fn vk(self) -> Option<u16> {
        match self {
            Held::Key { vk, .. } => Some(vk),
            Held::Unit(_) => None,
            Held::Button { physical, .. } => Some(physical.vk()),
        }
    }
}

/// What one event does to the ledger once SendInput reports it inserted.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Op {
    None,
    Down(Held),
    Up(Held),
}

/// Every key and button this helper holds, oldest first.
#[derive(Clone, Debug, Default)]
pub struct Ledger {
    held: Vec<Held>,
}

impl Ledger {
    pub fn apply(&mut self, op: Op) {
        match op {
            Op::None => {}
            Op::Down(h) => self.held.push(h),
            Op::Up(h) => {
                if let Some(i) = self.held.iter().rposition(|x| *x == h) {
                    self.held.remove(i);
                }
            }
        }
    }

    pub fn held(&self) -> &[Held] {
        &self.held
    }

    pub fn is_empty(&self) -> bool {
        self.held.is_empty()
    }

    /// After a release pass: every key or button whose up SendInput took (`released`, newest
    /// first) but that Windows still reads as down (`down`) goes back in, oldest first, so the
    /// next release sends its up again and reports it until it reads up. A release never proves
    /// more than Windows reads.
    pub fn keep_down(&mut self, released: &[Held], down: impl Fn(Held) -> bool) {
        let mut stuck: Vec<Held> = Vec::new();
        for &h in released.iter().rev() {
            if down(h) && !stuck.contains(&h) && !self.held.contains(&h) {
                stuck.push(h);
            }
        }
        stuck.append(&mut self.held);
        self.held = stuck;
    }

    /// At most 16 labels, newest first, as `cancel` and `stop` report them.
    pub fn labels(&self) -> Vec<String> {
        self.held.iter().rev().take(16).map(|h| h.label()).collect()
    }
}

/// The virtual screen in physical pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Screen {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

/// A physical pixel to SendInput's normalized absolute coordinate on the virtual desktop
/// (0 to 65535). Windows maps a normalized value back with `n * size / 65536`, so this picks the
/// smallest value that lands on the pixel itself.
pub fn normalized(p: i32, origin: i32, size: i32) -> i32 {
    let size = i64::from(size.max(1));
    let offset = i64::from(p - origin).clamp(0, size - 1);
    ((offset * 65536 + size - 1) / size).min(65535) as i32
}

/// A scroll in pixels (positive `dy` scrolls down, positive `dx` right, as on the Mac) to wheel
/// units: vertical is positive up on Windows, horizontal positive right.
pub fn wheel(dx: f64, dy: f64) -> (i32, i32) {
    let units = |px: f64| (px / PX_PER_NOTCH * WHEEL_DELTA).round() as i32;
    (units(dx), -units(dy))
}

/// One act's answer, before it gets its id.
#[derive(Clone, Debug, PartialEq)]
pub struct ActReply {
    pub outcome: &'static str,
    pub reason: Option<String>,
    pub t: f64,
    pub post_t: Option<f64>,
    pub ack_t: Option<f64>,
}

impl ActReply {
    pub fn new(outcome: &'static str, reason: Option<&str>, t: f64) -> Self {
        ActReply {
            outcome,
            reason: reason.map(str::to_string),
            t,
            post_t: None,
            ack_t: None,
        }
    }

    /// The wire reply, which `protocol::encode` reads like the desktop does.
    pub fn json(&self, id: i64) -> Value {
        let mut out = Map::new();
        out.insert("id".into(), id.into());
        out.insert("op".into(), "act".into());
        out.insert("outcome".into(), self.outcome.into());
        out.insert("t".into(), json!(self.t));
        if let Some(reason) = &self.reason {
            out.insert("reason".into(), reason.clone().into());
        }
        if let Some(post) = self.post_t {
            out.insert("postT".into(), json!(post));
        }
        if let Some(ack) = self.ack_t {
            out.insert("ackT".into(), json!(ack));
        }
        Value::Object(out)
    }
}

/// Why a [`Guard`] ends an act before its next batch, in this order, or `None` to post.
/// `cancelled` is true once the cancel count moved since the act began or the runtime's cancel
/// line passed its request; `quiet` is [`person_quiet`].
pub fn halt_reason(
    stopped: bool,
    cancelled: bool,
    paused: bool,
    quiet: bool,
) -> Option<&'static str> {
    if stopped {
        Some("stopped")
    } else if cancelled {
        Some("cancelled")
    } else if paused {
        Some("paused")
    } else if !quiet {
        Some("person_input")
    } else {
        None
    }
}

/// Whether the person is quiet enough for the next batch: 1.5 s without input (`quiet`), or for
/// an act the person approved on the confirmation panel no key, click or scroll since the
/// approval (`approved`, the presses counted then, against `presses` now). Their trip to the
/// panel and back moves the pointer, which an approved act forgives; a press it never does.
pub fn person_quiet(approved: Option<u64>, presses: u64, quiet: bool) -> bool {
    match approved {
        Some(then) => presses == then,
        None => quiet,
    }
}

/// The act's outcome and reason when a guard ended it: before anything went in, a stop or cancel
/// is `stopped` and the person's control a refusal; after, the effect is unknown.
pub fn halted_outcome(reason: &'static str, posted: bool) -> (&'static str, &'static str) {
    match (posted, reason) {
        (true, _) => ("unknown_effect", reason),
        (false, "stopped" | "cancelled") => ("stopped", ""),
        (false, _) => ("refused", reason),
    }
}

/// The answer of a `type` posted a line at a time (runtime.rs `type_lines`) once `next` followed
/// lines that went in (`first`, `done`): nothing typed is undone, so short of `done` it is
/// `unknown_effect` with `next`'s reason. `halted` names what ended `next` before any of it
/// posted (`stopped` or `cancelled`). `postT` stays the first line's.
pub fn after_posted(first: &ActReply, next: ActReply, halted: &str) -> ActReply {
    let post_t = first.post_t.or(next.post_t);
    match next.outcome {
        "done" => ActReply {
            post_t,
            ack_t: next.ack_t.or(first.ack_t),
            ..next
        },
        "unknown_effect" => ActReply { post_t, ..next },
        "stopped" => ActReply {
            outcome: "unknown_effect",
            reason: Some(halted.to_string()),
            post_t,
            ack_t: None,
            t: next.t,
        },
        _ => ActReply {
            outcome: "unknown_effect",
            reason: next.reason.or_else(|| Some("focus_changed".to_string())),
            post_t,
            ack_t: None,
            t: next.t,
        },
    }
}

/// `cancel`'s answer: whether input was in flight, and whether everything was let go.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Released {
    pub stopped: bool,
    pub released: bool,
    pub held: Vec<String>,
}

impl Released {
    pub fn json(&self, id: i64) -> Value {
        let mut out = Map::new();
        out.insert("id".into(), id.into());
        out.insert("op".into(), "cancel".into());
        out.insert("stopped".into(), self.stopped.into());
        out.insert("released".into(), self.released.into());
        if !self.released {
            out.insert("held".into(), json!(self.held));
        }
        Value::Object(out)
    }

    /// The `stop` event this release ends a session with.
    pub fn stop_event(&self, reason: &str) -> Value {
        let mut out = Map::new();
        out.insert("event".into(), "stop".into());
        out.insert("reason".into(), reason.into());
        out.insert("released".into(), self.released.into());
        if !self.released {
            out.insert("held".into(), json!(self.held));
        }
        Value::Object(out)
    }
}

#[cfg(windows)]
pub use windows_input::{Guard, Hold, Input, cursor, screen};

#[cfg(windows)]
mod windows_input {
    use super::*;
    use crate::hooks::{self, Event, Hooks, helper_time};
    use crate::keys::{self, Segment};
    use std::sync::Arc;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
    use std::time::Duration;
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBD_EVENT_FLAGS,
        KEYBDINPUT, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSE_EVENT_FLAGS,
        MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
        MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN,
        MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEINPUT, SendInput,
        VIRTUAL_KEY,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetCursorPos, GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_SWAPBUTTON,
        SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
    };

    /// Frame pixels to physical pixels, or `None` when the point is not on the observed display.
    pub type Map<'a> = &'a dyn Fn(f64, f64) -> Option<(i32, i32)>;

    struct State {
        ledger: Ledger,
        seq: u32,
        missed: u32,
    }

    struct Step {
        events: Vec<INPUT>,
        ops: Vec<Op>,
    }

    impl Step {
        fn new() -> Self {
            Step {
                events: Vec::new(),
                ops: Vec::new(),
            }
        }

        fn mouse(&mut self, flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32, data: i32, op: Op) {
            self.events.push(INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx,
                        dy,
                        mouseData: data as u32,
                        dwFlags: flags,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            });
            self.ops.push(op);
        }

        fn key(&mut self, vk: u16, scan: u16, flags: KEYBD_EVENT_FLAGS, op: Op) {
            self.events.push(INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(vk),
                        wScan: scan,
                        dwFlags: flags,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            });
            self.ops.push(op);
        }

        fn key_down(&mut self, key: keys::Key) {
            let held = Held::Key {
                vk: key.vk,
                extended: key.extended,
            };
            self.key(key.vk, 0, key_flags(key.extended), Op::Down(held));
        }

        fn key_up(&mut self, key: keys::Key) {
            let held = Held::Key {
                vk: key.vk,
                extended: key.extended,
            };
            self.key(
                key.vk,
                0,
                key_flags(key.extended) | KEYEVENTF_KEYUP,
                Op::Up(held),
            );
        }

        /// A press or let-go of `held` (a [`Held::Button`]): SendInput's flags name its physical
        /// button.
        fn button(&mut self, held: Held, down: bool) {
            let Held::Button { physical, .. } = held else {
                return;
            };
            let flags = match (physical, down) {
                (Button::Left, true) => MOUSEEVENTF_LEFTDOWN,
                (Button::Left, false) => MOUSEEVENTF_LEFTUP,
                (Button::Right, true) => MOUSEEVENTF_RIGHTDOWN,
                (Button::Right, false) => MOUSEEVENTF_RIGHTUP,
                (Button::Middle, true) => MOUSEEVENTF_MIDDLEDOWN,
                (Button::Middle, false) => MOUSEEVENTF_MIDDLEUP,
            };
            let op = if down { Op::Down(held) } else { Op::Up(held) };
            self.mouse(flags, 0, 0, 0, op);
        }

        fn release(&mut self, held: Held) {
            match held {
                Held::Key { vk, extended } => self.key_up(keys::Key { vk, extended }),
                Held::Unit(unit) => {
                    self.key(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, Op::Up(held))
                }
                Held::Button { .. } => self.button(held, false),
            }
        }
    }

    fn key_flags(extended: bool) -> KEYBD_EVENT_FLAGS {
        if extended {
            KEYEVENTF_EXTENDEDKEY
        } else {
            KEYBD_EVENT_FLAGS(0)
        }
    }

    /// The virtual screen now.
    pub fn screen() -> Screen {
        // SAFETY: plain metric reads.
        unsafe {
            Screen {
                left: GetSystemMetrics(SM_XVIRTUALSCREEN),
                top: GetSystemMetrics(SM_YVIRTUALSCREEN),
                width: GetSystemMetrics(SM_CXVIRTUALSCREEN),
                height: GetSystemMetrics(SM_CYVIRTUALSCREEN),
            }
        }
    }

    /// Where the pointer is, in physical pixels.
    pub fn cursor() -> Option<(i32, i32)> {
        let mut p = POINT::default();
        // SAFETY: writes one POINT.
        unsafe { GetCursorPos(&mut p) }.ok()?;
        Some((p.x, p.y))
    }

    /// Whether the person swapped the primary and secondary buttons now.
    fn swapped() -> bool {
        // SAFETY: a plain metric read.
        (unsafe { GetSystemMetrics(SM_SWAPBUTTON) }) != 0
    }

    /// The protocol button `button` as this helper presses it now ([`Button::physical`]).
    fn press_of(button: Button) -> Held {
        Held::button(button, swapped())
    }

    /// Whether Windows reports this held key or button as down now. A button reads by the
    /// physical button SendInput pressed: both SendInput and GetAsyncKeyState are physical.
    fn reads_down(held: Held) -> bool {
        let Some(vk) = held.vk() else {
            return false;
        };
        // SAFETY: plain state read.
        (unsafe { GetAsyncKeyState(i32::from(vk)) } as u16 & 0x8000) != 0
    }

    /// What one act re-checks under the state lock and before every SendInput batch.
    #[derive(Clone, Copy)]
    pub struct Guard<'a> {
        /// [`Input::epoch`] read before the act began: any later cancel or stop moves it.
        pub epoch: u64,
        /// The runtime's cancel line and this request's id: a cancel or the stop after the
        /// request moves the line past it.
        pub line: Option<(&'a AtomicI64, i64)>,
        /// An act the person approved on the confirmation panel: the presses counted at the
        /// approval. Its batches post despite the pointer's trip to the panel, never after a
        /// key, click or scroll since the approval, and never while paused ([`person_quiet`]).
        pub approved: Option<u64>,
    }

    /// One hold's result.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum Hold {
        /// It went in and the hook saw it.
        Done,
        /// It did not go in, or the hook did not see it: the ledger says which.
        Failed,
        /// The guard ended it before anything was posted, for this reason.
        Halted(&'static str),
    }

    /// Posting through SendInput, with the hooks as the proof of delivery.
    pub struct Input {
        hooks: Arc<Hooks>,
        state: Mutex<State>,
        cancels: AtomicU64,
        in_flight: AtomicBool,
        stopped: AtomicBool,
    }

    enum Posted {
        /// Every event went in and the hook saw them all, at this time.
        Acked(f64),
        /// None went in.
        Blocked,
        /// Some or all went in, but the hook did not see them all.
        Unconfirmed,
        /// The guard ended the act before this batch, for this reason: none of it went in.
        Halted(&'static str),
    }

    /// The outcome of a step that ended after `post_t` was or was not set.
    fn ended(reason: &'static str, post_t: &Option<f64>) -> (&'static str, &'static str) {
        super::halted_outcome(reason, post_t.is_some())
    }

    impl Input {
        pub fn new(hooks: Arc<Hooks>) -> Self {
            Input {
                hooks,
                state: Mutex::new(State {
                    ledger: Ledger::default(),
                    seq: 0,
                    missed: 0,
                }),
                cancels: AtomicU64::new(0),
                in_flight: AtomicBool::new(false),
                stopped: AtomicBool::new(false),
            }
        }

        pub fn hooks(&self) -> &Arc<Hooks> {
            &self.hooks
        }

        /// The cancel count now: a [`Guard`] reads it before its act begins.
        pub fn epoch(&self) -> u64 {
            self.cancels.load(Ordering::SeqCst)
        }

        /// A guard with no runtime line, from the cancel count now (direct callers and tests).
        pub fn guard(&self) -> Guard<'static> {
            Guard {
                epoch: self.epoch(),
                line: None,
                approved: None,
            }
        }

        /// Why `guard`'s act must not post its next batch, or `None`.
        fn halt(&self, guard: &Guard<'_>) -> Option<&'static str> {
            let line = guard
                .line
                .is_some_and(|(line, request)| line.load(Ordering::SeqCst) > request);
            super::halt_reason(
                self.stopped.load(Ordering::SeqCst),
                line || self.cancels.load(Ordering::SeqCst) != guard.epoch,
                self.hooks.paused(),
                super::person_quiet(guard.approved, self.hooks.presses(), self.hooks.quiet()),
            )
        }

        /// What this helper holds now, as `cancel` would report it.
        pub fn held(&self) -> Vec<String> {
            self.state
                .lock()
                .map(|s| s.ledger.labels())
                .unwrap_or_default()
        }

        /// Tags and sends one step without blocking on hook acknowledgement; updates the ledger
        /// for every event Windows accepted.
        fn send_tagged(state: &mut State, mut step: Step) -> (u32, usize) {
            state.seq = (state.seq + 1) % hooks::TAG_STEPS;
            let seq = state.seq;
            for event in &mut step.events {
                // Each INPUT was built with the union member its type names.
                if event.r#type == INPUT_MOUSE {
                    event.Anonymous.mi.dwExtraInfo = hooks::tag(seq);
                } else {
                    event.Anonymous.ki.dwExtraInfo = hooks::tag(seq);
                }
            }
            // SAFETY: the slice holds fully built INPUT records of the size given.
            let sent = unsafe { SendInput(&step.events, std::mem::size_of::<INPUT>() as i32) };
            let sent = (sent as usize).min(step.events.len());
            for op in &step.ops[..sent] {
                state.ledger.apply(*op);
            }
            (seq, sent)
        }

        /// Posts one step under the state lock and waits for its hook acknowledgement (AC-04).
        /// The guard is read immediately before the batch goes in.
        fn post(
            &self,
            state: &mut State,
            step: Step,
            guard: &Guard<'_>,
            post_t: &mut Option<f64>,
        ) -> Posted {
            if step.events.is_empty() {
                return Posted::Acked(helper_time());
            }
            if let Some(reason) = self.halt(guard) {
                return Posted::Halted(reason);
            }
            let total = step.events.len();
            let seq = (state.seq + 1) % hooks::TAG_STEPS;
            self.hooks.expect(seq);
            post_t.get_or_insert_with(helper_time);
            let (sent_seq, sent) = Self::send_tagged(state, step);
            debug_assert_eq!(seq, sent_seq);
            if sent == 0 {
                return Posted::Blocked;
            }
            let ack = self
                .hooks
                .wait_ack(seq, sent as u32, Duration::from_millis(super::ACK_MS));
            match ack {
                Some(at) if sent == total => {
                    state.missed = 0;
                    Posted::Acked(at)
                }
                Some(_) => Posted::Unconfirmed,
                None => {
                    state.missed += 1;
                    if state.missed >= 2 {
                        self.hooks.gap();
                        self.hooks.emit(Event::Stop("tap_lost"));
                    }
                    Posted::Unconfirmed
                }
            }
        }

        /// Moves the real pointer to a physical pixel and reads it back. One corrective move
        /// when it landed more than 1 px away.
        fn move_to(
            &self,
            state: &mut State,
            target: (i32, i32),
            guard: &Guard<'_>,
            post_t: &mut Option<f64>,
        ) -> Result<f64, (&'static str, &'static str)> {
            let fail = |reason: &'static str, post_t: &Option<f64>| {
                if post_t.is_some() {
                    ("unknown_effect", reason)
                } else {
                    ("refused", reason)
                }
            };
            let s = screen();
            let mut aim = (
                normalized(target.0, s.left, s.width),
                normalized(target.1, s.top, s.height),
            );
            for attempt in 0..2 {
                let mut step = Step::new();
                step.mouse(
                    MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                    aim.0,
                    aim.1,
                    0,
                    Op::None,
                );
                let at = match self.post(state, step, guard, post_t) {
                    Posted::Acked(at) => at,
                    Posted::Blocked => return Err(fail("event_failed", post_t)),
                    Posted::Unconfirmed => return Err(fail("ack_timeout", post_t)),
                    Posted::Halted(reason) => return Err(ended(reason, post_t)),
                };
                let Some(now) = cursor() else {
                    return Err(fail("pointer_unread", post_t));
                };
                let (ex, ey) = (target.0 - now.0, target.1 - now.1);
                if ex.abs() <= 1 && ey.abs() <= 1 {
                    return Ok(at);
                }
                if attempt == 0 {
                    let step_x = (65536 / s.width.max(1)).max(1);
                    let step_y = (65536 / s.height.max(1)).max(1);
                    aim = (
                        (aim.0 + ex * step_x).clamp(0, 65535),
                        (aim.1 + ey * step_y).clamp(0, 65535),
                    );
                }
            }
            Err(fail("pointer_mismatch", post_t))
        }

        /// One `act` command, in frame pixels through `map`, guarded from the cancel count now.
        /// Commands of other modules are `bad_request` here; dispatch routes them elsewhere.
        pub fn act(&self, command: &Value, map: Map<'_>) -> ActReply {
            self.act_guarded(command, map, &self.guard())
        }

        /// One `act` command under `guard`: read once under the state lock, then before every
        /// batch.
        pub fn act_guarded(&self, command: &Value, map: Map<'_>, guard: &Guard<'_>) -> ActReply {
            let verb = command.get("verb").and_then(Value::as_str).unwrap_or("");
            let Ok(mut state) = self.state.lock() else {
                return ActReply::new("refused", Some("event_failed"), helper_time());
            };
            // Under the lock: a cancel, the stop or a takeover that came while this act waited
            // for it ends the act before anything is posted.
            if let Some(reason) = self.halt(guard) {
                let (outcome, reason) = super::halted_outcome(reason, false);
                return ActReply::new(
                    outcome,
                    (!reason.is_empty()).then_some(reason),
                    helper_time(),
                );
            }
            self.in_flight.store(true, Ordering::SeqCst);
            let mut post_t = None;
            let result = match verb {
                "move" | "click" | "scroll" => {
                    self.pointer(&mut state, command, verb, map, guard, &mut post_t)
                }
                "type" => {
                    let text = command.get("text").and_then(Value::as_str).unwrap_or("");
                    self.type_text(&mut state, text, guard, &mut post_t)
                }
                "press" => self.press(&mut state, command, guard, &mut post_t),
                "wait" => {
                    let ms = command.get("ms").and_then(Value::as_f64).unwrap_or(0.0);
                    self.wait(ms, guard)
                }
                _ => Err(("refused", "bad_request")),
            };
            self.in_flight.store(false, Ordering::SeqCst);
            drop(state);
            let t = helper_time();
            match result {
                Ok(ack) => ActReply {
                    outcome: "done",
                    reason: None,
                    t,
                    post_t,
                    ack_t: ack,
                },
                Err((outcome, reason)) => ActReply {
                    outcome,
                    reason: (!reason.is_empty()).then(|| reason.to_string()),
                    t,
                    post_t,
                    ack_t: None,
                },
            }
        }

        fn pointer(
            &self,
            state: &mut State,
            command: &Value,
            verb: &str,
            map: Map<'_>,
            guard: &Guard<'_>,
            post_t: &mut Option<f64>,
        ) -> Result<Option<f64>, (&'static str, &'static str)> {
            let num = |k: &str| command.get(k).and_then(Value::as_f64);
            let (Some(x), Some(y)) = (num("x"), num("y")) else {
                return Err(("refused", "bad_request"));
            };
            let Some(target) = map(x, y) else {
                return Err(("stale_target", ""));
            };
            let at = self.move_to(state, target, guard, post_t)?;
            let mut step = Step::new();
            match verb {
                "move" => return Ok(Some(at)),
                "click" => {
                    let button = command
                        .get("button")
                        .and_then(Value::as_str)
                        .and_then(Button::parse)
                        .unwrap_or(Button::Left);
                    let count = command.get("count").and_then(Value::as_u64).unwrap_or(1);
                    // The swap is read once, so every up lets go of the button its down pressed.
                    let held = press_of(button);
                    for _ in 0..count.clamp(1, 3) {
                        step.button(held, true);
                        step.button(held, false);
                    }
                }
                _ => {
                    let (h, v) = wheel(num("dx").unwrap_or(0.0), num("dy").unwrap_or(0.0));
                    if v != 0 {
                        step.mouse(MOUSEEVENTF_WHEEL, 0, 0, v, Op::None);
                    }
                    if h != 0 {
                        step.mouse(MOUSEEVENTF_HWHEEL, 0, 0, h, Op::None);
                    }
                }
            }
            match self.post(state, step, guard, post_t) {
                Posted::Acked(at) => Ok(Some(at)),
                // The move went in; the press did not.
                Posted::Blocked => Err(("unknown_effect", "event_failed")),
                Posted::Unconfirmed => Err(("unknown_effect", "ack_timeout")),
                Posted::Halted(reason) => Err(("unknown_effect", reason)),
            }
        }

        fn type_text(
            &self,
            state: &mut State,
            text: &str,
            guard: &Guard<'_>,
            post_t: &mut Option<f64>,
        ) -> Result<Option<f64>, (&'static str, &'static str)> {
            let plan = keys::plan(text);
            if plan.iter().any(|s| matches!(s, Segment::Tab)) {
                return Err(("refused", "focus_key_in_text"));
            }
            if keys::typing_budget_ms(&plan) > keys::MAX_TYPING_MS {
                return Err(("refused", "text_too_long"));
            }
            let mut last = None;
            for (i, segment) in plan.iter().enumerate() {
                if i > 0 {
                    std::thread::sleep(Duration::from_millis(super::SETTLE_MS));
                }
                let mut step = Step::new();
                match segment {
                    Segment::Run(units) => {
                        for &unit in units {
                            step.key(0, unit, KEYEVENTF_UNICODE, Op::Down(Held::Unit(unit)));
                            step.key(
                                0,
                                unit,
                                KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                                Op::Up(Held::Unit(unit)),
                            );
                        }
                    }
                    Segment::Return => {
                        let key = keys::Key {
                            vk: keys::VK_RETURN,
                            extended: false,
                        };
                        step.key_down(key);
                        step.key_up(key);
                    }
                    Segment::Tab => unreachable!("refused above"),
                }
                // The guard is read after the settle pause, right before the run goes in.
                match self.post(state, step, guard, post_t) {
                    Posted::Acked(at) => last = Some(at),
                    Posted::Blocked if i == 0 => return Err(("refused", "event_failed")),
                    Posted::Blocked => return Err(("unknown_effect", "event_failed")),
                    Posted::Unconfirmed => return Err(("unknown_effect", "ack_timeout")),
                    Posted::Halted(reason) => return Err(ended(reason, post_t)),
                }
            }
            Ok(last)
        }

        fn press(
            &self,
            state: &mut State,
            command: &Value,
            guard: &Guard<'_>,
            post_t: &mut Option<f64>,
        ) -> Result<Option<f64>, (&'static str, &'static str)> {
            if command.get("then").is_some() {
                // Capability `chords` is not served yet.
                return Err(("refused", "bad_request"));
            }
            let names: Vec<&str> = command
                .get("keys")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            let layout = keys::foreground_layout();
            let stroke =
                keys::chord(&names, &layout).map_err(|refusal| ("refused", refusal.reason()))?;
            let mut step = Step::new();
            for &m in &stroke.modifiers {
                step.key_down(m);
            }
            step.key_down(stroke.key);
            step.key_up(stroke.key);
            for &m in stroke.modifiers.iter().rev() {
                step.key_up(m);
            }
            match self.post(state, step, guard, post_t) {
                Posted::Acked(at) => Ok(Some(at)),
                Posted::Blocked => Err(("refused", "event_failed")),
                Posted::Unconfirmed => Err(("unknown_effect", "ack_timeout")),
                Posted::Halted(reason) => Err(ended(reason, post_t)),
            }
        }

        /// A wait ends early only on a cancel or the stop; it posts nothing.
        fn wait(
            &self,
            ms: f64,
            guard: &Guard<'_>,
        ) -> Result<Option<f64>, (&'static str, &'static str)> {
            let end = std::time::Instant::now()
                + Duration::from_millis(ms.clamp(0.0, crate::protocol::MAX_WAIT_MS) as u64);
            while std::time::Instant::now() < end {
                if matches!(self.halt(guard), Some("stopped" | "cancelled")) {
                    return Err(("stopped", ""));
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Ok(None)
        }

        /// Presses and holds one button where the pointer is, for a gesture. The ledger keeps it
        /// until the gesture lets go or a stop releases it.
        pub fn hold_button(&self, button: Button) -> bool {
            self.hold_button_guarded(button, &self.guard()) == Hold::Done
        }

        /// As [`Input::hold_button`], under `guard`.
        pub fn hold_button_guarded(&self, button: Button, guard: &Guard<'_>) -> Hold {
            let mut step = Step::new();
            step.button(press_of(button), true);
            self.hold(step, guard)
        }

        /// Presses and holds one key, as a drag holds Shift.
        pub fn hold_key(&self, key: keys::Key) -> bool {
            self.hold_key_guarded(key, &self.guard()) == Hold::Done
        }

        /// As [`Input::hold_key`], under `guard`.
        pub fn hold_key_guarded(&self, key: keys::Key, guard: &Guard<'_>) -> Hold {
            let mut step = Step::new();
            step.key_down(key);
            self.hold(step, guard)
        }

        fn hold(&self, step: Step, guard: &Guard<'_>) -> Hold {
            let Ok(mut state) = self.state.lock() else {
                return Hold::Failed;
            };
            let mut post_t = None;
            match self.post(&mut state, step, guard, &mut post_t) {
                Posted::Acked(_) => Hold::Done,
                Posted::Halted(reason) => Hold::Halted(reason),
                Posted::Blocked | Posted::Unconfirmed => Hold::Failed,
            }
        }

        /// Releases every held key and button, newest first, in up to three passes 40 ms apart.
        /// Returns what the ledger still holds: what SendInput did not take the up of, and what
        /// Windows still reads as down after its up went in ([`Ledger::keep_down`]). Those stay
        /// in the ledger, so a later release (the stop after a failed `cancel` or gesture) sends
        /// their up again and never reports `released` while one still reads down.
        fn release_all(&self, state: &mut State) -> Vec<Held> {
            for attempt in 0..3 {
                let held: Vec<Held> = state.ledger.held().iter().rev().copied().collect();
                if held.is_empty() {
                    break;
                }
                if attempt > 0 {
                    std::thread::sleep(Duration::from_millis(40));
                }
                let mut released: Vec<Held> = Vec::new();
                for h in held {
                    let mut step = Step::new();
                    step.release(h);
                    let _ = Self::send_tagged(state, step);
                    if !state.ledger.held().contains(&h) {
                        released.push(h);
                    }
                }
                if !released.is_empty() {
                    // Windows updates its key state after the hook has seen the event.
                    std::thread::sleep(Duration::from_millis(15));
                    // A key the person holds too still reads down, and keeps the release gate
                    // closed; it is reported and let go again, never pressed again.
                    state.ledger.keep_down(&released, reads_down);
                }
            }
            state.ledger.held().to_vec()
        }

        /// `cancel`: ends input in flight and releases everything this helper holds.
        pub fn cancel(&self) -> Released {
            self.cancels.fetch_add(1, Ordering::SeqCst);
            let stopped = self.in_flight.load(Ordering::SeqCst);
            self.release(stopped)
        }

        /// The session ends: no act posts again, and everything held is released.
        pub fn stop(&self) -> Released {
            self.stopped.store(true, Ordering::SeqCst);
            self.cancels.fetch_add(1, Ordering::SeqCst);
            let stopped = self.in_flight.load(Ordering::SeqCst);
            self.release(stopped)
        }

        fn release(&self, stopped: bool) -> Released {
            let Ok(mut state) = self.state.lock() else {
                return Released {
                    stopped,
                    released: false,
                    held: Vec::new(),
                };
            };
            let stuck = self.release_all(&mut state);
            Released {
                stopped,
                released: stuck.is_empty(),
                held: state.ledger.labels(),
            }
        }

        /// Whether Windows reads this key or button as down now.
        pub fn reads_down(held: Held) -> bool {
            reads_down(held)
        }

        /// Ends typing at its next run and a wait at once, without waiting and without
        /// releasing: the runtime's `cancel` repeats it while an earlier act runs, so an act
        /// that read the cancel count just after one call still sees the next.
        pub fn interrupt(&self) {
            self.cancels.fetch_add(1, Ordering::SeqCst);
        }

        /// Releases every held key and button as `cancel` does, without ending input in flight
        /// (the runtime ends it first, and lets no later act begin before this release).
        pub fn release_held(&self) -> Released {
            self.release(false)
        }
    }

    impl Drop for Input {
        fn drop(&mut self) {
            if let Ok(mut state) = self.state.lock() {
                let _ = self.release_all(&mut state);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_physical_pixels_onto_the_virtual_desktop() {
        // Windows maps back with n * size / 65536; every pixel must come back to itself.
        for size in [1024, 1366, 1920, 2560, 3840 + 1920] {
            for p in [0, 1, size / 3, size / 2, size - 2, size - 1] {
                let n = normalized(p, 0, size);
                assert!((0..=65535).contains(&n));
                assert_eq!(
                    i64::from(n) * i64::from(size) / 65536,
                    i64::from(p),
                    "{p} of {size}"
                );
            }
        }
        // A monitor left of the primary one has negative coordinates.
        assert_eq!(normalized(-1920, -1920, 3840), 0);
        assert_eq!(normalized(5000, 0, 1024), normalized(1023, 0, 1024));
    }

    #[test]
    fn scrolls_in_wheel_units() {
        assert_eq!(wheel(0.0, 48.0), (0, -120));
        assert_eq!(wheel(24.0, -96.0), (60, 240));
        assert_eq!(wheel(0.0, 0.0), (0, 0));
    }

    #[test]
    fn the_ledger_releases_only_what_it_pressed() {
        let mut ledger = Ledger::default();
        let shift = Held::Key {
            vk: 0x10,
            extended: false,
        };
        ledger.apply(Op::Down(shift));
        ledger.apply(Op::Down(Held::button(Button::Left, false)));
        ledger.apply(Op::Up(Held::button(Button::Right, false)));
        assert_eq!(ledger.labels(), ["button:left", "key:16"]);
        ledger.apply(Op::Up(Held::button(Button::Left, false)));
        ledger.apply(Op::Up(shift));
        assert!(ledger.is_empty());
    }

    #[test]
    fn a_key_that_still_reads_down_stays_held_until_it_reads_up() {
        let shift = Held::Key {
            vk: 0x10,
            extended: false,
        };
        let left = Held::button(Button::Left, false);
        let mut ledger = Ledger::default();
        ledger.apply(Op::Down(shift));
        ledger.apply(Op::Down(left));
        // Both ups went in (newest first), but the button still reads down: it stays.
        ledger.apply(Op::Up(left));
        ledger.apply(Op::Up(shift));
        ledger.keep_down(&[left, shift], |h| h == left);
        assert_eq!(ledger.labels(), ["button:left"]);
        // The next release (the stop's) finds it again and reports it, never `released`.
        ledger.apply(Op::Up(left));
        ledger.keep_down(&[left], |h| h == left);
        assert!(!ledger.is_empty());
        // Once Windows reads it up, nothing stays.
        ledger.apply(Op::Up(left));
        ledger.keep_down(&[left], |_| false);
        assert!(ledger.is_empty());
        // What SendInput did not take stays as it was, newest last, with no duplicate.
        let mut ledger = Ledger::default();
        ledger.apply(Op::Down(shift));
        ledger.apply(Op::Down(left));
        ledger.apply(Op::Up(left));
        ledger.keep_down(&[left], |_| true);
        assert_eq!(ledger.labels(), ["key:16", "button:left"]);
        ledger.keep_down(&[shift], |_| true);
        assert_eq!(ledger.held().len(), 2);
        // A Unicode packet has no key state of its own: its up proves it.
        let mut ledger = Ledger::default();
        ledger.keep_down(&[Held::Unit(0x41)], |h| !matches!(h, Held::Unit(_)));
        assert!(ledger.is_empty());
    }

    #[test]
    fn a_swapped_left_button_is_pressed_and_read_as_the_physical_right_one() {
        // SendInput and GetAsyncKeyState are both physical: each button reads by its own key.
        assert_eq!(
            (Button::Left.vk(), Button::Right.vk(), Button::Middle.vk()),
            (0x01, 0x02, 0x04)
        );
        for b in [Button::Left, Button::Right, Button::Middle] {
            assert_eq!(b.physical(false), b);
        }
        // Swapped, the primary click (`left`) is the physical right button, and back.
        assert_eq!(Button::Left.physical(true), Button::Right);
        assert_eq!(Button::Right.physical(true), Button::Left);
        assert_eq!(Button::Middle.physical(true), Button::Middle);
        // Reported by its protocol name, read by the button SendInput pressed.
        let left = Held::button(Button::Left, true);
        assert_eq!(left.label(), "button:left");
        assert_eq!(left.vk(), Some(0x02));
        assert_eq!(Held::button(Button::Left, false).vk(), Some(0x01));
        assert_eq!(Held::Unit(0x41).vk(), None);
        // Its up went in and Windows dropped it: the physical right button still reads down, so
        // it stays held, never reported released.
        let reads = |down: u16| move |h: Held| h.vk() == Some(down);
        let mut ledger = Ledger::default();
        ledger.apply(Op::Down(left));
        ledger.apply(Op::Up(left));
        ledger.keep_down(&[left], reads(0x02));
        assert_eq!(ledger.labels(), ["button:left"]);
        // The physical left button reading down says nothing about it.
        ledger.apply(Op::Up(left));
        ledger.keep_down(&[left], reads(0x01));
        assert!(ledger.is_empty());
    }

    #[test]
    fn a_guard_ends_an_act_at_its_next_batch() {
        // Nothing stops a quiet, unpaused, uncancelled act.
        assert_eq!(halt_reason(false, false, false, true), None);
        // The stop wins over everything, then a cancel, then the takeover, then input.
        assert_eq!(halt_reason(true, true, true, false), Some("stopped"));
        assert_eq!(halt_reason(false, true, true, false), Some("cancelled"));
        assert_eq!(halt_reason(false, false, true, true), Some("paused"));
        assert_eq!(
            halt_reason(false, false, false, false),
            Some("person_input")
        );
        // An approved act forgives the pointer's trip to the panel, never a press since the
        // approval, and never a pause.
        assert!(person_quiet(Some(7), 7, false));
        assert!(
            !person_quiet(Some(7), 8, true),
            "a press since the approval"
        );
        assert_eq!(
            halt_reason(false, false, false, person_quiet(Some(7), 8, true)),
            Some("person_input")
        );
        assert_eq!(
            halt_reason(false, false, true, person_quiet(Some(7), 7, false)),
            Some("paused")
        );
        assert!(person_quiet(None, 99, true) && !person_quiet(None, 0, false));
        // Before anything went in a stop is `stopped` and control a refusal; after, unknown.
        assert_eq!(halted_outcome("cancelled", false), ("stopped", ""));
        assert_eq!(halted_outcome("stopped", false), ("stopped", ""));
        assert_eq!(halted_outcome("paused", false), ("refused", "paused"));
        assert_eq!(
            halted_outcome("person_input", false),
            ("refused", "person_input")
        );
        assert_eq!(
            halted_outcome("cancelled", true),
            ("unknown_effect", "cancelled")
        );
        assert_eq!(halted_outcome("paused", true), ("unknown_effect", "paused"));
    }

    #[test]
    fn a_line_typed_after_others_never_reads_as_if_nothing_went_in() {
        use crate::protocol::{Platform, encode};
        let mut first = ActReply::new("done", None, 5.0);
        first.post_t = Some(1.0);
        first.ack_t = Some(4.0);
        let line = |outcome, reason: Option<&str>| {
            let mut r = ActReply::new(outcome, reason, 9.0);
            r.post_t = Some(6.0);
            r
        };
        let mut next = line("done", None);
        next.ack_t = Some(8.0);
        let done = after_posted(&first, next, "cancelled");
        assert_eq!(
            (done.outcome, done.post_t, done.ack_t),
            ("done", Some(1.0), Some(8.0))
        );
        let cases = [
            (line("stopped", None), "cancelled", "cancelled"),
            (line("stopped", None), "stopped", "stopped"),
            (
                line("refused", Some("secure_input")),
                "cancelled",
                "secure_input",
            ),
            (
                line("refused", Some("person_input")),
                "cancelled",
                "person_input",
            ),
            (
                line("unknown_effect", Some("ack_timeout")),
                "cancelled",
                "ack_timeout",
            ),
            (line("stale_target", None), "cancelled", "focus_changed"),
        ];
        for (next, halted, reason) in cases {
            let r = after_posted(&first, next, halted);
            assert_eq!(
                (r.outcome, r.reason.as_deref(), r.post_t),
                ("unknown_effect", Some(reason), Some(1.0))
            );
            assert!(encode(&r.json(3), Platform::Windows).is_some());
        }
    }

    #[test]
    fn replies_read_as_the_desktop_reads_them() {
        use crate::protocol::{Platform, encode};
        let mut done = ActReply::new("done", None, 12.5);
        done.post_t = Some(10.0);
        done.ack_t = Some(11.0);
        assert!(encode(&done.json(3), Platform::Windows).is_some());
        let refused = ActReply::new("refused", Some("no_cmd_key"), 1.0);
        assert!(encode(&refused.json(4), Platform::Windows).is_some());
        let unknown = ActReply::new("unknown_effect", Some("ack_timeout"), 1.0);
        assert!(encode(&unknown.json(5), Platform::Windows).is_some());
        let clean = Released {
            stopped: true,
            released: true,
            held: Vec::new(),
        };
        assert!(encode(&clean.json(6), Platform::Windows).is_some());
        let stuck = Released {
            stopped: false,
            released: false,
            held: vec![
                "button:left".into(),
                "key:16".into(),
                Held::Unit(0x0041).label(),
            ],
        };
        assert!(encode(&stuck.json(7), Platform::Windows).is_some());
        assert!(encode(&stuck.stop_event("escape"), Platform::Windows).is_some());
    }
}
