//! One request line in: the reply dispatch gives itself, or the request handed to the session
//! (`runtime.rs`), in the order and with the errors of the macOS helper
//! (native/live-control/LiveAgent.swift, `receive` and `handle`):
//!
//! - A line that fails its reader is answered `bad_request` when its id and op are readable,
//!   and dropped when they are not. An id seen before is dropped.
//! - Before `hello`, every op but `state` is answered `not_started`. A second `hello` is
//!   `bad_request`; a `hello` of another version is `version_mismatch`.
//! - `state` is never answered. It reaches the session only while it runs.
//! - An op whose module serves no capability is `unsupported`, before or after `start`
//!   (`module_of`). An op that needs one capability of a module that serves others needs that
//!   capability too (`needs`): `labels` beside `facts`, the element verbs beside `input`, ink
//!   `text`, `path` and `stay` beside `ink`, and `facts` with `openBundle` or `frontOnly`
//!   beside `openContext`.
//!   `recordable` is always `unsupported`: Windows keeps overlays out of capture itself.
//! - `start` is `unsupported` until capture, input and takeover are all served, and for a
//!   one-app share until share.rs names [`ONE_APP_SHARE`]. While a start runs, another is
//!   `already_started`.
//! - After `hello` and before `start`, a session op is `not_started`; while the start runs it is
//!   `busy`; after a stop every op is `stopped`. `permissions` and `cancel` work in every phase
//!   between `hello` and the stop, and so do `speechKey` and `textWindow` once served, as on the
//!   Mac ([`ANY_PHASE`]).
//!
//! The capability list is what the modules declare for Windows, and what speech adds at `hello`
//! once it serves `listen` (`speech` when something can hear, `localSpeech` when the local
//! model loads: speech.rs `hello`). Off Windows the helper serves nothing, so `hello` lists
//! nothing and every session op is `unsupported` there. Tests reach the Windows routing on any
//! OS with [`Dispatch::with_capabilities`].
//!
//! Every reply passes `protocol::encode` for Windows, so the helper writes nothing the desktop
//! would refuse.

use crate::protocol::{self, Platform, Request};
use crate::{
    access, apps, capture, gestures, hooks, input, layout, overlay, share, speech, uia, winlist,
};
use serde_json::{Map, Value, json};
use std::collections::HashSet;

/// The capabilities a session needs before `start` can succeed (`missingBaseCapabilities`).
pub const BASE_CAPABILITIES: &[&str] = &["capture", "input", "takeover"];

/// Not a protocol capability: share.rs names it in its `CAPABILITIES` once a one-app share is
/// served end to end. It lets a `start` whose share is an app reach the session. `hello` never
/// lists it, because only protocol capabilities are listed.
pub const ONE_APP_SHARE: &str = "oneAppShare";

/// Ops a served module answers in every phase between `hello` and the stop, before `start` too,
/// as the Mac helper does: a speech key for the next connection, the text window's settings.
pub const ANY_PHASE: &[&str] = &["speechKey", "textWindow"];

/// Where the session is, as the session tells dispatch.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    /// `hello` answered (or not yet), no session.
    Ready,
    /// A `start` is running.
    Starting,
    Started,
    /// The helper is stopping; it exits within 2 s.
    Stopped,
}

/// What one line asks for.
#[derive(Clone, Debug)]
pub enum Route {
    /// Answered here.
    Reply(Value),
    /// For the session: `start`, `permissions`, `state`, `cancel` and every op of a served module.
    Session(Request),
}

pub struct Dispatch {
    greeted: bool,
    seen: HashSet<i64>,
    served: Vec<&'static str>,
    /// share.rs named [`ONE_APP_SHARE`].
    one_app: bool,
}

impl Default for Dispatch {
    fn default() -> Self {
        Self::new()
    }
}

/// The module that serves an op, by the capabilities it declares. `act` routes by its verb. A
/// module that declares none keeps its ops `unsupported`.
fn module_of(request: &Request) -> &'static [&'static str] {
    match request.op.as_str() {
        "observe" | "waitChange" => capture::CAPABILITIES,
        "fly" => overlay::mark::CAPABILITIES,
        "ink" => overlay::ink::CAPABILITIES,
        "confirm" | "handoff" | "showInput" => overlay::panels::CAPABILITIES,
        "textWindow" => overlay::text_window::CAPABILITIES,
        "say" => speech::voice::CAPABILITIES,
        "listen" | "speechKey" => speech::CAPABILITIES,
        "apps" | "folders" => apps::CAPABILITIES,
        "facts" | "labels" => uia::CAPABILITIES,
        "hitTest" => gestures::CAPABILITIES,
        "windowTargets" | "selectWindow" => winlist::CAPABILITIES,
        "cancel" => input::CAPABILITIES,
        "act" => match verb(request) {
            "pressElement" | "typeElement" | "focusElement" => uia::CAPABILITIES,
            "open" | "openFolder" | "openFile" | "visit" => apps::CAPABILITIES,
            "arrange" | "window" | "place" => layout::CAPABILITIES,
            "drag" | "draw" => gestures::CAPABILITIES,
            _ => input::CAPABILITIES,
        },
        _ => &[],
    }
}

/// Every capability an op needs beyond its module, when its module serves several things. An
/// op that asks for two of them (a text or path ink that stays) needs both.
fn needs(request: &Request) -> Vec<&'static str> {
    match request.op.as_str() {
        // The launch look and the front app's identity (protocol.ts `openContext`).
        "facts" if request.get("openBundle").is_some() || request.get("frontOnly").is_some() => {
            vec!["openContext"]
        }
        "facts" => vec!["facts"],
        "labels" => vec!["labels"],
        "waitChange" if request.get("region").is_some() || request.get("element").is_some() => {
            vec!["waitTarget"]
        }
        // `stay` only with `inkStay`, text and paths only with their own (protocol.ts InkWire).
        "ink" => {
            let mut out = Vec::new();
            if request.get("stay").and_then(Value::as_bool) == Some(true) {
                out.push("inkStay");
            }
            match request.get("shape").and_then(Value::as_str) {
                Some("text") => out.push("inkText"),
                Some("path") => out.push("inkPath"),
                _ => {}
            }
            out
        }
        "act" => match verb(request) {
            "pressElement" | "typeElement" | "focusElement" => vec!["elements"],
            "press" if request.get("command").and_then(|c| c.get("then")).is_some() => {
                vec!["chords"]
            }
            _ => Vec::new(),
        },
        _ => Vec::new(),
    }
}

fn verb(request: &Request) -> &str {
    request
        .get("command")
        .and_then(|c| c.get("verb"))
        .and_then(Value::as_str)
        .unwrap_or("")
}

/// Every name the modules declare, on any OS: the protocol capabilities they serve on Windows
/// and [`ONE_APP_SHARE`]. Tests read the Windows routing of this build through it.
pub fn declared() -> Vec<&'static str> {
    let modules: &[&[&str]] = &[
        access::CAPABILITIES,
        apps::CAPABILITIES,
        capture::CAPABILITIES,
        gestures::CAPABILITIES,
        hooks::CAPABILITIES,
        input::CAPABILITIES,
        layout::CAPABILITIES,
        overlay::ink::CAPABILITIES,
        overlay::mark::CAPABILITIES,
        overlay::panels::CAPABILITIES,
        overlay::pill::CAPABILITIES,
        overlay::text_window::CAPABILITIES,
        share::CAPABILITIES,
        speech::CAPABILITIES,
        speech::voice::CAPABILITIES,
        uia::CAPABILITIES,
        winlist::CAPABILITIES,
    ];
    modules.iter().flat_map(|m| m.iter().copied()).collect()
}

/// Every capability the modules declare for Windows, in the order of the protocol's lists.
/// Off Windows nothing is served, so nothing is listed.
pub fn capabilities() -> Vec<&'static str> {
    if !cfg!(windows) {
        return Vec::new();
    }
    ordered(declared().into_iter().collect())
}

/// The protocol capabilities among `served`, in the protocol's order, never `recordable`.
fn ordered(served: HashSet<&str>) -> Vec<&'static str> {
    protocol::CAPABILITIES
        .iter()
        .chain(protocol::GESTURE_CAPABILITIES)
        .copied()
        .filter(|c| served.contains(c) && *c != "recordable")
        .collect()
}

pub fn error(id: i64, op: &str, code: &str) -> Value {
    json!({"id": id, "op": op, "error": code})
}

/// One reply or event as a record the desktop reads, or an `internal` error in its place when
/// the reply would fail the reader. `None` only when not even that can be said.
pub fn encode(reply: &Value) -> Option<Vec<u8>> {
    protocol::encode(reply, Platform::Windows).or_else(|| {
        let id = reply.get("id").and_then(Value::as_i64)?;
        let op = reply.get("op").and_then(Value::as_str)?;
        protocol::encode(&error(id, op, "internal"), Platform::Windows)
    })
}

impl Dispatch {
    /// Dispatch for what this build serves.
    pub fn new() -> Self {
        Self::with_capabilities(if cfg!(windows) {
            declared()
        } else {
            Vec::new()
        })
    }

    /// Dispatch as if `served` were what the modules serve: the Windows routing on any OS.
    /// [`ONE_APP_SHARE`] among them opens the one-app share; `hello` lists only the rest.
    pub fn with_capabilities(served: Vec<&'static str>) -> Self {
        Self {
            greeted: false,
            seen: HashSet::new(),
            one_app: served.contains(&ONE_APP_SHARE),
            served: ordered(served.into_iter().collect()),
        }
    }

    /// Whether `hello` has been answered.
    pub fn greeted(&self) -> bool {
        self.greeted
    }

    /// What `hello` lists.
    pub fn capabilities(&self) -> &[&'static str] {
        &self.served
    }

    fn base_served(&self) -> bool {
        BASE_CAPABILITIES.iter().all(|c| self.served.contains(c))
    }

    fn serves(&self, request: &Request) -> bool {
        module_of(request).iter().any(|c| self.served.contains(c))
            && needs(request).iter().all(|c| self.served.contains(c))
    }

    /// The replies dispatch gives by itself for one line, with no session: what the fixture
    /// replay and the protocol tests read. A request for the session gives nothing here.
    pub fn receive(&mut self, line: &[u8]) -> Vec<Vec<u8>> {
        match self.route(line, Phase::Ready) {
            Some(Route::Reply(reply)) => encode(&reply).into_iter().collect(),
            _ => Vec::new(),
        }
    }

    /// What one line asks for, given where the session is.
    pub fn route(&mut self, line: &[u8], phase: Phase) -> Option<Route> {
        let line = std::str::from_utf8(line).ok()?;
        let Some(request) = protocol::parse_request(line, Platform::Windows) else {
            return match protocol::readable_id_op(line) {
                Some((id, op)) if self.seen.insert(id) => {
                    Some(Route::Reply(error(id, &op, "bad_request")))
                }
                _ => None,
            };
        };
        if !self.seen.insert(request.id) {
            return None;
        }
        self.handle(request, phase)
    }

    fn handle(&mut self, request: Request, phase: Phase) -> Option<Route> {
        let (id, op) = (request.id, request.op.as_str());
        let reply = |code: &str| Some(Route::Reply(error(id, op, code)));
        if op == "state" {
            let live = self.greeted && phase == Phase::Started && self.base_served();
            return live.then_some(Route::Session(request));
        }
        if !self.greeted {
            return if op == "hello" {
                Some(Route::Reply(self.hello(&request)))
            } else {
                reply("not_started")
            };
        }
        match op {
            "hello" => return reply("bad_request"),
            "recordable" => return reply("unsupported"),
            _ => {}
        }
        if phase == Phase::Stopped {
            return reply("stopped");
        }
        match op {
            "permissions" if self.base_served() => return Some(Route::Session(request)),
            "permissions" => return reply("unsupported"),
            "start" => {
                let kind = request
                    .get("share")
                    .and_then(|s| s.get("kind"))
                    .and_then(Value::as_str);
                // One-app sharing needs share.rs (T-15) to name ONE_APP_SHARE.
                let shared = kind == Some("screen") || (kind == Some("app") && self.one_app);
                if !self.base_served() || !shared {
                    return reply("unsupported");
                }
                return match phase {
                    Phase::Starting => reply("already_started"),
                    _ => Some(Route::Session(request)),
                };
            }
            _ => {}
        }
        if !self.serves(&request) {
            return reply("unsupported");
        }
        if op == "cancel" || ANY_PHASE.contains(&op) {
            return Some(Route::Session(request));
        }
        match phase {
            Phase::Ready => reply("not_started"),
            Phase::Starting => reply("busy"),
            _ => Some(Route::Session(request)),
        }
    }

    fn hello(&mut self, request: &Request) -> Value {
        let id = request.id;
        if request.get("version").and_then(Value::as_f64) != Some(protocol::PROTOCOL_VERSION as f64)
        {
            return error(id, "hello", "version_mismatch");
        }
        self.greeted = true;
        if self.served.contains(&"listen") {
            // Speech records the desktop's recognizer choice and adds what can hear now.
            let mut served: HashSet<&str> = self.served.iter().copied().collect();
            served.extend(speech::hello(request).capabilities);
            self.served = ordered(served);
        }
        let mut out = Map::new();
        out.insert("id".into(), id.into());
        out.insert("op".into(), "hello".into());
        out.insert("version".into(), protocol::PROTOCOL_VERSION.into());
        out.insert("capabilities".into(), json!(self.served));
        out.insert(
            "permissions".into(),
            speech::mic::with_microphone(access::report()),
        );
        out.insert("platform".into(), "windows".into());
        Value::Object(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What the Windows build serves end to end when the speech library and model are absent,
    /// in the protocol's order, so the routing tests read the same on every OS. `speech` and
    /// `localSpeech` come only from speech.rs at `hello`.
    const WINDOWS: &[&str] = &[
        "capture",
        "elements",
        "ink",
        "input",
        "voice",
        "takeover",
        "companion",
        "handoff",
        "apps",
        "folders",
        "openContext",
        "facts",
        "micWatch",
        "quiet",
        "listen",
        "textWindow",
        "cloudSpeech",
        "files",
        "showInput",
        "windowTargets",
        "drag",
        "draw",
        "inkText",
        "inkPath",
        "inkStay",
        "place",
        "hitTest",
    ];

    /// Not served on Windows, each for its own reason (see the report of this integration):
    /// never listed, and their ops stay `unsupported`.
    const NOT_SERVED: &[&str] = &[
        "speech",
        "focusFrame",
        "waitTarget",
        "recordable",
        "localSpeech",
        "labels",
        "chords",
        "talkShortcut",
        "windowFrame",
    ];

    fn lines(d: &mut Dispatch, line: &str) -> Vec<Value> {
        d.receive(line.as_bytes())
            .iter()
            .map(|r| serde_json::from_slice(r).unwrap())
            .collect()
    }

    /// The reply dispatch gives itself, or the op it hands to the session.
    fn route(d: &mut Dispatch, line: &str, phase: Phase) -> Result<Value, String> {
        match d.route(line.as_bytes(), phase) {
            Some(Route::Reply(v)) => Ok(v),
            Some(Route::Session(r)) => Err(r.op),
            None => Err(String::new()),
        }
    }

    const HELLO: &str = r#"{"id":1,"op":"hello","version":7,"mode":"act"}"#;
    const START: &str = r#"{"id":2,"op":"start","mode":"act","speak":false,"recipients":["Persi"],"share":{"kind":"screen"}}"#;

    #[test]
    fn answers_like_the_mac_helper() {
        let mut d = Dispatch::with_capabilities(Vec::new());
        assert_eq!(
            lines(&mut d, r#"{"id":1,"op":"observe","elements":false}"#),
            [error(1, "observe", "not_started")]
        );
        assert!(lines(&mut d, r#"{"id":2,"op":"state","state":"idle"}"#).is_empty());
        assert_eq!(
            lines(
                &mut d,
                r#"{"id":3,"op":"hello","version":6,"mode":"guide"}"#
            ),
            [error(3, "hello", "version_mismatch")]
        );
        let hello = lines(
            &mut d,
            r#"{"id":4,"op":"hello","version":7,"mode":"guide"}"#,
        );
        assert_eq!(hello[0]["platform"], "windows");
        assert_eq!(hello[0]["capabilities"], json!([]));
        assert_eq!(
            lines(
                &mut d,
                r#"{"id":5,"op":"hello","version":7,"mode":"guide"}"#
            ),
            [error(5, "hello", "bad_request")]
        );
        assert!(
            lines(&mut d, r#"{"id":5,"op":"observe","elements":false}"#).is_empty(),
            "a seen id is dropped"
        );
        assert_eq!(
            lines(&mut d, r#"{"id":6,"op":"observe","elements":"x"}"#),
            [error(6, "observe", "bad_request")]
        );
        assert!(lines(&mut d, r#"{"op":"observe"}"#).is_empty());
        assert!(lines(&mut d, "not json").is_empty());
        assert_eq!(
            lines(&mut d, r#"{"id":7,"op":"recordable","on":true}"#),
            [error(7, "recordable", "unsupported")]
        );
        let start = r#"{"id":8,"op":"start","mode":"guide","speak":false,"recipients":["Persi"],"share":{"kind":"screen"}}"#;
        assert_eq!(lines(&mut d, start), [error(8, "start", "unsupported")]);
        let act = r#"{"id":9,"op":"act","obs":"o1","command":{"verb":"move","x":1,"y":2},"dryRun":false}"#;
        assert_eq!(lines(&mut d, act), [error(9, "act", "unsupported")]);
        assert_eq!(
            lines(&mut d, r#"{"id":10,"op":"permissions","action":"check"}"#),
            [error(10, "permissions", "unsupported")]
        );
    }

    #[test]
    fn lists_only_what_this_build_serves() {
        let served = capabilities();
        if cfg!(windows) {
            assert_eq!(served, WINDOWS);
        } else {
            assert!(served.is_empty(), "off Windows the helper serves nothing");
        }
        // On every OS: what the modules declare is exactly this list, and nothing else.
        assert_eq!(ordered(declared().into_iter().collect()), WINDOWS);
        assert!(declared().contains(&ONE_APP_SHARE));
        // Every protocol capability is either served or named as not served, never both.
        for cap in protocol::CAPABILITIES
            .iter()
            .chain(protocol::GESTURE_CAPABILITIES)
        {
            assert!(
                WINDOWS.contains(cap) != NOT_SERVED.contains(cap),
                "{cap} must be either served or not"
            );
        }
    }

    #[test]
    fn hello_without_the_speech_library_lists_exactly_what_is_served() {
        // The default recognizer is the local model; without the library nothing can hear, so
        // neither `speech` nor `localSpeech` is listed (tests never ship the speech DLLs).
        let mut d = Dispatch::with_capabilities(declared());
        let hello = route(&mut d, HELLO, Phase::Ready).unwrap();
        assert_eq!(hello["capabilities"], json!(WINDOWS), "{hello}");
        assert_eq!(hello["platform"], "windows");
        assert!(encode(&hello).is_some());
        for cap in NOT_SERVED {
            assert!(
                !hello["capabilities"]
                    .to_string()
                    .contains(&format!("\"{cap}\"")),
                "{cap} is listed: {hello}"
            );
        }
    }
    #[test]
    fn routes_a_windows_session_by_phase() {
        let mut d = Dispatch::with_capabilities(WINDOWS.to_vec());
        let hello = route(&mut d, HELLO, Phase::Ready).unwrap();
        assert_eq!(hello["capabilities"], json!(WINDOWS));
        assert!(encode(&hello).is_some());

        let observe = |id: i64| format!(r#"{{"id":{id},"op":"observe","elements":true}}"#);
        assert_eq!(
            route(&mut d, &observe(3), Phase::Ready),
            Ok(error(3, "observe", "not_started"))
        );
        assert_eq!(route(&mut d, START, Phase::Ready), Err("start".into()));
        assert_eq!(
            route(&mut d, &observe(4), Phase::Starting),
            Ok(error(4, "observe", "busy"))
        );
        let again = START.replace("\"id\":2", "\"id\":5");
        assert_eq!(
            route(&mut d, &again, Phase::Starting),
            Ok(error(5, "start", "already_started"))
        );
        assert_eq!(
            route(&mut d, &observe(6), Phase::Started),
            Err("observe".into())
        );
        let state = r#"{"id":7,"op":"state","state":"working"}"#;
        assert_eq!(route(&mut d, state, Phase::Started), Err("state".into()));
        let state = r#"{"id":8,"op":"state","state":"working"}"#;
        assert_eq!(route(&mut d, state, Phase::Ready), Err(String::new()));
        let cancel = |id: i64| format!(r#"{{"id":{id},"op":"cancel","generation":1}}"#);
        assert_eq!(
            route(&mut d, &cancel(9), Phase::Ready),
            Err("cancel".into())
        );
        assert_eq!(
            route(&mut d, &cancel(10), Phase::Started),
            Err("cancel".into())
        );
        let check = r#"{"id":11,"op":"permissions","action":"check"}"#;
        assert_eq!(
            route(&mut d, check, Phase::Ready),
            Err("permissions".into())
        );
        assert_eq!(
            route(&mut d, &observe(12), Phase::Stopped),
            Ok(error(12, "observe", "stopped"))
        );
    }

    #[test]
    fn keeps_what_is_not_served_unsupported() {
        let mut d = Dispatch::with_capabilities(declared());
        route(&mut d, HELLO, Phase::Ready).unwrap();
        let unsupported = |d: &mut Dispatch, line: &str| {
            let v = route(d, line, Phase::Started).expect(line);
            assert_eq!(v["error"], "unsupported", "{line}");
            assert!(encode(&v).is_some());
        };
        let act = |id: i64, command: &str| {
            format!(r#"{{"id":{id},"op":"act","obs":"o1","command":{command},"dryRun":false}}"#)
        };
        unsupported(
            &mut d,
            &act(
                4,
                r#"{"verb":"press","keys":["ctrl","k"],"then":{"keys":["s"],"pending":"Save"}}"#,
            ),
        );
        unsupported(&mut d, r#"{"id":5,"op":"labels","marks":["a"],"flags":[]}"#);
        unsupported(
            &mut d,
            r#"{"id":9,"op":"waitChange","after":1,"timeoutMs":100,"obs":"o1","element":2}"#,
        );
        unsupported(
            &mut d,
            r#"{"id":10,"op":"waitChange","after":10,"timeoutMs":1500,"obs":"o1","region":{"x":10,"y":20,"w":100,"h":30}}"#,
        );
        unsupported(&mut d, r#"{"id":11,"op":"recordable","on":true}"#);
        for (id, command) in [
            (13, r#"{"verb":"pressElement","n":1}"#),
            (
                14,
                r#"{"verb":"click","x":1,"y":2,"button":"left","count":1}"#,
            ),
            (15, r#"{"verb":"type","text":"hi"}"#),
        ] {
            assert_eq!(
                route(&mut d, &act(id, command), Phase::Started),
                Err("act".into())
            );
        }
        for line in [
            r#"{"id":16,"op":"facts"}"#,
            r#"{"id":17,"op":"fly","obs":"o1","x":3,"y":4}"#,
            r#"{"id":18,"op":"ink","obs":"o1","shape":"point","geometry":{"x":3,"y":4}}"#,
            r#"{"id":19,"op":"waitChange","after":1,"timeoutMs":100}"#,
            r#"{"id":20,"op":"ink","obs":"o1","shape":"text","geometry":{"x":3,"y":4,"size":24},"text":"Hi","colour":"red","hand":false,"stay":true}"#,
            r#"{"id":21,"op":"ink","obs":"o1","shape":"path","geometry":{"strokes":[[{"x":100,"y":100},{"x":300,"y":100}]]},"colour":"blue","width":4,"stay":true}"#,
            r#"{"id":22,"op":"facts","frontOnly":true}"#,
            r#"{"id":23,"op":"facts","openBundle":"notepad.exe"}"#,
        ] {
            assert!(route(&mut d, line, Phase::Started).is_err(), "{line}");
        }
        // `openContext` gates the launch look and the front app's identity, not plain facts.
        let mut without = Dispatch::with_capabilities(
            declared()
                .into_iter()
                .filter(|c| *c != "openContext")
                .collect(),
        );
        route(&mut without, HELLO, Phase::Ready).unwrap();
        unsupported(&mut without, r#"{"id":30,"op":"facts","frontOnly":true}"#);
        unsupported(
            &mut without,
            r#"{"id":31,"op":"facts","openBundle":"notepad.exe"}"#,
        );
        assert_eq!(
            route(&mut without, r#"{"id":32,"op":"facts"}"#, Phase::Started),
            Err("facts".into())
        );
        // A text or path ink that stays needs both capabilities: `inkStay` never stands in for
        // the shape's own, nor the shape's for `inkStay`.
        let text = r#"{"id":{},"op":"ink","obs":"o1","shape":"text","geometry":{"x":3,"y":4,"size":24},"text":"Hi","colour":"red","hand":false,"stay":true}"#;
        let path = r#"{"id":{},"op":"ink","obs":"o1","shape":"path","geometry":{"strokes":[[{"x":100,"y":100},{"x":300,"y":100}]]},"colour":"blue","width":4,"stay":true}"#;
        for (n, missing) in ["inkText", "inkPath", "inkStay"].into_iter().enumerate() {
            let mut d = Dispatch::with_capabilities(
                declared().into_iter().filter(|c| *c != missing).collect(),
            );
            route(&mut d, HELLO, Phase::Ready).unwrap();
            let id = 40 + 2 * n as i64;
            let text = text.replacen("{}", &id.to_string(), 1);
            let path = path.replacen("{}", &(id + 1).to_string(), 1);
            let reached = |d: &mut Dispatch, line: &str| match route(d, line, Phase::Started) {
                Ok(v) => {
                    assert_eq!(v["error"], "unsupported", "{line}");
                    false
                }
                Err(op) => op == "ink",
            };
            assert_eq!(reached(&mut d, &text), missing == "inkPath", "{missing}");
            assert_eq!(reached(&mut d, &path), missing == "inkText", "{missing}");
        }
    }

    /// One valid line for every op and act verb a module of this build serves beyond the base:
    /// each reaches the session once started.
    fn served_ops(id: i64) -> Vec<String> {
        let act = |command: &str| {
            format!(r#"{{"id":{{}},"op":"act","obs":"o1","command":{command},"dryRun":false}}"#)
        };
        [
            r#"{"id":{},"op":"apps"}"#.to_string(),
            r#"{"id":{},"op":"folders","query":"Docs","limit":5}"#.into(),
            r#"{"id":{},"op":"facts","openBundle":"notepad.exe"}"#.into(),
            r#"{"id":{},"op":"facts","frontOnly":true}"#.into(),
            act(r#"{"verb":"open","name":"Notepad"}"#),
            act(r#"{"verb":"openFolder","path":"C:\\Users\\Ada\\code\\persi","app":null}"#),
            act(
                r#"{"verb":"openFile","path":"C:\\Users\\Ada\\code\\persi\\src\\main.ts","app":"code.exe"}"#,
            ),
            act(r#"{"verb":"visit","url":"https://www.linkedin.com/","app":null}"#),
            act(r#"{"verb":"arrange","layout":"left","apps":[]}"#),
            act(r#"{"verb":"window","action":"full"}"#),
            act(
                r#"{"verb":"place","targets":[{"bundleId":"notepad.exe","title":null,"slot":"same","display":"other"}]}"#,
            ),
            act(
                r#"{"verb":"drag","x1":100,"y1":100,"x2":600,"y2":400,"via":[],"button":"left","holdMs":120,"ms":null,"mods":[]}"#,
            ),
            act(
                r#"{"verb":"draw","strokes":[[{"x":100,"y":100},{"x":300,"y":100}]],"speed":700,"source":"path"}"#,
            ),
            r#"{"id":{},"op":"hitTest","obs":"o1","x":10,"y":20}"#.into(),
            r#"{"id":{},"op":"windowTargets"}"#.into(),
            r#"{"id":{},"op":"selectWindow","ticket":9,"target":123}"#.into(),
            r#"{"id":{},"op":"confirm","obs":"o1","text":"Press Send","seconds":8,"x":10,"y":20}"#.into(),
            r#"{"id":{},"op":"handoff","text":"Find my tax documents","destination":"Persi assistant"}"#.into(),
            r#"{"id":{},"op":"showInput","hold":true}"#.into(),
            r#"{"id":{},"op":"textWindow","visible":true,"font":"serif","size":48,"reset":0}"#.into(),
            r#"{"id":{},"op":"listen","on":true}"#.into(),
            r#"{"id":{},"op":"speechKey","secret":"ek_test_SYNTHETIC","model":"gpt-live-transcribe"}"#.into(),
            r#"{"id":{},"op":"say","text":"Opening Notepad","speak":true}"#.into(),
        ]
        .iter()
        .enumerate()
        .map(|(n, line)| line.replacen("{}", &(id + n as i64).to_string(), 1))
        .collect()
    }

    #[test]
    fn every_served_op_reaches_the_session_once_started() {
        let mut d = Dispatch::with_capabilities(declared());
        route(&mut d, HELLO, Phase::Ready).unwrap();
        for line in served_ops(100) {
            let op = protocol::readable_id_op(&line).expect(&line).1;
            assert_eq!(route(&mut d, &line, Phase::Started), Err(op), "{line}");
        }
        // Before the start they wait for it, except the ones every phase serves.
        for line in served_ops(200) {
            let op = protocol::readable_id_op(&line).expect(&line).1;
            let got = route(&mut d, &line, Phase::Ready);
            if ANY_PHASE.contains(&op.as_str()) {
                assert_eq!(got, Err(op), "{line}");
            } else {
                assert_eq!(got.unwrap()["error"], "not_started", "{line}");
            }
        }
    }

    const APP_SHARE: &str = r#"{"id":2,"op":"start","mode":"act","speak":false,"recipients":["OpenAI"],"share":{"kind":"app","bundleId":"code.exe","name":"Visual Studio Code","path":"C:\\Users\\Ada\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe"}}"#;

    #[test]
    fn a_one_app_share_reaches_the_session_once_share_names_it() {
        // hello still lists only protocol capabilities.
        let mut base = WINDOWS.to_vec();
        base.push(ONE_APP_SHARE);
        let mut d = Dispatch::with_capabilities(base);
        let hello = route(&mut d, HELLO, Phase::Ready).unwrap();
        assert!(!hello["capabilities"].to_string().contains(ONE_APP_SHARE));
        assert_eq!(route(&mut d, APP_SHARE, Phase::Ready), Err("start".into()));
        let again = APP_SHARE.replacen(r#""id":2"#, r#""id":3"#, 1);
        assert_eq!(
            route(&mut d, &again, Phase::Starting),
            Ok(error(3, "start", "already_started"))
        );
    }
}
