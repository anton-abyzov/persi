//! One control run: the line protocol of the Mac helper, played on virtual devices.
//!
//! The run decides what to press and what to let go of. The caller reads the session before each
//! line and does the work that takes time (unlocking and locking).
use crate::gate::{self, Block, Config};
use crate::keys;
use crate::layout::{self, Extent};
use crate::session::{Reading, Who};
use crate::wheel::{Turn, Wheel};
use serde_json::{Map, Value, json};
use std::time::{Duration, Instant};

/// Input that waited this long is not acted on: only what lets go of a key or button is.
const STALE: Duration = Duration::from_secs(1);
/// A viewer that says nothing for this long is gone.
pub const SILENCE: Duration = Duration::from_secs(120);
/// How long a tap of Caps Lock takes to show on the machine.
const CAPS_SETTLE: Duration = Duration::from_millis(500);
const EVENTS_MAX: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Button {
    Left,
    Right,
    Middle,
}

impl Button {
    fn read(name: Option<&Value>) -> Option<Self> {
        match name?.as_str()? {
            "left" => Some(Self::Left),
            "right" => Some(Self::Right),
            "middle" => Some(Self::Middle),
            _ => None,
        }
    }
}

/// The virtual keyboard and pointer.
pub trait Pad {
    fn key(&mut self, code: u16, down: bool);
    fn button(&mut self, button: Button, down: bool);
    /// Moves to a position on the axes of `layout::axes`.
    fn point(&mut self, x: i32, y: i32);
    fn wheel(&mut self, turn: Turn);
}

/// What the machine looks like as a line is handled.
pub struct World<'a> {
    pub reading: &'a Reading,
    pub extent: Option<Extent>,
    /// The Caps Lock light, when a keyboard here has one.
    pub caps: Option<bool>,
    /// An unlock or lock is under way: nothing is pressed meanwhile.
    pub busy: bool,
    pub now: Instant,
}

/// Work for the caller.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Effect {
    Relock,
    LeaveUnlocked,
    /// The settings changed: an unlock that is under way may have lost its permission.
    Configured,
}

pub struct Run {
    pub config: Config,
    keys: Vec<u16>,
    /// Keys first pressed with a shortcut key held. A Mac viewer sends no key-up for them.
    under_shortcut: Vec<u16>,
    buttons: Vec<Button>,
    point: Option<(f64, f64)>,
    wheel: Wheel,
    caps: Option<(bool, Instant)>,
    told: Option<Option<Block>>,
    heard: Instant,
}

fn number(value: Option<&Value>) -> Option<f64> {
    value?.as_f64().filter(|number| number.is_finite())
}

fn is_true(value: Option<&Value>) -> bool {
    value == Some(&Value::Bool(true))
}

impl Run {
    pub fn new(now: Instant) -> Self {
        Self {
            config: Config::default(),
            keys: Vec::new(),
            under_shortcut: Vec::new(),
            buttons: Vec::new(),
            point: None,
            wheel: Wheel::default(),
            caps: None,
            told: None,
            heard: now,
        }
    }

    /// The first line of a run.
    pub fn ready() -> Value {
        json!({"t": "ready", "trusted": true, "gate": 3, "actions": false, "text": false, "ack": true})
    }

    pub fn silent(&self, now: Instant) -> bool {
        now.duration_since(self.heard) > SILENCE
    }

    pub fn heard(&mut self, now: Instant) {
        self.heard = now;
    }

    /// Lets go of everything, modifiers last.
    pub fn release(&mut self, pad: &mut dyn Pad) {
        let mut keys = std::mem::take(&mut self.keys);
        keys.sort_by_key(|code| keys::is_modifier(*code));
        for code in keys {
            pad.key(code, false);
        }
        for button in std::mem::take(&mut self.buttons) {
            pad.button(button, false);
        }
        self.under_shortcut.clear();
        self.wheel.end();
    }

    /// Takes a reading of the session: lets go of everything when it blocks input, and tells the
    /// viewer when the answer changed.
    pub fn observe(&mut self, reading: &Reading, pad: &mut dyn Pad, say: &mut Vec<Value>) {
        let block = gate::block(reading, &self.config);
        if block.is_some() {
            self.release(pad);
        }
        if self.told != Some(block) {
            self.told = Some(block);
            say.push(json!({"t": "gate", "blocked": block.map(Block::name)}));
        }
    }

    pub fn lock_state(reading: &Reading) -> Value {
        json!({"t": "lock_state", "screenLocked": reading.locked, "lockScreen": reading.user_locked()})
    }

    /// Handles one command that arrived at `at`.
    pub fn handle(
        &mut self,
        line: &Map<String, Value>,
        at: Instant,
        world: &World,
        pad: &mut dyn Pad,
        say: &mut Vec<Value>,
    ) -> Option<Effect> {
        self.heard = world.now;
        let mut effect = None;
        match line.get("t").and_then(Value::as_str) {
            Some("config") => {
                self.config = Config::read(line);
                effect = Some(Effect::Configured);
            }
            Some("relock") if self.config.gate => {
                self.release(pad);
                effect = Some(Effect::Relock);
            }
            Some("leave_unlocked") if self.config.gate => {
                self.config = Config::plain();
                effect = Some(Effect::LeaveUnlocked);
            }
            Some("lock_state") if self.config.gate => say.push(Self::lock_state(world.reading)),
            Some("release") => {
                self.release(pad);
                say.push(json!({"t": "released"}));
            }
            Some("action") => self.action(line, pad, say),
            _ => {}
        }
        self.observe(world.reading, pad, say);
        if line.get("t").and_then(Value::as_str) == Some("input") {
            self.input(line, world.now.duration_since(at) > STALE, world, pad, say);
        }
        if let Some(number) = line.get("a").and_then(Value::as_i64) {
            say.push(json!({"t": "handled", "a": number}));
        }
        effect
    }

    /// This machine names no actions of its own. Letting go is still honoured.
    fn action(&mut self, line: &Map<String, Value>, pad: &mut dyn Pad, say: &mut Vec<Value>) {
        let name = line.get("name").and_then(Value::as_str).unwrap_or_default();
        let ok = name == "release_keys";
        if ok {
            self.release(pad);
        }
        let name: String = name.chars().take(64).collect();
        say.push(json!({"t": "action_done", "name": name, "ok": ok}));
    }

    fn input(
        &mut self,
        line: &Map<String, Value>,
        stale: bool,
        world: &World,
        pad: &mut dyn Pad,
        say: &mut Vec<Value>,
    ) {
        // A numbered command is typed text, which this machine did not offer to take.
        if let Some(number) = line.get("k") {
            let number = number.as_i64();
            say.push(json!({"t": "input_done", "k": number, "ok": false, "posted": 0}));
            return;
        }
        let open = !stale && !world.busy && gate::block(world.reading, &self.config).is_none();
        let events = line.get("events").and_then(Value::as_array);
        for event in events.into_iter().flatten().take(EVENTS_MAX) {
            if let Some(event) = event.as_object() {
                self.event(event, open, world, pad);
            }
        }
    }

    fn event(&mut self, event: &Map<String, Value>, open: bool, world: &World, pad: &mut dyn Pad) {
        let place = || Some((number(event.get("x"))?, number(event.get("y"))?));
        match event.get("t").and_then(Value::as_str) {
            Some("move") if open => {
                if let Some(point) = place() {
                    self.go(point, true, world, pad);
                }
            }
            Some("button") => {
                let button = Button::read(event.get("button"));
                let down = event.get("down").and_then(Value::as_bool);
                if let (Some(button), Some(down), Some(point)) = (button, down, place()) {
                    self.button(button, down, point, open, world, pad);
                }
            }
            Some("scroll") => self.scroll(event, open, world, pad),
            Some("key") => {
                let code = event
                    .get("code")
                    .and_then(Value::as_str)
                    .and_then(keys::code);
                let down = event.get("down").and_then(Value::as_bool);
                if let (Some(code), Some(down)) = (code, down) {
                    self.key(code, down, event, open, world, pad);
                }
            }
            _ => {}
        }
    }

    /// Moves the pointer. Returns whether it is known to be there.
    fn go(&mut self, point: (f64, f64), again: bool, world: &World, pad: &mut dyn Pad) -> bool {
        let Some(extent) = &world.extent else {
            return false;
        };
        if again || self.point != Some(point) {
            let (x, y) = layout::axes(point.0, point.1, extent);
            pad.point(x, y);
            self.point = Some(point);
        }
        true
    }

    fn button(
        &mut self,
        button: Button,
        down: bool,
        point: (f64, f64),
        open: bool,
        world: &World,
        pad: &mut dyn Pad,
    ) {
        let held = self.buttons.contains(&button);
        if down && open && !held {
            if self.go(point, true, world, pad) {
                self.buttons.push(button);
                pad.button(button, true);
            }
        } else if !down && held {
            if open {
                self.go(point, false, world, pad);
            }
            self.buttons.retain(|other| *other != button);
            pad.button(button, false);
        }
    }

    fn scroll(&mut self, event: &Map<String, Value>, open: bool, world: &World, pad: &mut dyn Pad) {
        if event.get("phase").and_then(Value::as_str) == Some("end") {
            self.wheel.end();
            return;
        }
        let place = number(event.get("x")).zip(number(event.get("y")));
        let far = number(event.get("dx")).zip(number(event.get("dy")));
        let (Some(point), Some((dx, dy)), true) = (place, far, open) else {
            return;
        };
        if !self.go(point, false, world, pad) {
            return;
        }
        let steps = event.get("unit").and_then(Value::as_str) == Some("line");
        let turn = self.wheel.turn(dx, dy, steps);
        if turn != Turn::default() {
            pad.wheel(turn);
        }
    }

    fn key(
        &mut self,
        code: u16,
        down: bool,
        event: &Map<String, Value>,
        open: bool,
        world: &World,
        pad: &mut dyn Pad,
    ) {
        let caps = event.get("caps").and_then(Value::as_bool);
        if code == keys::CAPS_LOCK {
            // A Mac keyboard reports its state, not presses, so the key itself is never held.
            if down && open {
                self.match_caps(caps, world, pad);
            }
            return;
        }
        let held = self.keys.contains(&code);
        if !down {
            if held {
                self.let_go(code, is_true(event.get("keepPressed")), pad);
            }
            return;
        }
        // The desktop repeats a held key by itself. A repeat of a key that was let go of here (the
        // screen locked under it) must not press it again.
        let repeat = is_true(event.get("repeat"));
        if !open || held || repeat || keys::switches_terminal(code, &self.keys) {
            return;
        }
        if caps.is_some() {
            self.match_caps(caps, world, pad);
        }
        if self.keys.iter().any(|key| keys::is_shortcut(*key)) && !keys::is_modifier(code) {
            self.under_shortcut.push(code);
        }
        self.keys.push(code);
        pad.key(code, true);
    }

    fn let_go(&mut self, code: u16, keep_pressed: bool, pad: &mut dyn Pad) {
        self.keys.retain(|key| *key != code);
        self.under_shortcut.retain(|key| *key != code);
        pad.key(code, false);
        let more = self.keys.iter().any(|key| keys::is_shortcut(*key));
        if keys::is_shortcut(code) && !more && !keep_pressed {
            for key in std::mem::take(&mut self.under_shortcut) {
                self.let_go(key, true, pad);
            }
        }
    }

    /// Taps Caps Lock when the viewer's state is not the machine's. Each wanted state is tried
    /// once: on a machine where the key does something else, it is not tapped for every letter.
    fn match_caps(&mut self, wanted: Option<bool>, world: &World, pad: &mut dyn Pad) {
        let tried = self.caps;
        let fresh = tried.filter(|(_, at)| world.now.duration_since(*at) < CAPS_SETTLE);
        let is_on = fresh
            .map(|(on, _)| on)
            .or(world.caps)
            .or(tried.map(|(on, _)| on))
            .unwrap_or(false);
        let wanted = wanted.unwrap_or(!is_on);
        if wanted == is_on || (already_tried(tried, wanted) && world.caps.is_some()) {
            return;
        }
        self.caps = Some((wanted, world.now));
        pad.key(keys::CAPS_LOCK, true);
        pad.key(keys::CAPS_LOCK, false);
    }
}

/// Whether a line would press a key or button at the login screen. What a sign-in opens has to be
/// locked again, and that must be written down before the first press.
pub fn may_sign_in(line: &Map<String, Value>, reading: &Reading, config: &Config) -> bool {
    let press = |event: &Value| {
        matches!(
            event.get("t").and_then(Value::as_str),
            Some("key" | "button")
        ) && event.get("down") == Some(&Value::Bool(true))
    };
    let events = line.get("events").and_then(Value::as_array);
    reading.who == Who::Greeter
        && gate::block(reading, config).is_none()
        && events.is_some_and(|events| events.iter().any(press))
}

fn already_tried(tried: Option<(bool, Instant)>, wanted: bool) -> bool {
    tried.is_some_and(|(on, _)| on == wanted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::{read, tests::facts};

    #[derive(Default)]
    struct Log(Vec<String>);

    impl Pad for Log {
        fn key(&mut self, code: u16, down: bool) {
            self.0
                .push(format!("{}{code}", if down { '+' } else { '-' }));
        }
        fn button(&mut self, button: Button, down: bool) {
            self.0
                .push(format!("{}{button:?}", if down { '+' } else { '-' }));
        }
        fn point(&mut self, x: i32, y: i32) {
            self.0.push(format!("@{x},{y}"));
        }
        fn wheel(&mut self, turn: Turn) {
            self.0.push(format!("~{},{}", turn.up, turn.right));
        }
    }

    struct Bench {
        run: Run,
        pad: Log,
        start: Instant,
        reading: Reading,
        caps: Option<bool>,
        busy: bool,
        extent: Option<Extent>,
    }

    impl Bench {
        fn new() -> Self {
            let start = Instant::now();
            let mut bench = Self {
                run: Run::new(start),
                pad: Log::default(),
                start,
                reading: at("user", false),
                caps: None,
                busy: false,
                extent: Some(Extent {
                    x: 0,
                    y: 0,
                    width: 65_536,
                    height: 65_536,
                }),
            };
            bench.say(r#"{"t":"config","gate":3}"#);
            bench
        }

        fn late(&mut self, line: &str, after: Duration) -> (Vec<Value>, Option<Effect>) {
            let line: Value = serde_json::from_str(line).unwrap();
            let mut say = Vec::new();
            let world = World {
                reading: &self.reading,
                extent: self.extent,
                caps: self.caps,
                busy: self.busy,
                now: self.start + after,
            };
            let line = line.as_object().unwrap();
            let effect = self
                .run
                .handle(line, self.start, &world, &mut self.pad, &mut say);
            (say, effect)
        }

        fn say(&mut self, line: &str) -> Vec<Value> {
            self.late(line, Duration::ZERO).0
        }

        fn input(&mut self, events: &str) -> String {
            self.say(&format!(r#"{{"t":"input","events":[{events}]}}"#));
            self.sent()
        }

        fn sent(&mut self) -> String {
            std::mem::take(&mut self.pad.0).join(" ")
        }

        fn key(&mut self, code: &str, down: bool) -> String {
            self.input(&format!(r#"{{"t":"key","code":"{code}","down":{down}}}"#))
        }
    }

    fn at(class: &str, locked: bool) -> Reading {
        let uid = if class == "user" { 1000 } else { 60580 };
        read(Some(&facts(uid, class, locked)), Some("tty2"), 1000)
    }

    #[test]
    fn nothing_is_pressed_before_a_config() {
        let mut bench = Bench::new();
        bench.run = Run::new(bench.start);
        assert_eq!(bench.key("KeyA", true), "");
        assert_eq!(
            bench.say(r#"{"t":"config","gate":3}"#)[0].to_string(),
            r#"{"blocked":null,"t":"gate"}"#
        );
        assert_eq!(bench.key("KeyA", true), "+30");
    }

    #[test]
    fn pointer_buttons_scroll_and_keys() {
        let mut bench = Bench::new();
        assert_eq!(
            bench.input(
                r#"{"t":"move","x":10,"y":20},{"t":"button","button":"left","down":true,"x":11,"y":21},
                   {"t":"button","button":"left","down":false,"x":11,"y":21},
                   {"t":"scroll","dx":0,"dy":1,"unit":"line","x":11,"y":21},
                   {"t":"key","code":"Enter","down":true},{"t":"key","code":"Enter","down":false}"#
            ),
            "@10,20 @11,21 +Left -Left ~-120,0 +28 -28"
        );
    }

    #[test]
    fn nonsense_is_skipped() {
        let mut bench = Bench::new();
        assert_eq!(
            bench.input(
                r#"7,{},{"t":"move","x":"1","y":2},{"t":"button","button":"side","down":true,"x":1,"y":1},
                   {"t":"key","code":"Power","down":true},{"t":"key","code":"KeyA"},{"t":"zoom","phase":"begin"},
                   {"t":"text","text":"a"}"#
            ),
            ""
        );
        let many = vec![r#"{"t":"move","x":1,"y":1}"#; 100].join(",");
        assert_eq!(bench.input(&many).split(' ').count(), EVENTS_MAX);
        let done =
            bench.say(r#"{"t":"input","k":4,"events":[{"t":"key","code":"KeyA","down":true}]}"#);
        assert_eq!(
            done[0].to_string(),
            r#"{"k":4,"ok":false,"posted":0,"t":"input_done"}"#
        );
        assert_eq!(bench.sent(), "");
    }

    #[test]
    fn a_lock_lets_go_of_everything_and_refuses_presses() {
        let mut bench = Bench::new();
        bench.input(
            r#"{"t":"key","code":"MetaLeft","down":true},{"t":"key","code":"KeyL","down":true},
               {"t":"button","button":"left","down":true,"x":1,"y":1}"#,
        );
        bench.reading = at("user", true);
        let mut say = Vec::new();
        bench
            .run
            .observe(&bench.reading.clone(), &mut bench.pad, &mut say);
        assert_eq!(bench.sent(), "-38 -125 -Left");
        assert_eq!(say[0]["blocked"], "lock_screen");
        assert_eq!(bench.key("KeyL", false), "", "already let go");
        for event in [
            r#"{"t":"move","x":1,"y":1}"#,
            r#"{"t":"key","code":"KeyA","down":true}"#,
            r#"{"t":"button","button":"left","down":true,"x":1,"y":1}"#,
            r#"{"t":"scroll","dx":1,"dy":1,"unit":"line","x":1,"y":1}"#,
        ] {
            assert_eq!(bench.input(event), "", "{event}");
        }
        bench.reading = at("user", false);
        assert_eq!(
            bench.input(r#"{"t":"key","code":"KeyL","down":true,"repeat":true}"#),
            ""
        );
        assert_eq!(bench.key("KeyL", true), "+38");
    }

    #[test]
    fn the_login_screen_needs_its_own_permission() {
        let mut bench = Bench::new();
        bench.reading = at("greeter", false);
        assert_eq!(bench.key("KeyA", true), "");
        bench.say(r#"{"t":"config","gate":3,"login":true}"#);
        assert_eq!(bench.input(r#"{"t":"move","x":1,"y":1}"#), "@1,1");
        assert_eq!(bench.key("KeyA", true), "+30");
        let line = |events: &str| {
            let line = format!(r#"{{"t":"input","events":[{events}]}}"#);
            serde_json::from_str::<Map<String, Value>>(&line).unwrap()
        };
        let press = line(r#"{"t":"move"},{"t":"key","code":"KeyA","down":true}"#);
        let look = line(r#"{"t":"move","x":1,"y":1},{"t":"key","code":"KeyA","down":false}"#);
        let config = bench.run.config;
        assert!(may_sign_in(&press, &bench.reading, &config));
        assert!(!may_sign_in(&look, &bench.reading, &config));
        assert!(!may_sign_in(&press, &bench.reading, &Config::plain()));
        assert!(!may_sign_in(&press, &at("user", false), &config));
        bench.reading = at("someone", false);
        bench.say(r#"{"t":"keep"}"#);
        assert_eq!(bench.sent(), "-30");
        assert_eq!(bench.key("KeyB", true), "");
    }

    #[test]
    fn stale_or_busy_input_only_lets_go() {
        let mut bench = Bench::new();
        bench.key("KeyA", true);
        let events = r#"{"t":"input","events":[{"t":"key","code":"KeyB","down":true},{"t":"key","code":"KeyA","down":false}]}"#;
        bench.late(events, Duration::from_millis(1500));
        assert_eq!(bench.sent(), "-30");
        bench.key("KeyA", true);
        bench.busy = true;
        bench.say(events);
        assert_eq!(bench.sent(), "-30");
    }

    #[test]
    fn a_shortcut_key_up_lets_go_of_what_was_pressed_under_it() {
        for shortcut in ["MetaLeft", "ControlLeft"] {
            let mut bench = Bench::new();
            bench.key("KeyA", true);
            bench.key(shortcut, true);
            bench.key("ShiftLeft", true);
            bench.key("KeyC", true);
            bench.sent();
            let up = bench.key(shortcut, false);
            assert!(up.ends_with(" -46"), "{up}");
            assert_eq!(
                bench.key("KeyA", false),
                "-30",
                "held from before it: stays"
            );
        }
        let mut bench = Bench::new();
        bench.key("MetaLeft", true);
        bench.key("KeyC", true);
        assert_eq!(
            bench.input(r#"{"t":"key","code":"MetaLeft","down":false,"keepPressed":true}"#),
            "-125"
        );
        assert_eq!(bench.key("KeyC", false), "-46");
    }

    #[test]
    fn no_way_to_a_text_console() {
        let mut bench = Bench::new();
        bench.key("ControlLeft", true);
        bench.key("AltLeft", true);
        assert_eq!(bench.key("F3", true), "");
        assert_eq!(bench.key("F3", false), "");
        assert_eq!(bench.key("Delete", true), "+111");
    }

    #[test]
    fn caps_lock_follows_the_viewer() {
        let key = |caps: bool| {
            format!(
                r#"{{"t":"key","code":"KeyA","down":true,"caps":{caps}}},{{"t":"key","code":"KeyA","down":false}}"#
            )
        };
        let mut bench = Bench::new();
        assert_eq!(bench.input(&key(false)), "+30 -30");
        assert_eq!(bench.input(&key(true)), "+58 -58 +30 -30");
        assert_eq!(bench.input(&key(true)), "+30 -30");
        assert_eq!(bench.input(&key(false)), "+58 -58 +30 -30");
        assert_eq!(
            bench.key("CapsLock", true),
            "+58 -58",
            "with no state it toggles"
        );
        assert_eq!(bench.key("CapsLock", false), "");
        bench = Bench::new();
        bench.caps = Some(true);
        assert_eq!(
            bench.input(&key(true)),
            "+30 -30",
            "the light is already on"
        );
        bench = Bench::new();
        bench.caps = Some(false);
        assert_eq!(bench.input(&key(true)), "+58 -58 +30 -30");
        let line = format!(r#"{{"t":"input","events":[{}]}}"#, key(true));
        bench.start += Duration::from_secs(5);
        bench.say(&line);
        assert_eq!(
            bench.sent(),
            "+30 -30",
            "a key that does not light it is not tapped again"
        );
    }

    #[test]
    fn no_pointer_while_the_arrangement_is_unknown() {
        let mut bench = Bench::new();
        bench.extent = None;
        assert_eq!(
            bench.input(
                r#"{"t":"move","x":1,"y":1},{"t":"button","button":"left","down":true,"x":1,"y":1},
                   {"t":"scroll","dx":0,"dy":9,"x":1,"y":1}"#
            ),
            ""
        );
        assert_eq!(bench.key("KeyA", true), "+30");
    }

    #[test]
    fn requests_are_answered_or_handed_on() {
        let mut bench = Bench::new();
        assert_eq!(
            bench.say(r#"{"t":"keep","a":7}"#)[0].to_string(),
            r#"{"a":7,"t":"handled"}"#
        );
        assert_eq!(bench.say(r#"{"t":"release"}"#)[0]["t"], "released");
        assert_eq!(
            bench.say(r#"{"t":"action","name":"spotlight"}"#)[0]["ok"],
            false
        );
        assert_eq!(
            bench.say(r#"{"t":"lock_state"}"#)[0].to_string(),
            r#"{"lockScreen":false,"screenLocked":false,"t":"lock_state"}"#
        );
        assert_eq!(
            bench.late(r#"{"t":"relock"}"#, Duration::ZERO).1,
            Some(Effect::Relock)
        );
        bench.say(r#"{"t":"config","gate":3,"lockScreen":true}"#);
        assert_eq!(
            bench.late(r#"{"t":"leave_unlocked"}"#, Duration::ZERO).1,
            Some(Effect::LeaveUnlocked)
        );
        assert_eq!(bench.run.config, Config::plain());
        assert_eq!(bench.say(r#"{"t":"something new"}"#).len(), 0);
    }

    #[test]
    fn a_viewer_that_says_nothing_is_gone_after_two_minutes() {
        let mut bench = Bench::new();
        assert!(!bench.run.silent(bench.start + SILENCE));
        assert!(
            bench
                .run
                .silent(bench.start + SILENCE + Duration::from_millis(1))
        );
        bench.late(r#"{"t":"keep"}"#, Duration::from_secs(100));
        assert!(!bench.run.silent(bench.start + Duration::from_secs(200)));
    }
}
