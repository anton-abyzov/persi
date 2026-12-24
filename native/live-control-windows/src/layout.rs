//! The `arrange`, `window` and `place` verbs (design 5.1), the Windows twin of the Mac helper's
//! `arrange`, `window` and `place` (native/live-control/LiveInput.swift, LiveWindow.swift).
//!
//! - **Geometry.** Every frame is the window's *visible* frame, `DWMWA_EXTENDED_FRAME_BOUNDS`,
//!   in physical pixels. Windows 10 and 11 draw an invisible resize border outside it, so a
//!   window is moved with `SetWindowPos` to the goal grown by that border, read from the window
//!   itself just before the write; visible frames then tile exactly. Halves and places split the
//!   monitor's work area (the part the taskbar leaves) with edges floored from the same
//!   fractions, so neighbours meet without a gap or an overlap (the Mac's `slotRect`).
//! - **Which windows.** `arrange` and `window` act on the window in front, which must be the one
//!   the observation saw; `arrange pair` adds one other running app named by the person, each
//!   with exactly one window; `place` moves up to 4 windows of running apps, a title picking one
//!   window of an app. Never a window of Persi, this helper or a protected app (by id or by the
//!   name its executable gives itself: `denied_app`), a terminal or console window (by its app
//!   or its class, whatever process owns it: `terminal`), one whose app or owner runs at a
//!   higher integrity level (`elevated_target`), a minimized or cloaked one, or with one app
//!   shared anything that leaves it (`place`, `arrange pair`: `other_app`).
//! - **Writes.** `SetWindowPos` with `SWP_ASYNCWINDOWPOS`, so a hung app never blocks the
//!   worker, and `ShowWindowAsync` for maximize and restore. The window's identity, the window in
//!   front, a cancel and the person are checked before every write and every write again; a
//!   stop after a write is uncertain (`unknown_effect`), never undone. Once the person pauses
//!   the session or uses the mouse or keyboard, nothing more is written: `refused` before the
//!   first write, `unknown_effect` after it (`person_input`, `paused`).
//! - **Proof.** `done` only once every frame was read back within 1 px of its goal (a `place`
//!   that the app's own minimum size clamps counts when it lies in its place and covers 90 % of
//!   it: `layout_clamped`; `bigger` and `smaller` accept an app's size limit as the Mac does).
//!   Otherwise `unknown_effect` with `layout_unverified`. An asynchronous write may land late,
//!   so a frame still equal to the one before the write is never taken for the window's answer
//!   to `window`, and for a clamped `place` only after [`UNMOVED_AFTER`].
//! - **Pair names.** `arrange pair` matches each spoken name to the name the app gives itself
//!   (`FileDescription`, with or without a leading "Microsoft"), as the Mac matches
//!   `localizedName`, or to its file name.
//! - **`window`.** `full` maximizes, `exit` restores a maximized window, `fill` sizes it to the
//!   work area, `bigger` and `smaller` step it by 15 % about its centre, `restore` puts back
//!   Persi's last change to that window (kept for this helper's run only). A maximized window
//!   already fills the work area, so `fill` answers `already_filled` for it, where the Mac
//!   refuses a full screen window.
//!
//! The geometry, the plans and the read-back rules are pure and tested on every OS; the reads
//! and writes are Windows only.

use crate::displays::Rect;
use serde_json::Value;
use std::time::Duration;

/// The hello capabilities this module serves on Windows: `place`. dispatch.rs routes `arrange`
/// and `window` here by the same list, as the Mac serves them beside `place`.
pub const CAPABILITIES: &[&str] = &["place"];

/// How close a read-back frame must be to its goal for `done`.
pub const EXACT_PX: i32 = 1;
/// How far a window may sit from the frame planned on before it counts as moved (the Mac's
/// `AgentLayout.matches`).
pub const SAME_PX: i32 = 2;
/// An app that rounds its size may stop this far from a `bigger` or `smaller` goal.
pub const ROUNDING_PX: i32 = 24;
/// `bigger` and `smaller` change each side by this share.
pub const STEP: f64 = 0.15;
/// `smaller` never goes below this, or below the window's own size when already smaller.
pub const MIN_WIDTH: i32 = 480;
pub const MIN_HEIGHT: i32 = 320;
/// How long `arrange` and `place` read frames back after the writes.
pub const TILE_WITHIN: Duration = Duration::from_millis(500);
/// How long `window` reads a frame back.
pub const FRAME_WITHIN: Duration = Duration::from_millis(1000);
/// How long maximize and restore get.
pub const MAXIMIZE_WITHIN: Duration = Duration::from_millis(1500);
/// How often frames are read back.
pub const POLL: Duration = Duration::from_millis(8);
/// How long a frame that stopped short of its goal sits before it is written once more (the
/// window changed DPI on the way, or applied the write late).
pub const SETTLE: Duration = Duration::from_millis(40);
/// How long after a write a clamped `place` frame still equal to the frame before the write is
/// taken as the app's answer rather than a write that has not landed yet.
pub const UNMOVED_AFTER: Duration = Duration::from_millis(200);
/// The most windows one `place` moves (the protocol's reader).
pub const MAX_PLACE: usize = 4;

/// `place` slots: the protocol's `WINDOW_SLOTS`, in its order.
pub const SLOTS: &[(&str, [f64; 4])] = &[
    ("fill", [0.0, 0.0, 1.0, 1.0]),
    ("left", [0.0, 0.0, 0.5, 1.0]),
    ("right", [0.5, 0.0, 0.5, 1.0]),
    ("top", [0.0, 0.0, 1.0, 0.5]),
    ("bottom", [0.0, 0.5, 1.0, 0.5]),
    ("top-left", [0.0, 0.0, 0.5, 0.5]),
    ("top-right", [0.5, 0.0, 0.5, 0.5]),
    ("bottom-left", [0.0, 0.5, 0.5, 0.5]),
    ("bottom-right", [0.5, 0.5, 0.5, 0.5]),
    ("left-third", [0.0, 0.0, 1.0 / 3.0, 1.0]),
    ("middle-third", [1.0 / 3.0, 0.0, 1.0 / 3.0, 1.0]),
    ("right-third", [2.0 / 3.0, 0.0, 1.0 / 3.0, 1.0]),
    ("left-two-thirds", [0.0, 0.0, 2.0 / 3.0, 1.0]),
    ("right-two-thirds", [1.0 / 3.0, 0.0, 2.0 / 3.0, 1.0]),
    ("top-third", [0.0, 0.0, 1.0, 1.0 / 3.0]),
    ("bottom-third", [0.0, 2.0 / 3.0, 1.0, 1.0 / 3.0]),
    ("center", [1.0 / 8.0, 1.0 / 8.0, 3.0 / 4.0, 3.0 / 4.0]),
];

// ---------------------------------------------------------------------------------------------
// Geometry

/// `inner` lies inside `outer`.
pub fn inside(inner: &Rect, outer: &Rect) -> bool {
    inner.left >= outer.left
        && inner.top >= outer.top
        && inner.right <= outer.right
        && inner.bottom <= outer.bottom
}

/// Every edge of `a` within `tolerance` of `b`'s.
pub fn matches(a: &Rect, b: &Rect, tolerance: i32) -> bool {
    (a.left - b.left).abs() <= tolerance
        && (a.top - b.top).abs() <= tolerance
        && (a.right - b.right).abs() <= tolerance
        && (a.bottom - b.bottom).abs() <= tolerance
}

/// The left and right halves of `area`: the left gets the floor, the right the rest.
pub fn halves(area: Rect) -> (Rect, Rect) {
    let w = area.width() / 2;
    (
        Rect {
            right: area.left + w,
            ..area
        },
        Rect {
            left: area.left + w,
            ..area
        },
    )
}

/// The `arrange` layouts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Layout {
    Left,
    Right,
    Fill,
    /// Two apps, the first on the left.
    Pair,
}

impl Layout {
    pub fn parse(s: &str) -> Option<Layout> {
        Some(match s {
            "left" => Layout::Left,
            "right" => Layout::Right,
            "fill" => Layout::Fill,
            "pair" => Layout::Pair,
            _ => return None,
        })
    }

    /// The goal frames in `area`, one per window.
    pub fn frames(self, area: Rect) -> Vec<Rect> {
        let (left, right) = halves(area);
        match self {
            Layout::Left => vec![left],
            Layout::Right => vec![right],
            Layout::Fill => vec![area],
            Layout::Pair => vec![left, right],
        }
    }
}

/// A `place` slot.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Slot {
    /// The window's own place, kept on another display.
    Same,
    /// Fractions `x, y, w, h` of the work area.
    Part([f64; 4]),
}

impl Slot {
    pub fn parse(v: &Value) -> Option<Slot> {
        match v {
            Value::String(s) if s == "same" => Some(Slot::Same),
            Value::String(s) => SLOTS
                .iter()
                .find(|(n, _)| n == s)
                .map(|(_, f)| Slot::Part(*f)),
            Value::Object(o) => {
                let n = |k: &str| o.get(k).and_then(Value::as_f64);
                let (x, y, w, h) = (n("x")?, n("y")?, n("w")?, n("h")?);
                Some(Slot::Part([x / 100.0, y / 100.0, w / 100.0, h / 100.0]))
            }
            _ => None,
        }
    }
}

/// The rectangle of fractions `f` in `area`, edges floored from the same fractions so
/// neighbours meet exactly; a slot that reaches the far edge ends on it.
pub fn slot_rect(f: [f64; 4], area: Rect) -> Rect {
    let edge = |start: i32, size: i32, a: f64| start + (f64::from(size) * a + 1e-9).floor() as i32;
    let left = edge(area.left, area.width(), f[0]);
    let top = edge(area.top, area.height(), f[1]);
    let right = if f[0] + f[2] >= 1.0 - 1e-9 {
        area.right
    } else {
        edge(area.left, area.width(), f[0] + f[2])
    };
    let bottom = if f[1] + f[3] >= 1.0 - 1e-9 {
        area.bottom
    } else {
        edge(area.top, area.height(), f[1] + f[3])
    };
    Rect {
        left,
        top,
        right,
        bottom,
    }
}

/// A window's place as fractions of one work area, for `same` on another display.
pub fn keep(frame: Rect, area: Rect) -> [f64; 4] {
    let w = f64::from(area.width().max(1));
    let h = f64::from(area.height().max(1));
    let fx = (f64::from(frame.left - area.left) / w).clamp(0.0, 1.0);
    let fy = (f64::from(frame.top - area.top) / h).clamp(0.0, 1.0);
    let fw = (f64::from(frame.width()) / w).max(0.1).min(1.0 - fx);
    let fh = (f64::from(frame.height()) / h).max(0.1).min(1.0 - fy);
    [fx, fy, fw, fh]
}

/// A `place` display.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlaceDisplay {
    Same,
    /// The primary display.
    Main,
    /// The next display in `display N` order.
    Other,
    /// The Nth display, from 1, left to right then top to bottom.
    Index(usize),
}

impl PlaceDisplay {
    pub fn parse(v: &Value) -> Option<PlaceDisplay> {
        match v {
            Value::String(s) if s == "same" => Some(PlaceDisplay::Same),
            Value::String(s) if s == "main" => Some(PlaceDisplay::Main),
            Value::String(s) if s == "other" => Some(PlaceDisplay::Other),
            v => v
                .as_u64()
                .filter(|n| (1..=16).contains(n))
                .map(|n| PlaceDisplay::Index(n as usize)),
        }
    }
}

/// The display a window goes to: `displays` are the monitors' bounds, the primary first;
/// `current` is the one holding the window. `None` for a display that is not there.
pub fn display_index(choice: PlaceDisplay, current: usize, displays: &[Rect]) -> Option<usize> {
    if current >= displays.len() {
        return None;
    }
    let mut order: Vec<usize> = (0..displays.len()).collect();
    order.sort_by_key(|&i| (displays[i].left, displays[i].top));
    match choice {
        PlaceDisplay::Same => Some(current),
        PlaceDisplay::Main => Some(0),
        PlaceDisplay::Other => {
            if displays.len() < 2 {
                return None;
            }
            let at = order.iter().position(|&i| i == current)?;
            Some(order[(at + 1) % order.len()])
        }
        PlaceDisplay::Index(n) => order.get(n.checked_sub(1)?).copied(),
    }
}

/// The display that holds `frame` whole (within [`SAME_PX`]).
pub fn display_of(frame: &Rect, displays: &[Rect]) -> Option<usize> {
    displays
        .iter()
        .position(|d| inside(frame, &d.outset(SAME_PX)))
}

/// Two goal frames overlap by more than their edge pixel (the Mac's `insetBy(1).intersects`).
pub fn goals_overlap(a: &Rect, b: &Rect) -> bool {
    let inner = Rect {
        left: a.left + 1,
        top: a.top + 1,
        right: a.right - 1,
        bottom: a.bottom - 1,
    };
    !inner.is_empty() && !inner.intersect(b).is_empty()
}

/// The invisible border around a window's visible frame, per side.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Borders {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

/// The border between a window's rectangle and its visible frame. A frame that does not lie
/// inside its rectangle (DWM unavailable) gives no border.
pub fn borders(window: Rect, visible: Rect) -> Borders {
    let side = |d: i32| d.clamp(0, 64);
    Borders {
        left: side(visible.left - window.left),
        top: side(visible.top - window.top),
        right: side(window.right - visible.right),
        bottom: side(window.bottom - visible.bottom),
    }
}

/// The window rectangle whose visible frame is `goal`.
pub fn window_rect(goal: Rect, b: Borders) -> Rect {
    Rect {
        left: goal.left - b.left,
        top: goal.top - b.top,
        right: goal.right + b.right,
        bottom: goal.bottom + b.bottom,
    }
}

/// A clamped window still counts when it lies inside its slot and covers at least 90 % of it.
pub fn clamped_fits(frame: &Rect, goal: &Rect) -> bool {
    if goal.is_empty() || !inside(frame, &goal.outset(2)) {
        return false;
    }
    frame.intersect(goal).area() * 10 >= goal.area() * 9
}

/// A maximized window covers the work area.
pub fn covers(frame: &Rect, work: &Rect) -> bool {
    !work.is_empty() && frame.intersect(work).area() * 10 >= work.area() * 9
}

// ---------------------------------------------------------------------------------------------
// `window`

/// `window` actions.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WindowAction {
    Full,
    Fill,
    Bigger,
    Smaller,
    Restore,
    Exit,
}

impl WindowAction {
    pub fn parse(s: &str) -> Option<WindowAction> {
        Some(match s {
            "full" => WindowAction::Full,
            "fill" => WindowAction::Fill,
            "bigger" => WindowAction::Bigger,
            "smaller" => WindowAction::Smaller,
            "restore" => WindowAction::Restore,
            "exit" => WindowAction::Exit,
            _ => return None,
        })
    }
}

/// What the helper read from the window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct State {
    pub frame: Rect,
    pub maximized: bool,
    pub resizable: bool,
    pub can_maximize: bool,
}

/// Persi's last change to one window, for `restore`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Change {
    pub before: Rect,
    /// The frame Persi set and read back, or `None` when Persi maximized the window.
    pub set: Option<Rect>,
}

/// One `window` step.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Plan {
    /// Nothing to write; the reason tells the person why.
    Finish(Option<&'static str>),
    Refuse(&'static str),
    Maximize,
    /// Back from maximized to the window's own frame.
    Restore,
    Frame(Rect, Option<&'static str>),
}

/// One step bigger or smaller, centred on the window and kept inside `area`.
pub fn resized(frame: Rect, bigger: bool, area: Rect) -> Rect {
    let factor = if bigger {
        1.0 + STEP
    } else {
        1.0 / (1.0 + STEP)
    };
    let mut w = (f64::from(frame.width()) * factor).round() as i32;
    let mut h = (f64::from(frame.height()) * factor).round() as i32;
    if !bigger {
        w = w.max(MIN_WIDTH.min(frame.width()));
        h = h.max(MIN_HEIGHT.min(frame.height()));
    }
    w = w.min(area.width());
    h = h.min(area.height());
    let mid_x = f64::from(frame.left) + f64::from(frame.width()) / 2.0;
    let mid_y = f64::from(frame.top) + f64::from(frame.height()) / 2.0;
    let x = ((mid_x - f64::from(w) / 2.0).round() as i32)
        .max(area.left)
        .min(area.right - w);
    let y = ((mid_y - f64::from(h) / 2.0).round() as i32)
        .max(area.top)
        .min(area.bottom - h);
    Rect::new(x, y, w, h)
}

/// The step for `action` on a window in `state`, in a display whose work area is `work`.
pub fn plan(action: WindowAction, state: &State, work: Rect, last: Option<&Change>) -> Plan {
    let filled = matches(&state.frame, &work, EXACT_PX);
    match action {
        WindowAction::Full => {
            if state.maximized {
                Plan::Finish(Some("already_full"))
            } else if state.can_maximize {
                Plan::Maximize
            } else if !state.resizable {
                Plan::Refuse("not_resizable")
            } else if filled {
                Plan::Finish(Some("already_filled"))
            } else {
                Plan::Frame(work, Some("filled_instead"))
            }
        }
        WindowAction::Exit => {
            if state.maximized {
                Plan::Restore
            } else {
                Plan::Finish(Some("not_full"))
            }
        }
        WindowAction::Fill => {
            if state.maximized || filled {
                Plan::Finish(Some("already_filled"))
            } else if !state.resizable {
                Plan::Refuse("not_resizable")
            } else {
                Plan::Frame(work, None)
            }
        }
        WindowAction::Bigger | WindowAction::Smaller => {
            if state.maximized {
                return Plan::Refuse("in_full_screen");
            }
            if !state.resizable {
                return Plan::Refuse("not_resizable");
            }
            let bigger = action == WindowAction::Bigger;
            let goal = resized(state.frame, bigger, work);
            if matches(&goal, &state.frame, EXACT_PX) {
                Plan::Refuse(if bigger { "at_largest" } else { "at_smallest" })
            } else {
                Plan::Frame(goal, None)
            }
        }
        WindowAction::Restore => {
            let Some(last) = last else {
                return Plan::Refuse("nothing_to_restore");
            };
            let Some(set) = last.set else {
                // Persi maximized it: leaving that puts the earlier frame back.
                return if state.maximized {
                    Plan::Restore
                } else {
                    Plan::Refuse("restore_changed")
                };
            };
            if state.maximized {
                Plan::Refuse("in_full_screen")
            } else if !matches(&state.frame, &set, SAME_PX) {
                Plan::Refuse("restore_changed")
            } else if !state.resizable {
                Plan::Refuse("not_resizable")
            } else {
                Plan::Frame(last.before, None)
            }
        }
    }
}

/// A frame that stopped moving is right when it is within the rounding of the goal; `bigger`
/// and `smaller` also accept an app's own size limit when the size moved the right way by at
/// least half of the step. A frame still equal to `before`, the frame before the write, is
/// never right: the write has not landed yet, or the app refused it (a small window's step can
/// lie inside the rounding).
pub fn accepts(actual: &Rect, goal: &Rect, before: &Rect, stepped: bool) -> bool {
    if actual == before {
        return false;
    }
    if matches(actual, goal, ROUNDING_PX) {
        return true;
    }
    if !stepped {
        return false;
    }
    let half = |planned: i32, moved: i32| {
        planned == 0
            || (i64::from(moved) * i64::from(planned) > 0 && 2 * moved.abs() >= planned.abs())
    };
    let (dw, dh) = (
        goal.width() - before.width(),
        goal.height() - before.height(),
    );
    (dw != 0 || dh != 0)
        && half(dw, actual.width() - before.width())
        && half(dh, actual.height() - before.height())
}

/// What a layout step answers.
pub type Outcome = (&'static str, Option<&'static str>);

/// Whether a frame read back after an asynchronous write may count as the app's answer to a
/// clamped `place`: one still equal to `before_write` counts only once the window `moved` since
/// the write or [`UNMOVED_AFTER`] passed, because until then the write may not have landed.
pub fn landed(frame: &Rect, before_write: &Rect, moved: bool, since_write: Duration) -> bool {
    moved || frame != before_write || since_write >= UNMOVED_AFTER
}

/// What a layout step answers once the person came in during it: `paused` (the takeover paused
/// the session) or an input counted since the look (`inputs` against `baseline`). `None` while
/// they have not. Nothing more is written then: `refused` before the first write,
/// `unknown_effect` after it.
pub fn person_moved_in(
    paused: bool,
    inputs: u64,
    baseline: u64,
    attempted: bool,
) -> Option<Outcome> {
    let reason = if inputs != baseline {
        "person_input"
    } else if paused {
        "paused"
    } else {
        return None;
    };
    Some(if attempted {
        ("unknown_effect", Some(reason))
    } else {
        ("refused", Some(reason))
    })
}

/// The memory after a step: a frame change is remembered, maximizing too, and a restore or
/// leaving maximized forgets it. Anything that did not finish keeps it as it was.
pub fn remember(
    action: WindowAction,
    plan: &Plan,
    outcome: &str,
    before: Rect,
    measured: Option<Rect>,
    last: Option<Change>,
) -> Option<Change> {
    if outcome != "done" {
        return last;
    }
    match plan {
        Plan::Finish(_) | Plan::Refuse(_) => last,
        Plan::Maximize => Some(Change { before, set: None }),
        Plan::Restore => None,
        Plan::Frame(..) if action == WindowAction::Restore => None,
        Plan::Frame(..) => measured
            .map(|set| Change {
                before,
                set: Some(set),
            })
            .or(last),
    }
}

/// Persi's last change per window, newest last, at most [`Changes::KEEP`]. Each is kept with
/// the window's owner process: a handle Windows reuses for another app's window never recalls
/// a change Persi made to the window that had it before.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Changes(Vec<(isize, u32, Change)>);

impl Changes {
    pub const KEEP: usize = 64;

    pub const fn new() -> Self {
        Changes(Vec::new())
    }

    /// The change kept for this window of this process.
    pub fn recall(&self, window: isize, window_pid: u32) -> Option<Change> {
        self.0
            .iter()
            .rev()
            .find(|(h, p, _)| *h == window && *p == window_pid)
            .map(|(_, _, c)| *c)
    }

    /// Keeps `change` for this window, replacing whatever the handle had; `None` forgets it.
    pub fn record(&mut self, window: isize, window_pid: u32, change: Option<Change>) {
        self.0.retain(|(h, _, _)| *h != window);
        if let Some(change) = change {
            self.0.push((window, window_pid, change));
        }
        let over = self.0.len().saturating_sub(Self::KEEP);
        self.0.drain(..over);
    }
}

// ---------------------------------------------------------------------------------------------
// `place`

/// One `place` target as the wire names it.
#[derive(Clone, Debug, PartialEq)]
pub struct PlaceTarget {
    /// The app id, lower case.
    pub app: String,
    /// Trimmed and lower case; picks the one window of the app whose title contains it.
    pub title: Option<String>,
    pub slot: Slot,
    pub display: PlaceDisplay,
}

/// The targets of a `place` command, or `None` when one cannot be read.
pub fn place_targets(command: &Value) -> Option<Vec<PlaceTarget>> {
    let targets = command.get("targets")?.as_array()?;
    if targets.is_empty() || targets.len() > MAX_PLACE {
        return None;
    }
    targets
        .iter()
        .map(|t| {
            Some(PlaceTarget {
                app: t.get("bundleId")?.as_str()?.to_lowercase(),
                title: t
                    .get("title")
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_lowercase())
                    .filter(|s| !s.is_empty()),
                slot: Slot::parse(t.get("slot")?)?,
                display: PlaceDisplay::parse(t.get("display")?)?,
            })
        })
        .collect()
}

/// Whether a command leaves the shared app of a one-app share: `place` and `arrange pair`
/// reach other apps' windows (the Mac's `AgentShare.permits`).
pub fn leaves_shared_app(command: &Value) -> bool {
    match command.get("verb").and_then(Value::as_str) {
        Some("place") => true,
        Some("arrange") => command.get("layout").and_then(Value::as_str) == Some("pair"),
        _ => false,
    }
}

#[cfg(windows)]
pub use self::win::handle;

#[cfg(windows)]
mod win {
    use super::*;
    use crate::displays::{self, Display};
    use crate::hooks::{Hooks, helper_time};
    use crate::integrity;
    use crate::protocol::{self, Request};
    use crate::runtime::{self, Front, Refusal, Session, Step};
    use crate::winlist::{self, Row, hwnd};
    use std::collections::HashMap;
    use std::sync::Mutex;
    use std::time::Instant;
    use windows::Win32::Foundation::RECT;
    use windows::Win32::Graphics::Gdi::{MONITOR_DEFAULTTONEAREST, MonitorFromWindow};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowRect, IsZoomed, SHOW_WINDOW_CMD, SW_MAXIMIZE, SW_RESTORE, SW_SHOWNOACTIVATE,
        SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE, SWP_NOOWNERZORDER, SWP_NOZORDER, SetWindowPos,
        ShowWindowAsync,
    };

    /// Persi's last change per window, for `restore`: this helper's run only.
    static MEMORY: Mutex<Changes> = Mutex::new(Changes::new());

    fn recalled(window: isize, window_pid: u32) -> Option<Change> {
        MEMORY
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .recall(window, window_pid)
    }

    fn record(window: isize, window_pid: u32, change: Option<Change>) {
        MEMORY
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .record(window, window_pid, change);
    }

    /// The person, checked before every write and during the read-back.
    struct Person<'a> {
        hooks: &'a Hooks,
        /// The inputs counted when the look was taken.
        baseline: u64,
        /// An approved act: the presses counted at the approval, which it compares instead (the
        /// pointer went to the panel and back).
        approved: Option<u64>,
    }

    impl Person<'_> {
        fn moved_in(&self, attempted: bool) -> Option<Outcome> {
            let (now, baseline) = match self.approved {
                Some(presses) => (self.hooks.presses(), presses),
                None => (self.hooks.inputs(), self.baseline),
            };
            person_moved_in(self.hooks.paused(), now, baseline, attempted)
        }
    }

    /// One window to move, as planned.
    struct Tile {
        hwnd: isize,
        window_pid: u32,
        /// Its visible frame when planned.
        frame: Rect,
        goal: Rect,
    }

    /// A window read now.
    struct Read {
        visible: Rect,
        zoomed: bool,
    }

    /// The same window, still on screen, with the same window in front.
    fn current(window: isize, window_pid: u32, front: isize) -> Option<Read> {
        if winlist::foreground() != front || !winlist::same_window(window, window_pid) {
            return None;
        }
        let facts = winlist::facts(hwnd(window));
        facts.on_screen().then_some(Read {
            visible: facts.bounds,
            zoomed: facts.zoomed,
        })
    }

    /// Moves the window so its visible frame is `goal`, correcting for its invisible border.
    fn set_frame(window: isize, goal: Rect) -> bool {
        let h = hwnd(window);
        let mut r = RECT::default();
        // SAFETY: an out pointer to a local.
        if unsafe { GetWindowRect(h, &mut r) }.is_err() {
            return false;
        }
        let outer = displays::rect(&r);
        let visible = crate::mask::frame_bounds(h).unwrap_or(outer);
        let w = window_rect(goal, borders(outer, visible));
        // SAFETY: an asynchronous request: a hung window never blocks the worker.
        unsafe {
            SetWindowPos(
                h,
                None,
                w.left,
                w.top,
                w.width(),
                w.height(),
                SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_ASYNCWINDOWPOS,
            )
        }
        .is_ok()
    }

    fn show(window: isize, how: SHOW_WINDOW_CMD) -> bool {
        // SAFETY: an asynchronous request on a window handle.
        unsafe { ShowWindowAsync(hwnd(window), how) }.as_bool()
    }

    fn zoomed(window: isize) -> bool {
        // SAFETY: a plain query.
        unsafe { IsZoomed(hwnd(window)) }.as_bool()
    }

    /// The work area of the display that holds most of the window.
    fn work_of(window: isize) -> Option<Rect> {
        // SAFETY: a plain query; the nearest monitor always exists.
        let monitor = unsafe { MonitorFromWindow(hwnd(window), MONITOR_DEFAULTTONEAREST) };
        displays::describe(monitor)
            .map(|d| d.work)
            .filter(|w| !w.is_empty())
    }

    /// The window's app or the process that owns it runs above this helper, or cannot be read.
    fn elevated(row: &Row) -> bool {
        winlist::elevated_row(integrity::own_level(), row, integrity::process_level)
    }

    /// Why a window is never moved, or `None`: a terminal or a console window, by its app or by
    /// its class (`terminal`); Persi, this helper or a protected app, by its id or by the name
    /// its executable gives itself, as a listing never offers it (`denied_app`).
    fn denied(session: &Session, row: &Row) -> Option<&'static str> {
        if winlist::terminal_row(row) {
            return Some("terminal");
        }
        let policy = session.policy();
        let by_id = policy.masks(row.hwnd, row.window_pid, Some(&row.app))
            || policy.masks(row.hwnd, row.pid, Some(&row.app))
            || protocol::is_denied_windows_app(&row.app);
        (by_id || winlist::names_denied_app(&winlist::friendly_name(row.pid, &row.app)))
            .then_some("denied_app")
    }

    /// runtime.rs routes here: the act verbs `arrange`, `window` and `place`, on the worker.
    /// It owns every check of its verbs, in the order the seam names: Guide mode, the look, the
    /// person, the safety rules; then the verb's own.
    pub fn handle(session: &mut Session, request: &Request) -> runtime::Reply {
        let id = request.id;
        let null = Value::Null;
        let command = request.get("command").unwrap_or(&null);
        let verb = command.get("verb").and_then(Value::as_str).unwrap_or("");
        let mode = session.mode();
        if mode == "guide" {
            return Some(runtime::error(id, "act", "guide_mode"));
        }
        let simulate =
            mode == "dry-run" || request.get("dryRun").and_then(Value::as_bool) == Some(true);
        let obs = request.get("obs").and_then(Value::as_str).unwrap_or("");
        let (display, seen, inputs, facts_only) = match session.look(id, "act", obs) {
            Ok(l) => (l.display.clone(), l.front.clone(), l.inputs, l.facts_only),
            Err(e) => return Some(e),
        };
        // A `facts` look never authorizes an effect (the Mac's `permitsEffect`).
        if facts_only {
            return Some(runtime::error(id, "act", "unknown_observation"));
        }
        let Some(hooks) = session.live().map(|l| l.hooks.clone()) else {
            return Some(runtime::error(id, "act", "not_started"));
        };
        let refuse = |reason: &str| {
            Some(runtime::act_reply(
                id,
                "refused",
                Some(reason),
                helper_time(),
            ))
        };
        // An approved act reads the approval instead (`Session::person_since`, `person_quiet`).
        if !simulate && session.person_since(inputs) {
            return refuse("person_input");
        }
        if let Some(reason) =
            runtime::person_refusal(hooks.paused(), session.person_quiet(), simulate)
        {
            return refuse(reason);
        }
        if session.scope().is_some() && leaves_shared_app(command) {
            return refuse("other_app");
        }
        let (scene, front) = session.scene();
        match runtime::act_refusal(&scene, Step::Pointer, None, false) {
            Some(Refusal::Refused(reason)) => return refuse(reason),
            Some(Refusal::Stale(reason)) => {
                return Some(runtime::act_reply(
                    id,
                    "stale_target",
                    Some(reason),
                    helper_time(),
                ));
            }
            None => {}
        }
        // A password field in front (or a focus that cannot be read): no window of it moves.
        if scene.secure_input {
            return refuse("secure_input");
        }
        let Some(front) = front.filter(|f| f.hwnd == seen.hwnd && f.pid == seen.pid) else {
            return Some(runtime::act_reply(
                id,
                "stale_target",
                Some("front_changed"),
                helper_time(),
            ));
        };
        let person = Person {
            hooks: &hooks,
            baseline: inputs,
            approved: session.approval().map(|a| a.presses),
        };
        let (outcome, reason) = match verb {
            "arrange" => arrange(session, command, &display, &front, &person, simulate),
            "window" => match command
                .get("action")
                .and_then(Value::as_str)
                .and_then(WindowAction::parse)
            {
                Some(action) => window(session, action, &front, &person, simulate),
                None => ("refused", Some("bad_request")),
            },
            "place" => place(session, command, &display, &front, &person, simulate),
            _ => return Some(runtime::error(id, "act", "unsupported")),
        };
        Some(runtime::act_reply(id, outcome, reason, helper_time()))
    }

    fn arrange(
        session: &Session,
        command: &Value,
        display: &Display,
        front: &Front,
        person: &Person<'_>,
        simulate: bool,
    ) -> Outcome {
        let Some(layout) = command
            .get("layout")
            .and_then(Value::as_str)
            .and_then(Layout::parse)
        else {
            return ("refused", Some("bad_request"));
        };
        let names: Vec<&str> = command
            .get("apps")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        let area = display.work;
        if area.is_empty() {
            return ("stale_target", None);
        }
        let rows = winlist::rows();
        let Some(front_row) = rows.iter().find(|r| r.hwnd == front.hwnd) else {
            return ("refused", Some("layout_windows"));
        };
        // A pair needs two running apps the person named, each unambiguous, one of them in
        // front. Never a background window picked by its title or z-order.
        let mut apps: Vec<&str> = Vec::new();
        if layout == Layout::Pair {
            // The name each app on screen gives itself, read once per process: a pair moves
            // only windows on screen, and fewer reads keep the split quick.
            let shown: Vec<&Row> = rows.iter().filter(|r| r.facts.on_screen()).collect();
            let mut own: HashMap<u32, String> = HashMap::new();
            for r in &shown {
                own.entry(r.pid)
                    .or_insert_with(|| winlist::friendly_name(r.pid, &r.app));
            }
            for name in &names {
                if winlist::names_denied_app(name) {
                    return ("refused", Some("denied_app"));
                }
                let mut matched: Vec<&str> = shown
                    .iter()
                    .filter(|r| {
                        let called = own.get(&r.pid).map_or("", String::as_str);
                        winlist::names_running_app(name, called, &r.app)
                    })
                    .map(|r| r.app.as_str())
                    .collect();
                matched.sort_unstable();
                matched.dedup();
                if matched.len() != 1 {
                    return ("refused", Some("layout_windows"));
                }
                apps.push(matched[0]);
            }
        } else {
            apps.push(&front_row.app);
        }
        let distinct = apps.len() < 2 || apps[0] != apps[1];
        if !distinct || !apps.contains(&front_row.app.as_str()) {
            return ("refused", Some("layout_windows"));
        }
        let mut tiles = Vec::new();
        for (app, goal) in apps.iter().zip(layout.frames(area)) {
            let windows: Vec<&Row> = rows.iter().filter(|r| r.app == *app).collect();
            let row = if *app == front_row.app {
                front_row
            } else {
                match windows.first() {
                    Some(r) => *r,
                    None => return ("refused", Some("layout_windows")),
                }
            };
            if let Some(reason) = denied(session, row) {
                return ("refused", Some(reason));
            }
            if layout == Layout::Pair && windows.len() != 1 {
                return ("refused", Some("layout_windows"));
            }
            if !row.facts.on_screen() {
                return ("refused", Some("layout_windows"));
            }
            if elevated(row) {
                return ("refused", Some("elevated_target"));
            }
            if !row.facts.resizable() || !inside(&row.facts.bounds, &display.bounds.outset(SAME_PX))
            {
                return ("refused", Some("layout_windows"));
            }
            tiles.push(Tile {
                hwnd: row.hwnd,
                window_pid: row.window_pid,
                frame: row.facts.bounds,
                goal,
            });
        }
        if simulate {
            return ("done", Some("would_arrange"));
        }
        tile(session, &tiles, front.hwnd, person, false)
    }

    fn place(
        session: &Session,
        command: &Value,
        display: &Display,
        front: &Front,
        person: &Person<'_>,
        simulate: bool,
    ) -> Outcome {
        let Some(targets) = place_targets(command) else {
            return ("refused", Some("layout_windows"));
        };
        let monitors = displays::list();
        let bounds: Vec<Rect> = monitors.iter().map(|d| d.bounds).collect();
        let rows = winlist::rows();
        let mut tiles: Vec<Tile> = Vec::new();
        for target in &targets {
            if protocol::is_denied_windows_app(&target.app) {
                return ("refused", Some("denied_app"));
            }
            if protocol::is_windows_terminal_app(&target.app) {
                return ("refused", Some("terminal"));
            }
            let windows: Vec<&Row> = rows.iter().filter(|r| r.app == target.app).collect();
            if windows.is_empty() {
                return ("refused", Some("layout_not_running"));
            }
            let row = match &target.title {
                Some(wanted) => {
                    let named: Vec<&&Row> = windows
                        .iter()
                        .filter(|r| r.facts.on_screen())
                        .filter(|r| {
                            winlist::title(r.hwnd)
                                .to_lowercase()
                                .contains(wanted.as_str())
                        })
                        .collect();
                    if named.len() != 1 {
                        return ("refused", Some("layout_windows"));
                    }
                    *named[0]
                }
                None => match winlist::foremost(&rows, &target.app) {
                    Some(r) => r,
                    None => return ("refused", Some("layout_windows")),
                },
            };
            if let Some(reason) = denied(session, row) {
                return ("refused", Some(reason));
            }
            if elevated(row) {
                return ("refused", Some("elevated_target"));
            }
            let frame = row.facts.bounds;
            // The window is on the observed display, as `arrange` requires, and moved once.
            if !row.facts.on_screen()
                || !row.facts.resizable()
                || !inside(&frame, &display.bounds.outset(SAME_PX))
                || tiles.iter().any(|t| t.hwnd == row.hwnd)
            {
                return ("refused", Some("layout_windows"));
            }
            let Some(here) = display_of(&frame, &bounds) else {
                return ("refused", Some("layout_windows"));
            };
            let Some(there) = display_index(target.display, here, &bounds) else {
                return ("refused", Some("layout_windows"));
            };
            let fractions = match target.slot {
                Slot::Part(f) => f,
                Slot::Same => keep(frame, monitors[here].work),
            };
            tiles.push(Tile {
                hwnd: row.hwnd,
                window_pid: row.window_pid,
                frame,
                goal: slot_rect(fractions, monitors[there].work),
            });
        }
        // Goal frames that overlap on one display are refused whole, `same` slots included.
        for (i, a) in tiles.iter().enumerate() {
            if tiles[i + 1..]
                .iter()
                .any(|b| goals_overlap(&a.goal, &b.goal))
            {
                return ("refused", Some("layout_overlap"));
            }
        }
        if simulate {
            return ("done", Some("would_place"));
        }
        tile(session, &tiles, front.hwnd, person, true)
    }

    /// Writes every tile, checking identity, the front window, a cancel and the person before
    /// each write, then reads every frame back, checking the cancel and the person again on
    /// every read and before every write again. `clamp_ok`: a frame the app's minimum size
    /// clamped counts (`place`).
    fn tile(
        session: &Session,
        tiles: &[Tile],
        front: isize,
        person: &Person<'_>,
        clamp_ok: bool,
    ) -> Outcome {
        let mut attempted = false;
        let gone = |attempted: bool| -> Outcome {
            if attempted {
                ("unknown_effect", Some("layout_changed"))
            } else {
                ("stale_target", None)
            }
        };
        let mut wrote: Vec<Option<Instant>> = vec![None; tiles.len()];
        // Each window's frame just before its write, and whether it moved since.
        let mut before: Vec<Rect> = tiles.iter().map(|t| t.frame).collect();
        let mut moved = vec![false; tiles.len()];
        for (i, t) in tiles.iter().enumerate() {
            let Some(now) = current(t.hwnd, t.window_pid, front) else {
                return gone(attempted);
            };
            if !matches(&now.visible, &t.frame, SAME_PX) {
                return gone(attempted);
            }
            if !now.zoomed && matches(&now.visible, &t.goal, EXACT_PX) {
                continue;
            }
            if session.cancelled() {
                return if attempted {
                    ("unknown_effect", Some("changed_between_steps"))
                } else {
                    ("stopped", None)
                };
            }
            if let Some(stop) = person.moved_in(attempted) {
                return stop;
            }
            let mut frame = now.visible;
            if now.zoomed {
                // A maximized window keeps its maximized state through a move: restore it first,
                // without bringing it forward.
                if !show(t.hwnd, SW_SHOWNOACTIVATE) {
                    return gone(attempted);
                }
                attempted = true;
                let until = Instant::now() + Duration::from_millis(300);
                while zoomed(t.hwnd) {
                    if session.cancelled() || Instant::now() >= until {
                        return ("unknown_effect", Some("layout_unverified"));
                    }
                    if let Some(stop) = person.moved_in(true) {
                        return stop;
                    }
                    std::thread::sleep(POLL);
                }
                // The restore took time: a cancel, the window itself (closed, its handle
                // reused) and the window in front are read again before the move.
                if session.cancelled() {
                    return ("unknown_effect", Some("changed_between_steps"));
                }
                let Some(restored) = current(t.hwnd, t.window_pid, front) else {
                    return gone(true);
                };
                frame = restored.visible;
                if let Some(stop) = person.moved_in(true) {
                    return stop;
                }
            }
            before[i] = frame;
            if !set_frame(t.hwnd, t.goal) {
                return if attempted {
                    ("unknown_effect", Some("event_failed"))
                } else {
                    ("refused", Some("event_failed"))
                };
            }
            attempted = true;
            wrote[i] = Some(Instant::now());
        }
        let end = Instant::now() + TILE_WITHIN;
        let mut last: Vec<Option<Rect>> = vec![None; tiles.len()];
        let mut fixes = vec![0u8; tiles.len()];
        loop {
            if session.cancelled() {
                return ("unknown_effect", Some("cancelled"));
            }
            if let Some(stop) = person.moved_in(attempted) {
                return stop;
            }
            let mut all = true;
            let mut clamped = false;
            for (i, t) in tiles.iter().enumerate() {
                match current(t.hwnd, t.window_pid, front).filter(|r| !r.zoomed) {
                    Some(r) => {
                        moved[i] |= wrote[i].is_some() && r.visible != before[i];
                        let stable = last[i] == Some(r.visible);
                        let exact = matches(&r.visible, &t.goal, EXACT_PX);
                        // An unmoved frame may only mean the write has not landed yet.
                        let answered = wrote[i]
                            .is_none_or(|w| landed(&r.visible, &before[i], moved[i], w.elapsed()));
                        if !exact
                            && clamp_ok
                            && stable
                            && answered
                            && clamped_fits(&r.visible, &t.goal)
                        {
                            clamped = true;
                        } else if !exact {
                            all = false;
                            let settled = wrote[i].is_none_or(|w| w.elapsed() >= SETTLE);
                            if stable && settled && fixes[i] < 2 {
                                if let Some(stop) = person.moved_in(attempted) {
                                    return stop;
                                }
                                if set_frame(t.hwnd, t.goal) {
                                    fixes[i] += 1;
                                    attempted = true;
                                    if wrote[i].is_none() {
                                        before[i] = r.visible;
                                    }
                                    wrote[i] = Some(Instant::now());
                                }
                            }
                        }
                        last[i] = Some(r.visible);
                    }
                    None => {
                        all = false;
                        last[i] = None;
                    }
                }
            }
            if all {
                return ("done", clamped.then_some("layout_clamped"));
            }
            if Instant::now() >= end {
                return ("unknown_effect", Some("layout_unverified"));
            }
            std::thread::sleep(POLL);
        }
    }

    fn window(
        session: &Session,
        action: WindowAction,
        front: &Front,
        person: &Person<'_>,
        simulate: bool,
    ) -> Outcome {
        let rows = winlist::rows();
        // The window in front only, never a background one or one picked by its title.
        let Some(row) = rows.iter().find(|r| r.hwnd == front.hwnd) else {
            return ("refused", Some("no_window"));
        };
        if let Some(reason) = denied(session, row) {
            return ("refused", Some(reason));
        }
        if !row.facts.on_screen() {
            return ("refused", Some("no_window"));
        }
        if elevated(row) {
            return ("refused", Some("elevated_target"));
        }
        let Some(work) = work_of(row.hwnd) else {
            return ("stale_target", None);
        };
        let state = State {
            frame: row.facts.bounds,
            maximized: row.facts.zoomed,
            resizable: row.facts.resizable(),
            can_maximize: row.facts.can_maximize(),
        };
        let last = recalled(row.hwnd, row.window_pid);
        let step = plan(action, &state, work, last.as_ref());
        match step {
            Plan::Finish(reason) => return ("done", reason),
            Plan::Refuse(reason) => return ("refused", Some(reason)),
            _ => {}
        }
        if simulate {
            return ("done", Some("would_window"));
        }
        if session.cancelled() {
            return ("stopped", None);
        }
        if let Some(stop) = person.moved_in(false) {
            return stop;
        }
        let (outcome, reason, measured) = run(session, row, &step, &state, work, action, person);
        record(
            row.hwnd,
            row.window_pid,
            remember(action, &step, outcome, state.frame, measured, last),
        );
        (outcome, reason)
    }

    /// Posts one `window` step and reads it back: maximized and restored windows must hold one
    /// frame for two reads, a frame must reach its goal within 1 px (or stop within the
    /// rounding, or at an app's limit for `bigger` and `smaller`, never unmoved). The cancel and
    /// the person are read on every read and before the one write again.
    fn run(
        session: &Session,
        row: &Row,
        step: &Plan,
        before: &State,
        work: Rect,
        action: WindowAction,
        person: &Person<'_>,
    ) -> (&'static str, Option<&'static str>, Option<Rect>) {
        let window = row.hwnd;
        let (within, posted, note) = match *step {
            Plan::Maximize => (MAXIMIZE_WITHIN, show(window, SW_MAXIMIZE), None),
            Plan::Restore => (MAXIMIZE_WITHIN, show(window, SW_RESTORE), None),
            Plan::Frame(goal, note) => (FRAME_WITHIN, set_frame(window, goal), note),
            Plan::Finish(reason) => return ("done", reason, None),
            Plan::Refuse(reason) => return ("refused", Some(reason), None),
        };
        if !posted {
            return ("refused", Some("event_failed"), None);
        }
        let stepped = matches!(action, WindowAction::Bigger | WindowAction::Smaller);
        let wrote = Instant::now();
        let end = wrote + within;
        let mut previous: Option<Rect> = None;
        let mut fixed = false;
        loop {
            if session.cancelled() {
                return ("unknown_effect", Some("cancelled"), None);
            }
            if let Some((outcome, reason)) = person.moved_in(true) {
                return (outcome, reason, None);
            }
            match current(window, row.window_pid, window) {
                Some(r) => {
                    let stable = previous == Some(r.visible);
                    let done = match *step {
                        Plan::Maximize => r.zoomed && stable && covers(&r.visible, &work),
                        Plan::Restore => !r.zoomed && stable,
                        Plan::Frame(goal, _) => {
                            !r.zoomed
                                && (matches(&r.visible, &goal, EXACT_PX)
                                    || (stable
                                        && accepts(&r.visible, &goal, &before.frame, stepped)))
                        }
                        _ => false,
                    };
                    if done {
                        return ("done", note, Some(r.visible));
                    }
                    if let Plan::Frame(goal, _) = *step
                        && stable
                        && !fixed
                        && !r.zoomed
                        && wrote.elapsed() >= SETTLE
                    {
                        if let Some((outcome, reason)) = person.moved_in(true) {
                            return (outcome, reason, None);
                        }
                        fixed = set_frame(window, goal);
                    }
                    previous = Some(r.visible);
                }
                None => previous = None,
            }
            if Instant::now() >= end {
                return ("unknown_effect", Some("layout_unverified"), None);
            }
            std::thread::sleep(POLL);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{self, Platform};
    use serde_json::json;

    fn area() -> Rect {
        // A 1024 by 768 display with a 48 px taskbar at the bottom.
        Rect::new(0, 0, 1024, 720)
    }

    #[test]
    fn halves_meet_exactly() {
        let (l, r) = halves(area());
        assert_eq!(l, Rect::new(0, 0, 512, 720));
        assert_eq!(r, Rect::new(512, 0, 512, 720));
        // An odd width gives the right half the extra pixel; a monitor left of the primary too.
        let (l, r) = halves(Rect::new(-1921, 0, 1921, 1040));
        assert_eq!((l.left, l.right, r.left, r.right), (-1921, -961, -961, 0));
        assert_eq!(l.right, r.left);
        assert_eq!(
            Layout::Pair.frames(area()),
            vec![halves(area()).0, halves(area()).1]
        );
        assert_eq!(Layout::Fill.frames(area()), vec![area()]);
        assert_eq!(Layout::Right.frames(area()), vec![halves(area()).1]);
        assert_eq!(Layout::parse("pair"), Some(Layout::Pair));
        assert_eq!(Layout::parse("drag"), None);
    }

    #[test]
    fn quarters_and_thirds_tile_without_gaps() {
        let a = Rect::new(0, 0, 1025, 721);
        let part = |name: &str| match Slot::parse(&json!(name)) {
            Some(Slot::Part(f)) => slot_rect(f, a),
            other => panic!("{name}: {other:?}"),
        };
        let (tl, tr, bl, br) = (
            part("top-left"),
            part("top-right"),
            part("bottom-left"),
            part("bottom-right"),
        );
        assert_eq!(
            tl,
            Rect {
                left: 0,
                top: 0,
                right: 512,
                bottom: 360
            }
        );
        assert_eq!(tl.right, tr.left);
        assert_eq!(tl.bottom, bl.top);
        assert_eq!(
            br,
            Rect {
                left: 512,
                top: 360,
                right: 1025,
                bottom: 721
            }
        );
        assert_eq!(tl.area() + tr.area() + bl.area() + br.area(), a.area());
        let (l, m, r) = (
            part("left-third"),
            part("middle-third"),
            part("right-third"),
        );
        assert_eq!((l.right, m.right, r.right), (341, 683, 1025));
        assert_eq!((m.left, r.left), (l.right, m.right));
        // Percentages and the far edge.
        let pct = Slot::parse(&json!({"x": 25, "y": 0, "w": 75, "h": 100})).unwrap();
        let Slot::Part(f) = pct else { panic!() };
        assert_eq!(
            slot_rect(f, a),
            Rect {
                left: 256,
                top: 0,
                right: 1025,
                bottom: 721
            }
        );
        assert_eq!(Slot::parse(&json!("same")), Some(Slot::Same));
        assert_eq!(Slot::parse(&json!("diagonal")), None);
    }

    #[test]
    fn every_slot_is_one_the_protocol_reads() {
        for (name, _) in SLOTS {
            let line = format!(
                r#"{{"id":1,"op":"act","obs":"o1","command":{{"verb":"place","targets":[{{"bundleId":"notepad.exe","title":null,"slot":"{name}","display":"same"}}]}},"dryRun":false}}"#
            );
            assert!(
                protocol::parse_request(&line, Platform::Windows).is_some(),
                "{name}"
            );
        }
        assert_eq!(SLOTS.len(), 17);
    }

    #[test]
    fn the_invisible_border_is_put_back_around_the_goal() {
        // Windows 11 at 100 %: 7 px left, right and bottom, none on top.
        let window = Rect::new(93, 120, 654, 427);
        let visible = Rect::new(100, 120, 640, 420);
        let b = borders(window, visible);
        assert_eq!(
            b,
            Borders {
                left: 7,
                top: 0,
                right: 7,
                bottom: 7
            }
        );
        let goal = Rect::new(0, 0, 512, 720);
        let w = window_rect(goal, b);
        assert_eq!(
            w,
            Rect {
                left: -7,
                top: 0,
                right: 519,
                bottom: 727
            }
        );
        // The visible frame of that rectangle is the goal again.
        let back = Rect {
            left: w.left + b.left,
            top: w.top + b.top,
            right: w.right - b.right,
            bottom: w.bottom - b.bottom,
        };
        assert_eq!(back, goal);
        // No DWM: no border; a nonsense frame gives none either.
        assert_eq!(borders(window, window), Borders::default());
        assert_eq!(borders(visible, window), Borders::default());
    }

    #[test]
    fn tolerance_and_clamping() {
        let goal = Rect::new(0, 0, 512, 360);
        assert!(matches(&Rect::new(1, 0, 511, 361), &goal, EXACT_PX));
        assert!(!matches(&Rect::new(2, 0, 510, 360), &goal, EXACT_PX));
        // Clamped by a minimum size: inside its slot and covering 90 %.
        assert!(clamped_fits(&Rect::new(0, 0, 512, 330), &goal));
        assert!(!clamped_fits(&Rect::new(0, 0, 512, 300), &goal));
        assert!(
            !clamped_fits(&Rect::new(0, 0, 530, 360), &goal),
            "spills out"
        );
        assert!(covers(&Rect::new(0, 0, 1024, 720), &area()));
        assert!(!covers(&Rect::new(0, 0, 512, 720), &area()));
        assert!(inside(&goal, &area()));
        assert!(!inside(&Rect::new(-1, 0, 10, 10), &area()));
    }

    #[test]
    fn displays_in_display_n_order() {
        // Primary first in the list; a second display to its left.
        let shown = [Rect::new(0, 0, 1920, 1080), Rect::new(-1280, 0, 1280, 1024)];
        assert_eq!(display_index(PlaceDisplay::Same, 0, &shown), Some(0));
        assert_eq!(display_index(PlaceDisplay::Main, 1, &shown), Some(0));
        assert_eq!(display_index(PlaceDisplay::Other, 0, &shown), Some(1));
        assert_eq!(display_index(PlaceDisplay::Other, 1, &shown), Some(0));
        assert_eq!(display_index(PlaceDisplay::Index(1), 0, &shown), Some(1));
        assert_eq!(display_index(PlaceDisplay::Index(2), 0, &shown), Some(0));
        assert_eq!(display_index(PlaceDisplay::Index(3), 0, &shown), None);
        assert_eq!(display_index(PlaceDisplay::Other, 0, &shown[..1]), None);
        assert_eq!(display_index(PlaceDisplay::Same, 5, &shown), None);
        assert_eq!(display_of(&Rect::new(-1000, 10, 500, 500), &shown), Some(1));
        assert_eq!(
            display_of(&Rect::new(-100, 10, 500, 500), &shown),
            None,
            "spans two"
        );
        assert_eq!(PlaceDisplay::parse(&json!(2)), Some(PlaceDisplay::Index(2)));
        assert_eq!(PlaceDisplay::parse(&json!(17)), None);
        assert_eq!(
            PlaceDisplay::parse(&json!("other")),
            Some(PlaceDisplay::Other)
        );
    }

    #[test]
    fn same_keeps_the_window_place_on_another_display() {
        let from = Rect::new(0, 0, 1000, 800);
        let f = keep(Rect::new(250, 200, 500, 400), from);
        assert_eq!(f, [0.25, 0.25, 0.5, 0.5]);
        let to = Rect::new(1000, 0, 2000, 1600);
        assert_eq!(slot_rect(f, to), Rect::new(1500, 400, 1000, 800));
        // Off the area: clamped into it, at least a tenth.
        let f = keep(Rect::new(-50, 790, 20, 20), from);
        assert_eq!(f[0], 0.0);
        assert!(f[1] + f[3] <= 1.0 + 1e-9 && f[2] >= 0.1 - 1e-9);
    }

    #[test]
    fn overlapping_goals_are_refused() {
        let (l, r) = halves(area());
        assert!(!goals_overlap(&l, &r), "neighbours share an edge only");
        assert!(goals_overlap(&l, &Rect::new(400, 0, 400, 720)));
        assert!(
            !goals_overlap(&Rect::new(0, 0, 1, 1), &l),
            "too small to overlap"
        );
    }

    #[test]
    fn place_targets_read_the_wire() {
        let command = json!({"verb": "place", "targets": [
            {"bundleId": "Notepad.exe", "title": "  Notes  ", "slot": "top-left", "display": "same"},
            {"bundleId": "msedge.exe", "title": null, "slot": {"x": 50, "y": 0, "w": 50, "h": 50}, "display": 2},
        ]});
        let t = place_targets(&command).unwrap();
        assert_eq!(t[0].app, "notepad.exe");
        assert_eq!(t[0].title.as_deref(), Some("notes"));
        assert_eq!(t[1].title, None);
        assert_eq!(t[1].display, PlaceDisplay::Index(2));
        assert_eq!(t[1].slot, Slot::Part([0.5, 0.0, 0.5, 0.5]));
        let five = json!({"verb": "place", "targets": vec![command["targets"][1].clone(); 5]});
        assert!(place_targets(&five).is_none());
        assert!(leaves_shared_app(&command));
        assert!(leaves_shared_app(
            &json!({"verb": "arrange", "layout": "pair", "apps": ["A", "B"]})
        ));
        assert!(!leaves_shared_app(
            &json!({"verb": "arrange", "layout": "left", "apps": []})
        ));
        assert!(!leaves_shared_app(
            &json!({"verb": "window", "action": "full"})
        ));
    }

    fn state(frame: Rect) -> State {
        State {
            frame,
            maximized: false,
            resizable: true,
            can_maximize: true,
        }
    }

    #[test]
    fn window_plans() {
        let work = area();
        let s = state(Rect::new(100, 100, 640, 420));
        assert_eq!(plan(WindowAction::Full, &s, work, None), Plan::Maximize);
        let max = State {
            maximized: true,
            ..s
        };
        assert_eq!(
            plan(WindowAction::Full, &max, work, None),
            Plan::Finish(Some("already_full"))
        );
        assert_eq!(plan(WindowAction::Exit, &max, work, None), Plan::Restore);
        assert_eq!(
            plan(WindowAction::Exit, &s, work, None),
            Plan::Finish(Some("not_full"))
        );
        assert_eq!(
            plan(WindowAction::Fill, &s, work, None),
            Plan::Frame(work, None)
        );
        assert_eq!(
            plan(WindowAction::Fill, &max, work, None),
            Plan::Finish(Some("already_filled"))
        );
        let no_max = State {
            can_maximize: false,
            ..s
        };
        assert_eq!(
            plan(WindowAction::Full, &no_max, work, None),
            Plan::Frame(work, Some("filled_instead"))
        );
        let fixed = State {
            can_maximize: false,
            resizable: false,
            ..s
        };
        assert_eq!(
            plan(WindowAction::Full, &fixed, work, None),
            Plan::Refuse("not_resizable")
        );
        assert_eq!(
            plan(WindowAction::Bigger, &max, work, None),
            Plan::Refuse("in_full_screen")
        );
        let Plan::Frame(bigger, None) = plan(WindowAction::Bigger, &s, work, None) else {
            panic!()
        };
        assert_eq!((bigger.width(), bigger.height()), (736, 483));
        let full = state(work);
        assert_eq!(
            plan(WindowAction::Bigger, &full, work, None),
            Plan::Refuse("at_largest")
        );
        let small = state(Rect::new(0, 0, 300, 200));
        assert_eq!(
            plan(WindowAction::Smaller, &small, work, None),
            Plan::Refuse("at_smallest")
        );
        assert_eq!(
            plan(WindowAction::Restore, &s, work, None),
            Plan::Refuse("nothing_to_restore")
        );
    }

    #[test]
    fn restore_puts_back_only_persi_s_own_change() {
        let work = area();
        let before = Rect::new(100, 100, 640, 420);
        let set = Rect::new(0, 0, 1024, 720);
        let changed = Change {
            before,
            set: Some(set),
        };
        assert_eq!(
            plan(WindowAction::Restore, &state(set), work, Some(&changed)),
            Plan::Frame(before, None)
        );
        assert_eq!(
            plan(
                WindowAction::Restore,
                &state(Rect::new(5, 5, 900, 600)),
                work,
                Some(&changed)
            ),
            Plan::Refuse("restore_changed")
        );
        let maximized = Change { before, set: None };
        let max = State {
            maximized: true,
            ..state(set)
        };
        assert_eq!(
            plan(WindowAction::Restore, &max, work, Some(&maximized)),
            Plan::Restore
        );
        assert_eq!(
            plan(
                WindowAction::Restore,
                &state(before),
                work,
                Some(&maximized)
            ),
            Plan::Refuse("restore_changed")
        );
        // The memory.
        let m = remember(
            WindowAction::Full,
            &Plan::Maximize,
            "done",
            before,
            None,
            None,
        );
        assert_eq!(m, Some(maximized));
        assert_eq!(
            remember(WindowAction::Restore, &Plan::Restore, "done", set, None, m),
            None
        );
        assert_eq!(
            remember(
                WindowAction::Fill,
                &Plan::Frame(set, None),
                "done",
                before,
                Some(set),
                None
            ),
            Some(changed)
        );
        assert_eq!(
            remember(
                WindowAction::Restore,
                &Plan::Frame(before, None),
                "done",
                set,
                Some(before),
                Some(changed)
            ),
            None
        );
        // Anything unfinished keeps what was there.
        assert_eq!(
            remember(
                WindowAction::Fill,
                &Plan::Frame(set, None),
                "unknown_effect",
                before,
                None,
                Some(changed)
            ),
            Some(changed)
        );
    }

    #[test]
    fn steps_stay_inside_the_work_area_and_accept_app_limits() {
        let work = area();
        let g = resized(Rect::new(800, 600, 200, 100), true, work);
        assert!(inside(&g, &work), "{g:?}");
        let g = resized(Rect::new(0, 0, 1000, 700), true, work);
        assert_eq!(g, work);
        let g = resized(Rect::new(100, 100, 600, 400), false, work);
        assert_eq!((g.width(), g.height()), (522, 348));
        // An app that stops at its own limit, half the step or more: accepted when stepped.
        let before = Rect::new(100, 100, 600, 400);
        let goal = Rect::new(55, 70, 690, 460);
        assert!(accepts(
            &Rect::new(100, 100, 650, 430),
            &goal,
            &before,
            true
        ));
        assert!(!accepts(
            &Rect::new(100, 100, 610, 410),
            &goal,
            &before,
            true
        ));
        assert!(!accepts(
            &Rect::new(100, 100, 650, 430),
            &goal,
            &before,
            false
        ));
        assert!(
            accepts(&Rect::new(60, 75, 690, 460), &goal, &before, false),
            "rounding"
        );
    }

    #[test]
    fn an_unmoved_frame_is_never_the_answer_to_a_window_step() {
        let work = area();
        // A small window: its whole 15 % step lies inside the rounding.
        let before = Rect::new(300, 200, 300, 240);
        let Plan::Frame(goal, None) = plan(WindowAction::Bigger, &state(before), work, None) else {
            panic!()
        };
        assert!(matches(&before, &goal, ROUNDING_PX), "{goal:?}");
        assert!(!accepts(&before, &goal, &before, true), "not landed yet");
        assert!(!accepts(&before, &goal, &before, false));
        // Once it moved, the rounding and the app's limit count again.
        let landed_at = Rect::new(278, 182, 344, 276);
        assert!(accepts(&landed_at, &goal, &before, true));
        let smaller = plan(
            WindowAction::Smaller,
            &state(Rect::new(0, 0, 900, 600)),
            work,
            None,
        );
        let Plan::Frame(goal, None) = smaller else {
            panic!()
        };
        assert!(!accepts(
            &Rect::new(0, 0, 900, 600),
            &goal,
            &Rect::new(0, 0, 900, 600),
            true
        ));
    }

    #[test]
    fn a_clamped_place_waits_for_the_write_to_land() {
        let before = Rect::new(0, 0, 500, 700);
        let ms = Duration::from_millis;
        // Still the frame before the write: no answer yet, unless it moved or time passed.
        assert!(!landed(&before, &before, false, Duration::ZERO));
        assert!(!landed(&before, &before, false, UNMOVED_AFTER - ms(1)));
        assert!(landed(&before, &before, false, UNMOVED_AFTER));
        assert!(landed(&before, &before, true, Duration::ZERO));
        assert!(landed(&Rect::new(0, 0, 510, 700), &before, false, ms(8)));
        assert!(UNMOVED_AFTER < TILE_WITHIN && SETTLE < UNMOVED_AFTER);
    }

    #[test]
    fn the_person_stops_every_later_write() {
        assert_eq!(person_moved_in(false, 4, 4, true), None);
        assert_eq!(person_moved_in(false, 4, 4, false), None);
        assert_eq!(
            person_moved_in(false, 5, 4, false),
            Some(("refused", Some("person_input")))
        );
        assert_eq!(
            person_moved_in(false, 5, 4, true),
            Some(("unknown_effect", Some("person_input")))
        );
        assert_eq!(
            person_moved_in(true, 4, 4, false),
            Some(("refused", Some("paused")))
        );
        assert_eq!(
            person_moved_in(true, 5, 4, true),
            Some(("unknown_effect", Some("person_input")))
        );
        for (outcome, reason) in [
            person_moved_in(true, 4, 4, true).unwrap(),
            person_moved_in(false, 5, 4, false).unwrap(),
        ] {
            let v = json!({"id": 3, "op": "act", "outcome": outcome, "reason": reason, "t": 1.0});
            assert!(protocol::encode(&v, Platform::Windows).is_some(), "{v}");
        }
    }

    #[test]
    fn restore_memory_is_kept_per_window_and_process() {
        let change = Change {
            before: Rect::new(100, 100, 640, 420),
            set: None,
        };
        let mut memory = Changes::new();
        memory.record(0x2A4, 10, Some(change));
        assert_eq!(memory.recall(0x2A4, 10), Some(change));
        // The handle reused for another app's window recalls nothing.
        assert_eq!(memory.recall(0x2A4, 11), None);
        assert_eq!(memory.recall(0x2A8, 10), None);
        // A new change to that handle replaces the old one; `None` forgets it.
        memory.record(0x2A4, 11, Some(change));
        assert_eq!(memory.recall(0x2A4, 10), None);
        assert_eq!(memory.recall(0x2A4, 11), Some(change));
        memory.record(0x2A4, 11, None);
        assert_eq!(memory.recall(0x2A4, 11), None);
        // Bounded: the oldest go first.
        for h in 0..(Changes::KEEP as isize + 5) {
            memory.record(h, 1, Some(change));
        }
        assert_eq!(memory.recall(0, 1), None);
        assert_eq!(memory.recall(Changes::KEEP as isize + 4, 1), Some(change));
    }

    #[test]
    fn act_replies_pass_the_reader() {
        for (outcome, reason) in [
            ("done", None),
            ("done", Some("layout_clamped")),
            ("done", Some("would_place")),
            ("done", Some("already_full")),
            ("refused", Some("elevated_target")),
            ("refused", Some("layout_windows")),
            ("refused", Some("layout_not_running")),
            ("refused", Some("layout_overlap")),
            ("refused", Some("other_app")),
            ("stale_target", Some("front_changed")),
            ("unknown_effect", Some("layout_unverified")),
            ("unknown_effect", Some("changed_between_steps")),
        ] {
            let mut v = json!({"id": 3, "op": "act", "outcome": outcome, "t": 12.5});
            if let Some(r) = reason {
                v["reason"] = r.into();
            }
            assert!(protocol::encode(&v, Platform::Windows).is_some(), "{v}");
        }
    }
}
