//! The `confirm`, `handoff` and `showInput` panels (design 5.1 rows confirm, handoff and
//! showInput; design section 8), the Windows twins of the approval card, the hand-off panel and
//! the pill's typing field in native/live-control/LiveCompanion.swift.
//!
//! - **confirm** shows the exact step, as this helper reads it from the command and the look,
//!   beside the point it acts on (or above the pill). An Approve binds that step on that look
//!   for 15 s to no key, click or scroll since, and forgives the click itself
//!   (runtime.rs `Events::approve` and `admit_person`, the Mac's `approval`), so the act the
//!   desktop sends next can run while any other act is refused `not_approved`.
//!   Only a physical click on Approve approves:
//!   the panel's own low level mouse hook refuses a click whose record carries `LLMHF_INJECTED`
//!   or `LLMHF_LOWER_IL_INJECTED`, or this helper's tag, and a click without a matching record.
//!   The panel's own message is logical; the hook's record is matched by the left button, or by
//!   either button while the buttons are swapped ([`proves_primary`]). The mapping is read once
//!   when the panel opens: a press or release made, or a record taken, under another mapping is
//!   refused. Inter-thread sent messages (`InSendMessageEx(None) != ISMEX_NOSEND`) are refused,
//!   and while the buttons are swapped a primary press or release drains pending
//!   `WM_RBUTTONDOWN..=WM_RBUTTONUP` messages on the panel first so a queued hardware secondary
//!   click marks its records used before the primary message reads them ([`read_secondary`]). A
//!   secondary press or release on the panel marks every record it may own as used, and drops the
//!   click in progress when a primary message took one first.
//!   Approve arms 0.5 s after the panel shows; the press and the release must both be fresh,
//!   single, within 1.25 s and 8 px of each other (`LocalClick` on the Mac). Esc, Cancel, a
//!   `cancel` and the stop answer `cancel`; the countdown answers `timeout`, and a click after
//!   it is a timeout too, never a yes.
//! - **handoff** shows the message in a Win32 edit control the person may change. Only a
//!   physical click on Send sends, exactly the text shown or nothing; Return types a new line.
//! - **showInput** opens the pill's typing field and gives it the keyboard; Return emits
//!   `typed` and gives the keyboard back to the window that had it, Esc only gives it back.
//!
//! Every panel is excluded from capture (`WDA_EXCLUDEFROMCAPTURE`, read back before it shows)
//! and closes on a `cancel` or the stop (the runtime's notices). The low level hooks run only
//! while the confirmation or the hand-off waits: the typing field has the keyboard and reads its
//! own Return and Esc. The rules (the click, the
//! countdown, the step's words, the hand-off text and the placement) are pure and tested on every
//! OS; the windows are Windows only.

use serde_json::{Value, json};

/// The hello capabilities this module serves on Windows: `handoff` and `showInput` through
/// runtime.rs. `confirm` has no capability name of its own: dispatch.rs routes it here with this
/// module, and it answers `unsupported` while [`confirm_served`] is false. dispatch.rs lists only
/// what a module names here.
pub const CAPABILITIES: &[&str] = &["handoff", "showInput"];

/// Whether `confirm` shows its panel: on, since an approval now binds its act (runtime.rs
/// `admit_person`: the pointer's way to Approve and back does not refuse it, a press does).
/// [`serve_confirm`] turns it off in a process, for a check that wants the old `unsupported`.
static CONFIRM_SERVED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

pub fn confirm_served() -> bool {
    CONFIRM_SERVED.load(std::sync::atomic::Ordering::SeqCst)
}

/// Turns the confirmation panel on or off in this process. Only tests call it; the helper's
/// `main` never does.
pub fn serve_confirm(on: bool) {
    CONFIRM_SERVED.store(on, std::sync::atomic::Ordering::SeqCst);
}

/// Presses and releases on Approve or Send that the panel refused (injected, tagged, stale, a
/// double click or before the arm), counted since the process started. The desktop tests read
/// it to prove a refused click reached the button.
static REFUSED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn refused_presses() -> u64 {
    REFUSED.load(std::sync::atomic::Ordering::SeqCst)
}

#[cfg(windows)]
fn refused_one() {
    REFUSED.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
}

/// Approve and Send take no click this soon after they show.
pub const ARM_MS: f64 = 500.0;
/// A press or release older than this when the panel reads it is stale.
pub const FRESH_MS: f64 = 200.0;
/// The release must come this soon after the press.
pub const CLICK_MS: f64 = 1250.0;
/// And this close to it.
pub const CLICK_SLOP_PX: f64 = 8.0;
/// A confirmation without a usable `seconds` cancels after this long.
pub const DEFAULT_SECONDS: u64 = 8;
/// The most text a confirmation shows, and so the most a step that needs approval types.
pub const CONFIRM_TEXT_LIMIT: usize = 240;
/// The longest `typed` text and hand-off message, in UTF-16 units.
pub const MAX_TEXT_UNITS: usize = 2000;

/// `MSLLHOOKSTRUCT.flags`: the event came from `SendInput` or another program.
pub const LLMHF_INJECTED: u32 = 0x1;
pub const LLMHF_LOWER_IL_INJECTED: u32 = 0x2;

pub const APPROVE_HINT: &str = "Click Approve on this PC.";
pub const APPROVE_AGAIN: &str = "Click Approve again on this PC.";
pub const SEND_AGAIN: &str = "Click Send directly on this PC.";
pub const HANDOFF_NOTE: &str =
    "Only this text is sent. No screenshot, history or screen text is included.";
pub const HANDOFF_UNSUPPORTED: &str = "This message has a character that cannot be sent, such as a line separator. Remove it, then Send.";
pub const HANDOFF_TOO_LONG: &str =
    "This message is too long. Shorten it to 2,000 characters, then Send.";
pub const INPUT_FLASH: &str = "Type your request, then press Return.";

pub fn countdown(seconds: u64) -> String {
    format!("Cancels in {seconds} s \u{b7} Esc cancels")
}

pub fn handoff_title(destination: &str) -> String {
    format!("Send to {destination}?")
}

// ---------------------------------------------------------------------------------------------
// The physical click

/// Whether a low level mouse record is the person's: not injected by any program, and not
/// tagged as this helper's own.
pub fn physical(flags: u32, extra: usize) -> bool {
    flags & (LLMHF_INJECTED | LLMHF_LOWER_IL_INJECTED) == 0 && crate::hooks::tagged(extra).is_none()
}

/// The button a low level mouse record names: `WM_LBUTTONDOWN` and `WM_LBUTTONUP`, or
/// `WM_RBUTTONDOWN` and `WM_RBUTTONUP`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HookButton {
    Left,
    Right,
}

/// Whether a hook record of `button` may prove a primary press or release a panel received.
/// The panel's own message is logical: the primary click arrives as `WM_LBUTTONDOWN` whatever
/// the mapping. Microsoft's documentation does not say whether `WH_MOUSE_LL` names the physical
/// or the logical button while the buttons are swapped (`SM_SWAPBUTTON`), so then a record of
/// either button may prove it; with the buttons as they come, only the left one. Whether the
/// record is the person's, never injected and never tagged, is [`physical`]'s question, asked of
/// every record a message matches either way. Pure.
pub fn proves_primary(button: HookButton, swapped: bool) -> bool {
    button == HookButton::Left || swapped
}

/// One press or release on a panel button, as the panel read it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Sample {
    /// When the low level hook saw it, on the helper's clock (ms).
    pub t: f64,
    /// Screen pixels.
    pub x: f64,
    pub y: f64,
    /// A matching low level record that is [`physical`], and nothing injected or tagged.
    pub hardware: bool,
    /// 1, or 2 and more for the later presses of a double click.
    pub clicks: u32,
    /// For a release read against the hook's records: when the hook saw the last press before
    /// it that bears on a primary one ([`read_sample`]; `-inf` when its records hold none).
    /// A release whose last press is not the one the click began with ends a different press
    /// (one made off the panel), never this click. `None` for a press.
    pub down_before: Option<f64>,
}

/// One left or right button press or release the panel's own low level mouse hook saw.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Record {
    pub down: bool,
    /// The button the hook's message named.
    pub button: HookButton,
    /// Whether the buttons were swapped (`SM_SWAPBUTTON`) when the hook saw it.
    pub swapped: bool,
    /// `MSLLHOOKSTRUCT.time`, on the message clock.
    pub time: u32,
    /// Screen pixels.
    pub x: i32,
    pub y: i32,
    pub flags: u32,
    pub extra: usize,
    /// When the hook saw it, on the helper's clock (ms).
    pub at: f64,
    /// A message on a panel already matched it: one physical press or release proves at most
    /// one message, so a message posted beside it never borrows it.
    pub used: bool,
}

/// What a panel's mouse message says of itself.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Message {
    pub down: bool,
    /// Whether the buttons are swapped (`SM_SWAPBUTTON`) as the panel handles it.
    pub swapped: bool,
    /// Whether this message was sent from another thread (`InSendMessageEx(None) != ISMEX_NOSEND`).
    /// Real hardware clicks arrive through the message queue, never as inter-thread sent messages.
    pub sent: bool,
    /// `GetMessageTime`, `GetMessagePos` and `GetMessageExtraInfo`: what Windows recorded with
    /// the message.
    pub time: u32,
    pub pos: (i32, i32),
    pub extra: usize,
    /// The message's own point (its `lParam`) on the screen, or `None` when it cannot be mapped.
    pub point: Option<(i32, i32)>,
}

fn near(a: (i32, i32), b: (i32, i32), px: i64) -> bool {
    (i64::from(a.0) - i64::from(b.0)).abs() <= px && (i64::from(a.1) - i64::from(b.1)).abs() <= px
}

/// Whether a record is the same press or release as a message: the same direction, within 50 ms
/// on the message clock and 2 px.
fn beside(r: &Record, m: &Message) -> bool {
    r.down == m.down
        && (m.time.wrapping_sub(r.time) as i32).unsigned_abs() <= 50
        && near((r.x, r.y), m.pos, 2)
}

/// The press or release a panel handles, read against its hook's records. It is `hardware` only
/// when the message's own point is where Windows says the cursor was (a message posted with a
/// point of its own is not), it carries no tag of this helper's, and the unused records within
/// 50 ms and 2 px of it are there and all physical. `swapped` is whether the buttons were swapped
/// when the panel opened, read once then: a message handled under another mapping is never
/// hardware. A record bears on the panel's primary press or release when its button may prove it
/// under that mapping ([`proves_primary`]) or the hook saw it under another one; every unused
/// record that bears and is beside the message matches it, one taken under another mapping
/// refuses it, and only records that bear count for the double click and the last press. The
/// records it matched are marked used, so one physical press or release proves at most one
/// message. A press after another press nearby within `double_ms` is part of a double click.
pub fn read_sample(
    records: &mut std::collections::VecDeque<Record>,
    m: Message,
    double_ms: f64,
    swapped: bool,
) -> Sample {
    let bears = |r: &Record| proves_primary(r.button, swapped) || r.swapped != swapped;
    let matched: Vec<usize> = records
        .iter()
        .enumerate()
        .filter(|(_, r)| !r.used && bears(r) && beside(r, &m))
        .map(|(i, _)| i)
        .collect();
    let hardware = !matched.is_empty()
        && matched.iter().all(|&i| {
            let r = &records[i];
            physical(r.flags, r.extra) && r.swapped == swapped
        })
        && !m.sent
        && m.swapped == swapped
        && crate::hooks::tagged(m.extra).is_none()
        && m.point.is_some_and(|p| near(p, m.pos, 2));
    let t = matched.last().map_or(f64::NEG_INFINITY, |&i| records[i].at);
    let clicks = if m.down {
        match records
            .iter()
            .rev()
            .find(|r| r.down && bears(r) && r.at < t)
        {
            Some(e) if t - e.at <= double_ms && near((e.x, e.y), m.pos, 4) => 2,
            _ => 1,
        }
    } else {
        1
    };
    let down_before = (!m.down).then(|| {
        records
            .iter()
            .rev()
            .find(|r| r.down && bears(r) && r.at <= t)
            .map_or(f64::NEG_INFINITY, |r| r.at)
    });
    for &i in &matched {
        records[i].used = true;
    }
    Sample {
        t,
        x: f64::from(m.pos.0),
        y: f64::from(m.pos.1),
        hardware,
        clicks,
        down_before,
    }
}

/// A secondary press or release a panel handles (`WM_RBUTTONDOWN` or `WM_RBUTTONUP`, logical
/// like every panel message), read against its hook's records. Its own record names the right
/// button, or the left one when the hook names physical buttons and they are swapped; either way
/// it is no primary press. Every record of either button beside it is marked used, so no primary
/// message, posted or not, can borrow one later. True when one of them was already used: a
/// message took a record this press may own before the panel read it, and the click in progress
/// must be dropped. A posted secondary message only marks records used and drops a click, so it
/// can refuse a click but never approve one. Pure.
pub fn read_secondary(records: &mut std::collections::VecDeque<Record>, m: &Message) -> bool {
    let mut taken = false;
    for r in records.iter_mut().filter(|r| beside(r, m)) {
        taken |= r.used;
        r.used = true;
    }
    taken
}

/// A click must begin after the panel shows: events queued behind a slow call, drag-ins,
/// double clicks and stale or unmatched releases are refused (`LocalClick` on the Mac).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LocalClick {
    down: Option<Sample>,
    armed_at: f64,
}

impl Default for LocalClick {
    fn default() -> LocalClick {
        LocalClick {
            down: None,
            armed_at: f64::INFINITY,
        }
    }
}

impl LocalClick {
    pub fn armed(now: f64, delay: f64) -> LocalClick {
        LocalClick {
            down: None,
            armed_at: now + delay,
        }
    }

    pub fn arm(&mut self, now: f64, delay: f64) {
        *self = LocalClick::armed(now, delay);
    }

    pub fn tracking(&self) -> bool {
        self.down.is_some()
    }

    fn fresh(&self, s: &Sample, now: f64) -> bool {
        s.hardware
            && s.clicks == 1
            && s.t >= self.armed_at
            && (0.0..=FRESH_MS).contains(&(now - s.t))
    }

    /// A press: true when it may start a click.
    pub fn begin(&mut self, s: Sample, now: f64) -> bool {
        self.down = self.fresh(&s, now).then_some(s);
        self.down.is_some()
    }

    /// A release: true when it ends a click the person made on this button.
    pub fn end(&mut self, s: Sample, now: f64) -> bool {
        let Some(down) = self.down.take() else {
            return false;
        };
        self.fresh(&s, now)
            && (0.0..=CLICK_MS).contains(&(s.t - down.t))
            && (s.x - down.x).hypot(s.y - down.y) <= CLICK_SLOP_PX
            && s.down_before.is_none_or(|d| d == down.t)
    }
}

// ---------------------------------------------------------------------------------------------
// The confirmation

/// The countdown and the answer of one confirmation, on an injected monotonic clock (ms).
#[derive(Clone, Debug, PartialEq)]
pub struct Confirm {
    deadline: f64,
    click: LocalClick,
    answered: bool,
    /// The last press or release on Approve was refused: the hint asks again.
    pub rejected: bool,
}

impl Confirm {
    pub fn new(now: f64, seconds: u64) -> Confirm {
        Confirm {
            deadline: now + seconds as f64 * 1000.0,
            click: LocalClick::armed(now, ARM_MS),
            answered: false,
            rejected: false,
        }
    }

    /// Whole seconds left, rounded up; a late timer never extends it.
    pub fn remaining(&self, now: f64) -> u64 {
        ((self.deadline - now) / 1000.0).ceil().max(0.0) as u64
    }

    pub fn answered(&self) -> bool {
        self.answered
    }

    /// A press on Approve was taken and waits for its release.
    pub fn tracking(&self) -> bool {
        self.click.tracking()
    }

    fn finish(&mut self, answer: &'static str) -> Option<&'static str> {
        if self.answered {
            return None;
        }
        self.answered = true;
        Some(answer)
    }

    /// The timer: `timeout` once the deadline passed.
    pub fn tick(&mut self, now: f64) -> Option<&'static str> {
        if now >= self.deadline {
            self.finish("timeout")
        } else {
            None
        }
    }

    /// A press on Approve; false when refused (the hint then asks again).
    pub fn press(&mut self, s: Sample, now: f64) -> bool {
        if self.answered {
            return false;
        }
        let ok = self.click.begin(s, now);
        if !ok {
            self.click.arm(now, ARM_MS);
            self.rejected = true;
        }
        ok
    }

    /// A release on Approve: `approve` before the deadline, `timeout` after it, or `None` when
    /// the click is refused.
    pub fn release(&mut self, s: Sample, now: f64) -> Option<&'static str> {
        if self.answered || !self.click.tracking() {
            return None;
        }
        if !self.click.end(s, now) {
            self.click.arm(now, ARM_MS);
            self.rejected = true;
            return None;
        }
        self.finish(if now < self.deadline {
            "approve"
        } else {
            "timeout"
        })
    }

    /// The pointer left Approve with the button down: that press is dropped.
    pub fn leave(&mut self, now: f64) {
        if self.click.tracking() {
            self.click.arm(now, ARM_MS);
        }
    }

    /// A secondary press or release on the panel found a record it may own already taken
    /// ([`read_secondary`]): the press that took it is dropped and the hint asks again. True
    /// when a press was dropped.
    pub fn taken(&mut self, now: f64) -> bool {
        if self.answered || !self.click.tracking() {
            return false;
        }
        self.click.arm(now, ARM_MS);
        self.rejected = true;
        true
    }

    /// Esc: anyone's but this helper's own cancels. A cancel never approves.
    pub fn escape(&mut self, tagged: bool) -> Option<&'static str> {
        if tagged { None } else { self.finish("cancel") }
    }

    /// Cancel, a `cancel` request or the stop.
    pub fn cancel(&mut self) -> Option<&'static str> {
        self.finish("cancel")
    }
}

// ---------------------------------------------------------------------------------------------
// What the confirmation says

fn num(c: &Value, k: &str) -> String {
    match c.get(k).and_then(Value::as_f64) {
        Some(v) if v.fract() == 0.0 && v.abs() < 1e15 => format!("{}", v as i64),
        Some(v) => format!("{v}"),
        None => "0".into(),
    }
}

fn line(s: &str, max: usize) -> String {
    crate::uia::clean_name(s, max)
}

/// At most `units` UTF-16 units, cut between characters.
fn prefix_units(s: &str, units: usize) -> String {
    let mut n = 0;
    s.chars()
        .take_while(|c| {
            n += c.len_utf16();
            n <= units
        })
        .collect()
}

/// The exact text, breaks shown as symbols; past the limit, cut with its length named.
pub fn quoted(text: &str) -> String {
    let shown = text
        .replace("\r\n", "\u{23ce}")
        .replace(['\r', '\n'], "\u{23ce}")
        .replace('\t', "\u{21e5}");
    let count = shown.chars().count();
    if count <= CONFIRM_TEXT_LIMIT {
        return format!("\u{201c}{shown}\u{201d}");
    }
    let cut: String = shown.chars().take(CONFIRM_TEXT_LIMIT).collect();
    format!(
        "\u{201c}{cut}\u{2026}\u{201d} ({} characters)",
        text.chars().count()
    )
}

/// Whether a person can see every character the step would type.
pub fn reviewable(command: &Value) -> bool {
    match command.get("verb").and_then(Value::as_str) {
        Some("type" | "typeElement") => command
            .get("text")
            .and_then(Value::as_str)
            .is_some_and(|t| t.chars().count() <= CONFIRM_TEXT_LIMIT),
        _ => true,
    }
}

/// The frame points a step acts on.
pub fn action_points(command: &Value) -> Vec<(f64, f64)> {
    let p = |x: &str, y: &str| Some((command.get(x)?.as_f64()?, command.get(y)?.as_f64()?));
    let list = |v: Option<&Value>| -> Vec<(f64, f64)> {
        v.and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|q| Some((q.get("x")?.as_f64()?, q.get("y")?.as_f64()?)))
                    .collect()
            })
            .unwrap_or_default()
    };
    match command.get("verb").and_then(Value::as_str) {
        Some("click" | "scroll" | "move") => p("x", "y").into_iter().collect(),
        Some("drag") => {
            let mut out: Vec<(f64, f64)> = p("x1", "y1").into_iter().collect();
            out.extend(list(command.get("via")));
            out.extend(p("x2", "y2"));
            out
        }
        Some("draw") => command
            .get("strokes")
            .and_then(Value::as_array)
            .map(|s| s.iter().flat_map(|stroke| list(Some(stroke))).collect())
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// The element a step names, if any.
pub fn element_of(command: &Value) -> Option<u64> {
    match command.get("verb").and_then(Value::as_str) {
        Some("pressElement" | "focusElement" | "typeElement") => command.get("n")?.as_u64(),
        _ => None,
    }
}

fn click_verb(button: &str, count: u64) -> String {
    let base = if button == "left" {
        "Click".to_string()
    } else {
        format!("{}-click", capitalized(button))
    };
    match count {
        1 => base,
        2 if button == "left" => "Double-click".into(),
        2 => format!("{base} twice"),
        3 if button == "left" => "Triple-click".into(),
        n => format!("{base} {n} times"),
    }
}

fn capitalized(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().chain(c).collect(),
        None => String::new(),
    }
}

/// The host of a `visit` URL, or the URL.
fn host(url: &str) -> String {
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or(rest);
    let host = authority.rsplit('@').next().unwrap_or(authority);
    if host.is_empty() {
        url.to_string()
    } else {
        host.to_lowercase()
    }
}

/// The last part of a Windows or POSIX path: never the rest of it.
fn last_part(path: &str) -> &str {
    path.trim_end_matches(['\\', '/'])
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(path)
}

/// The exact step a confirmation approves, from this helper's own reading of the command and
/// its target (`AgentRules.preview` on the Mac).
pub fn preview(command: &Value, target: Option<(&str, &str)>, app: &str) -> String {
    let named = target.map(|(role, name)| {
        let kind = role.strip_prefix("AX").unwrap_or(role).to_lowercase();
        if name.is_empty() {
            format!("the {kind}")
        } else {
            format!("{kind} \u{201c}{}\u{201d}", line(name, 60))
        }
    });
    let place = if app.is_empty() {
        String::new()
    } else {
        format!(" in {}", line(app, 60))
    };
    let s = |k: &str| command.get(k).and_then(Value::as_str).unwrap_or("");
    let keys = |v: Option<&Value>| {
        v.and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join("+")
            })
            .unwrap_or_default()
    };
    let on = named
        .as_ref()
        .map(|n| format!(" on {n}"))
        .unwrap_or_default();
    let or = |fallback: &str| named.clone().unwrap_or_else(|| fallback.to_string());
    let step = match s("verb") {
        "pressElement" => format!("Press {}", or("the control")),
        "focusElement" => format!("Focus {}", or("the field")),
        "typeElement" => format!("Type {} into {}", quoted(s("text")), or("the field")),
        "type" => format!(
            "Type {} into {}",
            quoted(s("text")),
            or("the focused field")
        ),
        "press" => {
            let then = command
                .get("then")
                .map(|t| format!(" then {}", keys(t.get("keys"))))
                .unwrap_or_default();
            format!("Press {}{then}{on}", keys(command.get("keys")))
        }
        "click" => {
            let count = command.get("count").and_then(Value::as_u64).unwrap_or(1);
            format!(
                "{} at {}, {}{on}",
                click_verb(s("button"), count),
                num(command, "x"),
                num(command, "y")
            )
        }
        "scroll" => format!(
            "Scroll {}, {} at {}, {}",
            num(command, "dx"),
            num(command, "dy"),
            num(command, "x"),
            num(command, "y")
        ),
        "move" => format!(
            "Move the pointer to {}, {}",
            num(command, "x"),
            num(command, "y")
        ),
        "arrange" => {
            let apps: Vec<String> = command
                .get("apps")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            return match s("layout") {
                "pair" => format!("Place {} side by side", apps.join(" and ")),
                "fill" => "Fill the screen".into(),
                layout => format!("Move the window to the {layout} half"),
            };
        }
        "window" => {
            return match s("action") {
                "full" => "Make this window full screen",
                "fill" => "Fill the screen with this window",
                "bigger" => "Make this window bigger",
                "smaller" => "Make this window smaller",
                "restore" => "Put this window back",
                _ => "Leave full screen",
            }
            .into();
        }
        "open" => return format!("Open {}", line(s("name"), 60)),
        "openFolder" => return format!("Open the folder {}", line(last_part(s("path")), 60)),
        "openFile" => return format!("Open the file {}", line(last_part(s("path")), 60)),
        "visit" => {
            let app = command
                .get("app")
                .and_then(Value::as_str)
                .map(|a| format!(" in {}", line(a, 40)))
                .unwrap_or_default();
            return format!("Open {}{app}", line(&host(s("url")), 60));
        }
        "wait" => return format!("Wait {} ms", num(command, "ms")),
        "drag" => {
            let verb = match s("button") {
                "left" => "Drag".to_string(),
                b => format!("{}-drag", capitalized(b)),
            };
            format!(
                "{verb} from {}, {} to {}, {}{on}",
                num(command, "x1"),
                num(command, "y1"),
                num(command, "x2"),
                num(command, "y2")
            )
        }
        "draw" => {
            if s("source") == "handwrite" {
                let chars = command.get("chars").and_then(Value::as_u64).unwrap_or(0);
                format!("Write {chars} characters by hand")
            } else {
                let n = command
                    .get("strokes")
                    .and_then(Value::as_array)
                    .map_or(0, Vec::len);
                if n == 1 {
                    "Draw 1 stroke".into()
                } else {
                    format!("Draw {n} strokes")
                }
            }
        }
        "place" => {
            let n = command
                .get("targets")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            return if n == 1 {
                "Place 1 window".into()
            } else {
                format!("Place {n} windows")
            };
        }
        other => format!("{} step", capitalized(other)),
    };
    prefix_units(&format!("{step}{place}"), 600)
}

// ---------------------------------------------------------------------------------------------
// The hand-off text and the typed request

/// A message as the edit control holds it (`\r\n` breaks) in the form the wire carries.
pub fn from_edit(raw: &str) -> String {
    raw.replace("\r\n", "\n")
}

/// A message in the form the edit control shows: every break `\r\n`.
pub fn to_edit(text: &str) -> String {
    text.replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\n', "\r\n")
}

fn handoff_reply(text: &str) -> Value {
    json!({"id": 1, "op": "handoff", "answer": "send", "text": text})
}

fn passes(v: &Value) -> bool {
    crate::protocol::encode(v, crate::protocol::Platform::Windows).is_some()
}

/// Why a hand-off text cannot be sent as shown: `empty`, `unsupported` (a character the wire
/// would drop) or `too_long`. Never cut or rewritten: the person sends what they see.
pub fn handoff_problem(raw: &str) -> Option<&'static str> {
    if raw.trim().is_empty() {
        return Some("empty");
    }
    if passes(&handoff_reply(raw)) {
        return None;
    }
    // Every character read in pieces the wire's length allows, whatever the whole length: a
    // character it would drop is named first, as on the Mac.
    let piece_ok = |piece: &str| passes(&handoff_reply(&format!("a{piece}")));
    let mut piece = String::new();
    let mut units = 0;
    for c in raw.chars() {
        if units + c.len_utf16() >= MAX_TEXT_UNITS {
            if !piece_ok(&piece) {
                return Some("unsupported");
            }
            piece.clear();
            units = 0;
        }
        piece.push(c);
        units += c.len_utf16();
    }
    if !piece_ok(&piece) {
        return Some("unsupported");
    }
    if raw.encode_utf16().count() > MAX_TEXT_UNITS {
        Some("too_long")
    } else {
        Some("unsupported")
    }
}

/// The `typed` event for a submitted field, or `None` when there is nothing to send.
pub fn typed_event(raw: &str) -> Option<Value> {
    let text = raw.trim();
    if text.is_empty() {
        return None;
    }
    let event = json!({"event": "typed", "text": prefix_units(text, MAX_TEXT_UNITS)});
    passes(&event).then_some(event)
}

// ---------------------------------------------------------------------------------------------
// Placement

/// `(left, top, width, height)` in screen pixels.
pub type Area = (f64, f64, f64, f64);

fn clamp_into(x: f64, y: f64, size: (f64, f64), area: Area) -> (f64, f64) {
    let (ax, ay, aw, ah) = area;
    (
        x.clamp(ax, (ax + aw - size.0).max(ax)),
        y.clamp(ay, (ay + ah - size.1).max(ay)),
    )
}

/// Beside a point, never over it: below and right of it, flipped where the area ends.
pub fn place_near(p: (f64, f64), size: (f64, f64), area: Area, gap: f64) -> (f64, f64) {
    let (ax, ay, aw, ah) = area;
    let mut x = p.0 + gap;
    if x + size.0 > ax + aw {
        x = p.0 - gap - size.0;
    }
    let mut y = p.1 + gap;
    if y + size.1 > ay + ah {
        y = p.1 - gap - size.1;
    }
    clamp_into(x, y, size, area)
}

/// Centred just above the pill, or near the bottom of the area without one.
pub fn place_above(pill: Option<Area>, size: (f64, f64), area: Area, gap: f64) -> (f64, f64) {
    let (ax, ay, aw, ah) = area;
    let (x, y) = match pill {
        Some((px, py, pw, _)) => (px + pw / 2.0 - size.0 / 2.0, py - gap - size.1),
        None => (ax + aw / 2.0 - size.0 / 2.0, ay + ah - size.1 - gap * 8.0),
    };
    clamp_into(x.round(), y.round(), size, area)
}

/// `(left, top, right, bottom)` in a panel's client pixels.
pub type Bounds = (i32, i32, i32, i32);

/// Approve and Cancel on the confirmation's bottom row, right-aligned, from its client size.
pub fn confirm_buttons(width: i32, height: i32, scale: f64) -> [Bounds; 2] {
    let px = |v: f64| (v * scale).round() as i32;
    let (top, bottom) = (height - px(45.0), height - px(15.0));
    [
        (width - px(196.0), top, width - px(100.0), bottom),
        (width - px(96.0), top, width - px(16.0), bottom),
    ]
}

// ---------------------------------------------------------------------------------------------
// Windows

/// runtime.rs routes here: `confirm` and `handoff` on the worker, `showInput` on the companion.
#[cfg(windows)]
pub fn handle(
    session: &mut crate::runtime::Session,
    request: &crate::protocol::Request,
) -> crate::runtime::Reply {
    match request.op.as_str() {
        "confirm" if confirm_served() => win::confirm(session, request),
        "handoff" => win::handoff(session, request),
        "showInput" => Some(win::show_input(session, request)),
        _ => Some(crate::runtime::error(
            request.id,
            &request.op,
            "unsupported",
        )),
    }
}

/// The panels on screen now, in screen pixels: they take clicks, so no gesture may come near.
#[cfg(windows)]
pub fn clickable() -> Vec<crate::displays::Rect> {
    win::clickable()
}

/// Whether a window is one of this helper's panels (the typing field skips them when it
/// remembers the window to give the keyboard back to). The low level hooks never ask: a press on
/// a panel counts as the person's, as the Mac's `panelClick` does, and an approval is bound to
/// the presses counted when it is given, the approving press among them.
#[cfg(windows)]
pub fn is_panel(hwnd: isize) -> bool {
    win::is_panel(hwnd)
}

#[cfg(windows)]
mod win {
    use super::*;
    use crate::displays::{self, Rect};
    use crate::hooks::{helper_time, tagged};
    use crate::overlay::{Kind, pill};
    use crate::protocol::Request;
    use crate::runtime::{Events, Later, Notice, Reply, Session, error};
    use std::cell::RefCell;
    use std::collections::VecDeque;
    use std::sync::mpsc::{self, Sender};
    use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
    use std::time::Duration;
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        BeginPaint, CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, ClientToScreen, CreateFontW, CreatePen,
        CreateSolidBrush, DEFAULT_CHARSET, DRAW_TEXT_FORMAT, DT_CALCRECT, DT_CENTER,
        DT_END_ELLIPSIS, DT_NOPREFIX, DT_SINGLELINE, DT_VCENTER, DT_WORDBREAK, DeleteObject,
        DrawTextW, EndPaint, FW_NORMAL, FW_SEMIBOLD, FillRect, GetDC, HDC, HFONT, InvalidateRect,
        LineTo, MoveToEx, OUT_DEFAULT_PRECIS, PAINTSTRUCT, PS_SOLID, ReleaseDC, SelectObject,
        SetBkMode, SetTextColor, TRANSPARENT,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetDoubleClickTime, ReleaseCapture, SetCapture, SetFocus, VK_ESCAPE, VK_RETURN,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, CallNextHookEx, CreateWindowExW, DefWindowProcW, DestroyWindow,
        DispatchMessageW, ES_AUTOHSCROLL, ES_AUTOVSCROLL, ES_MULTILINE, ES_WANTRETURN,
        GetClassNameW, GetClientRect, GetForegroundWindow, GetMessageExtraInfo, GetMessagePos,
        GetMessageTime, GetMessageW, GetSystemMetrics, GetWindowRect, GetWindowTextLengthW,
        GetWindowTextW, GetWindowThreadProcessId, HHOOK, HWND_TOPMOST, IDC_ARROW, ISMEX_NOSEND,
        InSendMessageEx, IsHungAppWindow, IsWindow, KBDLLHOOKSTRUCT, KillTimer, LoadCursorW,
        MA_NOACTIVATE, MSG, MSLLHOOKSTRUCT, PM_NOREMOVE, PM_REMOVE, PeekMessageW,
        PostThreadMessageW, RegisterClassW, SM_SWAPBUTTON, SMTO_ABORTIFHUNG, SW_SHOW,
        SW_SHOWNOACTIVATE, SWP_NOACTIVATE, SendMessageTimeoutW, SendMessageW, SetForegroundWindow,
        SetTimer, SetWindowPos, SetWindowsHookExW, ShowWindow, TranslateMessage,
        UnhookWindowsHookEx, WA_INACTIVE, WH_KEYBOARD_LL, WH_MOUSE_LL, WINDOW_STYLE, WM_ACTIVATE,
        WM_APP, WM_CAPTURECHANGED, WM_CHAR, WM_CLOSE, WM_KEYDOWN, WM_LBUTTONDOWN, WM_LBUTTONUP,
        WM_MOUSEACTIVATE, WM_MOUSEMOVE, WM_NULL, WM_PAINT, WM_RBUTTONDOWN, WM_RBUTTONUP,
        WM_SETFONT, WM_SYSKEYDOWN, WM_TIMER, WM_USER, WNDCLASSW, WS_BORDER, WS_CHILD,
        WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP, WS_TABSTOP, WS_VISIBLE,
        WS_VSCROLL,
    };
    use windows::core::{PCWSTR, w};

    const CLASS: PCWSTR = w!("PersiJarvisPanel");
    const EDIT: PCWSTR = w!("EDIT");
    /// `EM_SETSEL` and `EM_LIMITTEXT` (Win32_UI_Controls is not among this crate's features).
    const EM_SETSEL: u32 = 0x00B1;
    const EM_LIMITTEXT: u32 = 0x00C5;
    const WM_RUN: u32 = WM_APP + 31;
    const WM_ESC: u32 = WM_APP + 32;
    /// The person activated another window while the typing field was open.
    const WM_LEFT: u32 = WM_APP + 33;
    const TIMER: usize = 1;
    const HOOK: &str = "panels";
    /// How long the typing field waits for the window in front to answer before it borrows that
    /// window's input to take the keyboard; a window that does not answer is never borrowed.
    const RESPONSIVE_MS: u32 = 150;
    const EDGE: u32 = 0x3A3150;
    const MUTED: u32 = 0xB9B3CC;

    type Slot = Arc<Mutex<Option<Later>>>;

    fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
        m.lock().unwrap_or_else(|p| p.into_inner())
    }

    // --- What other threads see ----------------------------------------------------------

    #[derive(Default)]
    struct Panels {
        thread: u32,
        tx: Option<Sender<Cmd>>,
        /// The confirmation and the hand-off waiting for an answer.
        confirm: Option<(i64, Slot)>,
        handoff: Option<(i64, Slot)>,
        /// Every panel on screen, in screen pixels.
        rects: Vec<(isize, Rect)>,
    }

    static PANELS: LazyLock<Mutex<Panels>> = LazyLock::new(|| Mutex::new(Panels::default()));

    enum Cmd {
        Confirm(ConfirmCard),
        Handoff(HandoffCard),
        Input(Placement, Events, Sender<bool>),
        /// A `cancel` or the stop: every panel closes; the waiting requests are answered.
        CloseAll,
    }

    #[derive(Clone, Copy)]
    struct Placement {
        area: Rect,
        pill: Option<Rect>,
        scale: f64,
        near: Option<(i32, i32)>,
    }

    struct ConfirmCard {
        id: i64,
        text: String,
        note: Option<String>,
        detail: String,
        seconds: u64,
        place: Placement,
        slot: Slot,
        /// What an Approve binds: the step on its look, through the runtime.
        approval: Bound,
    }

    /// The step a confirmation approves, and the session handle that records the approval.
    struct Bound {
        obs: String,
        action: Value,
        events: Events,
    }

    struct HandoffCard {
        id: i64,
        text: String,
        destination: String,
        place: Placement,
        slot: Slot,
    }

    fn answer(slot: &Slot, reply: Value) -> bool {
        let later = lock(slot).take();
        match later {
            Some(l) => {
                l.answer(reply);
                true
            }
            None => false,
        }
    }

    /// The request still waits for this card: no cancel or stop answered it before the panel
    /// thread got it. A card nobody waits for never shows.
    fn owed(slot: &Slot) -> bool {
        lock(slot).as_ref().is_some_and(Later::owed)
    }

    fn confirm_reply(id: i64, a: &str) -> Value {
        json!({"id": id, "op": "confirm", "answer": a})
    }

    fn handoff_cancel(id: i64) -> Value {
        json!({"id": id, "op": "handoff", "answer": "cancel", "text": ""})
    }

    /// A `cancel` or the stop: the open confirmation and hand-off answer `cancel` within the
    /// notice, and every panel closes on its own thread.
    fn hear(notice: &Notice) {
        if !matches!(notice, Notice::Cancel | Notice::Stop) {
            return;
        }
        let (confirm, handoff) = {
            let mut p = lock(&PANELS);
            (p.confirm.take(), p.handoff.take())
        };
        if let Some((id, slot)) = confirm {
            answer(&slot, confirm_reply(id, "cancel"));
        }
        if let Some((id, slot)) = handoff {
            answer(&slot, handoff_cancel(id));
        }
        send(Cmd::CloseAll);
    }

    /// Held from the check to the thread's start, so the worker and the companion never start
    /// two panel threads (a card sent to a lost one would never close).
    static SPAWN: Mutex<()> = Mutex::new(());

    /// The panel thread, started on first use, with its message loop.
    fn ensure_thread() -> bool {
        let _spawning = lock(&SPAWN);
        if lock(&PANELS).thread != 0 {
            return true;
        }
        let (tx, rx) = mpsc::channel::<Cmd>();
        let (ready_tx, ready_rx) = mpsc::channel();
        let spawned = std::thread::Builder::new()
            .name("persi-panels".into())
            .spawn(move || {
                let mut msg = MSG::default();
                // SAFETY: the message loop of this thread; every panel lives and dies here.
                unsafe {
                    let _ = PeekMessageW(&mut msg, None, WM_USER, WM_USER, PM_NOREMOVE);
                    register();
                    let _ = ready_tx.send(GetCurrentThreadId());
                    while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                        if msg.hwnd.is_invalid() {
                            match msg.message {
                                WM_RUN => {
                                    while let Ok(cmd) = rx.try_recv() {
                                        run(cmd);
                                    }
                                    continue;
                                }
                                WM_ESC => {
                                    escape();
                                    continue;
                                }
                                WM_LEFT => {
                                    left();
                                    continue;
                                }
                                _ => {}
                            }
                        }
                        if keyed(&msg) {
                            continue;
                        }
                        let _ = TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                }
            });
        if spawned.is_err() {
            return false;
        }
        match ready_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(thread) => {
                let mut p = lock(&PANELS);
                p.thread = thread;
                p.tx = Some(tx);
                true
            }
            Err(_) => false,
        }
    }

    fn send(cmd: Cmd) {
        let (thread, sent) = {
            let p = lock(&PANELS);
            (
                p.thread,
                p.tx.as_ref().is_some_and(|tx| tx.send(cmd).is_ok()),
            )
        };
        if sent {
            // SAFETY: posts to the panel thread's queue, made before it said it was ready.
            let _ = unsafe { PostThreadMessageW(thread, WM_RUN, WPARAM(0), LPARAM(0)) };
        }
    }

    pub fn clickable() -> Vec<Rect> {
        lock(&PANELS).rects.iter().map(|(_, r)| *r).collect()
    }

    pub fn is_panel(hwnd: isize) -> bool {
        let mut buf = [0u16; 32];
        // SAFETY: the buffer outlives the call.
        let n = unsafe { GetClassNameW(HWND(hwnd as *mut _), &mut buf) };
        String::from_utf16_lossy(&buf[..n.clamp(0, 32) as usize]) == "PersiJarvisPanel"
            && crate::integrity::window_pid(HWND(hwnd as *mut _)) == Some(std::process::id())
    }

    /// The display a panel goes on, from the pill (else the look's or the pointer's display).
    fn placement(
        session: &Session,
        display: Option<displays::Display>,
        near: Option<(i32, i32)>,
    ) -> Placement {
        let pill = session.overlay().and_then(|o| {
            o.windows()
                .into_iter()
                .find(|w| w.kind == Kind::Pill && w.visible)
                .map(|w| w.rect)
        });
        let list = displays::list();
        let display = display
            .or_else(|| {
                let p = pill?;
                let (cx, cy) = (p.left + p.width() / 2, p.top + p.height() / 2);
                list.iter().find(|d| d.bounds.contains(cx, cy)).cloned()
            })
            .or_else(displays::current)
            .or_else(|| list.first().cloned());
        let (area, scale) = display
            .map(|d| (d.work, d.scale()))
            .unwrap_or((Rect::new(0, 0, 1280, 720), 1.0));
        Placement {
            area,
            pill,
            scale: scale.max(0.5),
            near,
        }
    }

    // --- confirm ---------------------------------------------------------------------------

    pub fn confirm(session: &mut Session, request: &Request) -> Reply {
        let id = request.id;
        let fail = |code: &str| Some(error(id, "confirm", code));
        let obs = request.get("obs").and_then(Value::as_str).unwrap_or("");
        let look = match session.look(id, "confirm", obs) {
            Ok(l) => l,
            Err(e) => return Some(e),
        };
        // An approval binds a step on a look of a frame only (runtime.rs `take_approval`): one
        // on a `facts` or launch look would bind nothing and wait for an unrelated act.
        if look.facts_only {
            return fail("unknown_observation");
        }
        // Never a panel without the exact step it approves.
        let Some(action) = request.get("action").filter(|a| !a.is_null()) else {
            return fail("bad_request");
        };
        let elements = look
            .table
            .as_ref()
            .map(|t| t.elements.as_slice())
            .unwrap_or(&[]);
        let named = element_of(action).map(|n| elements.iter().find(|e| u64::from(e.n) == n));
        if matches!(named, Some(None)) {
            return fail("bad_request");
        }
        let map = look.map;
        let (fw, fh) = (f64::from(map.frame_width), f64::from(map.frame_height));
        if action_points(action)
            .iter()
            .any(|&(x, y)| x >= fw || y >= fh)
        {
            return fail("stale_observation");
        }
        // Never a panel for text too long to show whole.
        if !reviewable(action) {
            return fail("too_large");
        }
        // The control under the step's point, the smallest that holds it.
        let at_point = action_points(action).first().and_then(|&(x, y)| {
            let (px, py) = map.to_physical(x, y);
            elements
                .iter()
                .filter(|e| {
                    px >= e.left && px < e.left + e.width && py >= e.top && py < e.top + e.height
                })
                .min_by_key(|e| i64::from(e.width) * i64::from(e.height))
        });
        let target = named
            .flatten()
            .or(at_point)
            .map(|e| (e.role, e.name.clone()));
        let detail = preview(
            action,
            target.as_ref().map(|(r, n)| (*r, n.as_str())),
            &look.front.name,
        );
        let near = match (
            request.get("x").and_then(Value::as_f64),
            request.get("y").and_then(Value::as_f64),
        ) {
            (Some(x), Some(y)) => {
                if x >= fw || y >= fh {
                    return fail("bad_request");
                }
                Some(map.to_physical(x, y))
            }
            _ => None,
        };
        let display = look.display.clone();
        let inputs = look.inputs;
        if lock(&PANELS)
            .confirm
            .as_ref()
            .is_some_and(|(_, s)| lock(s).as_ref().is_some_and(Later::owed))
        {
            return fail("busy");
        }
        let Some(live) = session.live() else {
            return fail("not_started");
        };
        // The person acted since the frame: the panel would show a step planned on an old screen.
        if live.hooks.inputs() != inputs {
            return fail("stale_observation");
        }
        let text = request
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let note = request
            .get("note")
            .and_then(Value::as_str)
            .filter(|n| !n.is_empty())
            .map(str::to_string);
        let seconds = request
            .get("seconds")
            .and_then(Value::as_u64)
            .filter(|s| (3..=30).contains(s))
            .unwrap_or(DEFAULT_SECONDS);
        let place = placement(session, Some(display), near);
        if !ensure_thread() {
            return fail("internal");
        }
        session.events().on(HOOK, hear);
        // A new confirmation ends an approval not used yet (Mac).
        session.events().forget_approval();
        let approval = Bound {
            obs: obs.to_string(),
            action: action.clone(),
            events: session.events(),
        };
        let Some(later) = session.later() else {
            return fail("internal");
        };
        let slot: Slot = Arc::new(Mutex::new(Some(later)));
        lock(&PANELS).confirm = Some((id, slot.clone()));
        send(Cmd::Confirm(ConfirmCard {
            approval,
            id,
            text,
            note,
            detail,
            seconds,
            place,
            slot,
        }));
        None
    }

    // --- handoff ---------------------------------------------------------------------------

    pub fn handoff(session: &mut Session, request: &Request) -> Reply {
        let id = request.id;
        let fail = |code: &str| Some(error(id, "handoff", code));
        if lock(&PANELS)
            .handoff
            .as_ref()
            .is_some_and(|(_, s)| lock(s).as_ref().is_some_and(Later::owed))
        {
            return fail("busy");
        }
        let text = request
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let destination = request
            .get("destination")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let place = placement(session, None, None);
        if !ensure_thread() {
            return fail("internal");
        }
        session.events().on(HOOK, hear);
        let Some(later) = session.later() else {
            return fail("internal");
        };
        let slot: Slot = Arc::new(Mutex::new(Some(later)));
        lock(&PANELS).handoff = Some((id, slot.clone()));
        send(Cmd::Handoff(HandoffCard {
            id,
            text,
            destination,
            place,
            slot,
        }));
        None
    }

    // --- showInput -------------------------------------------------------------------------

    pub fn show_input(session: &mut Session, request: &Request) -> Value {
        let id = request.id;
        let reply = |shown: bool| json!({"id": id, "op": "showInput", "shown": shown});
        let events = session.events();
        if session.live().is_none() || events.stopping() {
            return reply(false);
        }
        {
            let p = lock(&PANELS);
            let open = |s: &Option<(i64, Slot)>| {
                s.as_ref()
                    .is_some_and(|(_, s)| lock(s).as_ref().is_some_and(Later::owed))
            };
            if open(&p.confirm) || open(&p.handoff) {
                return reply(false);
            }
        }
        let place = placement(session, None, None);
        if place.pill.is_none() || !ensure_thread() {
            return reply(false);
        }
        events.on(HOOK, hear);
        let (tx, rx) = mpsc::channel();
        send(Cmd::Input(place, events, tx));
        reply(rx.recv_timeout(Duration::from_secs(2)).unwrap_or(false))
    }

    // --- The panel thread ------------------------------------------------------------------

    struct Fonts {
        title: HFONT,
        body: HFONT,
        bold: HFONT,
    }

    impl Fonts {
        unsafe fn new(scale: f64) -> Fonts {
            let px = |v: f64| (v * scale).round() as i32;
            // SAFETY: plain font creation; deleted in `drop`.
            unsafe {
                Fonts {
                    title: font(px(14.0), true),
                    body: font(px(13.0), false),
                    bold: font(px(13.0), true),
                }
            }
        }
    }

    impl Drop for Fonts {
        fn drop(&mut self) {
            // SAFETY: fonts this struct made; none is selected into a live DC any more.
            unsafe {
                let _ = DeleteObject(self.title.into());
                let _ = DeleteObject(self.body.into());
                let _ = DeleteObject(self.bold.into());
            }
        }
    }

    struct ConfirmWin {
        id: i64,
        hwnd: isize,
        approval: Bound,
        machine: Confirm,
        text: String,
        note: Option<String>,
        detail: String,
        hint: &'static str,
        left: u64,
        slot: Slot,
        approve: RECT,
        cancel: RECT,
        cancel_down: bool,
        /// Whether the buttons were swapped when the panel opened ([`read_sample`]).
        swapped: bool,
        note_h: i32,
        detail_h: i32,
        scale: f64,
        fonts: Fonts,
    }

    struct HandoffWin {
        id: i64,
        hwnd: isize,
        edit: isize,
        title: String,
        note: &'static str,
        click: LocalClick,
        slot: Slot,
        send: RECT,
        cancel: RECT,
        cancel_down: bool,
        /// Whether the buttons were swapped when the panel opened ([`read_sample`]).
        swapped: bool,
        previous: isize,
        scale: f64,
        fonts: Fonts,
    }

    struct InputWin {
        hwnd: isize,
        edit: isize,
        previous: isize,
        events: Events,
        scale: f64,
        fonts: Fonts,
    }

    #[derive(Default)]
    struct Ui {
        confirm: Option<ConfirmWin>,
        handoff: Option<HandoffWin>,
        input: Option<InputWin>,
        mouse: Option<HHOOK>,
        keys: Option<HHOOK>,
    }

    thread_local! {
        static UI: RefCell<Ui> = RefCell::new(Ui::default());
        static RECORDS: RefCell<VecDeque<Record>> = const { RefCell::new(VecDeque::new()) };
    }

    /// Runs `f` on the panel state unless a Windows call made from inside it re-entered.
    fn ui<R>(f: impl FnOnce(&mut Ui) -> R) -> Option<R> {
        UI.with(|cell| cell.try_borrow_mut().ok().map(|mut u| f(&mut u)))
    }

    fn register() {
        // SAFETY: a class with a static name and procedure.
        unsafe {
            let Ok(instance) = GetModuleHandleW(None) else {
                return;
            };
            let class = WNDCLASSW {
                lpfnWndProc: Some(proc),
                hInstance: instance.into(),
                lpszClassName: CLASS,
                hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
                ..Default::default()
            };
            RegisterClassW(&class);
        }
    }

    fn rgb(c: u32) -> COLORREF {
        COLORREF(((c & 0xFF) << 16) | (c & 0xFF00) | ((c >> 16) & 0xFF))
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    unsafe fn font(px: i32, bold: bool) -> HFONT {
        let weight = if bold { FW_SEMIBOLD } else { FW_NORMAL };
        // SAFETY: a static face name.
        unsafe {
            CreateFontW(
                -px.max(1),
                0,
                0,
                0,
                weight.0 as i32,
                0,
                0,
                0,
                DEFAULT_CHARSET,
                OUT_DEFAULT_PRECIS,
                CLIP_DEFAULT_PRECIS,
                CLEARTYPE_QUALITY,
                0,
                w!("Segoe UI"),
            )
        }
    }

    /// The height wrapped text needs at `width`.
    unsafe fn measure(text: &str, f: HFONT, width: i32) -> i32 {
        if text.is_empty() {
            return 0;
        }
        // SAFETY: a screen DC released before return; the font is selected out again.
        unsafe {
            let dc = GetDC(None);
            let old = SelectObject(dc, f.into());
            let mut r = RECT {
                left: 0,
                top: 0,
                right: width,
                bottom: 0,
            };
            let mut t = wide(text);
            DrawTextW(dc, &mut t, &mut r, DT_CALCRECT | DT_WORDBREAK | DT_NOPREFIX);
            SelectObject(dc, old);
            ReleaseDC(None, dc);
            r.bottom - r.top
        }
    }

    /// A hidden popup, excluded from capture before it ever shows; destroyed when that fails.
    unsafe fn popup(width: i32, height: i32, activates: bool) -> Option<HWND> {
        let mut ex = WS_EX_TOPMOST | WS_EX_TOOLWINDOW;
        if !activates {
            ex |= WS_EX_NOACTIVATE;
        }
        // SAFETY: the class is registered by this thread; the window is destroyed here when its
        // affinity does not hold.
        unsafe {
            let instance = GetModuleHandleW(None).ok()?;
            let hwnd = CreateWindowExW(
                ex,
                CLASS,
                w!("Persi Jarvis"),
                WS_POPUP | WS_BORDER,
                0,
                0,
                width,
                height,
                None,
                None,
                Some(instance.into()),
                None,
            )
            .ok()?;
            if !crate::overlay::exclude_from_capture(hwnd.0 as isize) {
                let _ = DestroyWindow(hwnd);
                return None;
            }
            Some(hwnd)
        }
    }

    unsafe fn edit_child(
        parent: HWND,
        style: i32,
        r: RECT,
        font: HFONT,
        text: &str,
    ) -> Option<HWND> {
        let text: Vec<u16> = text.encode_utf16().chain(Some(0)).collect();
        // SAFETY: a child of a window of this thread; `text` outlives the call.
        unsafe {
            let instance = GetModuleHandleW(None).ok()?;
            let edit = CreateWindowExW(
                Default::default(),
                EDIT,
                PCWSTR(text.as_ptr()),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP | WS_BORDER | WINDOW_STYLE(style as u32),
                r.left,
                r.top,
                r.right - r.left,
                r.bottom - r.top,
                Some(parent),
                None,
                Some(instance.into()),
                None,
            )
            .ok()?;
            SendMessageW(
                edit,
                WM_SETFONT,
                Some(WPARAM(font.0 as usize)),
                Some(LPARAM(1)),
            );
            Some(edit)
        }
    }

    fn show_at(hwnd: HWND, x: f64, y: f64, w: i32, h: i32, activate: bool) {
        // SAFETY: a window of this thread.
        unsafe {
            let _ = SetWindowPos(
                hwnd,
                Some(HWND_TOPMOST),
                x.round() as i32,
                y.round() as i32,
                w,
                h,
                SWP_NOACTIVATE,
            );
            let _ = ShowWindow(hwnd, if activate { SW_SHOW } else { SW_SHOWNOACTIVATE });
        }
    }

    fn window_rect(hwnd: HWND) -> Option<Rect> {
        let mut r = RECT::default();
        // SAFETY: an out pointer to a local.
        unsafe { GetWindowRect(hwnd, &mut r) }.ok()?;
        Some(Rect {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
        })
    }

    fn shown(hwnd: HWND) {
        if let Some(r) = window_rect(hwnd) {
            let mut p = lock(&PANELS);
            p.rects.retain(|(h, _)| *h != hwnd.0 as isize);
            p.rects.push((hwnd.0 as isize, r));
        }
    }

    fn gone(hwnd: isize) {
        lock(&PANELS).rects.retain(|(h, _)| *h != hwnd);
    }

    fn area_of(p: &Placement) -> Area {
        (
            f64::from(p.area.left),
            f64::from(p.area.top),
            f64::from(p.area.width()),
            f64::from(p.area.height()),
        )
    }

    fn pill_area(p: &Placement) -> Option<Area> {
        p.pill.map(|r| {
            (
                f64::from(r.left),
                f64::from(r.top),
                f64::from(r.width()),
                f64::from(r.height()),
            )
        })
    }

    /// The low level hooks, while the confirmation or the hand-off waits for the person: the
    /// mouse hook for Approve and Send, the keyboard hook for Esc. Never for the typing field
    /// alone, so its keyboard hand-over never runs on a thread that holds hooks.
    fn hooks(on: bool) {
        let (mouse, keys) = ui(|u| (u.mouse.take(), u.keys.take())).unwrap_or((None, None));
        // SAFETY: hooks of this thread, which runs a message loop.
        unsafe {
            let (mouse, keys) = if on {
                let module = GetModuleHandleW(None).ok();
                (
                    mouse.or_else(|| {
                        SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), module.map(Into::into), 0)
                            .ok()
                    }),
                    keys.or_else(|| {
                        SetWindowsHookExW(WH_KEYBOARD_LL, Some(key_hook), module.map(Into::into), 0)
                            .ok()
                    }),
                )
            } else {
                if let Some(h) = mouse {
                    let _ = UnhookWindowsHookEx(h);
                }
                if let Some(h) = keys {
                    let _ = UnhookWindowsHookEx(h);
                }
                RECORDS.with(|r| {
                    if let Ok(mut r) = r.try_borrow_mut() {
                        r.clear();
                    }
                });
                (None, None)
            };
            ui(|u| {
                u.mouse = mouse;
                u.keys = keys;
            });
        }
    }

    fn rehook() {
        let open = ui(|u| u.confirm.is_some() || u.handoff.is_some()).unwrap_or(true);
        hooks(open);
    }

    /// Whether the primary and secondary buttons are swapped now (`SM_SWAPBUTTON`).
    fn buttons_swapped() -> bool {
        // SAFETY: a plain metric read.
        unsafe { GetSystemMetrics(SM_SWAPBUTTON) != 0 }
    }

    unsafe extern "system" fn mouse_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 {
            // Both buttons: with the buttons swapped, either may be the one the hook names for
            // the panel's primary press (`proves_primary` decides when it is read), and a
            // secondary press marks its own record used (`read_secondary`).
            let seen = match wparam.0 as u32 {
                WM_LBUTTONDOWN => Some((true, HookButton::Left)),
                WM_LBUTTONUP => Some((false, HookButton::Left)),
                WM_RBUTTONDOWN => Some((true, HookButton::Right)),
                WM_RBUTTONUP => Some((false, HookButton::Right)),
                _ => None,
            };
            // SAFETY: Windows passes an MSLLHOOKSTRUCT to a low level mouse hook.
            if let (Some((down, button)), Some(m)) = (seen, unsafe {
                (lparam.0 as *const MSLLHOOKSTRUCT).as_ref()
            }) {
                let record = Record {
                    down,
                    button,
                    swapped: buttons_swapped(),
                    time: m.time,
                    x: m.pt.x,
                    y: m.pt.y,
                    flags: m.flags,
                    extra: m.dwExtraInfo,
                    at: helper_time(),
                    used: false,
                };
                RECORDS.with(|r| {
                    if let Ok(mut r) = r.try_borrow_mut() {
                        r.push_back(record);
                        while r.len() > 32 {
                            r.pop_front();
                        }
                    }
                });
            }
        }
        // SAFETY: passes the event on unchanged.
        unsafe { CallNextHookEx(None, code, wparam, lparam) }
    }

    unsafe extern "system" fn key_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 && matches!(wparam.0 as u32, WM_KEYDOWN | WM_SYSKEYDOWN) {
            // SAFETY: Windows passes a KBDLLHOOKSTRUCT to a low level keyboard hook.
            if let Some(k) = unsafe { (lparam.0 as *const KBDLLHOOKSTRUCT).as_ref() }
                && k.vkCode == u32::from(VK_ESCAPE.0)
                && tagged(k.dwExtraInfo).is_none()
            {
                // SAFETY: posts to this thread's own queue.
                let _ = unsafe {
                    PostThreadMessageW(GetCurrentThreadId(), WM_ESC, WPARAM(0), LPARAM(0))
                };
            }
        }
        // SAFETY: passes the key on unchanged.
        unsafe { CallNextHookEx(None, code, wparam, lparam) }
    }

    /// The press or release `hwnd` is handling now at its client point `client`, as Windows
    /// recorded it.
    fn message_now(down: bool, hwnd: isize, client: (i32, i32)) -> Message {
        // SAFETY: reads of the message being handled.
        let (time, pos, extra, sent) = unsafe {
            (
                GetMessageTime() as u32,
                GetMessagePos(),
                GetMessageExtraInfo().0 as usize,
                InSendMessageEx(None) != ISMEX_NOSEND,
            )
        };
        let x = (pos & 0xFFFF) as u16 as i16 as i32;
        let y = ((pos >> 16) & 0xFFFF) as u16 as i16 as i32;
        let mut p = POINT {
            x: client.0,
            y: client.1,
        };
        // SAFETY: a window of this thread; an out pointer to a local.
        let point = unsafe { ClientToScreen(HWND(hwnd as *mut _), &mut p) }
            .as_bool()
            .then_some((p.x, p.y));
        Message {
            down,
            swapped: buttons_swapped(),
            sent,
            time,
            pos: (x, y),
            extra,
            point,
        }
    }

    fn secondary_message(message: &Message) -> bool {
        RECORDS.with(|cell| match cell.try_borrow_mut() {
            Ok(mut records) => read_secondary(&mut records, message),
            Err(_) => true,
        })
    }

    /// The secondary press or release `hwnd` is handling now at its client point `client`:
    /// marks every record it may own used, and is true when a message took one first
    /// ([`read_secondary`]). True too when the records cannot be read, so the click in progress
    /// is dropped.
    fn secondary(down: bool, hwnd: isize, client: (i32, i32)) -> bool {
        let message = message_now(down, hwnd, client);
        secondary_message(&message)
    }

    /// With the buttons swapped, posted primary messages can be dispatched ahead of queued
    /// hardware `WM_RBUTTONDOWN`/`WM_RBUTTONUP` input (even behind posted `WM_NULL` messages).
    /// Drain pending secondary mouse messages on `hwnd` with a range-filtered `PeekMessageW` and
    /// run `read_secondary` on each before reading the primary sample. Called outside `ui(...)`
    /// because `PeekMessageW` may dispatch pending inter-thread sent messages. Returns
    /// `(taken, overflow)`: `taken` is true if any drained secondary message found a record
    /// already used (or if the cap was hit with more secondary messages still queued).
    fn drain_secondary(hwnd: isize) -> (bool, bool) {
        const MAX_DRAIN: usize = 64;
        let mut taken = false;
        let mut msg = MSG::default();
        let target = Some(HWND(hwnd as *mut _));
        let mut drained = 0usize;
        while drained < MAX_DRAIN {
            // SAFETY: a window of this thread and a local MSG struct that outlives each call.
            let got =
                unsafe { PeekMessageW(&mut msg, target, WM_RBUTTONDOWN, WM_RBUTTONUP, PM_REMOVE) };
            if !got.as_bool() {
                break;
            }
            drained += 1;
            let sec = Message {
                down: msg.message == WM_RBUTTONDOWN,
                swapped: buttons_swapped(),
                sent: false,
                time: msg.time,
                pos: (msg.pt.x, msg.pt.y),
                extra: 0,
                point: None,
            };
            taken |= secondary_message(&sec);
        }
        let overflow = if drained == MAX_DRAIN {
            // SAFETY: same window and local MSG struct.
            let got = unsafe {
                PeekMessageW(&mut msg, target, WM_RBUTTONDOWN, WM_RBUTTONUP, PM_NOREMOVE)
            };
            got.as_bool()
        } else {
            false
        };
        (taken || overflow, overflow)
    }

    fn sample_message(message: Message, swapped: bool) -> Sample {
        // SAFETY: no arguments.
        let double = f64::from(unsafe { GetDoubleClickTime() });
        RECORDS.with(|cell| match cell.try_borrow_mut() {
            Ok(mut records) => read_sample(&mut records, message, double, swapped),
            Err(_) => Sample {
                t: f64::NEG_INFINITY,
                x: f64::from(message.pos.0),
                y: f64::from(message.pos.1),
                hardware: false,
                clicks: 1,
                down_before: (!message.down).then_some(f64::NEG_INFINITY),
            },
        })
    }

    /// Reads the current primary mouse message before any `PeekMessageW` call can update
    /// `GetMessageTime`/`GetMessagePos`/`GetMessageExtraInfo`. When `swapped` is true and the
    /// message is not an inter-thread sent message, drains pending `WM_RBUTTONDOWN..=WM_RBUTTONUP`
    /// messages on `hwnd` through `read_secondary` before reading the primary sample. Called
    /// outside `ui(...)`.
    fn sample_primary(
        down: bool,
        hwnd: isize,
        client: (i32, i32),
        swapped: bool,
    ) -> (Sample, bool) {
        let mut message = message_now(down, hwnd, client);
        let (taken, overflow) = if swapped && !message.sent {
            drain_secondary(hwnd)
        } else {
            (false, false)
        };
        if overflow {
            message.sent = true;
        }
        (sample_message(message, swapped), taken)
    }

    fn run(cmd: Cmd) {
        match cmd {
            Cmd::Confirm(card) => open_confirm(card),
            Cmd::Handoff(card) => open_handoff(card),
            Cmd::Input(place, events, reply) => {
                let _ = reply.send(open_input(place, events));
            }
            Cmd::CloseAll => {
                close_confirm(None);
                close_handoff(None);
                close_input(true);
            }
        }
    }

    // --- The confirmation panel --------------------------------------------------------------

    fn open_confirm(card: ConfirmCard) {
        // A newer confirmation replaces an older one, which answers `cancel`.
        close_confirm(Some("cancel"));
        if !owed(&card.slot) {
            // A cancel or the stop came between the request and this card: no panel.
            let mut p = lock(&PANELS);
            if p.confirm.as_ref().is_some_and(|(id, _)| *id == card.id) {
                p.confirm = None;
            }
            return;
        }
        let s = card.place.scale;
        let px = |v: f64| (v * s).round() as i32;
        let width = px(460.0);
        let inner = width - px(32.0);
        // SAFETY: font creation and measuring on this thread.
        let fonts = unsafe { Fonts::new(s) };
        let note_h = card
            .note
            .as_deref()
            .map_or(0, |n| unsafe { measure(n, fonts.body, inner) });
        let detail_h = unsafe { measure(&card.detail, fonts.bold, inner) }.min(px(17.0) * 8);
        let top = px(12.0) + px(20.0) + px(6.0) + note_h + if note_h > 0 { px(4.0) } else { 0 };
        let rows = top + detail_h + px(10.0);
        let height = rows + px(36.0) + px(12.0);
        // SAFETY: a window of this thread.
        let Some(hwnd) = (unsafe { popup(width, height, false) }) else {
            answer(&card.slot, error(card.id, "confirm", "internal"));
            let mut p = lock(&PANELS);
            if p.confirm.as_ref().is_some_and(|(id, _)| *id == card.id) {
                p.confirm = None;
            }
            return;
        };
        // The buttons go by the client area, inside the border.
        let mut client = RECT {
            left: 0,
            top: 0,
            right: width,
            bottom: height,
        };
        // SAFETY: a window of this thread; on failure the window size stands in.
        let _ = unsafe { GetClientRect(hwnd, &mut client) };
        let [approve, cancel] =
            confirm_buttons(client.right, client.bottom, s).map(|(left, top, right, bottom)| {
                RECT {
                    left,
                    top,
                    right,
                    bottom,
                }
            });
        let now = helper_time();
        let machine = Confirm::new(now, card.seconds);
        let size = (f64::from(width), f64::from(height));
        let area = area_of(&card.place);
        let (x, y) = match card.place.near {
            Some((nx, ny)) => place_near(
                (f64::from(nx), f64::from(ny)),
                size,
                area,
                f64::from(px(16.0)),
            ),
            None => place_above(pill_area(&card.place), size, area, f64::from(px(10.0))),
        };
        let win = ConfirmWin {
            id: card.id,
            hwnd: hwnd.0 as isize,
            approval: card.approval,
            left: card.seconds,
            machine,
            text: card.text,
            note: card.note,
            detail: card.detail,
            hint: APPROVE_HINT,
            slot: card.slot,
            approve,
            cancel,
            cancel_down: false,
            // Read once, as Approve arms: a press under another mapping is refused.
            swapped: buttons_swapped(),
            note_h,
            detail_h,
            scale: s,
            fonts,
        };
        ui(|u| u.confirm = Some(win));
        rehook();
        show_at(hwnd, x, y, width, height, false);
        shown(hwnd);
        // SAFETY: a timer of a window of this thread.
        unsafe {
            SetTimer(Some(hwnd), TIMER, 250, None);
        }
    }

    /// Closes the confirmation; with an answer, the waiting request gets it unless a cancel or
    /// the stop already answered.
    fn close_confirm(with: Option<&'static str>) {
        let Some(win) = ui(|u| u.confirm.take()).flatten() else {
            return;
        };
        if let Some(a) = with {
            // Claimed under the slot's lock: a `cancel` or the stop (`hear`) either answered
            // first, and nothing is recorded, or waits here and finds the slot empty. The
            // approval is recorded before the answer goes out, so the act the desktop sends next
            // finds it (runtime.rs `admit_person`), and never once a cancel or the stop came
            // after the request (`Events::approve_confirm`): then the answer is `cancel`.
            let mut slot = lock(&win.slot);
            if let Some(later) = slot.take() {
                let bound = &win.approval;
                let a = if a == "approve"
                    && !(later.owed()
                        && bound
                            .events
                            .approve_confirm(win.id, &bound.obs, &bound.action))
                {
                    "cancel"
                } else {
                    a
                };
                later.answer(confirm_reply(win.id, a));
            }
        }
        {
            let mut p = lock(&PANELS);
            if p.confirm.as_ref().is_some_and(|(id, _)| *id == win.id) {
                p.confirm = None;
            }
        }
        let hwnd = HWND(win.hwnd as *mut _);
        // SAFETY: a window of this thread.
        unsafe {
            let _ = KillTimer(Some(hwnd), TIMER);
            let _ = DestroyWindow(hwnd);
        }
        gone(win.hwnd);
        drop(win);
        rehook();
    }

    fn confirm_tick() {
        let now = helper_time();
        let done = ui(|u| {
            let c = u.confirm.as_mut()?;
            if let Some(a) = c.machine.tick(now) {
                return Some(Some(a));
            }
            let left = c.machine.remaining(now);
            if left != c.left {
                c.left = left;
                return Some(None);
            }
            None
        })
        .flatten();
        match done {
            Some(Some(a)) => close_confirm(Some(a)),
            Some(None) => repaint(ui(|u| u.confirm.as_ref().map(|c| c.hwnd)).flatten()),
            None => {}
        }
    }

    fn repaint(hwnd: Option<isize>) {
        if let Some(h) = hwnd {
            // SAFETY: a window of this thread.
            let _ = unsafe { InvalidateRect(Some(HWND(h as *mut _)), None, true) };
        }
    }

    fn inside(r: &RECT, x: i32, y: i32) -> bool {
        x >= r.left && x < r.right && y >= r.top && y < r.bottom
    }

    fn client_point(lparam: LPARAM) -> (i32, i32) {
        (
            (lparam.0 & 0xFFFF) as u16 as i16 as i32,
            ((lparam.0 >> 16) & 0xFFFF) as u16 as i16 as i32,
        )
    }

    /// The press on a panel button holds the mouse until its release, so a release off the
    /// panel still reaches it; losing the capture drops the press.
    fn capture(hwnd: Option<isize>) {
        // SAFETY: a window of this thread, inside its own button press; or the capture this
        // thread holds.
        unsafe {
            match hwnd {
                Some(h) => {
                    SetCapture(HWND(h as *mut _));
                }
                None => {
                    let _ = ReleaseCapture();
                }
            }
        }
    }

    fn confirm_mouse(msg: u32, lparam: LPARAM) {
        let (x, y) = client_point(lparam);
        let now = helper_time();
        // Sample outside `ui(...)`: when buttons are swapped, `sample_primary` calls
        // `PeekMessageW` to drain pending secondary clicks before reading the primary sample.
        let approve = if matches!(msg, WM_LBUTTONDOWN | WM_LBUTTONUP) {
            ui(|u| {
                let c = u.confirm.as_ref()?;
                inside(&c.approve, x, y).then_some((c.hwnd, c.swapped))
            })
            .flatten()
        } else {
            None
        };
        let primary = approve.map(|(hwnd, swapped)| {
            let down = msg == WM_LBUTTONDOWN;
            (hwnd, sample_primary(down, hwnd, (x, y), swapped))
        });
        let mut held = None;
        let mut dropped = false;
        let outcome = ui(|u| {
            let c = u.confirm.as_mut()?;
            match msg {
                // A secondary press or release anywhere on the panel never approves, and leaves
                // no record a primary message may borrow; when a message took one first, the
                // press it began is dropped (`read_secondary`).
                WM_RBUTTONDOWN | WM_RBUTTONUP => {
                    let taken = secondary(msg == WM_RBUTTONDOWN, c.hwnd, (x, y));
                    dropped = taken && c.machine.taken(now);
                    dropped.then(|| {
                        c.hint = APPROVE_AGAIN;
                        refused_one();
                        (None, c.hwnd)
                    })
                }
                WM_LBUTTONDOWN if inside(&c.approve, x, y) => {
                    let Some((sampled_hwnd, (mut s, taken))) = primary else {
                        return None;
                    };
                    if sampled_hwnd != c.hwnd {
                        return None;
                    }
                    if taken {
                        dropped = c.machine.taken(now);
                        s.hardware = false;
                    }
                    if c.machine.press(s, now) {
                        held = Some(c.hwnd);
                    } else {
                        c.hint = APPROVE_AGAIN;
                        refused_one();
                    }
                    Some((None, c.hwnd))
                }
                WM_LBUTTONDOWN => {
                    c.cancel_down = inside(&c.cancel, x, y);
                    None
                }
                WM_CAPTURECHANGED => {
                    // Another window took the mouse mid-press: that press is dropped.
                    c.machine.leave(now);
                    None
                }
                WM_LBUTTONUP if inside(&c.approve, x, y) => {
                    let Some((sampled_hwnd, (s, taken))) = primary else {
                        return None;
                    };
                    if sampled_hwnd != c.hwnd {
                        return None;
                    }
                    let tracked = !c.machine.answered() && c.machine.tracking();
                    if taken {
                        dropped = c.machine.taken(now);
                    }
                    let a = if taken {
                        None
                    } else {
                        c.machine.release(s, now)
                    };
                    if a.is_none() && (taken || c.machine.rejected) {
                        c.hint = APPROVE_AGAIN;
                    }
                    if a.is_none() && (tracked || dropped) {
                        refused_one();
                    }
                    Some((a, c.hwnd))
                }
                WM_LBUTTONUP => {
                    let cancel = std::mem::take(&mut c.cancel_down) && inside(&c.cancel, x, y);
                    c.machine.leave(now);
                    // Cancel takes any click: a cancel never approves.
                    cancel.then(|| (c.machine.cancel(), c.hwnd))
                }
                WM_MOUSEMOVE if !inside(&c.approve, x, y) => {
                    c.machine.leave(now);
                    None
                }
                _ => None,
            }
        })
        .flatten();
        // Outside the panel state: taking or letting go of the capture sends this window
        // `WM_CAPTURECHANGED` at once.
        if held.is_some() {
            capture(held);
        } else if msg == WM_LBUTTONUP || dropped {
            capture(None);
        }
        match outcome {
            Some((Some(a), _)) => close_confirm(Some(a)),
            Some((None, hwnd)) => repaint(Some(hwnd)),
            None => {}
        }
    }

    unsafe fn paint_confirm(hwnd: HWND, dc: HDC) {
        ui(|u| {
            let Some(c) = u.confirm.as_ref() else { return };
            let s = c.scale;
            let px = |v: f64| (v * s).round() as i32;
            let mut client = RECT::default();
            // SAFETY: painting a window of this thread inside BeginPaint and EndPaint.
            unsafe {
                let _ = GetClientRect(hwnd, &mut client);
                background(dc, &client);
                let w = client.right;
                let mut r = RECT {
                    left: px(16.0),
                    top: px(12.0),
                    right: w - px(16.0),
                    bottom: px(32.0),
                };
                text(
                    dc,
                    c.fonts.title,
                    pill::INK,
                    &c.text,
                    &mut r,
                    DT_SINGLELINE | DT_END_ELLIPSIS,
                );
                let mut top = px(38.0);
                if let Some(n) = &c.note {
                    let mut r = RECT {
                        left: px(16.0),
                        top,
                        right: w - px(16.0),
                        bottom: top + c.note_h,
                    };
                    text(dc, c.fonts.body, MUTED, n, &mut r, DT_WORDBREAK);
                    top += c.note_h + px(4.0);
                }
                let mut r = RECT {
                    left: px(16.0),
                    top,
                    right: w - px(16.0),
                    bottom: top + c.detail_h,
                };
                text(
                    dc,
                    c.fonts.bold,
                    pill::INK,
                    &c.detail,
                    &mut r,
                    DT_WORDBREAK | DT_END_ELLIPSIS,
                );
                let row = c.approve.top - px(3.0);
                let mut r = RECT {
                    left: px(16.0),
                    top: row,
                    right: c.approve.left - px(8.0),
                    bottom: row + px(18.0),
                };
                text(
                    dc,
                    c.fonts.body,
                    pill::INK,
                    c.hint,
                    &mut r,
                    DT_SINGLELINE | DT_END_ELLIPSIS,
                );
                let mut r = RECT {
                    left: px(16.0),
                    top: row + px(18.0),
                    right: c.approve.left - px(8.0),
                    bottom: row + px(36.0),
                };
                text(
                    dc,
                    c.fonts.body,
                    MUTED,
                    &countdown(c.left),
                    &mut r,
                    DT_SINGLELINE | DT_END_ELLIPSIS,
                );
                button(
                    dc,
                    &c.approve,
                    pill::MIC,
                    pill::MIC_INK,
                    "Approve",
                    c.fonts.bold,
                );
                button(dc, &c.cancel, pill::STOP, pill::INK, "Cancel", c.fonts.body);
            }
        });
    }

    unsafe fn background(dc: HDC, r: &RECT) {
        // SAFETY: GDI objects made here are deleted before return.
        unsafe {
            let back = CreateSolidBrush(rgb(pill::SURFACE));
            FillRect(dc, r, back);
            let _ = DeleteObject(back.into());
            let pen = CreatePen(PS_SOLID, 1, rgb(EDGE));
            let old = SelectObject(dc, pen.into());
            let _ = MoveToEx(dc, 0, 0, None);
            let _ = LineTo(dc, r.right - 1, 0);
            let _ = LineTo(dc, r.right - 1, r.bottom - 1);
            let _ = LineTo(dc, 0, r.bottom - 1);
            let _ = LineTo(dc, 0, 0);
            SelectObject(dc, old);
            let _ = DeleteObject(pen.into());
            SetBkMode(dc, TRANSPARENT);
        }
    }

    unsafe fn text(
        dc: HDC,
        f: HFONT,
        colour: u32,
        s: &str,
        r: &mut RECT,
        format: DRAW_TEXT_FORMAT,
    ) {
        // SAFETY: the font is selected out again before return.
        unsafe {
            let old = SelectObject(dc, f.into());
            SetTextColor(dc, rgb(colour));
            let mut t = wide(s);
            DrawTextW(dc, &mut t, r, format | DT_NOPREFIX);
            SelectObject(dc, old);
        }
    }

    unsafe fn button(dc: HDC, r: &RECT, fill: u32, ink: u32, label: &str, f: HFONT) {
        // SAFETY: GDI objects made here are deleted before return.
        unsafe {
            let brush = CreateSolidBrush(rgb(fill));
            FillRect(dc, r, brush);
            let _ = DeleteObject(brush.into());
            let mut r = *r;
            text(
                dc,
                f,
                ink,
                label,
                &mut r,
                DT_SINGLELINE | DT_CENTER | DT_VCENTER,
            );
        }
    }

    // --- The hand-off panel ------------------------------------------------------------------

    fn open_handoff(card: HandoffCard) {
        close_handoff(Some(()));
        if !owed(&card.slot) {
            let mut p = lock(&PANELS);
            if p.handoff.as_ref().is_some_and(|(id, _)| *id == card.id) {
                p.handoff = None;
            }
            return;
        }
        let s = card.place.scale;
        let px = |v: f64| (v * s).round() as i32;
        let (width, height) = (px(460.0), px(216.0));
        // SAFETY: font creation on this thread.
        let fonts = unsafe { Fonts::new(s) };
        // SAFETY: windows of this thread.
        let made = unsafe {
            popup(width, height, true).and_then(|hwnd| {
                // The message and the buttons go by the client area, inside the border, as the
                // painter draws them.
                let mut client = RECT {
                    left: 0,
                    top: 0,
                    right: width,
                    bottom: height,
                };
                let _ = GetClientRect(hwnd, &mut client);
                let r = RECT {
                    left: px(16.0),
                    top: px(38.0),
                    right: client.right - px(16.0),
                    bottom: px(138.0),
                };
                let style = ES_MULTILINE | ES_WANTRETURN | ES_AUTOVSCROLL;
                match edit_child(
                    hwnd,
                    style | WS_VSCROLL.0 as i32,
                    r,
                    fonts.body,
                    &to_edit(&card.text),
                ) {
                    Some(edit) => Some((hwnd, edit, client.right)),
                    None => {
                        let _ = DestroyWindow(hwnd);
                        None
                    }
                }
            })
        };
        let Some((hwnd, edit, inner)) = made else {
            answer(&card.slot, error(card.id, "handoff", "internal"));
            let mut p = lock(&PANELS);
            if p.handoff.as_ref().is_some_and(|(id, _)| *id == card.id) {
                p.handoff = None;
            }
            return;
        };
        let send = RECT {
            left: inner - px(196.0),
            top: px(178.0),
            right: inner - px(100.0),
            bottom: px(208.0),
        };
        let cancel = RECT {
            left: inner - px(96.0),
            top: send.top,
            right: inner - px(16.0),
            bottom: send.bottom,
        };
        let size = (f64::from(width), f64::from(height));
        let (x, y) = place_above(
            pill_area(&card.place),
            size,
            area_of(&card.place),
            f64::from(px(10.0)),
        );
        let win = HandoffWin {
            id: card.id,
            hwnd: hwnd.0 as isize,
            edit: edit.0 as isize,
            title: handoff_title(&card.destination),
            note: HANDOFF_NOTE,
            click: LocalClick::armed(helper_time(), ARM_MS),
            slot: card.slot,
            send,
            cancel,
            cancel_down: false,
            // Read once, as Send arms: a press under another mapping is refused.
            swapped: buttons_swapped(),
            previous: 0,
            scale: s,
            fonts,
        };
        ui(|u| u.handoff = Some(win));
        rehook();
        // Shown without taking the keyboard; a click in the message gives it the keyboard.
        show_at(hwnd, x, y, width, height, false);
        shown(hwnd);
    }

    /// Closes the hand-off; with `Some(())`, the waiting request is answered `cancel` unless a
    /// cancel or the stop already answered.
    fn close_handoff(cancel: Option<()>) {
        let Some(win) = ui(|u| u.handoff.take()).flatten() else {
            return;
        };
        if cancel.is_some() {
            answer(&win.slot, handoff_cancel(win.id));
        }
        finish_handoff(win);
    }

    fn finish_handoff(win: HandoffWin) {
        {
            let mut p = lock(&PANELS);
            if p.handoff.as_ref().is_some_and(|(id, _)| *id == win.id) {
                p.handoff = None;
            }
        }
        let hwnd = HWND(win.hwnd as *mut _);
        // SAFETY: windows of this thread; the keyboard goes back where it was when the panel
        // has it.
        unsafe {
            let had = GetForegroundWindow() == hwnd;
            let _ = DestroyWindow(hwnd);
            if had && win.previous != 0 && IsWindow(Some(HWND(win.previous as *mut _))).as_bool() {
                let _ = SetForegroundWindow(HWND(win.previous as *mut _));
            }
        }
        gone(win.hwnd);
        drop(win);
        rehook();
    }

    fn edit_text(edit: isize) -> String {
        let hwnd = HWND(edit as *mut _);
        // SAFETY: reads of a child window of this thread into a buffer that outlives the call.
        unsafe {
            let n = GetWindowTextLengthW(hwnd).max(0) as usize;
            let mut buf = vec![0u16; n + 1];
            let got = GetWindowTextW(hwnd, &mut buf).max(0) as usize;
            String::from_utf16_lossy(&buf[..got.min(n)])
        }
    }

    fn handoff_mouse(msg: u32, lparam: LPARAM) {
        let (x, y) = client_point(lparam);
        let now = helper_time();
        enum Next {
            Repaint(isize),
            Send(String),
            Cancel,
        }
        // Sample outside `ui(...)`: when buttons are swapped, `sample_primary` calls
        // `PeekMessageW` to drain pending secondary clicks before reading the primary sample.
        let send = if matches!(msg, WM_LBUTTONDOWN | WM_LBUTTONUP) {
            ui(|u| {
                let h = u.handoff.as_ref()?;
                let active = msg == WM_LBUTTONDOWN || h.click.tracking();
                (active && inside(&h.send, x, y)).then_some((h.hwnd, h.swapped))
            })
            .flatten()
        } else {
            None
        };
        let primary = send.map(|(hwnd, swapped)| {
            let down = msg == WM_LBUTTONDOWN;
            (hwnd, sample_primary(down, hwnd, (x, y), swapped))
        });
        let mut held = None;
        let mut dropped = false;
        let next = ui(|u| {
            let h = u.handoff.as_mut()?;
            match msg {
                // A secondary press or release anywhere on the panel never sends, and leaves no
                // record a primary message may borrow; when a message took one first, the press
                // it began is dropped (`read_secondary`).
                WM_RBUTTONDOWN | WM_RBUTTONUP => {
                    let taken = secondary(msg == WM_RBUTTONDOWN, h.hwnd, (x, y));
                    dropped = taken && h.click.tracking();
                    dropped.then(|| {
                        h.click.arm(now, ARM_MS);
                        h.note = SEND_AGAIN;
                        refused_one();
                        Next::Repaint(h.hwnd)
                    })
                }
                WM_LBUTTONDOWN if inside(&h.send, x, y) => {
                    let Some((sampled_hwnd, (s, taken))) = primary else {
                        return None;
                    };
                    if sampled_hwnd != h.hwnd {
                        return None;
                    }
                    if taken {
                        dropped = h.click.tracking();
                    }
                    if taken || !h.click.begin(s, now) {
                        h.click.arm(now, ARM_MS);
                        h.note = SEND_AGAIN;
                        refused_one();
                        return Some(Next::Repaint(h.hwnd));
                    }
                    held = Some(h.hwnd);
                    None
                }
                WM_LBUTTONDOWN => {
                    h.cancel_down = inside(&h.cancel, x, y);
                    None
                }
                // The pointer left Send with the button down, or another window took the
                // mouse: that press is dropped, so sliding back onto Send sends nothing.
                WM_MOUSEMOVE | WM_CAPTURECHANGED
                    if h.click.tracking()
                        && (msg == WM_CAPTURECHANGED || !inside(&h.send, x, y)) =>
                {
                    h.click.arm(now, ARM_MS);
                    None
                }
                WM_LBUTTONUP if inside(&h.send, x, y) && h.click.tracking() => {
                    let Some((sampled_hwnd, (s, taken))) = primary else {
                        return None;
                    };
                    if sampled_hwnd != h.hwnd {
                        return None;
                    }
                    if taken || !h.click.end(s, now) {
                        dropped = taken;
                        h.click.arm(now, ARM_MS);
                        h.note = SEND_AGAIN;
                        refused_one();
                        return Some(Next::Repaint(h.hwnd));
                    }
                    h.click.arm(now, ARM_MS);
                    let raw = from_edit(&edit_text(h.edit));
                    match handoff_problem(&raw) {
                        None => Some(Next::Send(raw)),
                        // Empty: nothing happens.
                        Some("empty") => None,
                        Some("too_long") => {
                            h.note = HANDOFF_TOO_LONG;
                            Some(Next::Repaint(h.hwnd))
                        }
                        Some(_) => {
                            h.note = HANDOFF_UNSUPPORTED;
                            Some(Next::Repaint(h.hwnd))
                        }
                    }
                }
                WM_LBUTTONUP => {
                    let cancel = std::mem::take(&mut h.cancel_down) && inside(&h.cancel, x, y);
                    if h.click.tracking() {
                        h.click.arm(now, ARM_MS);
                    }
                    cancel.then_some(Next::Cancel)
                }
                _ => None,
            }
        })
        .flatten();
        if held.is_some() {
            capture(held);
        } else if msg == WM_LBUTTONUP || dropped {
            capture(None);
        }
        match next {
            Some(Next::Repaint(hwnd)) => repaint(Some(hwnd)),
            Some(Next::Cancel) => close_handoff(Some(())),
            Some(Next::Send(text)) => {
                if let Some(win) = ui(|u| u.handoff.take()).flatten() {
                    answer(
                        &win.slot,
                        json!({"id": win.id, "op": "handoff", "answer": "send", "text": text}),
                    );
                    finish_handoff(win);
                }
            }
            None => {}
        }
    }

    unsafe fn paint_handoff(hwnd: HWND, dc: HDC) {
        ui(|u| {
            let Some(h) = u.handoff.as_ref() else { return };
            let px = |v: f64| (v * h.scale).round() as i32;
            let mut client = RECT::default();
            // SAFETY: painting a window of this thread inside BeginPaint and EndPaint.
            unsafe {
                let _ = GetClientRect(hwnd, &mut client);
                background(dc, &client);
                let w = client.right;
                let mut r = RECT {
                    left: px(16.0),
                    top: px(12.0),
                    right: w - px(16.0),
                    bottom: px(32.0),
                };
                text(
                    dc,
                    h.fonts.title,
                    pill::INK,
                    &h.title,
                    &mut r,
                    DT_SINGLELINE | DT_END_ELLIPSIS,
                );
                let mut r = RECT {
                    left: px(16.0),
                    top: px(142.0),
                    right: w - px(16.0),
                    bottom: px(174.0),
                };
                text(dc, h.fonts.body, MUTED, h.note, &mut r, DT_WORDBREAK);
                button(dc, &h.send, pill::MIC, pill::MIC_INK, "Send", h.fonts.bold);
                button(dc, &h.cancel, pill::STOP, pill::INK, "Cancel", h.fonts.body);
            }
        });
    }

    // --- The typing field --------------------------------------------------------------------

    /// Brings a window of this thread to the front with the keyboard; true when it has it. The
    /// fallback borrows the input of the window in front only when that window answers now: an
    /// attachment to a hung thread could stall this one.
    unsafe fn activate(hwnd: HWND) -> bool {
        // SAFETY: plain window and thread calls; the input attachment is undone before return.
        unsafe {
            if SetForegroundWindow(hwnd).as_bool() && GetForegroundWindow() == hwnd {
                return true;
            }
            let front = GetForegroundWindow();
            let theirs = GetWindowThreadProcessId(front, None);
            let mine = GetCurrentThreadId();
            let answers = !front.is_invalid()
                && !IsHungAppWindow(front).as_bool()
                && SendMessageTimeoutW(
                    front,
                    WM_NULL,
                    WPARAM(0),
                    LPARAM(0),
                    SMTO_ABORTIFHUNG,
                    RESPONSIVE_MS,
                    None,
                )
                .0 != 0;
            if answers && theirs != 0 && theirs != mine {
                let _ = AttachThreadInput(mine, theirs, true);
                let _ = BringWindowToTop(hwnd);
                let _ = SetForegroundWindow(hwnd);
                let _ = AttachThreadInput(mine, theirs, false);
            }
            GetForegroundWindow() == hwnd
        }
    }

    fn open_input(place: Placement, events: Events) -> bool {
        let open = ui(|u| u.input.as_ref().map(|i| (i.hwnd, i.edit))).flatten();
        if let Some((hwnd, edit)) = open {
            // SAFETY: windows of this thread.
            let ready = unsafe {
                activate(HWND(hwnd as *mut _)) && SetFocus(Some(HWND(edit as *mut _))).is_ok()
            };
            // A field that cannot have the keyboard is not left on screen: `shown: false` means
            // nothing is there to click or type into.
            if !ready {
                close_input(false);
            }
            return ready;
        }
        let s = place.scale;
        let px = |v: f64| (v * s).round() as i32;
        let (width, height) = (px(420.0), px(66.0));
        // SAFETY: the window in front, read before this panel takes the keyboard.
        let previous = unsafe { GetForegroundWindow() };
        let previous = if previous.is_invalid() || is_panel(previous.0 as isize) {
            0
        } else {
            previous.0 as isize
        };
        // SAFETY: font creation on this thread.
        let fonts = unsafe { Fonts::new(s) };
        // SAFETY: windows of this thread.
        let made = unsafe {
            popup(width, height, true).and_then(|hwnd| {
                let r = RECT {
                    left: px(12.0),
                    top: px(30.0),
                    right: width - px(12.0),
                    bottom: px(56.0),
                };
                match edit_child(hwnd, ES_AUTOHSCROLL, r, fonts.body, "") {
                    Some(edit) => {
                        SendMessageW(
                            edit,
                            EM_LIMITTEXT,
                            Some(WPARAM(MAX_TEXT_UNITS)),
                            Some(LPARAM(0)),
                        );
                        Some((hwnd, edit))
                    }
                    None => {
                        let _ = DestroyWindow(hwnd);
                        None
                    }
                }
            })
        };
        let Some((hwnd, edit)) = made else {
            return false;
        };
        let size = (f64::from(width), f64::from(height));
        let (x, y) = place_above(pill_area(&place), size, area_of(&place), f64::from(px(8.0)));
        ui(|u| {
            u.input = Some(InputWin {
                hwnd: hwnd.0 as isize,
                edit: edit.0 as isize,
                previous,
                events,
                scale: s,
                fonts,
            })
        });
        rehook();
        show_at(hwnd, x, y, width, height, true);
        shown(hwnd);
        // SAFETY: windows of this thread.
        let ready = unsafe {
            let front = activate(hwnd);
            let focused = front && SetFocus(Some(edit)).is_ok();
            SendMessageW(edit, EM_SETSEL, Some(WPARAM(0)), Some(LPARAM(-1)));
            focused
        };
        // Windows kept the keyboard elsewhere (an elevated window in front, say): the field
        // closes and leaves the clickable list, rather than staying up with `shown: false`.
        if !ready {
            close_input(false);
        }
        ready
    }

    /// The person went to another window: the field closes unless it has the keyboard again.
    fn left() {
        let open = ui(|u| u.input.as_ref().map(|i| i.hwnd)).flatten();
        // SAFETY: no arguments.
        let front = unsafe { GetForegroundWindow() };
        if open.is_some_and(|h| front.0 as isize != h) {
            close_input(false);
        }
    }

    /// Closes the field; `give_back` returns the keyboard to the window that had it.
    fn close_input(give_back: bool) {
        let Some(win) = ui(|u| u.input.take()).flatten() else {
            return;
        };
        let hwnd = HWND(win.hwnd as *mut _);
        // SAFETY: windows of this thread; this thread has the keyboard when it gives it back.
        unsafe {
            let had = GetForegroundWindow() == hwnd;
            let _ = DestroyWindow(hwnd);
            if give_back
                && had
                && win.previous != 0
                && IsWindow(Some(HWND(win.previous as *mut _))).as_bool()
            {
                let _ = SetForegroundWindow(HWND(win.previous as *mut _));
            }
        }
        gone(win.hwnd);
        drop(win);
        rehook();
    }

    fn submit_input() {
        let Some((edit, events)) =
            ui(|u| u.input.as_ref().map(|i| (i.edit, i.events.clone()))).flatten()
        else {
            return;
        };
        let raw = edit_text(edit);
        if let Some(event) = typed_event(&raw) {
            if let Some(t) = event.get("text").and_then(Value::as_str) {
                crate::overlay::text_window::set_request(t);
            }
            events.emit(event);
            close_input(true);
        }
    }

    unsafe fn paint_input(hwnd: HWND, dc: HDC) {
        ui(|u| {
            let Some(i) = u.input.as_ref() else { return };
            let px = |v: f64| (v * i.scale).round() as i32;
            let mut client = RECT::default();
            // SAFETY: painting a window of this thread inside BeginPaint and EndPaint.
            unsafe {
                let _ = GetClientRect(hwnd, &mut client);
                background(dc, &client);
                let mut r = RECT {
                    left: px(12.0),
                    top: px(6.0),
                    right: client.right - px(12.0),
                    bottom: px(26.0),
                };
                text(
                    dc,
                    i.fonts.body,
                    pill::INK,
                    INPUT_FLASH,
                    &mut r,
                    DT_SINGLELINE | DT_END_ELLIPSIS | DT_VCENTER,
                );
            }
        });
    }

    // --- Keys and the window procedure ------------------------------------------------------

    /// Return and Esc in the typing field and Esc in the hand-off message, before the edit
    /// control sees them (a single line edit would only beep).
    fn keyed(msg: &MSG) -> bool {
        let field = ui(|u| u.input.as_ref().map(|i| i.edit)).flatten();
        let message = ui(|u| u.handoff.as_ref().map(|h| h.edit)).flatten();
        let to = msg.hwnd.0 as isize;
        let key = msg.wParam.0 as u16;
        match msg.message {
            WM_KEYDOWN if Some(to) == field && key == VK_RETURN.0 => {
                submit_input();
                true
            }
            WM_KEYDOWN if Some(to) == field && key == VK_ESCAPE.0 => {
                close_input(true);
                true
            }
            WM_KEYDOWN if Some(to) == message && key == VK_ESCAPE.0 => {
                close_handoff(Some(()));
                true
            }
            WM_CHAR if Some(to) == field && matches!(key, 0x0D | 0x1B) => true,
            WM_CHAR if Some(to) == message && key == 0x1B => true,
            _ => false,
        }
    }

    /// Esc anywhere but from this helper: every panel closes, the waiting requests answer
    /// `cancel`, and the typing field gives the keyboard back.
    fn escape() {
        let answer = ui(|u| u.confirm.as_mut().and_then(|c| c.machine.escape(false))).flatten();
        if let Some(a) = answer {
            close_confirm(Some(a));
        }
        close_handoff(Some(()));
        close_input(true);
    }

    unsafe extern "system" fn proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        let h = hwnd.0 as isize;
        let which = ui(|u| {
            if u.confirm.as_ref().is_some_and(|c| c.hwnd == h) {
                1
            } else if u.handoff.as_ref().is_some_and(|x| x.hwnd == h) {
                2
            } else if u.input.as_ref().is_some_and(|i| i.hwnd == h) {
                3
            } else {
                0
            }
        })
        .unwrap_or(0);
        match (msg, which) {
            // The confirmation never takes the keyboard.
            (WM_MOUSEACTIVATE, 1) => LRESULT(MA_NOACTIVATE as isize),
            (WM_TIMER, 1) if wparam.0 == TIMER => {
                confirm_tick();
                LRESULT(0)
            }
            (
                WM_LBUTTONDOWN | WM_LBUTTONUP | WM_RBUTTONDOWN | WM_RBUTTONUP | WM_MOUSEMOVE
                | WM_CAPTURECHANGED,
                1,
            ) => {
                confirm_mouse(msg, lparam);
                LRESULT(0)
            }
            (
                WM_LBUTTONDOWN | WM_LBUTTONUP | WM_RBUTTONDOWN | WM_RBUTTONUP | WM_MOUSEMOVE
                | WM_CAPTURECHANGED,
                2,
            ) => {
                handoff_mouse(msg, lparam);
                LRESULT(0)
            }
            (WM_ACTIVATE, 2) => {
                // Remember who had the keyboard, to give it back when the panel closes.
                let active = (wparam.0 & 0xFFFF) as u32 != WA_INACTIVE;
                if active && lparam.0 != 0 && !is_panel(lparam.0) {
                    ui(|u| {
                        if let Some(x) = u.handoff.as_mut() {
                            x.previous = lparam.0;
                        }
                    });
                }
                // SAFETY: the default handling too, so the edit control gets the focus.
                unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
            }
            (WM_ACTIVATE, 3) => {
                // The person chose another window: the field closes and the keyboard stays there.
                if (wparam.0 & 0xFFFF) as u32 == WA_INACTIVE {
                    let to = lparam.0;
                    let ours =
                        ui(|u| u.input.as_ref().is_some_and(|i| i.edit == to)).unwrap_or(true);
                    if !ours {
                        // Closed after this message, not inside its own activation change.
                        // SAFETY: posts to this thread's own queue.
                        let _ = unsafe {
                            PostThreadMessageW(GetCurrentThreadId(), WM_LEFT, WPARAM(0), LPARAM(0))
                        };
                    }
                }
                // SAFETY: the default handling for the rest.
                unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
            }
            // A multi-line edit asks its parent to close on Esc: that is Cancel.
            (WM_CLOSE, 2) => {
                close_handoff(Some(()));
                LRESULT(0)
            }
            (WM_CLOSE, 3) => {
                close_input(true);
                LRESULT(0)
            }
            (WM_PAINT, 1..=3) => {
                let mut ps = PAINTSTRUCT::default();
                // SAFETY: the paint of a window of this thread.
                unsafe {
                    let dc = BeginPaint(hwnd, &mut ps);
                    match which {
                        1 => paint_confirm(hwnd, dc),
                        2 => paint_handoff(hwnd, dc),
                        _ => paint_input(hwnd, dc),
                    }
                    let _ = EndPaint(hwnd, &ps);
                }
                LRESULT(0)
            }
            // SAFETY: the default procedure for every other message.
            _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hw(t: f64, x: f64, y: f64) -> Sample {
        Sample {
            t,
            x,
            y,
            hardware: true,
            clicks: 1,
            down_before: None,
        }
    }

    #[test]
    fn only_a_record_nobody_injected_or_tagged_is_physical() {
        assert!(physical(0, 0));
        assert!(!physical(LLMHF_INJECTED, 0));
        assert!(!physical(LLMHF_LOWER_IL_INJECTED, 0));
        assert!(!physical(0, crate::hooks::tag(7)));
        assert!(physical(0, 0x1234));
    }

    fn record(down: bool, time: u32, at: f64, flags: u32, extra: usize) -> Record {
        Record {
            down,
            button: HookButton::Left,
            swapped: false,
            time,
            x: 100,
            y: 200,
            flags,
            extra,
            at,
            used: false,
        }
    }

    fn message(down: bool, time: u32) -> Message {
        Message {
            down,
            swapped: false,
            sent: false,
            time,
            pos: (100, 200),
            extra: 0,
            point: Some((100, 200)),
        }
    }

    #[test]
    fn one_physical_press_proves_one_message_whose_point_is_its_own() {
        use std::collections::VecDeque;
        let mut records = VecDeque::from([record(true, 5000, 1000.0, 0, 0)]);
        let first = read_sample(&mut records, message(true, 5001), 500.0, false);
        assert!(first.hardware);
        assert_eq!((first.t, first.clicks), (1000.0, 1));
        // A message posted beside it borrows nothing: the record is used.
        let again = read_sample(&mut records, message(true, 5002), 500.0, false);
        assert!(!again.hardware);
        assert_eq!(again.t, f64::NEG_INFINITY);

        // A posted message whose own point is not where Windows says the cursor was.
        let mut records = VecDeque::from([record(true, 5000, 1000.0, 0, 0)]);
        let posted = Message {
            point: Some((140, 230)),
            ..message(true, 5001)
        };
        assert!(!read_sample(&mut records, posted, 500.0, false).hardware);
        let unmapped = Message {
            point: None,
            ..message(true, 5001)
        };
        let mut records = VecDeque::from([record(true, 5000, 1000.0, 0, 0)]);
        assert!(!read_sample(&mut records, unmapped, 500.0, false).hardware);

        // An inter-thread sent message (`InSendMessageEx(None) != ISMEX_NOSEND`) is never
        // hardware, even beside a physical record, under either button mapping.
        for swapped in [false, true] {
            let mut records = VecDeque::from([Record {
                swapped,
                ..record(true, 5000, 1000.0, 0, 0)
            }]);
            let sent = Message {
                swapped,
                sent: true,
                ..message(true, 5001)
            };
            assert!(
                !read_sample(&mut records, sent, 500.0, swapped).hardware,
                "swapped {swapped}"
            );
        }

        // An injected or tagged record, a tagged message, or an injected record beside a
        // physical one: never hardware.
        for (flags, extra, tagged_message) in [
            (LLMHF_INJECTED, 0, false),
            (LLMHF_LOWER_IL_INJECTED, 0, false),
            (0, crate::hooks::tag(3), false),
            (0, 0, true),
        ] {
            let mut records = VecDeque::from([record(true, 5000, 1000.0, flags, extra)]);
            let m = Message {
                extra: if tagged_message {
                    crate::hooks::tag(4)
                } else {
                    0
                },
                ..message(true, 5001)
            };
            assert!(
                !read_sample(&mut records, m, 500.0, false).hardware,
                "{flags} {extra}"
            );
        }
        let mut records = VecDeque::from([
            record(true, 5000, 1000.0, 0, 0),
            record(true, 5001, 1001.0, LLMHF_INJECTED, 0),
        ]);
        assert!(!read_sample(&mut records, message(true, 5002), 500.0, false).hardware);

        // Too late on the message clock, the wrong button direction, or too far away.
        let mut records = VecDeque::from([record(true, 5000, 1000.0, 0, 0)]);
        assert!(!read_sample(&mut records, message(true, 5100), 500.0, false).hardware);
        assert!(!read_sample(&mut records, message(false, 5001), 500.0, false).hardware);
        let far = Message {
            pos: (110, 200),
            point: Some((110, 200)),
            ..message(true, 5001)
        };
        assert!(!read_sample(&mut records, far, 500.0, false).hardware);

        // A release reads the last press before it: its own, or another made off the panel in
        // between.
        let mut records = VecDeque::from([
            record(true, 6000, 3000.0, 0, 0),
            record(false, 6100, 3100.0, 0, 0),
        ]);
        assert_eq!(
            read_sample(&mut records, message(true, 6000), 500.0, false).down_before,
            None
        );
        let up = read_sample(&mut records, message(false, 6100), 500.0, false);
        assert_eq!((up.t, up.down_before), (3100.0, Some(3000.0)));
        let mut records = VecDeque::from([
            record(true, 6000, 3000.0, 0, 0),
            Record {
                x: 600,
                y: 600,
                ..record(true, 6050, 3050.0, 0, 0)
            },
            record(false, 6100, 3100.0, 0, 0),
        ]);
        let down = read_sample(&mut records, message(true, 6000), 500.0, false);
        let up = read_sample(&mut records, message(false, 6100), 500.0, false);
        assert_eq!(up.down_before, Some(3050.0));
        assert_ne!(up.down_before, Some(down.t));

        // The second press of a double click still reads as one.
        let mut records = VecDeque::from([
            record(true, 5000, 1000.0, 0, 0),
            record(false, 5060, 1060.0, 0, 0),
            record(true, 5200, 1200.0, 0, 0),
        ]);
        let _ = read_sample(&mut records, message(true, 5000), 500.0, false);
        let _ = read_sample(&mut records, message(false, 5060), 500.0, false);
        let second = read_sample(&mut records, message(true, 5200), 500.0, false);
        assert!(second.hardware);
        assert_eq!(second.clicks, 2);
        // Past the double click time it is a fresh press.
        let mut records = VecDeque::from([
            record(true, 5000, 1000.0, 0, 0),
            record(true, 5900, 1900.0, 0, 0),
        ]);
        let _ = read_sample(&mut records, message(true, 5000), 500.0, false);
        assert_eq!(
            read_sample(&mut records, message(true, 5900), 500.0, false).clicks,
            1
        );
    }

    #[test]
    fn the_primary_press_is_proved_by_the_left_record_or_by_either_with_the_buttons_swapped() {
        use HookButton::{Left, Right};
        use std::collections::VecDeque;
        // The rule itself: the left record always may, the right one only while swapped.
        assert!(proves_primary(Left, false));
        assert!(!proves_primary(Right, false));
        assert!(proves_primary(Left, true));
        assert!(proves_primary(Right, true));
        // In this test the mapping holds from the panel's opening on: every record and message
        // is made under the mapping the panel reads with.
        let on = |button: HookButton, swapped: bool, r: Record| Record {
            button,
            swapped,
            ..r
        };
        let at = |swapped: bool, down: bool, time: u32| Message {
            swapped,
            ..message(down, time)
        };

        // A physical record of the button the rule takes proves the press and its release,
        // whichever of the two the hook names while the buttons are swapped.
        for (button, swapped, proves) in [
            (Left, false, true),
            (Right, false, false),
            (Left, true, true),
            (Right, true, true),
        ] {
            let mut records = VecDeque::from([
                on(button, swapped, record(true, 6000, 3000.0, 0, 0)),
                on(button, swapped, record(false, 6100, 3100.0, 0, 0)),
            ]);
            let down = read_sample(&mut records, at(swapped, true, 6000), 500.0, swapped);
            let up = read_sample(&mut records, at(swapped, false, 6100), 500.0, swapped);
            assert_eq!(
                (down.hardware, up.hardware),
                (proves, proves),
                "{button:?} swapped {swapped}"
            );
            if proves {
                assert_eq!((down.t, up.down_before), (3000.0, Some(3000.0)));
                let mut c = LocalClick::armed(0.0, ARM_MS);
                assert!(c.begin(down, down.t + 5.0) && c.end(up, up.t + 5.0));
            } else {
                // No record proves it: the press reads as never seen.
                assert_eq!(
                    (down.t, up.down_before),
                    (f64::NEG_INFINITY, Some(f64::NEG_INFINITY))
                );
            }
        }

        // Injected or tagged, by either button and under either mapping: never hardware, and a
        // tagged message never is either.
        for swapped in [false, true] {
            for button in [Left, Right] {
                for (flags, extra) in [
                    (LLMHF_INJECTED, 0),
                    (LLMHF_LOWER_IL_INJECTED, 0),
                    (LLMHF_INJECTED | LLMHF_LOWER_IL_INJECTED, 0),
                    (0, crate::hooks::tag(3)),
                ] {
                    for down in [true, false] {
                        let mut records = VecDeque::from([on(
                            button,
                            swapped,
                            record(down, 5000, 1000.0, flags, extra),
                        )]);
                        let s = read_sample(&mut records, at(swapped, down, 5001), 500.0, swapped);
                        assert!(!s.hardware, "{button:?} swapped {swapped} {flags} {extra}");
                    }
                }
                let mut records =
                    VecDeque::from([on(button, swapped, record(true, 5000, 1000.0, 0, 0))]);
                let tagged = Message {
                    extra: crate::hooks::tag(4),
                    ..at(swapped, true, 5001)
                };
                assert!(!read_sample(&mut records, tagged, 500.0, swapped).hardware);
            }
        }

        // Swapped, an injected record of one button beside a physical one of the other: both
        // match, so the press is never hardware.
        for (physical_button, injected_button) in [(Left, Right), (Right, Left)] {
            let mut records = VecDeque::from([
                on(physical_button, true, record(true, 5000, 1000.0, 0, 0)),
                on(
                    injected_button,
                    true,
                    record(true, 5001, 1001.0, LLMHF_INJECTED, 0),
                ),
            ]);
            assert!(!read_sample(&mut records, at(true, true, 5002), 500.0, true).hardware);
        }
        // As they come, a physical right record never stands in for an injected left one.
        let mut records = VecDeque::from([
            on(Right, false, record(true, 5000, 1000.0, 0, 0)),
            on(Left, false, record(true, 5001, 1001.0, LLMHF_INJECTED, 0)),
        ]);
        assert!(!read_sample(&mut records, at(false, true, 5002), 500.0, false).hardware);

        // One physical record proves one message, whichever button it names.
        let mut records = VecDeque::from([on(Right, true, record(true, 5000, 1000.0, 0, 0))]);
        assert!(read_sample(&mut records, at(true, true, 5001), 500.0, true).hardware);
        assert!(!read_sample(&mut records, at(true, true, 5002), 500.0, true).hardware);

        // Swapped, a secondary press just before counts toward a double click and as the last
        // press before a release: both refuse, never approve.
        let mut records = VecDeque::from([
            on(Right, true, record(true, 5000, 1000.0, 0, 0)),
            on(Left, true, record(true, 5200, 1200.0, 0, 0)),
        ]);
        let second = read_sample(&mut records, at(true, true, 5200), 500.0, true);
        assert!(second.hardware);
        assert_eq!(second.clicks, 2);
        let mut records = VecDeque::from([
            on(Right, true, record(true, 6000, 3000.0, 0, 0)),
            Record {
                x: 600,
                y: 600,
                ..on(Left, true, record(true, 6050, 3050.0, 0, 0))
            },
            on(Right, true, record(false, 6100, 3100.0, 0, 0)),
        ]);
        let down = read_sample(&mut records, at(true, true, 6000), 500.0, true);
        let up = read_sample(&mut records, at(true, false, 6100), 500.0, true);
        assert_eq!(up.down_before, Some(3050.0));
        let mut c = LocalClick::armed(0.0, ARM_MS);
        assert!(c.begin(down, down.t + 5.0));
        assert!(!c.end(up, up.t + 5.0));
        // As they come, the same right press is not the person's primary one: it changes neither.
        let mut records = VecDeque::from([
            on(Right, false, record(true, 5000, 1000.0, 0, 0)),
            on(Left, false, record(true, 5200, 1200.0, 0, 0)),
        ]);
        assert_eq!(
            read_sample(&mut records, at(false, true, 5200), 500.0, false).clicks,
            1
        );
    }

    #[test]
    fn a_press_under_a_mapping_other_than_the_one_the_panel_opened_with_is_refused() {
        use HookButton::{Left, Right};
        use std::collections::VecDeque;
        let on = |button: HookButton, swapped: bool, r: Record| Record {
            button,
            swapped,
            ..r
        };
        let at = |swapped: bool, down: bool, time: u32| Message {
            swapped,
            ..message(down, time)
        };

        // The review's case (b): the panel opened with the buttons as they come and the hook
        // names physical buttons. Another program swaps them while the panel shows; the person
        // right-clicks Approve out of habit. Windows delivers it as the primary press and the
        // hook names the right button. Refused, and so is every other mix of a record or a
        // message under a mapping the panel did not open with, by either button, also when the
        // mapping went back before the panel read the message.
        for opened in [false, true] {
            for button in [Left, Right] {
                for (record_swapped, message_swapped) in
                    [(!opened, !opened), (opened, !opened), (!opened, opened)]
                {
                    let mut records = VecDeque::from([
                        on(button, record_swapped, record(true, 6000, 3000.0, 0, 0)),
                        on(button, record_swapped, record(false, 6100, 3100.0, 0, 0)),
                    ]);
                    let down =
                        read_sample(&mut records, at(message_swapped, true, 6000), 500.0, opened);
                    let up = read_sample(
                        &mut records,
                        at(message_swapped, false, 6100),
                        500.0,
                        opened,
                    );
                    let what = format!(
                        "{button:?} opened {opened} record {record_swapped} \
                         message {message_swapped}"
                    );
                    assert!(!down.hardware && !up.hardware, "{what}");
                    let mut c = LocalClick::armed(0.0, ARM_MS);
                    assert!(!(c.begin(down, 3005.0) && c.end(up, 3105.0)), "{what}");
                }
            }
        }
        // A record taken under the other mapping beside one taken under the panel's refuses the
        // message, whichever button either names.
        for opened in [false, true] {
            for other in [Left, Right] {
                let mut records = VecDeque::from([
                    on(Left, opened, record(true, 5000, 1000.0, 0, 0)),
                    on(other, !opened, record(true, 5001, 1001.0, 0, 0)),
                ]);
                let s = read_sample(&mut records, at(opened, true, 5002), 500.0, opened);
                assert!(!s.hardware, "{other:?} opened {opened}");
            }
        }
        // A press under the other mapping just before is the last press before a release, so
        // the release never ends the click; and it makes the next press a double click.
        let mut records = VecDeque::from([
            on(Left, false, record(true, 6000, 3000.0, 0, 0)),
            Record {
                x: 600,
                y: 600,
                ..on(Right, true, record(true, 6050, 3050.0, 0, 0))
            },
            on(Left, false, record(false, 6100, 3100.0, 0, 0)),
        ]);
        let down = read_sample(&mut records, at(false, true, 6000), 500.0, false);
        let up = read_sample(&mut records, at(false, false, 6100), 500.0, false);
        assert!(down.hardware && up.hardware);
        assert_eq!(up.down_before, Some(3050.0));
        let mut c = LocalClick::armed(0.0, ARM_MS);
        assert!(c.begin(down, 3005.0));
        assert!(!c.end(up, 3105.0));
        let mut records = VecDeque::from([
            on(Right, true, record(true, 5000, 1000.0, 0, 0)),
            on(Left, false, record(true, 5200, 1200.0, 0, 0)),
        ]);
        assert_eq!(
            read_sample(&mut records, at(false, true, 5200), 500.0, false).clicks,
            2
        );
        // The mapping the panel opened with, held throughout: the person's press proves it.
        for opened in [false, true] {
            let mut records = VecDeque::from([
                on(Left, opened, record(true, 6000, 3000.0, 0, 0)),
                on(Left, opened, record(false, 6100, 3100.0, 0, 0)),
            ]);
            let down = read_sample(&mut records, at(opened, true, 6000), 500.0, opened);
            let up = read_sample(&mut records, at(opened, false, 6100), 500.0, opened);
            let mut c = LocalClick::armed(0.0, ARM_MS);
            assert!(
                c.begin(down, 3005.0) && c.end(up, 3105.0),
                "opened {opened}"
            );
        }
    }

    #[test]
    fn a_secondary_press_on_the_panel_leaves_no_record_a_primary_message_may_borrow() {
        use HookButton::{Left, Right};
        use std::collections::VecDeque;
        // Swapped throughout, so the mapping check is not what refuses.
        let on = |button: HookButton, r: Record| Record {
            button,
            swapped: true,
            ..r
        };
        let at = |down: bool, time: u32| Message {
            swapped: true,
            ..message(down, time)
        };

        // The review's case (a): the buttons are swapped and the person secondary-clicks
        // Approve. Its record names the right button when the hook names logical buttons, the
        // left one when it names physical ones. The panel's own secondary messages mark them
        // used, so a primary press and release posted at the cursor right after borrow nothing.
        for button in [Right, Left] {
            let mut records = VecDeque::from([on(button, record(true, 6000, 3000.0, 0, 0))]);
            assert!(!read_secondary(&mut records, &at(true, 6000)));
            records.push_back(on(button, record(false, 6100, 3100.0, 0, 0)));
            assert!(!read_secondary(&mut records, &at(false, 6100)));
            let down = read_sample(&mut records, at(true, 6010), 500.0, true);
            let up = read_sample(&mut records, at(false, 6110), 500.0, true);
            assert!(!down.hardware && !up.hardware, "{button:?}");
            let mut m = Confirm::new(0.0, 8);
            assert!(!m.press(down, 3015.0));
            assert_eq!(m.release(up, 3115.0), None);
            assert!(!m.answered());
        }

        // The same, with the posted press read first (posted messages come before input in
        // the queue): it takes the record and begins a click, then the panel's secondary press
        // finds that record taken and the click is dropped, so the posted release approves
        // nothing.
        for button in [Right, Left] {
            let mut records = VecDeque::from([on(button, record(true, 6000, 3000.0, 0, 0))]);
            let posted_down = read_sample(&mut records, at(true, 6001), 500.0, true);
            let mut m = Confirm::new(0.0, 8);
            assert!(
                posted_down.hardware && m.press(posted_down, 3005.0),
                "{button:?}"
            );
            assert!(read_secondary(&mut records, &at(true, 6000)), "{button:?}");
            assert!(m.taken(3006.0));
            assert!(!m.tracking());
            // Nothing is tracked any more: a second drop drops nothing.
            assert!(!m.taken(3007.0));
            records.push_back(on(button, record(false, 6100, 3100.0, 0, 0)));
            let posted_up = read_sample(&mut records, at(false, 6101), 500.0, true);
            assert_eq!(m.release(posted_up, 3105.0), None, "{button:?}");
            assert!(!m.answered());
            assert!(m.rejected);
        }

        // It marks records of either button, in its own direction, within 50 ms and 2 px; a
        // record elsewhere, later or of the other direction is left for its own message.
        let mut records = VecDeque::from([
            on(Left, record(true, 5000, 1000.0, 0, 0)),
            on(Right, record(true, 5040, 1040.0, 0, 0)),
            on(Left, record(false, 5000, 1000.0, 0, 0)),
            on(Left, record(true, 5100, 1100.0, 0, 0)),
            Record {
                x: 110,
                ..on(Right, record(true, 5000, 1000.0, 0, 0))
            },
        ]);
        assert!(!read_secondary(&mut records, &at(true, 5000)));
        let used: Vec<bool> = records.iter().map(|r| r.used).collect();
        assert_eq!(used, [true, true, false, false, false]);
        // A second secondary message beside the same records finds them taken.
        assert!(read_secondary(&mut records, &at(true, 5000)));

        // As they come, a secondary press marks its right record and any left one beside it
        // (a press of both buttons at once), so neither proves a primary message after it.
        let as_they_come = |button: HookButton, r: Record| Record { button, ..r };
        let mut records = VecDeque::from([
            as_they_come(Right, record(true, 5000, 1000.0, 0, 0)),
            as_they_come(Left, record(true, 5001, 1001.0, 0, 0)),
        ]);
        assert!(!read_secondary(&mut records, &message(true, 5000)));
        assert!(!read_sample(&mut records, message(true, 5001), 500.0, false).hardware);

        // The person's own primary click with no secondary press on the panel is untouched:
        // it still approves under either mapping.
        for swapped in [false, true] {
            let mut records = VecDeque::from([
                Record {
                    swapped,
                    ..record(true, 6000, 3000.0, 0, 0)
                },
                Record {
                    swapped,
                    ..record(false, 6100, 3100.0, 0, 0)
                },
            ]);
            let down = read_sample(
                &mut records,
                Message {
                    swapped,
                    ..message(true, 6000)
                },
                500.0,
                swapped,
            );
            let up = read_sample(
                &mut records,
                Message {
                    swapped,
                    ..message(false, 6100)
                },
                500.0,
                swapped,
            );
            let mut m = Confirm::new(0.0, 8);
            assert!(m.press(down, 3005.0));
            assert_eq!(m.release(up, 3105.0), Some("approve"), "swapped {swapped}");
        }
    }

    #[test]
    fn a_click_must_be_physical_fresh_single_and_after_the_arm() {
        let mut c = LocalClick::armed(1000.0, ARM_MS);
        // Before the arm.
        assert!(!c.begin(hw(1200.0, 10.0, 10.0), 1210.0));
        // Stale: read 300 ms after it happened.
        assert!(!c.begin(hw(1600.0, 10.0, 10.0), 1900.0));
        // Injected or tagged.
        let injected = Sample {
            hardware: false,
            ..hw(1600.0, 10.0, 10.0)
        };
        assert!(!c.begin(injected, 1610.0));
        // A double click's second press.
        let double = Sample {
            clicks: 2,
            ..hw(1600.0, 10.0, 10.0)
        };
        assert!(!c.begin(double, 1610.0));
        // A good press and release.
        assert!(c.begin(hw(1600.0, 10.0, 10.0), 1605.0));
        assert!(c.end(hw(1700.0, 13.0, 12.0), 1705.0));
        // A release with no press.
        assert!(!c.end(hw(1800.0, 10.0, 10.0), 1805.0));
        // A release after another press (off the panel, the pointer dragged back) ends that
        // press, not this click; after its own press it ends the click.
        assert!(c.begin(hw(1900.0, 10.0, 10.0), 1901.0));
        let other = Sample {
            down_before: Some(1950.0),
            ..hw(2000.0, 10.0, 10.0)
        };
        assert!(!c.end(other, 2001.0));
        assert!(c.begin(hw(2100.0, 10.0, 10.0), 2101.0));
        let own = Sample {
            down_before: Some(2100.0),
            ..hw(2150.0, 10.0, 10.0)
        };
        assert!(c.end(own, 2151.0));
        // Too far or too slow.
        assert!(c.begin(hw(2000.0, 10.0, 10.0), 2001.0));
        assert!(!c.end(hw(2050.0, 30.0, 10.0), 2051.0));
        assert!(c.begin(hw(3000.0, 10.0, 10.0), 3001.0));
        assert!(!c.end(hw(4300.0, 10.0, 10.0), 4301.0));
    }

    #[test]
    fn the_confirmation_approves_only_a_physical_click_before_the_deadline() {
        let mut m = Confirm::new(0.0, 8);
        assert_eq!(m.remaining(0.0), 8);
        assert_eq!(m.remaining(7100.0), 1);
        // An injected click: refused, and the hint asks again.
        let injected = Sample {
            hardware: false,
            ..hw(1000.0, 5.0, 5.0)
        };
        assert!(!m.press(injected, 1001.0));
        assert!(m.rejected);
        assert!(!m.tracking(), "a refused press is not followed");
        assert_eq!(m.release(injected, 1050.0), None);
        // A refused click arms Approve again: a press within 0.5 s of it is refused too.
        assert!(!m.press(hw(1300.0, 5.0, 5.0), 1301.0));
        assert_eq!(m.tick(4000.0), None);
        // A physical click approves.
        assert!(m.press(hw(5000.0, 5.0, 5.0), 5001.0));
        assert!(m.tracking());
        assert_eq!(m.release(hw(5100.0, 5.0, 5.0), 5101.0), Some("approve"));
        assert!(!m.tracking());
        // Answered once.
        assert_eq!(m.cancel(), None);
        assert_eq!(m.tick(9000.0), None);
    }

    #[test]
    fn a_timeout_never_means_yes() {
        let mut m = Confirm::new(0.0, 3);
        assert_eq!(m.tick(2999.0), None);
        assert_eq!(m.tick(3000.0), Some("timeout"));
        // A click that lands after the deadline is a timeout too.
        let mut late = Confirm::new(0.0, 3);
        assert!(late.press(hw(2950.0, 1.0, 1.0), 2951.0));
        assert_eq!(late.release(hw(3050.0, 1.0, 1.0), 3051.0), Some("timeout"));
    }

    #[test]
    fn esc_and_cancel_cancel_and_this_helpers_own_esc_does_not() {
        let mut m = Confirm::new(0.0, 8);
        assert_eq!(m.escape(true), None);
        assert_eq!(m.escape(false), Some("cancel"));
        assert_eq!(m.escape(false), None);
        let mut c = Confirm::new(0.0, 8);
        assert_eq!(c.cancel(), Some("cancel"));
        // Leaving Approve with the button down drops the press.
        let mut d = Confirm::new(0.0, 8);
        assert!(d.press(hw(1000.0, 1.0, 1.0), 1001.0));
        d.leave(1050.0);
        assert_eq!(d.release(hw(1100.0, 1.0, 1.0), 1101.0), None);
    }

    #[test]
    fn the_confirmation_is_served_now_that_an_approval_runs_its_act() {
        assert!(confirm_served());
    }

    #[test]
    fn replies_and_events_pass_the_desktop_reader() {
        for a in ["approve", "cancel", "timeout"] {
            let v = json!({"id": 4, "op": "confirm", "answer": a});
            assert!(passes(&v), "{v}");
        }
        assert!(passes(
            &json!({"id": 4, "op": "handoff", "answer": "cancel", "text": ""})
        ));
        assert!(passes(&json!({"id": 4, "op": "showInput", "shown": true})));
        assert!(typed_event("  open mail  ").is_some_and(|e| e["text"] == "open mail"));
        assert!(typed_event("   ").is_none());
        let long = typed_event(&"y".repeat(3000)).unwrap();
        assert_eq!(long["text"].as_str().unwrap().len(), MAX_TEXT_UNITS);
    }

    #[test]
    fn a_handoff_sends_exactly_what_shows_or_says_why_not() {
        assert_eq!(handoff_problem("Ship it\non Friday"), None);
        assert_eq!(handoff_problem("  \n "), Some("empty"));
        assert_eq!(handoff_problem("a\u{2028}b"), Some("unsupported"));
        assert_eq!(handoff_problem(&"x".repeat(2001)), Some("too_long"));
        assert_eq!(
            handoff_problem(&format!("{}\u{2028}", "x".repeat(2100))),
            Some("unsupported")
        );
        assert_eq!(from_edit("one\r\ntwo"), "one\ntwo");
        assert_eq!(
            to_edit("one\ntwo\r\nthree\rfour"),
            "one\r\ntwo\r\nthree\r\nfour"
        );
        assert_eq!(from_edit(&to_edit("a\nb")), "a\nb");
        assert_eq!(handoff_title("Sam"), "Send to Sam?");
    }

    #[test]
    fn the_step_reads_as_the_mac_shows_it() {
        let click = json!({"verb": "click", "x": 120, "y": 48, "button": "left", "count": 1});
        assert_eq!(
            preview(&click, Some(("AXButton", "Send")), "Outlook"),
            "Click at 120, 48 on button \u{201c}Send\u{201d} in Outlook"
        );
        let right = json!({"verb": "click", "x": 1, "y": 2, "button": "right", "count": 2});
        assert_eq!(preview(&right, None, ""), "Right-click twice at 1, 2");
        let typed = json!({"verb": "type", "text": "hi\nthere\t!"});
        assert_eq!(
            preview(&typed, None, "Notepad"),
            "Type \u{201c}hi\u{23ce}there\u{21e5}!\u{201d} into the focused field in Notepad"
        );
        let press = json!({"verb": "press", "keys": ["ctrl", "s"]});
        assert_eq!(preview(&press, None, ""), "Press ctrl+s");
        let drag = json!({"verb": "drag", "x1": 1, "y1": 2, "x2": 3, "y2": 4, "via": [], "button": "left", "holdMs": 0, "ms": null, "mods": []});
        assert_eq!(preview(&drag, None, ""), "Drag from 1, 2 to 3, 4");
        let file =
            json!({"verb": "openFile", "path": "C:\\Users\\me\\Documents\\plan.docx", "app": null});
        assert_eq!(preview(&file, None, ""), "Open the file plan.docx");
        let visit = json!({"verb": "visit", "url": "https://user@Example.com/a?b", "app": null});
        assert_eq!(preview(&visit, None, ""), "Open example.com");
        let pressed = json!({"verb": "pressElement", "n": 3});
        assert_eq!(
            preview(&pressed, Some(("AXLink", "")), ""),
            "Press the link"
        );
        let long = json!({"verb": "type", "text": "z".repeat(241)});
        assert!(!reviewable(&long));
        assert!(reviewable(
            &json!({"verb": "type", "text": "z".repeat(240)})
        ));
        assert!(quoted(&"z".repeat(300)).ends_with("(300 characters)"));
        assert_eq!(countdown(8), "Cancels in 8 s \u{b7} Esc cancels");
    }

    #[test]
    fn points_and_elements_of_a_step() {
        let drag =
            json!({"verb": "drag", "x1": 1, "y1": 2, "x2": 3, "y2": 4, "via": [{"x": 9, "y": 9}]});
        assert_eq!(
            action_points(&drag),
            vec![(1.0, 2.0), (9.0, 9.0), (3.0, 4.0)]
        );
        let draw = json!({"verb": "draw", "strokes": [[{"x": 1, "y": 1}, {"x": 2, "y": 2}]]});
        assert_eq!(action_points(&draw).len(), 2);
        assert_eq!(
            element_of(&json!({"verb": "typeElement", "n": 5, "text": "a"})),
            Some(5)
        );
        assert_eq!(element_of(&json!({"verb": "click"})), None);
    }

    #[test]
    fn panels_sit_beside_the_point_or_above_the_pill_inside_the_work_area() {
        let area = (0.0, 0.0, 1920.0, 1040.0);
        assert_eq!(
            place_near((100.0, 100.0), (460.0, 150.0), area, 16.0),
            (116.0, 116.0)
        );
        // Near the bottom-right corner: flipped above and left of the point.
        assert_eq!(
            place_near((1900.0, 1000.0), (460.0, 150.0), area, 16.0),
            (1424.0, 834.0)
        );
        let pill = Some((860.0, 976.0, 200.0, 40.0));
        assert_eq!(
            place_above(pill, (460.0, 150.0), area, 10.0),
            (730.0, 816.0)
        );
        let (x, y) = place_above(None, (460.0, 150.0), area, 10.0);
        assert!(x >= 0.0 && y + 150.0 <= 1040.0);
    }

    #[test]
    fn approve_sits_left_of_cancel_inside_the_bottom_row() {
        for (scale, w, h) in [(1.0, 458, 140), (1.5, 688, 214), (2.0, 918, 300)] {
            let [approve, cancel] = confirm_buttons(w, h, scale);
            for (l, t, r, b) in [approve, cancel] {
                assert!(l > 0 && t > 0 && r < w && b < h, "{scale}: {l},{t},{r},{b}");
                assert_eq!(b - t, (30.0 * scale).round() as i32);
            }
            assert!(approve.2 < cancel.0, "the buttons overlap at {scale}");
            assert_eq!(approve.1, cancel.1);
        }
    }
}
