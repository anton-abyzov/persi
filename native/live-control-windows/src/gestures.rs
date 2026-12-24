//! The `drag` and `draw` verbs and `hitTest` (design 5.1 rows drag, draw and hitTest; t83
//! contract 3.1, 3.2 and 5.1), the Windows twin of `AgentGesture` and `AgentGestureRun` in
//! native/live-control/LiveInput.swift.
//!
//! - **Plans.** A drag is a move to its start, 30 ms still, the button down, `holdMs` still, a
//!   6 px nudge, paced moves through `via` to the end, 120 ms still over the target and the up
//!   there. A draw is, per stroke, a move with the button up, 30 ms still, the down, paced moves
//!   at its speed and 20 ms still before the up. Moves are paced at 125 Hz on the constants of
//!   packages/shared/src/liveAgent/limits.ts, and every plan takes the time `gestureMs` gives
//!   (the shared `gesturePlans` rows).
//! - **Posting.** Every move, down and up is tagged SendInput through the session's ledger
//!   (`Input`), under the posting gate one step at a time, so a stop never waits for a whole
//!   gesture. Every down is in the held ledger until its up.
//! - **Interruptions.** A cancel, the stop, a takeover, the person's input, the secure desktop
//!   or the observed window leaving the front ends the gesture at once: the button is let go
//!   where the pointer is, and the act answers `unknown_effect` `released_mid_drag` (`stopped`
//!   when nothing was down yet). A drop that changed under the pointer backs out to where the
//!   stroke went down and lets go there (`drop_target_changed`).
//! - **Refusals.** Before any button goes down: a password field in front or under the point,
//!   an administrator window, a protected app, Persi, a terminal, another app's window, a
//!   control under a stroke, a captcha or a signature nearby, and the pill or a panel in the
//!   way. Each point is read with its whole UI Automation path up to its window (`gestureHit`
//!   and `gesturePathRefusal` on the Mac): a password field, a human check, a signature or an
//!   editor's integrated terminal anywhere on it refuses, and so does a control or a pressable
//!   element anywhere on it under a stroke. A point that cannot be read, or whose element is
//!   not proven to be the window's, refuses too: nothing unread passes.
//! - **Alt.** An Alt drag taps an unassigned key ([`MASK_VK`]) before it lets go, so the lone
//!   Alt release does not open the window's menu.
//! - **hitTest.** What is at one frame point, through `WindowFromPoint` and
//!   `IUIAutomation::ElementFromPoint`; a point on this helper's own windows, or one that cannot
//!   be read, answers for the window below them. Whether it is withheld is judged on that window
//!   and on the process that draws the element.
//!
//! The plans, the pacing and the outcomes ([`run`] over a [`Driver`]) are pure and tested on
//! every OS with a fake clock; posting and reading the screen are Windows only.
//!
//! Not served here: `waitChange` with `region` or `element` (`waitTarget`). It compares with
//! the screen before the act, which only the runtime keeps.

use serde_json::Value;

/// The hello capabilities this module serves on Windows: the `drag` and `draw` verbs and the
/// `hitTest` op, through runtime.rs. Not `waitTarget` (see the module comment). dispatch.rs
/// lists only what a module names here.
pub const CAPABILITIES: &[&str] = &["drag", "draw", "hitTest"];

// limits.ts
pub const GESTURE_HZ: f64 = 125.0;
/// One paced step.
pub const STEP_MS: f64 = 1000.0 / GESTURE_HZ;
pub const MAX_GESTURE_MS: f64 = 20_000.0;
pub const MAX_STROKES: usize = 64;
pub const MAX_STROKE_POINTS: usize = 4000;
pub const MIN_DRAW_SPEED: f64 = 100.0;
pub const MAX_DRAW_SPEED: f64 = 3000.0;
pub const TRAVEL_SPEED: f64 = 2400.0;
pub const DRAG_SPEED: f64 = 1200.0;
pub const MAX_DRAG_HOLD_MS: f64 = 3000.0;
pub const STROKE_DOWN_MS: f64 = 30.0;
pub const STROKE_UP_MS: f64 = 20.0;
pub const DRAG_END_MS: f64 = 120.0;
pub const DRAG_NUDGE_PX: f64 = 6.0;
pub const GESTURE_EASE_MS: f64 = 40.0;
pub const MIN_STROKE_PX: f64 = 8.0;

/// An unassigned virtual key (as AutoHotkey's menu mask key): tapped between an Alt drag's
/// Alt down and Alt up, it keeps a lone Alt release from opening the window's menu.
pub const MASK_VK: u16 = 0xE8;

/// The longest single sleep between two events: a hold of up to 3 s waits in slices this long
/// and checks for an interruption after each, so a stop or a cancel lets go within one slice.
pub const SLEEP_SLICE_MS: f64 = 20.0;
/// The pill or a panel this close to a gesture's box would take its events.
pub const COMPANION_MARGIN_PX: f64 = 48.0;

/// An act's outcome and its reason.
pub type Outcome = (&'static str, Option<&'static str>);

/// A stopped gesture that had a button down.
pub const MID_DRAG: &str = "released_mid_drag";
/// The drop changed under the pointer.
pub const DROP_CHANGED: &str = "drop_target_changed";
/// A button or key could not be let go: the session ends.
pub const RELEASE_FAILED: &str = "release_failed";

// ---------------------------------------------------------------------------------------------
// Commands and plans

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// The pointer moves with no button down.
    Move,
    Down,
    /// The pointer moves with the button down.
    Drag,
    Up,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Event {
    /// Ms from the first event.
    pub t: f64,
    pub kind: Kind,
    /// Frame pixels.
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Plan {
    pub events: Vec<Event>,
    /// The whole plan, rounded up to a millisecond.
    pub ms: f64,
}

impl Plan {
    pub fn downs(&self) -> usize {
        self.events.iter().filter(|e| e.kind == Kind::Down).count()
    }
}

/// What the drop must show, from the desktop's `hitTest` (`expect`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Expect {
    pub bundle_id: String,
    pub role: String,
    pub name: String,
}

/// A `drag` command in frame pixels.
#[derive(Clone, Debug, PartialEq)]
pub struct Drag {
    pub start: (f64, f64),
    pub end: (f64, f64),
    pub via: Vec<(f64, f64)>,
    /// `left`, `right` or `middle`.
    pub button: String,
    pub hold_ms: f64,
    pub ms: Option<f64>,
    /// `shift` and `alt`, held for the whole drag.
    pub mods: Vec<String>,
    pub expect: Option<Expect>,
}

/// A `draw` command in frame pixels.
#[derive(Clone, Debug, PartialEq)]
pub struct Draw {
    pub strokes: Vec<Vec<(f64, f64)>>,
    pub speed: f64,
    /// `handwrite` or `path`.
    pub source: String,
    pub chars: Option<u64>,
}

fn point(v: &Value) -> Option<(f64, f64)> {
    Some((v.get("x")?.as_f64()?, v.get("y")?.as_f64()?))
}

fn points(v: Option<&Value>) -> Option<Vec<(f64, f64)>> {
    v?.as_array()?.iter().map(point).collect()
}

impl Drag {
    /// The command as protocol.rs already read it; `None` for anything else.
    pub fn from_command(c: &Value) -> Option<Drag> {
        if c.get("verb")?.as_str()? != "drag" {
            return None;
        }
        let n = |k: &str| c.get(k).and_then(Value::as_f64);
        let expect = match c.get("expect") {
            None | Some(Value::Null) => None,
            Some(e) => Some(Expect {
                bundle_id: e.get("bundleId")?.as_str()?.to_string(),
                role: e.get("role")?.as_str()?.to_string(),
                name: e.get("name")?.as_str()?.to_string(),
            }),
        };
        Some(Drag {
            start: (n("x1")?, n("y1")?),
            end: (n("x2")?, n("y2")?),
            via: points(c.get("via"))?,
            button: c.get("button")?.as_str()?.to_string(),
            hold_ms: n("holdMs")?,
            ms: n("ms"),
            mods: c
                .get("mods")?
                .as_array()?
                .iter()
                .map(|m| m.as_str().map(str::to_string))
                .collect::<Option<_>>()?,
            expect,
        })
    }

    /// Every frame point of the drag.
    pub fn points(&self) -> Vec<(f64, f64)> {
        let mut out = vec![self.start];
        out.extend_from_slice(&self.via);
        out.push(self.end);
        out
    }
}

impl Draw {
    pub fn from_command(c: &Value) -> Option<Draw> {
        if c.get("verb")?.as_str()? != "draw" {
            return None;
        }
        Some(Draw {
            strokes: c
                .get("strokes")?
                .as_array()?
                .iter()
                .map(|s| points(Some(s)))
                .collect::<Option<_>>()?,
            speed: c.get("speed")?.as_f64()?,
            source: c.get("source")?.as_str()?.to_string(),
            chars: c.get("chars").and_then(Value::as_u64),
        })
    }

    pub fn points(&self) -> Vec<(f64, f64)> {
        self.strokes.iter().flatten().copied().collect()
    }
}

/// `Math.round`: halves go up.
fn js_round(v: f64) -> f64 {
    (v + 0.5).floor()
}

fn round1(v: f64) -> f64 {
    js_round(v * 10.0) / 10.0
}

fn dist(a: (f64, f64), b: (f64, f64)) -> f64 {
    (b.0 - a.0).hypot(b.1 - a.1)
}

pub fn length(poly: &[(f64, f64)]) -> f64 {
    poly.windows(2).map(|w| dist(w[0], w[1])).sum()
}

pub fn extent(poly: &[(f64, f64)]) -> f64 {
    let Some(&first) = poly.first() else {
        return 0.0;
    };
    let (mut x0, mut y0, mut x1, mut y1) = (first.0, first.1, first.0, first.1);
    for &(x, y) in poly {
        x0 = x0.min(x);
        y0 = y0.min(y);
        x1 = x1.max(x);
        y1 = y1.max(y);
    }
    (x1 - x0).max(y1 - y0)
}

/// `checkStrokes`: 1 to 64 strokes and at most 4000 points (`bad_request`), each at least
/// 8 px long and wide or tall (`use_click`).
pub fn strokes_refusal(strokes: &[Vec<(f64, f64)>]) -> Option<&'static str> {
    if strokes.is_empty() || strokes.len() > MAX_STROKES {
        return Some("bad_request");
    }
    if strokes
        .iter()
        .any(|s| s.len() < 2 || length(s) < MIN_STROKE_PX || extent(s) < MIN_STROKE_PX)
    {
        return Some("use_click");
    }
    if strokes.iter().map(Vec::len).sum::<usize>() > MAX_STROKE_POINTS {
        return Some("bad_request");
    }
    None
}

/// One event's point along `poly` per step: eased over `ease_ms` at both ends, even between.
pub fn timed_path(poly: &[(f64, f64)], speed: f64, ease_ms: f64) -> Vec<(f64, f64)> {
    let Some(&first) = poly.first() else {
        return Vec::new();
    };
    let full = speed / GESTURE_HZ;
    let total = length(poly);
    let ramp = 1f64.max(js_round(ease_ms / STEP_MS));
    let mut steps = Vec::new();
    let mut done = 0.0;
    for k in 0..100_000 {
        let up = 1f64.min((k as f64 + 1.0) / ramp);
        let left = total - done;
        let down = 1f64.min((left / full).ceil() / ramp);
        let step = left.min(full * 0.25f64.max(up.min(down)));
        if step <= 1e-6 {
            break;
        }
        steps.push(step);
        done += step;
    }
    let mut out = Vec::with_capacity(steps.len());
    let mut segment = 1;
    let mut pos = first;
    for step in steps {
        let mut need = step;
        while segment < poly.len() {
            let b = poly[segment];
            let d = dist(pos, b);
            if d >= need {
                pos = (
                    pos.0 + (b.0 - pos.0) * need / d,
                    pos.1 + (b.1 - pos.1) * need / d,
                );
                break;
            }
            need -= d;
            pos = b;
            segment += 1;
        }
        out.push((round1(pos.0), round1(pos.1)));
    }
    out
}

fn finish(events: Vec<Event>, t: f64) -> Plan {
    Plan {
        events,
        ms: (t - 1e-9).ceil(),
    }
}

/// `drawPlan`.
pub fn draw_plan(strokes: &[Vec<(f64, f64)>], speed: f64) -> Plan {
    let pace = speed.clamp(MIN_DRAW_SPEED, MAX_DRAW_SPEED);
    let mut events = Vec::new();
    let mut t = 0.0;
    let mut pen: Option<(f64, f64)> = None;
    for stroke in strokes {
        let Some(&first) = stroke.first() else {
            continue;
        };
        match pen {
            Some(from) => {
                for (x, y) in timed_path(&[from, first], TRAVEL_SPEED, 0.0) {
                    t += STEP_MS;
                    events.push(Event {
                        t,
                        kind: Kind::Move,
                        x,
                        y,
                    });
                }
            }
            None => events.push(Event {
                t,
                kind: Kind::Move,
                x: first.0,
                y: first.1,
            }),
        }
        t += STROKE_DOWN_MS;
        events.push(Event {
            t,
            kind: Kind::Down,
            x: first.0,
            y: first.1,
        });
        for (x, y) in timed_path(stroke, pace, GESTURE_EASE_MS) {
            t += STEP_MS;
            events.push(Event {
                t,
                kind: Kind::Drag,
                x,
                y,
            });
        }
        t += STROKE_UP_MS;
        let last = events[events.len() - 1];
        events.push(Event {
            t,
            kind: Kind::Up,
            x: last.x,
            y: last.y,
        });
        pen = Some((last.x, last.y));
    }
    finish(events, t)
}

/// `dragPlan`.
pub fn drag_plan(drag: &Drag) -> Plan {
    let (a, b) = (drag.start, drag.end);
    let mut events = vec![Event {
        t: 0.0,
        kind: Kind::Move,
        x: a.0,
        y: a.1,
    }];
    let mut t = STROKE_DOWN_MS;
    events.push(Event {
        t,
        kind: Kind::Down,
        x: a.0,
        y: a.1,
    });
    t += drag.hold_ms.clamp(0.0, MAX_DRAG_HOLD_MS);
    let next = drag.via.first().copied().unwrap_or(b);
    let gap = dist(a, next);
    let d = if gap == 0.0 { 1.0 } else { gap };
    let nudge = (
        round1(a.0 + (next.0 - a.0) / d * DRAG_NUDGE_PX),
        round1(a.1 + (next.1 - a.1) / d * DRAG_NUDGE_PX),
    );
    events.push(Event {
        t,
        kind: Kind::Drag,
        x: nudge.0,
        y: nudge.1,
    });
    let mut path = vec![nudge];
    path.extend_from_slice(&drag.via);
    path.push(b);
    let total = length(&path);
    let speed = match drag.ms {
        Some(ms) => (total / (ms / 1000.0)).clamp(MIN_DRAW_SPEED, MAX_DRAW_SPEED),
        None => DRAG_SPEED,
    };
    for (x, y) in timed_path(&path, speed, GESTURE_EASE_MS) {
        t += STEP_MS;
        events.push(Event {
            t,
            kind: Kind::Drag,
            x,
            y,
        });
    }
    let still = 2f64.max(js_round(DRAG_END_MS / STEP_MS)) as usize;
    for _ in 0..still {
        t += STEP_MS;
        events.push(Event {
            t,
            kind: Kind::Drag,
            x: b.0,
            y: b.1,
        });
    }
    events.push(Event {
        t,
        kind: Kind::Up,
        x: b.0,
        y: b.1,
    });
    finish(events, t)
}

/// Moves every planned point onto the frame: the shared plans aim a drag's 6 px nudge past its
/// next point (over the system drag threshold), which near an edge lands off the frame, and a
/// step rounded to 0.1 px can land on the frame's far edge. Off the frame the move would fail
/// after the button went down; on its nearest pixel it posts. Times and kinds stay as planned.
pub fn keep_in_frame(plan: &mut Plan, width: f64, height: f64) {
    let (right, bottom) = ((width - 0.1).max(0.0), (height - 0.1).max(0.0));
    for e in &mut plan.events {
        if !(0.0..width).contains(&e.x) {
            e.x = e.x.clamp(0.0, right);
        }
        if !(0.0..height).contains(&e.y) {
            e.y = e.y.clamp(0.0, bottom);
        }
    }
}

/// The box around frame points: left, top, width and height, each point a whole pixel.
pub fn bounding_box(points: &[(f64, f64)]) -> Option<(f64, f64, f64, f64)> {
    let &first = points.first()?;
    let (mut x0, mut y0, mut x1, mut y1) = (first.0, first.1, first.0, first.1);
    for &(x, y) in points {
        x0 = x0.min(x);
        y0 = y0.min(y);
        x1 = x1.max(x);
        y1 = y1.max(y);
    }
    Some((x0, y0, x1 - x0 + 1.0, y1 - y0 + 1.0))
}

// ---------------------------------------------------------------------------------------------
// Rules on what is under and near a gesture

/// The words of a name, lower case, curly apostrophes made straight: letters, digits and `'`.
fn words(name: &str) -> Vec<String> {
    name.to_lowercase()
        .replace(['\u{2018}', '\u{2019}'], "'")
        .split(|c: char| !(c.is_alphanumeric() || c == '\''))
        .filter(|w| !w.is_empty())
        .map(str::to_string)
        .collect()
}

fn has_phrase(words: &[String], phrase: &[&str]) -> bool {
    !phrase.is_empty()
        && words.len() >= phrase.len()
        && words
            .windows(phrase.len())
            .any(|w| w.iter().zip(phrase).all(|(a, b)| a == b))
}

fn position(words: &[String], phrase: &[&str]) -> Option<usize> {
    (0..=words.len().checked_sub(phrase.len())?).find(|&i| {
        words[i..i + phrase.len()]
            .iter()
            .zip(phrase)
            .all(|(a, b)| a == b)
    })
}

/// `humanCheck`: a captcha, "slide to verify" or another check that a person is there. Never
/// ours to pass.
pub fn human_check(names: &[&str]) -> bool {
    const PHRASES: &[&[&str]] = &[
        &["re", "captcha"],
        &["recaptcha"],
        &["h", "captcha"],
        &["hcaptcha"],
        &["captcha"],
        &["turnstile"],
        &["i'm", "not", "a", "robot"],
        &["im", "not", "a", "robot"],
        &["i", "am", "not", "a", "robot"],
        &["verify", "you're", "human"],
        &["verify", "you're", "a", "human"],
        &["verify", "you", "are", "human"],
        &["verify", "you", "are", "a", "human"],
        &["verify", "that", "you're", "human"],
        &["verify", "that", "you're", "a", "human"],
        &["verify", "that", "you", "are", "human"],
        &["verify", "that", "you", "are", "a", "human"],
        &["are", "you", "human"],
        &["are", "you", "a", "human"],
        &["slide", "to", "verify"],
        &["swipe", "to", "verify"],
        &["select", "all", "images"],
        &["select", "all", "the", "images"],
    ];
    names.iter().any(|name| {
        let w = words(name);
        PHRASES.iter().any(|p| has_phrase(&w, p))
            || (position(&w, &["press", "and", "hold"]).is_some()
                && w.iter().any(|x| x == "verify"))
    })
}

/// `signature`: a signature or initials, a legal act, so drawing there is the person's.
pub fn signature(names: &[&str]) -> bool {
    const PHRASES: &[&[&str]] = &[
        &["signature"],
        &["signatures"],
        &["sign", "here"],
        &["draw", "your", "signature"],
        &["adopt", "and", "sign"],
        &["initial", "here"],
        &["initials"],
        &["esign"],
        &["e", "sign"],
        &["esignature"],
        &["e", "signature"],
        &["docusign"],
        &["acrobat", "sign"],
        &["dropbox", "sign"],
        &["fill", "and", "sign"],
        &["fill", "sign"],
    ];
    names.iter().any(|name| {
        let w = words(name);
        PHRASES.iter().any(|p| has_phrase(&w, p))
    })
}

/// Text fields, as `LiveElements.textRoles`.
pub fn is_text_role(role: &str) -> bool {
    matches!(
        role,
        "AXTextField" | "AXTextArea" | "AXComboBox" | "AXSearchField"
    )
}

/// Controls a Space or Return activates, as `LiveElements.controlRoles`.
pub fn is_control_role(role: &str) -> bool {
    matches!(
        role,
        "AXButton"
            | "AXCheckBox"
            | "AXRadioButton"
            | "AXPopUpButton"
            | "AXMenuButton"
            | "AXLink"
            | "AXMenuItem"
            | "AXMenuBarItem"
            | "AXDisclosureTriangle"
            | "AXSwitch"
            | "AXTab"
            | "AXSlider"
            | "AXIncrementor"
    )
}

/// A stroke may not start or end on a control or a field (`drawOnControl`).
pub fn draw_on_control(role: &str) -> bool {
    is_control_role(role) || is_text_role(role)
}

/// A control that a mouse up inside presses (`pressesOnUp`): a drag that starts and ends on one
/// such control is a click on it.
pub fn presses_on_up(role: &str) -> bool {
    let r = role.to_lowercase();
    [
        "button",
        "link",
        "menuitem",
        "checkbox",
        "radio",
        "popup",
        "disclosure",
    ]
    .iter()
    .any(|k| r.contains(k))
        || r.ends_with("tab")
}

/// Editors with an integrated terminal (`WINDOWS_TERMINAL_HOST_APP_IDS` in safetyRules.ts).
pub const WINDOWS_TERMINAL_HOST_APP_IDS: &[&str] = &[
    "code.exe",
    "code---insiders.exe",
    "vscodium.exe",
    "cursor.exe",
    "windsurf.exe",
];

/// File managers: a stroke there moves files.
pub const WINDOWS_FILE_MANAGER_APP_IDS: &[&str] = &["explorer.exe"];

/// Why a draw may not run in the app in front, or `None` (`drawAppRefusal`): in a terminal or
/// an editor with one, a stroke is a chain of clicks and a paste; in a file manager it moves
/// files.
pub fn draw_app_refusal(app: &str) -> Option<&'static str> {
    let app = app.to_lowercase();
    if crate::protocol::is_windows_terminal_app(&app)
        || WINDOWS_TERMINAL_HOST_APP_IDS.contains(&app.as_str())
    {
        return Some("terminal");
    }
    WINDOWS_FILE_MANAGER_APP_IDS
        .contains(&app.as_str())
        .then_some("draw_moves_files")
}

/// The drop shows what the desktop's `hitTest` saw: the same app, role and name.
pub fn drop_matches(expect: &Expect, bundle_id: &str, role: &str, name: &str) -> bool {
    expect.bundle_id.eq_ignore_ascii_case(bundle_id) && expect.role == role && expect.name == name
}

/// Whether a box (left, top, width, height) plus [`COMPANION_MARGIN_PX`] meets any of these
/// clickable rectangles (`companionBlocks`).
pub fn companion_blocks(gesture: (f64, f64, f64, f64), clickable: &[(f64, f64, f64, f64)]) -> bool {
    let m = COMPANION_MARGIN_PX;
    let (l, t, r, b) = (
        gesture.0 - m,
        gesture.1 - m,
        gesture.0 + gesture.2 + m,
        gesture.1 + gesture.3 + m,
    );
    clickable
        .iter()
        .any(|&(x, y, w, h)| w > 0.0 && h > 0.0 && x < r && x + w > l && y < b && y + h > t)
}

/// Editors with an integrated terminal: a drop or a stroke there may land in it.
pub fn is_terminal_host(app: &str) -> bool {
    WINDOWS_TERMINAL_HOST_APP_IDS.contains(&app.to_lowercase().as_str())
}

/// `isTerminalElement`: a role that names a terminal, or the word "terminal" in a name (an
/// editor's integrated terminal reads "Terminal 1, pwsh").
pub fn is_terminal_element(role: &str, name: &str) -> bool {
    if role.to_lowercase().contains("terminal") {
        return true;
    }
    let lower = name.to_lowercase();
    let word = |c: Option<char>| c.is_some_and(|c| c.is_alphanumeric() || c == '_');
    lower.match_indices("terminal").any(|(i, m)| {
        !word(lower[..i].chars().next_back()) && !word(lower[i + m.len()..].chars().next())
    })
}

/// One element on the path from what is at a point up to its top-level window, nearest first.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PathNode {
    pub role: String,
    /// Empty for a password field.
    pub name: String,
    /// A password field; one whose kind cannot be read counts as one.
    pub secure: bool,
    /// It takes a press (UI Automation Invoke): a link's text sits inside one.
    pub pressable: bool,
}

/// `gesturePathRefusal`: the whole path under a gesture's point or a drop, nearest first. Nothing
/// unreadable (`unknown_target`), no password field, no human check, no signature, and in an
/// editor with a terminal no integrated terminal anywhere on it.
pub fn path_refusal(path: Option<&[PathNode]>, terminal_host: bool) -> Option<&'static str> {
    let Some(path) = path.filter(|p| !p.is_empty()) else {
        return Some("unknown_target");
    };
    if path.iter().any(|n| n.secure) {
        return Some("secure_field");
    }
    let names: Vec<&str> = path.iter().map(|n| n.name.as_str()).collect();
    if human_check(&names) {
        return Some("human_check");
    }
    if signature(&names) {
        return Some("signature_field");
    }
    if terminal_host && path.iter().any(|n| is_terminal_element(&n.role, &n.name)) {
        return Some("terminal");
    }
    None
}

/// `drawOnControl` over the whole path: a stroke may not start or end on a control, a field or
/// anything that takes a press, nor inside one.
pub fn draw_on_path(path: &[PathNode]) -> bool {
    path.iter().any(|n| n.pressable || draw_on_control(&n.role))
}

/// The control on the path that a mouse up inside presses, nearest first (for `use_click`).
pub fn pressing_control(path: &[PathNode]) -> Option<usize> {
    path.iter().position(|n| presses_on_up(&n.role))
}

/// The role a UI Automation control type has on a point's path. A Document there holds a web
/// page or a document body, where a canvas sits: only the element at the point itself counts as
/// a text area for it (a rich edit box has no children, so it is that element).
pub fn path_role(control_type: i32, leaf: bool) -> &'static str {
    match control_type {
        50030 if !leaf => "AXDocument",
        50032 => "AXWindow",
        t => crate::uia::ax_role(t).unwrap_or("AXGroup"),
    }
}

/// Whose element a point gave, from the top-level root of the nearest native window on the path
/// from it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Owner {
    /// The window under the point: the element is its own, even when another process draws it
    /// (a Store app inside its frame, a web view).
    Window,
    /// One of this helper's own windows lies over the point.
    Helper,
    /// Another window, or no native window was reached: nothing proves whose it is.
    Unknown,
}

pub fn owner(nearest_root: Option<isize>, window: isize, helper: impl Fn(isize) -> bool) -> Owner {
    match nearest_root {
        Some(r) if r == window => Owner::Window,
        Some(r) if helper(r) => Owner::Helper,
        _ => Owner::Unknown,
    }
}

/// What one read at a point gave.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Hit {
    /// The app of the top-level window under the point.
    pub bundle_id: String,
    /// The element's, or `AXWindow` and no name when it was not read.
    pub role: String,
    pub name: String,
    /// The top-level window's process.
    pub pid: u32,
    /// The top-level window the point is in, below this helper's own windows.
    pub window: isize,
    /// A password field: its name is never given.
    pub secure: bool,
    /// The element at the point was read and is this window's ([`Owner::Window`]).
    pub read: bool,
    /// The point is on one of this helper's own windows ([`Owner::Helper`]).
    pub below: bool,
    /// The whole path up to the window, nearest first; `None` when it could not be read whole.
    pub path: Option<Vec<PathNode>>,
    /// The process that draws the element, when it is not the window's.
    pub content_pid: Option<u32>,
    pub content_app: Option<String>,
}

/// The `hitTest` body (`hitTestReply`). A protected, Persi or administrator window is withheld;
/// a password field keeps no name; what this helper's panels cover, or what cannot be read,
/// answers for the window below; nothing at all is an empty answer the desktop treats as unknown.
pub fn hit_test_body(hit: Option<&Hit>, blocked: bool, observed: (u32, isize)) -> Value {
    let Some(hit) = hit else {
        return serde_json::json!({"bundleId": "", "role": "", "name": "", "inWindow": false});
    };
    let denied = |app: &str| crate::protocol::is_denied_windows_app(app);
    if blocked || denied(&hit.bundle_id) || hit.content_app.as_deref().is_some_and(denied) {
        return serde_json::json!({"withheld": "denied_app"});
    }
    let in_window = hit.pid == observed.0 && hit.window != 0 && hit.window == observed.1;
    let line = |s: &str, max: usize| crate::uia::clean_name(s, max);
    serde_json::json!({
        "bundleId": line(&hit.bundle_id, 255),
        "role": line(&hit.role, 64),
        "name": if hit.secure { String::new() } else { line(&hit.name, 200) },
        "inWindow": in_window,
    })
}

// ---------------------------------------------------------------------------------------------
// Running a plan

/// What one posted step did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Posted {
    /// It went in and the hook saw it.
    Done,
    /// Nothing went in.
    Blocked,
    /// It may have gone in, unproven.
    Uncertain,
    /// A cancel or the stop closed the posting gate: nothing went in, and the runtime lets go
    /// of what the ledger holds.
    Stopped,
}

/// The gesture's surroundings. On Windows: the session's ledger, hooks and the screen; in host
/// tests a fake one with its own clock.
pub trait Driver {
    /// Ms on a monotonic clock.
    fn now(&mut self) -> f64;
    fn sleep(&mut self, ms: f64);
    /// A cancel, the stop, a takeover or the person's input: the gesture ends now. Read before
    /// every event and after every sleep slice.
    fn interrupted(&mut self) -> bool;
    /// The observed window is still in front, on the input desktop, in the share. Read before
    /// every event and after every sleep slice while anything is held.
    fn steady(&mut self) -> bool;
    /// Why the button may not go down at this stroke's start (frame pixels), or `None`. Read
    /// right before every stroke's down, the first one's included.
    fn before_down(&mut self, stroke: usize, x: f64, y: f64) -> Option<&'static str>;
    /// Why the button may not go up at this point, or `None`: then the gesture backs out to
    /// where the stroke went down and lets go there, or lets go where it is ([`Driver::owns`]).
    fn before_up(&mut self, stroke: usize, x: f64, y: f64) -> Option<&'static str>;
    /// The observed window still takes the events at this frame point, with nothing of another
    /// app, an administrator, Persi or this helper over it: a back-out may drag there.
    fn owns(&mut self, x: f64, y: f64) -> bool;
    /// Presses the drag's modifier keys, before the first down.
    fn hold_mods(&mut self) -> Posted;
    /// Moves the pointer to a frame point, the button held or not.
    fn move_to(&mut self, x: f64, y: f64) -> Posted;
    /// Presses the button where the pointer is.
    fn down(&mut self) -> Posted;
    /// Lets the button go where the pointer is, then the drag's modifiers.
    fn up(&mut self) -> Posted;
    /// Lets go of everything held now; true when nothing stays down.
    fn release(&mut self) -> bool;
}

/// Lets go now and reports the act as uncertain: `released_mid_drag`, or `release_failed`
/// when something stayed down.
fn abort(d: &mut impl Driver) -> Outcome {
    if d.release() {
        ("unknown_effect", Some(MID_DRAG))
    } else {
        ("unknown_effect", Some(RELEASE_FAILED))
    }
}

/// Waits until `target` in slices of at most [`SLEEP_SLICE_MS`]; false as soon as the
/// gesture is interrupted, or with something `held` as soon as it is no longer steady (a hold
/// of up to 3 s reads the window in front after every slice).
fn wait_until(d: &mut impl Driver, target: f64, held: bool) -> bool {
    loop {
        let left = target - d.now();
        if left <= 0.0 {
            return true;
        }
        d.sleep(left.min(SLEEP_SLICE_MS));
        if d.interrupted() || (held && !d.steady()) {
            return false;
        }
    }
}

/// Posts a plan (the Mac's `AgentGestureRun.run`). Outcomes: `done`; `refused` before any button
/// went down; `stale_target`; `stopped` with nothing down; or `unknown_effect` after letting go
/// (`released_mid_drag`, `drop_target_changed`, a later stroke's refusal, `release_failed`).
pub fn run(plan: &Plan, mods: bool, d: &mut impl Driver) -> Outcome {
    let mut down = false;
    let mut any_down = false;
    let mut posted = false;
    let mut held_mods = false;
    let mut stroke = 0usize;
    let mut stroke_start: Option<(f64, f64)> = None;
    let mut began = d.now();
    // A step that did not go in, before or after anything went down.
    let failed = |d: &mut dyn FnMut() -> Outcome, posted: bool, held: bool, reason| {
        if held {
            d()
        } else if posted {
            ("unknown_effect", Some(reason))
        } else {
            ("refused", Some(reason))
        }
    };
    for event in &plan.events {
        let held = down || held_mods;
        if !wait_until(d, began + event.t, held) || d.interrupted() {
            return if held { abort(d) } else { ("stopped", None) };
        }
        // Before every event while anything is held: a window that came in front (another
        // app's, or a dialog of the same app) ends the gesture before its next move.
        if held && !d.steady() {
            return abort(d);
        }
        match event.kind {
            Kind::Move => match d.move_to(event.x, event.y) {
                Posted::Done => posted = true,
                Posted::Stopped => return if held { abort(d) } else { ("stopped", None) },
                Posted::Blocked => {
                    return failed(&mut || abort(d), posted, held, "event_failed");
                }
                Posted::Uncertain => {
                    return if held {
                        abort(d)
                    } else {
                        ("unknown_effect", Some("ack_timeout"))
                    };
                }
            },
            Kind::Down => {
                let checked = d.now();
                if let Some(reason) = d.before_down(stroke, event.x, event.y) {
                    // A later stroke of a drawing: the earlier strokes landed.
                    return if any_down {
                        if held_mods && !d.release() {
                            return ("unknown_effect", Some(RELEASE_FAILED));
                        }
                        ("unknown_effect", Some(reason))
                    } else if reason == "stale_target" {
                        ("stale_target", None)
                    } else {
                        ("refused", Some(reason))
                    };
                }
                // The check's own time does not make the next events catch up in a burst.
                began += (d.now() - checked).max(0.0);
                if !any_down && mods {
                    match d.hold_mods() {
                        Posted::Done => held_mods = true,
                        Posted::Stopped => {
                            return if d.release() {
                                ("stopped", None)
                            } else {
                                ("unknown_effect", Some(RELEASE_FAILED))
                            };
                        }
                        Posted::Blocked | Posted::Uncertain => {
                            // A modifier may be down: let go before answering.
                            if !d.release() {
                                return ("unknown_effect", Some(RELEASE_FAILED));
                            }
                            return if posted {
                                ("unknown_effect", Some("event_failed"))
                            } else {
                                ("refused", Some("event_failed"))
                            };
                        }
                    }
                }
                match d.down() {
                    Posted::Done => {
                        down = true;
                        any_down = true;
                        posted = true;
                        stroke_start = Some((event.x, event.y));
                    }
                    Posted::Stopped => {
                        return if held_mods {
                            abort(d)
                        } else {
                            ("stopped", None)
                        };
                    }
                    Posted::Blocked => {
                        return failed(&mut || abort(d), posted, held_mods, "event_failed");
                    }
                    // It may be down: let go.
                    Posted::Uncertain => return abort(d),
                }
            }
            Kind::Drag => match d.move_to(event.x, event.y) {
                Posted::Done => {}
                _ => return abort(d),
            },
            Kind::Up => {
                let checked = d.now();
                let refusal = d.before_up(stroke, event.x, event.y);
                began += (d.now() - checked).max(0.0);
                if let Some(reason) = refusal {
                    // Back to where this stroke went down, still, and let go there: only while
                    // nothing interrupted it, the observed window is still in front and the start
                    // is still its own, so the held button never crosses a window that came over
                    // it. Otherwise it lets go where the pointer is. The stillness ends at once
                    // on an interruption.
                    if let Some((sx, sy)) = stroke_start
                        && !d.interrupted()
                        && d.steady()
                        && d.owns(sx, sy)
                        && d.move_to(sx, sy) == Posted::Done
                    {
                        let still = d.now() + DRAG_END_MS;
                        let _ = wait_until(d, still, true);
                    }
                    if !d.release() {
                        return ("unknown_effect", Some(RELEASE_FAILED));
                    }
                    return ("unknown_effect", Some(reason));
                }
                match d.up() {
                    Posted::Done => {
                        down = false;
                        held_mods = false;
                        stroke += 1;
                    }
                    _ => return abort(d),
                }
            }
        }
    }
    if down || held_mods {
        // A plan always ends with an up; whatever is still held is let go.
        return abort(d);
    }
    ("done", None)
}

// ---------------------------------------------------------------------------------------------
// Windows

/// runtime.rs routes here: `hitTest` and the act verbs `drag` and `draw`. `waitChange` with
/// `region` or `element` is routed here too, but `waitTarget` is not served, so dispatch.rs
/// keeps those requests away; one that arrives anyway is `unsupported`.
#[cfg(windows)]
pub fn handle(
    session: &mut crate::runtime::Session,
    request: &crate::protocol::Request,
) -> crate::runtime::Reply {
    match request.op.as_str() {
        "act" => Some(win::gesture(session, request)),
        "hitTest" => Some(win::hit_test(session, request)),
        _ => Some(crate::runtime::error(
            request.id,
            &request.op,
            "unsupported",
        )),
    }
}

#[cfg(windows)]
mod win {
    use super::*;
    use crate::displays::FrameMap;
    use crate::hooks::{Event as HookEvent, helper_time};
    use crate::input::{Button, Hold};
    use crate::runtime::{
        Live, Refusal, Session, Step, act_refusal, act_reply, error, person_refusal,
    };
    use crate::{integrity, keys, mask, protocol, session as desktop, uia};
    use serde_json::json;
    use std::cell::RefCell;
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::{HWND, POINT};
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx,
    };
    use windows::Win32::System::Variant::VariantToBooleanWithDefault;
    use windows::Win32::UI::Accessibility::{
        CUIAutomation8, IUIAutomation, IUIAutomation2, IUIAutomationCacheRequest,
        IUIAutomationElement, IUIAutomationTreeWalker, TreeScope_Element,
        UIA_ControlTypePropertyId, UIA_IsInvokePatternAvailablePropertyId,
        UIA_IsPasswordPropertyId, UIA_NamePropertyId, UIA_NativeWindowHandlePropertyId,
        UIA_ProcessIdPropertyId,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GA_ROOT, GetAncestor, GetForegroundWindow, GetWindowTextW, WindowFromPoint,
    };
    use windows::core::Interface;

    /// UI Automation reads at one point never wait longer than this on a busy app.
    const UIA_TIMEOUT_MS: u32 = 500;
    /// The path from a point up to its window: at most this many elements, read within this
    /// long. A path longer or slower than that is unread, and an unread path refuses.
    const PATH_DEPTH: usize = 64;
    const PATH_BUDGET: Duration = Duration::from_millis(400);

    /// One thread's UI Automation client, with a cache of the facts a point's path needs.
    #[derive(Clone)]
    struct Client {
        automation: IUIAutomation,
        cache: IUIAutomationCacheRequest,
        walker: IUIAutomationTreeWalker,
    }

    thread_local! {
        static UIA: RefCell<Option<Client>> = const { RefCell::new(None) };
    }

    /// A new client on this thread, with short timeouts.
    fn make_client() -> windows::core::Result<Client> {
        // SAFETY: COM setup and calls on this thread; an already joined apartment is fine.
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
            if let Ok(two) = automation.cast::<IUIAutomation2>() {
                let _ = two.SetConnectionTimeout(UIA_TIMEOUT_MS);
                let _ = two.SetTransactionTimeout(UIA_TIMEOUT_MS);
            }
            let cache = automation.CreateCacheRequest()?;
            for property in [
                UIA_NamePropertyId,
                UIA_ControlTypePropertyId,
                UIA_IsPasswordPropertyId,
                UIA_NativeWindowHandlePropertyId,
                UIA_ProcessIdPropertyId,
                UIA_IsInvokePatternAvailablePropertyId,
            ] {
                cache.AddProperty(property)?;
            }
            cache.SetTreeScope(TreeScope_Element)?;
            // The raw view: every element on the path, so no name escapes the checks.
            let walker = automation.RawViewWalker()?;
            Ok(Client {
                automation,
                cache,
                walker,
            })
        }
    }

    /// This thread's client, made on first use.
    fn client() -> Option<Client> {
        UIA.with(|cell| {
            let mut slot = cell.borrow_mut();
            if slot.is_none() {
                *slot = make_client().ok();
            }
            slot.clone()
        })
    }

    fn root_of(hwnd: HWND) -> HWND {
        // SAFETY: a plain window query; a stale handle gives a null root.
        let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
        if root.is_invalid() { hwnd } else { root }
    }

    /// One of this helper's own windows: the overlays, the pill, the panels and the text window
    /// all keep out of capture.
    fn helper_window(hwnd: HWND) -> bool {
        integrity::window_pid(hwnd) == Some(std::process::id())
            && mask::excluded_from_capture(hwnd.0 as isize)
    }

    /// The top-level window under a physical point, below this helper's own windows.
    fn window_at(p: (i32, i32)) -> Option<HWND> {
        // SAFETY: a plain window query.
        let hit = unsafe { WindowFromPoint(POINT { x: p.0, y: p.1 }) };
        if hit.is_invalid() {
            return None;
        }
        let root = root_of(hit);
        if !helper_window(root) {
            return Some(root);
        }
        // Front to back: the first window holding the point that is not this helper's.
        mask::windows()
            .into_iter()
            .map(|w| HWND(w.hwnd as *mut _))
            .find(|&h| {
                !helper_window(h) && mask::frame_bounds(h).is_some_and(|r| r.contains(p.0, p.1))
            })
    }

    /// One element as the cache read it.
    struct Node {
        element: IUIAutomationElement,
        facts: PathNode,
        /// Its own window handle, 0 for a windowless element.
        native: isize,
        pid: Option<u32>,
    }

    fn node(element: IUIAutomationElement, leaf: bool) -> Node {
        // SAFETY: cached property reads of one element; nothing goes to the app.
        unsafe {
            let kind = element.CachedControlType().map(|t| t.0).unwrap_or(0);
            let role = path_role(kind, leaf);
            // An element whose kind cannot be read counts as a password field.
            let secure = element
                .CachedIsPassword()
                .map(|b| b.as_bool())
                .unwrap_or(true);
            let name = if secure {
                String::new()
            } else {
                element
                    .CachedName()
                    .map(|b| uia::clean_name(&String::from_utf16_lossy(&b), uia::MAX_NAME))
                    .unwrap_or_default()
            };
            let pressable = element
                .GetCachedPropertyValue(UIA_IsInvokePatternAvailablePropertyId)
                .map(|v| VariantToBooleanWithDefault(&v, false).as_bool())
                .unwrap_or(false);
            let native = element
                .CachedNativeWindowHandle()
                .ok()
                .filter(|h| !h.is_invalid())
                .map_or(0, |h| h.0 as isize);
            let pid = element
                .CachedProcessId()
                .ok()
                .filter(|p| *p > 0)
                .map(|p| p as u32);
            Node {
                element,
                facts: PathNode {
                    role: role.to_string(),
                    name,
                    secure,
                    pressable,
                },
                native,
                pid,
            }
        }
    }

    /// The element at a physical point and the path up from it, nearest first: up to the
    /// element of `window` itself, or as far as the depth and the time allow. The second value
    /// is the top-level root of the nearest native window met, the third whether the path
    /// reached `window`.
    fn walk(p: (i32, i32), window: HWND) -> Option<(Vec<Node>, Option<isize>, bool)> {
        let c = client()?;
        let deadline = Instant::now() + PATH_BUDGET;
        // SAFETY: UI Automation calls on this thread's client, bounded by its timeouts.
        let leaf = unsafe {
            c.automation
                .ElementFromPointBuildCache(POINT { x: p.0, y: p.1 }, &c.cache)
        }
        .ok()?;
        let mut nodes = vec![node(leaf, true)];
        let mut nearest = None;
        loop {
            let last = &nodes[nodes.len() - 1];
            if last.native != 0 {
                nearest.get_or_insert_with(|| root_of(HWND(last.native as *mut _)).0 as isize);
                if last.native == window.0 as isize {
                    return Some((nodes, nearest, true));
                }
            }
            if nodes.len() >= PATH_DEPTH || Instant::now() >= deadline {
                return Some((nodes, nearest, false));
            }
            // SAFETY: as above.
            let parent = unsafe { c.walker.GetParentElementBuildCache(&last.element, &c.cache) };
            match parent {
                Ok(parent) => nodes.push(node(parent, false)),
                Err(_) => return Some((nodes, nearest, false)),
            }
        }
    }

    /// What one point read gave, with the control a mouse up there would press.
    struct Reading {
        hit: Hit,
        control: Option<IUIAutomationElement>,
    }

    /// What is at a physical point. The window is the top-level one under it, below this
    /// helper's own windows. The element counts only when the path from it reaches a native
    /// window of that window ([`Owner::Window`]): an element of this helper's windows marks the
    /// hit `below`, and anything else, or nothing readable, leaves it unread (`read` false,
    /// role `AXWindow`, no name, no path), which every gesture check refuses.
    fn read_at(p: (i32, i32)) -> Option<Reading> {
        let window = window_at(p)?;
        // By the app the window shows: a Store app's, not its frame host's (runtime.rs reads
        // the front and pointer targets the same way). Unreadable: nothing is read.
        let (pid, app) = mask::window_app(window)?;
        let mut hit = Hit {
            bundle_id: app,
            role: "AXWindow".into(),
            pid,
            window: window.0 as isize,
            ..Hit::default()
        };
        // An administrator window: nothing of it is read (UIPI keeps UI Automation out anyway).
        if integrity::blocks(integrity::own_level(), integrity::process_level(pid)) {
            return Some(Reading { hit, control: None });
        }
        let Some((nodes, nearest, complete)) = walk(p, window) else {
            return Some(Reading { hit, control: None });
        };
        match owner(nearest, window.0 as isize, |r| {
            helper_window(HWND(r as *mut _))
        }) {
            Owner::Helper => {
                hit.below = true;
                return Some(Reading { hit, control: None });
            }
            Owner::Unknown => return Some(Reading { hit, control: None }),
            Owner::Window => {}
        }
        let leaf = &nodes[0];
        hit.read = true;
        hit.role = leaf.facts.role.clone();
        hit.name = leaf.facts.name.clone();
        hit.secure = leaf.facts.secure;
        if let Some(drawn) = leaf.pid.filter(|&d| d != pid) {
            hit.content_pid = Some(drawn);
            hit.content_app = mask::app_id(drawn);
        }
        if !complete {
            return Some(Reading { hit, control: None });
        }
        let path: Vec<PathNode> = nodes.iter().map(|n| n.facts.clone()).collect();
        let control = pressing_control(&path).map(|i| nodes[i].element.clone());
        hit.path = Some(path);
        Some(Reading { hit, control })
    }

    fn hit_at(p: (i32, i32)) -> Option<Hit> {
        read_at(p).map(|r| r.hit)
    }

    /// What the safety rules say about one process at a point.
    #[derive(Clone, Copy, Default)]
    struct Flags {
        elevated: bool,
        persi: bool,
        denied: bool,
        terminal: bool,
    }

    impl Flags {
        fn of(session: &Session, pid: u32) -> Flags {
            let app = mask::app_id(pid).unwrap_or_default();
            // As the runtime's `is_persi`: this helper (unless its windows are ordinary, as in
            // the desktop tests), its parent and Persi itself.
            let persi = session.policy().pids.contains(&pid)
                || protocol::WINDOWS_PERSI_APP_IDS.contains(&app.as_str());
            Flags {
                elevated: integrity::blocks(integrity::own_level(), integrity::process_level(pid)),
                persi,
                denied: !persi && protocol::is_denied_windows_app(&app),
                terminal: protocol::is_windows_terminal_app(&app),
            }
        }

        /// The window's process and the one that draws the element.
        fn hit(session: &Session, hit: &Hit) -> Flags {
            let a = Flags::of(session, hit.pid);
            let b = hit
                .content_pid
                .map(|p| Flags::of(session, p))
                .unwrap_or_default();
            Flags {
                elevated: a.elevated || b.elevated,
                persi: a.persi || b.persi,
                denied: a.denied || b.denied,
                terminal: a.terminal || b.terminal,
            }
        }

        fn refusal(self) -> Option<&'static str> {
            if self.elevated {
                Some("elevated_target")
            } else if self.persi {
                Some("persi_target")
            } else if self.denied {
                Some("denied_app")
            } else if self.terminal {
                Some("terminal")
            } else {
                None
            }
        }
    }

    /// An editor with an integrated terminal, by the window's app or the one drawing the element.
    fn terminal_host(hit: &Hit) -> bool {
        is_terminal_host(&hit.bundle_id) || hit.content_app.as_deref().is_some_and(is_terminal_host)
    }

    fn window_title(hwnd: isize) -> String {
        let mut buf = [0u16; 512];
        // SAFETY: the buffer outlives the call; a stale handle reads as no title.
        let n = unsafe { GetWindowTextW(HWND(hwnd as *mut _), &mut buf) };
        String::from_utf16_lossy(&buf[..n.clamp(0, 512) as usize])
    }

    // --- hitTest --------------------------------------------------------------------------

    /// `hitTest`: the app, role and name at one frame point of a look, and whether it is in the
    /// observed window. Posts nothing.
    pub fn hit_test(session: &mut Session, request: &crate::protocol::Request) -> Value {
        let id = request.id;
        let obs = request.get("obs").and_then(Value::as_str).unwrap_or("");
        let (map, observed, facts_only) = match session.look(id, "hitTest", obs) {
            Ok(l) => (l.map, (l.front.pid, l.front.hwnd), l.facts_only),
            Err(e) => return e,
        };
        if facts_only {
            return error(id, "hitTest", "unknown_observation");
        }
        let (Some(x), Some(y)) = (
            request.get("x").and_then(Value::as_f64),
            request.get("y").and_then(Value::as_f64),
        ) else {
            return error(id, "hitTest", "bad_request");
        };
        if x >= f64::from(map.frame_width) || y >= f64::from(map.frame_height) {
            return error(id, "hitTest", "bad_request");
        }
        let withheld = |reason: &str| json!({"id": id, "op": "hitTest", "withheld": reason});
        let (scene, _) = session.scene();
        if !scene.default_desktop {
            return withheld("secure_desktop");
        }
        if scene.secure_input {
            return withheld("secure_input");
        }
        if session.scope().is_some() && (scene.shared_away || scene.other_app) {
            return withheld("other_app");
        }
        // The pixel's centre, as `click`, `drag` and `draw` map it (`to_physical` adds the half).
        let p = map.to_physical(x, y);
        let hit = hit_at(p);
        if let (Some(scope), Some(h)) = (session.scope(), hit.as_ref())
            && (h.pid != observed.0 || !scope.admits(h.pid))
        {
            return withheld("other_app");
        }
        // Judged on the window the read chose, below this helper's own windows, and on the
        // process drawing the element: never on the panel or pill that may cover the point.
        let blocked = hit.as_ref().is_some_and(|h| {
            let f = Flags::hit(session, h);
            f.elevated || f.persi || f.denied
        });
        let mut body = hit_test_body(hit.as_ref(), blocked, (observed.0, observed.1));
        body["id"] = id.into();
        body["op"] = "hitTest".into();
        body
    }

    // --- drag and draw --------------------------------------------------------------------

    enum Gesture {
        Drag(Drag),
        Draw(Draw),
    }

    /// The checks of one gesture's point (`gestureHit`): the observed app and window, no
    /// helper or Persi window, an element proven to be that window's, and along its whole path
    /// no password field, human check, signature or integrated terminal; for a draw no control,
    /// field or pressable element on it either. Anything unread refuses.
    fn point_refusal(
        session: &Session,
        p: (i32, i32),
        draw: bool,
        observed: (u32, isize),
    ) -> Option<&'static str> {
        let target = session.target_at(p);
        if target.other_app {
            return Some("other_app");
        }
        if target.elevated {
            return Some("elevated_target");
        }
        if target.persi {
            return Some("persi_target");
        }
        if target.denied {
            return Some("denied_app");
        }
        if target.terminal {
            return Some("terminal");
        }
        let elsewhere = if draw {
            "draw_off_window"
        } else {
            "stale_target"
        };
        let Some(hit) = hit_at(p) else {
            return Some(elsewhere);
        };
        if hit.below {
            // One of this helper's own windows takes the events there.
            return Some("gesture_blocked_by_companion");
        }
        if hit.pid != observed.0 || hit.window != observed.1 {
            return Some(elsewhere);
        }
        if !hit.read {
            // Nothing read, or nothing proven to be this window's (the Mac's `stale_target`
            // when its hit cannot be read).
            return Some("stale_target");
        }
        if let Some(reason) = Flags::hit(session, &hit).refusal() {
            return Some(reason);
        }
        if hit.secure {
            return Some("secure_field");
        }
        if let Some(reason) = path_refusal(hit.path.as_deref(), terminal_host(&hit)) {
            return Some(reason);
        }
        if draw && hit.path.as_deref().is_none_or(draw_on_path) {
            return Some("draw_on_control");
        }
        None
    }

    /// A drop outside the observed window, or one the desktop tagged with what its hitTest saw
    /// (`dropRefusal`): what is there now passes the same path checks as a drop inside it.
    fn drop_refusal(
        session: &Session,
        p: (i32, i32),
        expect: Option<&Expect>,
        observed: (u32, isize),
    ) -> Option<&'static str> {
        let target = session.target_at(p);
        if target.other_app {
            return Some("other_app");
        }
        if target.elevated {
            return Some("elevated_target");
        }
        if target.persi {
            return Some("persi_target");
        }
        if target.terminal {
            return Some("terminal");
        }
        if target.denied {
            return Some("denied_app");
        }
        let Some(hit) = hit_at(p) else {
            return Some(DROP_CHANGED);
        };
        if hit.below {
            return Some("gesture_blocked_by_companion");
        }
        if !hit.read {
            return Some(DROP_CHANGED);
        }
        if let Some(reason) = Flags::hit(session, &hit).refusal() {
            return Some(reason);
        }
        if hit.secure {
            return Some("secure_field");
        }
        if signature(&[&hit.name]) {
            return Some("signature_field");
        }
        if let Some(reason) = path_refusal(hit.path.as_deref(), terminal_host(&hit)) {
            return Some(reason);
        }
        if let Some(expect) = expect {
            return (!drop_matches(expect, &hit.bundle_id, &hit.role, &hit.name))
                .then_some(DROP_CHANGED);
        }
        let in_window = hit.pid == observed.0 && hit.window == observed.1;
        (!in_window).then_some("drag_other_app")
    }

    /// The rectangles of this helper that take clicks now, in physical pixels: the pill, an
    /// open panel and the text window while it is not click-through.
    fn clickable(session: &Session) -> Vec<(f64, f64, f64, f64)> {
        let mut out: Vec<(f64, f64, f64, f64)> = Vec::new();
        if let Some(overlay) = session.overlay() {
            for w in overlay.windows() {
                if w.kind == crate::overlay::Kind::Pill && w.visible {
                    out.push((
                        f64::from(w.rect.left),
                        f64::from(w.rect.top),
                        f64::from(w.rect.width()),
                        f64::from(w.rect.height()),
                    ));
                }
            }
        }
        for r in crate::overlay::panels::clickable()
            .into_iter()
            .chain(crate::overlay::text_window::clickable())
        {
            out.push((
                f64::from(r.left),
                f64::from(r.top),
                f64::from(r.width()),
                f64::from(r.height()),
            ));
        }
        out
    }

    fn physical_box(map: &FrameMap, points: &[(f64, f64)]) -> Option<(f64, f64, f64, f64)> {
        let (x, y, w, h) = bounding_box(points)?;
        let a = map.to_physical(x, y);
        let b = map.to_physical(x + w, y + h);
        Some((
            f64::from(a.0),
            f64::from(a.1),
            f64::from(b.0 - a.0).max(1.0),
            f64::from(b.1 - a.1).max(1.0),
        ))
    }

    /// `drag` and `draw`: every check of the verb in the runtime's order (guide mode, the look,
    /// the person, the safety rules, the posting gate), then the paced plan.
    pub fn gesture(session: &mut Session, request: &crate::protocol::Request) -> Value {
        let id = request.id;
        let t = helper_time;
        let null = Value::Null;
        let command = request.get("command").unwrap_or(&null);
        if session.mode() == "guide" {
            return error(id, "act", "guide_mode");
        }
        let gesture = match command.get("verb").and_then(Value::as_str) {
            Some("drag") => Drag::from_command(command).map(Gesture::Drag),
            Some("draw") => Draw::from_command(command).map(Gesture::Draw),
            _ => None,
        };
        let Some(gesture) = gesture else {
            return error(id, "act", "bad_request");
        };
        let obs = request.get("obs").and_then(Value::as_str).unwrap_or("");
        let dry = request
            .get("dryRun")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let simulate = dry || session.mode() == "dry-run";
        let look = match session.look(id, "act", obs) {
            Ok(l) => l,
            Err(e) => return e,
        };
        if look.facts_only {
            return error(id, "act", "unknown_observation");
        }
        let map = look.map;
        let observed = (look.front.pid, look.front.hwnd);
        let observed_app = look.front.app.clone();
        let observed_name = look.front.name.clone();
        let inputs = look.inputs;
        let (fw, fh) = (f64::from(map.frame_width), f64::from(map.frame_height));
        let all = match &gesture {
            Gesture::Drag(d) => d.points(),
            Gesture::Draw(d) => d.points(),
        };
        if all
            .iter()
            .any(|&(x, y)| x < 0.0 || y < 0.0 || x >= fw || y >= fh)
        {
            return error(id, "act", "bad_request");
        }
        // Names near the gesture, in the look's element list.
        let near: Vec<String> = {
            let pbox = physical_box(&map, &all);
            let margin = (24.0 * map.sx.max(1e-6).recip()).round();
            look.table
                .as_ref()
                .map(|t| {
                    t.elements
                        .iter()
                        .filter(|e| {
                            pbox.is_some_and(|(x, y, w, h)| {
                                let (l, tp) = (f64::from(e.left), f64::from(e.top));
                                let (r, b) = (l + f64::from(e.width), tp + f64::from(e.height));
                                l < x + w + margin
                                    && r > x - margin
                                    && tp < y + h + margin
                                    && b > y - margin
                            })
                        })
                        .map(|e| e.name.clone())
                        .collect()
                })
                .unwrap_or_default()
        };
        let refused = |reason: &str| act_reply(id, "refused", Some(reason), t());
        let (mut plan, button, mods, drag) = match &gesture {
            Gesture::Drag(d) => (drag_plan(d), d.button.clone(), d.mods.clone(), Some(d)),
            Gesture::Draw(d) => {
                if let Some(reason) = strokes_refusal(&d.strokes) {
                    return refused(reason);
                }
                (
                    draw_plan(&d.strokes, d.speed),
                    "left".to_string(),
                    Vec::new(),
                    None,
                )
            }
        };
        // Planned whole, costed, then posted: nothing over 20 s starts.
        if plan.ms > MAX_GESTURE_MS {
            return refused("gesture_too_long");
        }
        // A nudge past an edge posts on the edge, never off the frame after the down.
        keep_in_frame(&mut plan, fw, fh);
        let Some(button) = Button::parse(&button) else {
            return error(id, "act", "bad_request");
        };
        let modifiers: Vec<keys::Key> = mods
            .iter()
            .map(|m| match m.as_str() {
                "shift" => keys::Key {
                    vk: keys::VK_SHIFT,
                    extended: false,
                },
                _ => keys::Key {
                    vk: keys::VK_MENU,
                    extended: false,
                },
            })
            .collect();
        let Some(live) = session.live() else {
            return error(id, "act", "not_started");
        };
        // The person moved, typed or clicked since the frame: the screen may differ. An approved
        // act reads the approval instead (`Session::person_since`, `person_quiet`).
        if !simulate && session.person_since(inputs) {
            return refused("person_input");
        }
        if let Some(reason) = person_refusal(live.hooks.paused(), session.person_quiet(), simulate)
        {
            return refused(reason);
        }
        // The safety rules: the scene, the window under the start (and the drop), in front.
        let (scene, front) = session.scene();
        let start_frame = all[0];
        let start = map.to_physical(start_frame.0, start_frame.1);
        let target = session.target_at(start);
        let front_changed = front.as_ref().map(|f| f.pid) != Some(observed.0);
        match act_refusal(&scene, Step::Pointer, Some(&target), front_changed) {
            Some(Refusal::Refused(reason)) => return refused(reason),
            Some(Refusal::Stale(reason)) => {
                return act_reply(id, "stale_target", Some(reason), t());
            }
            None => {}
        }
        // A password field with the focus: no drag or stroke may go in (design 7.2).
        if scene.secure_input {
            return refused("secure_input");
        }
        if front_changed {
            return act_reply(id, "stale_target", Some("front_changed"), t());
        }
        if drag.is_none()
            && let Some(reason) = draw_app_refusal(&observed_app)
        {
            return refused(reason);
        }
        let near_refs: Vec<&str> = near.iter().map(String::as_str).collect();
        if human_check(&near_refs) {
            return refused("human_check");
        }
        let title = window_title(observed.1);
        let mut signed = near_refs.clone();
        signed.push(&title);
        signed.push(&observed_name);
        if signature(&signed) {
            return refused("signature_field");
        }
        // The observed window's frame: a draw stays inside it, a drag starts there.
        let Some(frame) = mask::frame_bounds(HWND(observed.1 as *mut _)) else {
            return refused(if drag.is_none() {
                "draw_off_window"
            } else {
                "stale_target"
            });
        };
        let inside = |p: (f64, f64)| {
            let q = map.to_physical(p.0, p.1);
            frame.contains(q.0, q.1)
        };
        match (&gesture, drag) {
            (Gesture::Drag(d), Some(_)) => {
                if !inside(d.start) {
                    return refused("drag_other_app");
                }
                if let Some(reason) = point_refusal(session, start, false, observed) {
                    return if reason == "stale_target" {
                        act_reply(id, "stale_target", None, t())
                    } else {
                        refused(reason)
                    };
                }
                let end = map.to_physical(d.end.0, d.end.1);
                if inside(d.end) && d.expect.is_none() {
                    if let Some(reason) = point_refusal(session, end, false, observed) {
                        let reason = if reason == "stale_target" {
                            DROP_CHANGED
                        } else {
                            reason
                        };
                        return refused(reason);
                    }
                    if same_control(start, end) {
                        return refused("use_click");
                    }
                } else if let Some(reason) = drop_refusal(session, end, d.expect.as_ref(), observed)
                {
                    return refused(reason);
                }
            }
            (Gesture::Draw(d), _) => {
                if !all.iter().all(|&p| inside(p)) {
                    return refused("draw_off_window");
                }
                // Every stroke's start and end, read now; each start again before its down and
                // each end before its up.
                for stroke in &d.strokes {
                    for p in [stroke.first(), stroke.last()].into_iter().flatten() {
                        let q = map.to_physical(p.0, p.1);
                        if let Some(reason) = point_refusal(session, q, true, observed) {
                            return refused(reason);
                        }
                    }
                }
            }
            _ => return error(id, "act", "bad_request"),
        }
        // The pill and the panels take clicks: a gesture near them would land on them.
        if let Some(pbox) = physical_box(&map, &all)
            && companion_blocks(pbox, &clickable(session))
        {
            return refused("gesture_blocked_by_companion");
        }
        if simulate {
            return act_reply(id, "done", None, t());
        }
        if session.cancelled() {
            return act_reply(id, "stopped", None, t());
        }
        let expect = drag.and_then(|d| d.expect.clone());
        let drop = drag.map(|d| d.end);
        let drop_inside = drop.is_some_and(inside) && expect.is_none();
        let mut poster = Poster {
            session,
            live,
            map,
            observed,
            button,
            modifiers,
            draw: drag.is_none(),
            drop,
            drop_inside,
            expect,
            clock: Instant::now(),
            post_t: None,
            ack_t: None,
        };
        let (outcome, reason) = run(&plan, !mods.is_empty(), &mut poster);
        let (post_t, ack_t) = (poster.post_t, poster.ack_t);
        if reason == Some(RELEASE_FAILED) {
            // A button or key that could not be let go ends the session, and the stop names
            // what may still be down so the desktop keeps control blocked.
            live.hooks.emit(HookEvent::Stop("error"));
        }
        let mut reply = act_reply(id, outcome, reason, t());
        if outcome != "refused" && outcome != "stale_target" {
            if let Some(p) = post_t {
                reply["postT"] = json!(p);
            }
            if let (Some(a), "done") = (ack_t, outcome) {
                reply["ackT"] = json!(a);
            }
        }
        reply
    }

    /// A drag that starts and ends inside one control that presses on mouse up (the nearest one
    /// on each point's path) is a click on it.
    fn same_control(a: (i32, i32), b: (i32, i32)) -> bool {
        let control = |p| read_at(p).and_then(|r| r.control);
        let (Some(c), Some(x), Some(y)) = (client(), control(a), control(b)) else {
            return false;
        };
        // SAFETY: one comparison on this thread's client.
        unsafe { c.automation.CompareElements(&x, &y) }
            .map(|same| same.as_bool())
            .unwrap_or(false)
    }

    /// The gesture on the session's ledger, one tagged step at a time under the posting gate.
    struct Poster<'a> {
        session: &'a Session,
        live: &'a Live,
        map: FrameMap,
        observed: (u32, isize),
        button: Button,
        modifiers: Vec<keys::Key>,
        draw: bool,
        drop: Option<(f64, f64)>,
        drop_inside: bool,
        expect: Option<Expect>,
        clock: Instant,
        post_t: Option<f64>,
        ack_t: Option<f64>,
    }

    impl Poster<'_> {
        fn mark_posted(&mut self) {
            let now = helper_time();
            self.post_t.get_or_insert(now);
            self.ack_t = Some(now);
        }

        fn holding(&self) -> bool {
            !self.live.input.held().is_empty()
        }

        /// Before an Alt drag lets go: the unassigned mask key goes down under the posting
        /// gate, so the release (newest first) lets it up between Alt's down and Alt's up and a
        /// lone Alt up never opens the window's menu. Nothing after a cancel, the stop or the
        /// person's input: the guard refuses it, and the release goes on without it.
        fn mask_alt(&self) {
            let alt = format!("key:{}", keys::VK_MENU);
            if !self.modifiers.iter().any(|k| k.vk == keys::VK_MENU)
                || !self.live.input.held().contains(&alt)
            {
                return;
            }
            if let Some(posting) = self.session.posting() {
                let mask = keys::Key {
                    vk: MASK_VK,
                    extended: false,
                };
                let _ = self.live.input.hold_key_guarded(mask, &posting.guard);
            }
        }
    }

    impl Drop for Poster<'_> {
        /// A panic that unwinds out of the run still lets go of what the gesture holds. Every
        /// other exit of the run already let go (or ends the session when it could not).
        fn drop(&mut self) {
            if std::thread::panicking() && self.holding() {
                let _ = self.live.input.release_held();
            }
        }
    }

    impl Driver for Poster<'_> {
        fn now(&mut self) -> f64 {
            self.clock.elapsed().as_secs_f64() * 1000.0
        }

        fn sleep(&mut self, ms: f64) {
            if ms > 0.0 {
                std::thread::sleep(Duration::from_secs_f64(ms.min(1000.0) / 1000.0));
            }
        }

        fn interrupted(&mut self) -> bool {
            self.session.cancelled() || self.live.hooks.paused() || !self.session.person_quiet()
        }

        fn steady(&mut self) -> bool {
            // SAFETY: no arguments.
            let front = unsafe { GetForegroundWindow() };
            // The observed window itself in front (not another window of its app, as a dialog
            // that came forward), still its process's, on the input desktop, in the share.
            desktop::on_default_desktop()
                && front.0 as isize == self.observed.1
                && mask::window_app(front).is_some_and(|(pid, _)| pid == self.observed.0)
                && crate::share::holds()
        }

        fn before_down(&mut self, _stroke: usize, x: f64, y: f64) -> Option<&'static str> {
            // Every stroke reads its pixel again right before its down, the first one too: the
            // checks before the run took time, and a window may have come over the point.
            if !self.steady() {
                return Some("stale_target");
            }
            let p = self.map.to_physical(x, y);
            point_refusal(self.session, p, self.draw, self.observed)
        }

        fn owns(&mut self, x: f64, y: f64) -> bool {
            let p = self.map.to_physical(x, y);
            // SAFETY: a plain window query.
            let hit = unsafe { WindowFromPoint(POINT { x: p.0, y: p.1 }) };
            if hit.is_invalid() || root_of(hit).0 as isize != self.observed.1 {
                // Another window, or one of this helper's own, takes the events there now.
                return false;
            }
            let t = self.session.target_at(p);
            !(t.other_app || t.elevated || t.persi || t.denied || t.terminal)
        }

        fn before_up(&mut self, _stroke: usize, x: f64, y: f64) -> Option<&'static str> {
            if self.draw {
                let p = self.map.to_physical(x, y);
                return point_refusal(self.session, p, true, self.observed).map(|_| DROP_CHANGED);
            }
            let drop = self.drop?;
            let p = self.map.to_physical(drop.0, drop.1);
            let refusal = if self.drop_inside {
                point_refusal(self.session, p, false, self.observed)
            } else {
                drop_refusal(self.session, p, self.expect.as_ref(), self.observed)
            };
            refusal.map(|_| DROP_CHANGED)
        }

        fn hold_mods(&mut self) -> Posted {
            for key in self.modifiers.clone() {
                let Some(posting) = self.session.posting() else {
                    return Posted::Stopped;
                };
                match self.live.input.hold_key_guarded(key, &posting.guard) {
                    Hold::Done => {}
                    Hold::Halted(_) if !self.holding() => return Posted::Stopped,
                    Hold::Halted(_) => return Posted::Uncertain,
                    Hold::Failed if self.holding() => return Posted::Uncertain,
                    Hold::Failed => return Posted::Blocked,
                }
            }
            self.mark_posted();
            Posted::Done
        }

        fn move_to(&mut self, x: f64, y: f64) -> Posted {
            let map = self.map;
            let (fw, fh) = (f64::from(map.frame_width), f64::from(map.frame_height));
            let to_physical = move |x: f64, y: f64| -> Option<(i32, i32)> {
                (x >= 0.0 && y >= 0.0 && x < fw && y < fh).then(|| map.to_physical(x, y))
            };
            let reply = {
                let Some(posting) = self.session.posting() else {
                    return Posted::Stopped;
                };
                self.live.input.act_guarded(
                    &json!({"verb": "move", "x": x, "y": y}),
                    &to_physical,
                    &posting.guard,
                )
            };
            match (reply.outcome, reply.reason.as_deref()) {
                ("done", _) => {
                    self.mark_posted();
                    Posted::Done
                }
                ("stopped", _) | ("refused", Some("paused" | "person_input")) => Posted::Stopped,
                ("unknown_effect", _) => Posted::Uncertain,
                _ => Posted::Blocked,
            }
        }

        fn down(&mut self) -> Posted {
            let Some(posting) = self.session.posting() else {
                return Posted::Stopped;
            };
            match self
                .live
                .input
                .hold_button_guarded(self.button, &posting.guard)
            {
                Hold::Done => {
                    self.mark_posted();
                    return Posted::Done;
                }
                Hold::Halted(_) => return Posted::Stopped,
                Hold::Failed => {}
            }
            let label = format!("button:{}", self.button.name());
            if self.live.input.held().contains(&label) {
                Posted::Uncertain
            } else {
                Posted::Blocked
            }
        }

        fn up(&mut self) -> Posted {
            self.mask_alt();
            // The ledger lets go newest first: the mask key, the button, then the modifiers.
            let released = self.live.input.release_held();
            if released.released {
                self.mark_posted();
                Posted::Done
            } else {
                Posted::Uncertain
            }
        }

        fn release(&mut self) -> bool {
            // An aborted Alt drag lets go of Alt behind the mask key too.
            self.mask_alt();
            self.live.input.release_held().released
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fixtures() -> Value {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/shared/src/liveAgent/fixtures.json"
        );
        serde_json::from_str(&std::fs::read_to_string(path).expect("fixtures.json")).unwrap()
    }

    fn plan_of(command: &Value) -> Plan {
        match command["verb"].as_str() {
            Some("drag") => drag_plan(&Drag::from_command(command).unwrap()),
            Some("draw") => {
                let d = Draw::from_command(command).unwrap();
                draw_plan(&d.strokes, d.speed)
            }
            _ => panic!("not a gesture: {command}"),
        }
    }

    #[test]
    fn plans_match_the_shared_rows() {
        let f = fixtures();
        let rows = f["gesturePlans"]["rows"].as_array().unwrap();
        assert!(rows.len() >= 6);
        for row in rows {
            let plan = plan_of(&row["command"]);
            let name = row["name"].as_str().unwrap();
            assert_eq!(Some(plan.ms), row["ms"].as_f64(), "{name}: time");
            assert_eq!(
                plan.events.len() as u64,
                row["events"].as_u64().unwrap(),
                "{name}: events"
            );
            assert_eq!(
                plan.downs() as u64,
                row["downs"].as_u64().unwrap(),
                "{name}"
            );
            // The protocol reader costs it the same way.
            assert_eq!(
                crate::protocol::gesture_ms(&row["command"]),
                Some(plan.ms),
                "{name}"
            );
        }
    }

    #[test]
    fn a_drag_is_paced_at_125_hz_with_the_mac_constants() {
        let drag = Drag::from_command(&json!({
            "verb": "drag", "x1": 100, "y1": 100, "x2": 600, "y2": 400, "via": [],
            "button": "left", "holdMs": 120, "ms": null, "mods": []
        }))
        .unwrap();
        let plan = drag_plan(&drag);
        let e = &plan.events;
        assert_eq!((e[0].kind, e[0].t), (Kind::Move, 0.0));
        assert_eq!((e[1].kind, e[1].t), (Kind::Down, STROKE_DOWN_MS));
        // Held 120 ms, then a 6 px nudge toward the end.
        assert_eq!((e[2].kind, e[2].t), (Kind::Drag, STROKE_DOWN_MS + 120.0));
        assert!((dist((100.0, 100.0), (e[2].x, e[2].y)) - DRAG_NUDGE_PX).abs() < 0.2);
        // Every paced move is one 8 ms step after the last.
        for w in e[2..e.len() - 1].windows(2) {
            assert!((w[1].t - w[0].t - STEP_MS).abs() < 1e-9, "{w:?}");
        }
        // 120 ms still over the target, then the up there.
        let last = e[e.len() - 1];
        assert_eq!((last.kind, last.x, last.y), (Kind::Up, 600.0, 400.0));
        let still = e
            .iter()
            .rev()
            .skip(1)
            .take_while(|x| (x.x, x.y) == (600.0, 400.0));
        assert!(still.count() >= 15);
        // No step is longer than the drag speed allows (1200 px/s).
        for w in e[2..].windows(2) {
            assert!(dist((w[0].x, w[0].y), (w[1].x, w[1].y)) <= DRAG_SPEED / GESTURE_HZ + 0.2);
        }
    }

    #[test]
    fn strokes_too_short_or_too_many_are_refused() {
        assert_eq!(strokes_refusal(&[]), Some("bad_request"));
        assert_eq!(
            strokes_refusal(&[vec![(0.0, 0.0), (3.0, 3.0)]]),
            Some("use_click")
        );
        assert_eq!(strokes_refusal(&[vec![(0.0, 0.0), (30.0, 0.0)]]), None);
        let many = vec![vec![(0.0, 0.0), (30.0, 0.0)]; MAX_STROKES + 1];
        assert_eq!(strokes_refusal(&many), Some("bad_request"));
    }

    #[test]
    fn names_near_a_gesture_are_read_like_the_mac() {
        assert!(human_check(&["Verify you are human"]));
        assert!(human_check(&["I\u{2019}m not a robot"]));
        assert!(human_check(&["reCAPTCHA"]));
        assert!(human_check(&["Press and hold to verify"]));
        assert!(!human_check(&["Captain's log", "Press and hold"]));
        assert!(signature(&["Sign here"]));
        assert!(signature(&["Fill & Sign"]));
        assert!(signature(&["E-Signature"]));
        assert!(!signature(&["Sign in", "Designer"]));
        assert!(draw_on_control("AXButton") && draw_on_control("AXTextArea"));
        assert!(!draw_on_control("AXImage") && !draw_on_control("AXGroup"));
        assert!(presses_on_up("AXButton") && presses_on_up("AXTab"));
        assert!(!presses_on_up("AXSlider") && !presses_on_up("AXTable"));
        assert_eq!(draw_app_refusal("cmd.exe"), Some("terminal"));
        assert_eq!(draw_app_refusal("Code.exe"), Some("terminal"));
        assert_eq!(draw_app_refusal("explorer.exe"), Some("draw_moves_files"));
        assert_eq!(draw_app_refusal("mspaint.exe"), None);
    }

    #[test]
    fn hit_test_bodies_pass_the_reader() {
        let hit = Hit {
            bundle_id: "notepad.exe".into(),
            role: "AXTextArea".into(),
            name: "Text editor".into(),
            pid: 42,
            window: 7,
            read: true,
            ..Hit::default()
        };
        let check = |mut body: Value| {
            body["id"] = 1.into();
            body["op"] = "hitTest".into();
            assert!(
                crate::protocol::encode(&body, crate::protocol::Platform::Windows).is_some(),
                "{body}"
            );
            body
        };
        let b = check(hit_test_body(Some(&hit), false, (42, 7)));
        assert_eq!(b["inWindow"], true);
        assert_eq!(b["name"], "Text editor");
        let b = check(hit_test_body(Some(&hit), false, (42, 8)));
        assert_eq!(b["inWindow"], false);
        let secret = Hit {
            secure: true,
            name: "hunter2".into(),
            ..hit.clone()
        };
        assert_eq!(
            check(hit_test_body(Some(&secret), false, (42, 7)))["name"],
            ""
        );
        assert_eq!(
            check(hit_test_body(Some(&hit), true, (42, 7)))["withheld"],
            "denied_app"
        );
        let denied = Hit {
            bundle_id: "1password.exe".into(),
            ..hit.clone()
        };
        if crate::protocol::is_denied_windows_app("1password.exe") {
            assert_eq!(
                check(hit_test_body(Some(&denied), false, (42, 7)))["withheld"],
                "denied_app"
            );
        }
        assert_eq!(check(hit_test_body(None, false, (42, 7)))["role"], "");
        // A Store app's password manager drawn inside its frame: withheld by the drawing app.
        if crate::protocol::is_denied_windows_app("1password.exe") {
            let framed = Hit {
                bundle_id: "applicationframehost.exe".into(),
                content_pid: Some(43),
                content_app: Some("1password.exe".into()),
                ..hit.clone()
            };
            assert_eq!(
                check(hit_test_body(Some(&framed), false, (42, 7)))["withheld"],
                "denied_app"
            );
        }
        // Under one of this helper's panels: the window below, unnamed.
        let below = Hit {
            role: "AXWindow".into(),
            name: String::new(),
            read: false,
            below: true,
            ..hit.clone()
        };
        let b = check(hit_test_body(Some(&below), false, (42, 7)));
        assert_eq!(
            (b["role"].as_str(), b["name"].as_str()),
            (Some("AXWindow"), Some(""))
        );
        assert_eq!(b["inWindow"], true);
    }

    fn node(role: &str, name: &str) -> PathNode {
        PathNode {
            role: role.into(),
            name: name.into(),
            ..PathNode::default()
        }
    }

    #[test]
    fn the_whole_path_under_a_point_is_checked_and_nothing_unread_passes() {
        // Unread, or empty: never safe.
        assert_eq!(path_refusal(None, false), Some("unknown_target"));
        assert_eq!(path_refusal(Some(&[]), false), Some("unknown_target"));
        let plain = [node("AXImage", "Canvas"), node("AXWindow", "Paint")];
        assert_eq!(path_refusal(Some(&plain), false), None);
        // A password field anywhere on the path, even above the element.
        let secret = [
            node("AXStaticText", ""),
            PathNode {
                secure: true,
                ..node("AXTextField", "")
            },
            node("AXWindow", "Settings"),
        ];
        assert_eq!(path_refusal(Some(&secret), false), Some("secure_field"));
        // A human check or a signature named by an ancestor.
        let check = [node("AXImage", ""), node("AXGroup", "I'm not a robot")];
        assert_eq!(path_refusal(Some(&check), false), Some("human_check"));
        let sign = [node("AXGroup", ""), node("AXGroup", "Sign here")];
        assert_eq!(path_refusal(Some(&sign), false), Some("signature_field"));
        // An editor's integrated terminal: only in an editor that has one.
        let term = [
            node("AXTextArea", "Terminal input"),
            node("AXList", "Terminal 1, pwsh"),
            node("AXWindow", "app.ts - Visual Studio Code"),
        ];
        assert_eq!(path_refusal(Some(&term), true), Some("terminal"));
        assert_eq!(path_refusal(Some(&term), false), None);
        assert!(is_terminal_host("Code.exe") && is_terminal_host("cursor.exe"));
        assert!(!is_terminal_host("notepad.exe"));
        assert!(is_terminal_element("AXGroup", "TERMINAL"));
        assert!(is_terminal_element("terminal", ""));
        assert!(!is_terminal_element("AXGroup", "Terminally online"));
        assert!(!is_terminal_element("AXGroup", "Exterminal"));
    }

    #[test]
    fn a_stroke_inside_a_link_or_a_field_is_on_a_control() {
        // The text of a link: the leaf is static text, its parent the link.
        let link = [
            node("AXStaticText", "Read more"),
            node("AXLink", "Read more"),
            node("AXDocument", "Example"),
        ];
        assert!(draw_on_path(&link));
        assert_eq!(pressing_control(&link), Some(1));
        // A clickable element with no control role takes a press.
        let clickable = [
            node("AXImage", ""),
            PathNode {
                pressable: true,
                ..node("AXGroup", "")
            },
        ];
        assert!(draw_on_path(&clickable));
        // A canvas on a web page: the page's Document is no text area.
        let canvas = [
            node("AXImage", "Board"),
            node("AXDocument", "Whiteboard"),
            node("AXWindow", "Whiteboard - Edge"),
        ];
        assert!(!draw_on_path(&canvas));
        assert_eq!(pressing_control(&canvas), None);
        assert_eq!(path_role(50030, false), "AXDocument");
        assert_eq!(path_role(50030, true), "AXTextArea");
        assert_eq!(path_role(50032, true), "AXWindow");
        assert_eq!(path_role(50000, false), "AXButton");
        assert_eq!(path_role(50033, true), "AXGroup");
    }

    #[test]
    fn an_element_counts_only_when_its_window_is_proven() {
        let helper = |h: isize| h == 99;
        assert_eq!(owner(Some(7), 7, helper), Owner::Window);
        assert_eq!(owner(Some(99), 7, helper), Owner::Helper);
        // Another window's element, or no native window reached at all.
        assert_eq!(owner(Some(8), 7, helper), Owner::Unknown);
        assert_eq!(owner(None, 7, helper), Owner::Unknown);
    }

    #[test]
    fn the_companion_blocks_a_gesture_within_48_px() {
        let pill = (400.0, 700.0, 200.0, 40.0);
        // 10 and 40 px above the pill are inside the 48 px margin; 50 px is not.
        assert!(companion_blocks((420.0, 640.0, 50.0, 50.0), &[pill]));
        assert!(companion_blocks((420.0, 610.0, 50.0, 50.0), &[pill]));
        assert!(!companion_blocks((420.0, 600.0, 50.0, 50.0), &[pill]));
        assert!(!companion_blocks((420.0, 500.0, 50.0, 50.0), &[pill]));
        assert!(!companion_blocks(
            (420.0, 600.0, 50.0, 50.0),
            &[(0.0, 0.0, 0.0, 0.0)]
        ));
    }

    // --- The runner on a fake clock ------------------------------------------------------

    #[derive(Debug, Clone, PartialEq)]
    enum Step {
        Mods,
        Move(f64, f64, f64),
        Down(f64),
        Up(f64),
        Release(f64),
    }

    #[derive(Default)]
    struct Fake {
        clock: f64,
        log: Vec<Step>,
        held: bool,
        /// Interrupted once the clock reaches this.
        stop_at: Option<f64>,
        /// The gate closes after this many posts.
        gate_after: Option<usize>,
        down_refusals: Vec<(usize, &'static str)>,
        up_refusal: Option<&'static str>,
        down_result: Option<Posted>,
        unsteady_after: Option<usize>,
        check_ms: f64,
        steady_calls: usize,
        release_ok: Option<bool>,
        /// The observed window no longer owns the stroke's start.
        lost_start: bool,
    }

    impl Fake {
        fn posts(&self) -> usize {
            self.log
                .iter()
                .filter(|s| !matches!(s, Step::Release(_)))
                .count()
        }

        fn gate(&self) -> bool {
            self.gate_after.is_none_or(|n| self.posts() < n)
        }
    }

    impl Driver for Fake {
        fn now(&mut self) -> f64 {
            self.clock
        }
        fn sleep(&mut self, ms: f64) {
            assert!(
                ms <= SLEEP_SLICE_MS.max(DRAG_END_MS) + 1e-9,
                "slept {ms} ms"
            );
            self.clock += ms;
        }
        fn interrupted(&mut self) -> bool {
            self.stop_at.is_some_and(|at| self.clock >= at)
        }
        fn steady(&mut self) -> bool {
            self.steady_calls += 1;
            self.unsteady_after.is_none_or(|n| self.steady_calls <= n)
        }
        fn before_down(&mut self, stroke: usize, _: f64, _: f64) -> Option<&'static str> {
            self.clock += self.check_ms;
            self.down_refusals
                .iter()
                .find(|(s, _)| *s == stroke)
                .map(|(_, r)| *r)
        }
        fn before_up(&mut self, _: usize, _: f64, _: f64) -> Option<&'static str> {
            self.up_refusal
        }
        fn owns(&mut self, _: f64, _: f64) -> bool {
            !self.lost_start
        }
        fn hold_mods(&mut self) -> Posted {
            self.log.push(Step::Mods);
            self.held = true;
            Posted::Done
        }
        fn move_to(&mut self, x: f64, y: f64) -> Posted {
            if !self.gate() {
                return Posted::Stopped;
            }
            self.log.push(Step::Move(self.clock, x, y));
            Posted::Done
        }
        fn down(&mut self) -> Posted {
            if !self.gate() {
                return Posted::Stopped;
            }
            let result = self.down_result.unwrap_or(Posted::Done);
            if result != Posted::Blocked {
                self.held = true;
                self.log.push(Step::Down(self.clock));
            }
            result
        }
        fn up(&mut self) -> Posted {
            self.log.push(Step::Up(self.clock));
            self.held = false;
            Posted::Done
        }
        fn release(&mut self) -> bool {
            self.log.push(Step::Release(self.clock));
            let ok = self.release_ok.unwrap_or(true);
            if ok {
                self.held = false;
            }
            ok
        }
    }

    fn drag() -> Plan {
        drag_plan(
            &Drag::from_command(&json!({
                "verb": "drag", "x1": 100, "y1": 100, "x2": 600, "y2": 400, "via": [],
                "button": "left", "holdMs": 120, "ms": null, "mods": []
            }))
            .unwrap(),
        )
    }

    fn two_lines() -> Plan {
        draw_plan(
            &[
                vec![(100.0, 100.0), (300.0, 100.0)],
                vec![(100.0, 200.0), (600.0, 200.0)],
            ],
            1400.0,
        )
    }

    #[test]
    fn a_drag_posts_every_event_at_its_planned_time() {
        let plan = drag();
        let mut fake = Fake::default();
        assert_eq!(run(&plan, false, &mut fake), ("done", None));
        assert!(!fake.held, "nothing stays down");
        assert_eq!(fake.posts(), plan.events.len());
        for (step, event) in fake.log.iter().zip(&plan.events) {
            let at = match step {
                Step::Move(at, x, y) => {
                    assert_eq!((*x, *y), (event.x, event.y));
                    *at
                }
                Step::Down(at) | Step::Up(at) => *at,
                other => panic!("unexpected {other:?}"),
            };
            assert!(
                (at - event.t).abs() < 1e-6,
                "{step:?} at {at}, planned {}",
                event.t
            );
        }
        assert!(matches!(fake.log[1], Step::Down(_)));
        assert!(matches!(fake.log.last(), Some(Step::Up(_))));
    }

    #[test]
    fn a_cancel_mid_drag_lets_go_within_one_slice() {
        let plan = drag();
        // During the 120 ms hold.
        let mut fake = Fake {
            stop_at: Some(90.0),
            ..Fake::default()
        };
        assert_eq!(
            run(&plan, false, &mut fake),
            ("unknown_effect", Some(MID_DRAG))
        );
        assert!(!fake.held);
        let Some(Step::Release(at)) = fake.log.last() else {
            panic!("no release: {:?}", fake.log);
        };
        assert!(*at - 90.0 <= SLEEP_SLICE_MS, "let go at {at}");
        assert!(
            !fake.log.iter().any(|s| matches!(s, Step::Up(_))),
            "no drop"
        );
    }

    #[test]
    fn a_closed_gate_mid_drag_lets_go_and_before_the_down_stops() {
        let plan = drag();
        let mut fake = Fake {
            gate_after: Some(10),
            ..Fake::default()
        };
        assert_eq!(
            run(&plan, false, &mut fake),
            ("unknown_effect", Some(MID_DRAG))
        );
        assert!(!fake.held);
        let mut early = Fake {
            gate_after: Some(1),
            ..Fake::default()
        };
        assert_eq!(run(&plan, false, &mut early), ("stopped", None));
        assert!(!early.log.iter().any(|s| matches!(s, Step::Down(_))));
        let mut before = Fake {
            stop_at: Some(10.0),
            ..Fake::default()
        };
        assert_eq!(run(&plan, false, &mut before), ("stopped", None));
    }

    #[test]
    fn a_refused_first_stroke_posts_no_down() {
        let mut fake = Fake {
            down_refusals: vec![(0, "secure_field")],
            ..Fake::default()
        };
        assert_eq!(
            run(&drag(), false, &mut fake),
            ("refused", Some("secure_field"))
        );
        assert_eq!(fake.posts(), 1, "only the move to the start");
        let mut stale = Fake {
            down_refusals: vec![(0, "stale_target")],
            ..Fake::default()
        };
        assert_eq!(run(&drag(), false, &mut stale), ("stale_target", None));
    }

    #[test]
    fn a_refused_later_stroke_is_uncertain() {
        let mut fake = Fake {
            down_refusals: vec![(1, "draw_on_control")],
            ..Fake::default()
        };
        assert_eq!(
            run(&two_lines(), false, &mut fake),
            ("unknown_effect", Some("draw_on_control"))
        );
        assert_eq!(
            fake.log.iter().filter(|s| matches!(s, Step::Up(_))).count(),
            1,
            "the first stroke landed"
        );
        assert!(!fake.held);
    }

    #[test]
    fn a_changed_drop_backs_out_to_the_start() {
        let plan = drag();
        let mut fake = Fake {
            up_refusal: Some(DROP_CHANGED),
            ..Fake::default()
        };
        assert_eq!(
            run(&plan, false, &mut fake),
            ("unknown_effect", Some(DROP_CHANGED))
        );
        let n = fake.log.len();
        assert!(
            matches!(fake.log[n - 2], Step::Move(_, 100.0, 100.0)),
            "{:?}",
            fake.log
        );
        assert!(matches!(fake.log[n - 1], Step::Release(_)));
        assert!(
            !fake.log.iter().any(|s| matches!(s, Step::Up(_))),
            "never dropped"
        );
    }

    #[test]
    fn a_back_out_never_drags_over_a_window_that_took_the_start() {
        let plan = drag();
        let start_moves = |log: &[Step]| {
            log.iter()
                .filter(|s| matches!(s, Step::Move(_, 100.0, 100.0)))
                .count()
        };
        // The start belongs to another window now: let go where the pointer is.
        let mut lost = Fake {
            up_refusal: Some(DROP_CHANGED),
            lost_start: true,
            ..Fake::default()
        };
        assert_eq!(
            run(&plan, false, &mut lost),
            ("unknown_effect", Some(DROP_CHANGED))
        );
        assert_eq!(start_moves(&lost.log), 1, "only the move to the start");
        assert!(matches!(lost.log.last(), Some(Step::Release(_))));
        assert!(!lost.held);
        // A cancel during the stillness at the start lets go within one slice, not 120 ms.
        let up_at = plan.events[plan.events.len() - 1].t;
        let mut cut = Fake {
            up_refusal: Some(DROP_CHANGED),
            stop_at: Some(up_at + 30.0),
            ..Fake::default()
        };
        assert_eq!(
            run(&plan, false, &mut cut),
            ("unknown_effect", Some(DROP_CHANGED))
        );
        let Some(Step::Release(at)) = cut.log.last() else {
            panic!("no release: {:?}", cut.log);
        };
        assert!(
            *at <= up_at + 30.0 + SLEEP_SLICE_MS && *at < up_at + DRAG_END_MS,
            "let go at {at}, the up was due at {up_at}"
        );
        assert_eq!(start_moves(&cut.log), 2, "it went back to the start");
        // No longer in front at the up: no move back either.
        let mut away = Fake {
            up_refusal: Some(DROP_CHANGED),
            unsteady_after: Some(usize::MAX),
            ..Fake::default()
        };
        // Steady through the whole drag, then not: count the checks of a clean run first.
        let mut count = Fake::default();
        assert_eq!(run(&plan, false, &mut count), ("done", None));
        away.unsteady_after = Some(count.steady_calls);
        let _ = run(&plan, false, &mut away);
        assert_eq!(start_moves(&away.log), 1);
        assert!(!away.held);
    }

    #[test]
    fn the_front_is_read_through_a_long_hold_and_before_every_move() {
        let plan = drag_plan(
            &Drag::from_command(&json!({
                "verb": "drag", "x1": 100, "y1": 100, "x2": 600, "y2": 400, "via": [],
                "button": "left", "holdMs": 3000, "ms": null, "mods": []
            }))
            .unwrap(),
        );
        // A window comes in front during the 3 s hold: let go within one slice, no move.
        let mut fake = Fake {
            unsteady_after: Some(3),
            ..Fake::default()
        };
        assert_eq!(
            run(&plan, false, &mut fake),
            ("unknown_effect", Some(MID_DRAG))
        );
        let down_at = match fake.log[1] {
            Step::Down(at) => at,
            ref other => panic!("{other:?}"),
        };
        let Some(Step::Release(at)) = fake.log.last() else {
            panic!("no release: {:?}", fake.log);
        };
        assert!(*at - down_at <= 4.0 * SLEEP_SLICE_MS, "let go at {at}");
        assert_eq!(fake.log.len(), 3, "move, down, release: {:?}", fake.log);
        // While the button is down every event reads it: the first unsteady read lets go.
        let mut clean = Fake::default();
        assert_eq!(run(&drag(), false, &mut clean), ("done", None));
        let drags = drag()
            .events
            .iter()
            .filter(|e| e.kind == Kind::Drag)
            .count();
        assert!(clean.steady_calls >= drags, "{} reads", clean.steady_calls);
    }

    #[test]
    fn a_nudge_past_an_edge_stays_on_the_frame() {
        let mut plan = drag_plan(
            &Drag::from_command(&json!({
                "verb": "drag", "x1": 2, "y1": 100, "x2": 0, "y2": 100, "via": [],
                "button": "left", "holdMs": 0, "ms": null, "mods": []
            }))
            .unwrap(),
        );
        assert!(
            plan.events.iter().any(|e| e.x < 0.0),
            "the shared plan aims off the edge"
        );
        let (events, ms) = (plan.events.len(), plan.ms);
        keep_in_frame(&mut plan, 1024.0, 768.0);
        assert!(
            plan.events
                .iter()
                .all(|e| (0.0..1024.0).contains(&e.x) && (0.0..768.0).contains(&e.y))
        );
        assert_eq!(
            (plan.events.len(), plan.ms),
            (events, ms),
            "timing as planned"
        );
        // A step rounded onto the far edge moves onto the last pixel; points inside stay.
        let mut edge = Plan {
            events: vec![
                Event {
                    t: 0.0,
                    kind: Kind::Drag,
                    x: 1024.0,
                    y: 767.95,
                },
                Event {
                    t: 8.0,
                    kind: Kind::Drag,
                    x: 512.5,
                    y: 0.0,
                },
            ],
            ms: 8.0,
        };
        keep_in_frame(&mut edge, 1024.0, 768.0);
        assert!(edge.events[0].x < 1024.0 && edge.events[0].y == 767.95);
        assert_eq!((edge.events[1].x, edge.events[1].y), (512.5, 0.0));
    }

    #[test]
    fn an_unproven_down_is_let_go() {
        let mut fake = Fake {
            down_result: Some(Posted::Uncertain),
            ..Fake::default()
        };
        assert_eq!(
            run(&drag(), false, &mut fake),
            ("unknown_effect", Some(MID_DRAG))
        );
        assert!(!fake.held);
        let mut blocked = Fake {
            down_result: Some(Posted::Blocked),
            ..Fake::default()
        };
        assert_eq!(
            run(&drag(), false, &mut blocked),
            ("unknown_effect", Some("event_failed")),
            "the move went in"
        );
    }

    #[test]
    fn the_window_leaving_the_front_mid_drag_lets_go() {
        let mut fake = Fake {
            unsteady_after: Some(2),
            ..Fake::default()
        };
        assert_eq!(
            run(&drag(), false, &mut fake),
            ("unknown_effect", Some(MID_DRAG))
        );
        assert!(!fake.held);
    }

    #[test]
    fn a_failed_release_says_so() {
        let mut fake = Fake {
            stop_at: Some(60.0),
            release_ok: Some(false),
            ..Fake::default()
        };
        assert_eq!(
            run(&drag(), false, &mut fake),
            ("unknown_effect", Some(RELEASE_FAILED))
        );
    }

    #[test]
    fn a_slow_check_does_not_make_the_next_events_burst() {
        let plan = two_lines();
        let mut fake = Fake {
            check_ms: 50.0,
            ..Fake::default()
        };
        assert_eq!(run(&plan, false, &mut fake), ("done", None));
        // After each down the paced moves still come one step apart.
        let times: Vec<f64> = fake
            .log
            .iter()
            .filter_map(|s| match s {
                Step::Move(at, ..) => Some(*at),
                _ => None,
            })
            .collect();
        for w in times.windows(2) {
            assert!(w[1] - w[0] >= STEP_MS - 1e-6, "{w:?}");
        }
    }

    #[test]
    fn a_drag_with_modifiers_presses_them_before_the_down() {
        let mut fake = Fake::default();
        assert_eq!(run(&drag(), true, &mut fake), ("done", None));
        assert_eq!(fake.log[1], Step::Mods);
        assert!(matches!(fake.log[2], Step::Down(_)));
        assert!(!fake.held);
    }
}
