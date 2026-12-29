//! Cloud speech to text: OpenAI real-time transcription, opt-in (design section 10). The desktop
//! chooses it with hello `speechBackend: "openai-realtime"` and sends a short-lived secret with
//! `speechKey`. Each utterance streams to OpenAI over one WebSocket per listening session;
//! nothing is written to disk.
//!
//! - **The secret** is held by [`Link`] only, sent once in the `Authorization` header of the
//!   upgrade and never logged, traced or reported. No struct that holds it derives `Debug`, and
//!   every copy this module makes (the link's, the connecting thread's, the header's) is wiped
//!   with writes the compiler keeps once it is done with ([`wipe`]).
//! - **The endpoint** is `wss://api.openai.com/v1/realtime?intent=transcription`
//!   ([`Endpoint::production`]). A test may inject a plain `ws://` endpoint, and only on the
//!   loopback address: a secret never crosses a network in the clear.
//! - **The wire** is the Mac's `OpenAISpeechLink`: one `session.update` (24 kHz PCM16, the
//!   model, the languages, the vocabulary as keywords for `gpt-live-transcribe`, no server turn
//!   detection), then `input_audio_buffer.append` in about 40 ms pieces, one
//!   `input_audio_buffer.commit` per utterance and `input_audio_buffer.clear` on a cancel.
//!   Deltas are partials; the completed transcript is the one final ([`CloudTurn`]).
//! - **Failures** are the Mac's: a refused or expired secret is `speechKeyLost` once per key
//!   (`expired`, `no_key`), and a turn OpenAI cannot answer falls back with `connect_failed`,
//!   `timeout`, `provider_error`, `expired` or `no_key`. Windows has no recognizer under OpenAI,
//!   so the fallback note says `lost` and the utterance is a cancel, as on a Mac without Speech
//!   Recognition.
//!
//! The protocol logic is pure and tested on every OS against a local server; WinHTTP carries it
//! on Windows ([`WinHttp`]).

use super::mic::Resampler;
use serde_json::{Value, json};
use std::sync::atomic::{Ordering, compiler_fence};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// Overwrites `buffer` with zeros in writes the compiler may not drop, for a secret that is done
/// with: a plain write before a free is a dead store it is free to remove.
fn wipe<T: Copy + Default>(buffer: &mut [T]) {
    for item in buffer.iter_mut() {
        // SAFETY: `item` is a valid, aligned and exclusive reference.
        unsafe { std::ptr::write_volatile(item, T::default()) };
    }
    compiler_fence(Ordering::SeqCst);
}

/// The secret `speechKey` brought, wiped when dropped. Never `Debug`, never logged.
struct Secret(String);

impl Secret {
    fn as_str(&self) -> &str {
        &self.0
    }
}

impl Clone for Secret {
    fn clone(&self) -> Secret {
        Secret(self.0.clone())
    }
}

impl Drop for Secret {
    fn drop(&mut self) {
        // SAFETY: zero bytes are valid UTF-8, so the string stays a string until it is freed.
        wipe(unsafe { self.0.as_bytes_mut() });
    }
}

/// The hello capabilities this module serves. speech/mod.rs names `cloudSpeech` for speech as a
/// whole (dispatch.rs reads only `speech::CAPABILITIES`), so this stays empty.
pub const CAPABILITIES: &[&str] = &[];

/// The backend id the desktop sends for OpenAI.
pub const BACKEND: &str = "openai-realtime";
/// The rate OpenAI takes.
pub const RATE: u32 = 24_000;
/// About 40 ms of 24 kHz PCM16 per append.
pub const FRAME_BYTES: usize = 1920;
/// A handshake that has not produced `session.created` by then is given up.
pub const CONNECT_LIMIT: Duration = Duration::from_secs(5);
/// A finished turn stops holding its place after this long.
const PRUNE_AFTER: Duration = Duration::from_secs(10);

/// The recognizer's vocabulary hints, as on the Mac (`LiveAgentSpeech.vocabulary`).
pub const VOCABULARY: &[&str] = &[
    "Persi",
    "Jarvis",
    "Persi Jarvis",
    "LinkedIn",
    "Google Chrome",
    "Safari",
    "TextEdit",
    "Finder",
    "GitHub",
    "Gmail",
    "Slack",
    "YouTube",
    "Zoom",
    "Keynote",
    "Numbers",
    "Cloudflare",
    "Kubernetes",
    "SpecWeave",
    "Higgsfield",
    "OpenAI",
    "VS Code",
];

/// The languages a person here speaks: this PC's language (a two-letter code), then English.
pub fn languages(code: Option<&str>) -> Vec<String> {
    let mut list = Vec::new();
    if let Some(code) = code {
        let code = code.to_ascii_lowercase();
        if code.len() == 2 && code.bytes().all(|b| b.is_ascii_lowercase()) {
            list.push(code);
        }
    }
    if !list.iter().any(|c| c == "en") {
        list.push("en".into());
    }
    list
}

/// The vocabulary hints as OpenAI keywords, which may not hold `<`, `>` or a line break.
pub fn keywords(words: &[&str]) -> Vec<String> {
    words
        .iter()
        .filter(|w| !w.contains(['<', '>', '\r', '\n']))
        .map(|w| w.to_string())
        .collect()
}

/// The one `session.update` a connection sends first.
pub fn session_update(model: &str, languages: &[String]) -> Value {
    let mut transcription = json!({"model": model, "languages": languages, "delay": "minimal"});
    // Only gpt-live-transcribe documents keywords; another model could refuse the whole update.
    if model.starts_with("gpt-live-transcribe") {
        transcription["keywords"] = json!(keywords(VOCABULARY));
    }
    json!({
        "type": "session.update",
        "session": {
            "type": "transcription",
            "audio": {"input": {
                "format": {"type": "audio/pcm", "rate": RATE},
                "transcription": transcription,
                "turn_detection": null,
            }},
        },
    })
}

/// Standard base64 with padding.
pub fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            chunk.get(1).copied().unwrap_or(0),
            chunk.get(2).copied().unwrap_or(0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(ALPHABET[(n >> (18 - 6 * i)) as usize & 63] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// The error code of a provider `error` event, or `other` when it is not a plain code. Never
/// the message: a provider message can quote what the client sent.
pub fn error_code(event: &Value) -> String {
    let raw = event
        .get("error")
        .and_then(|e| e.get("code"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let plain = (1..=64).contains(&raw.len())
        && raw
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'.');
    if plain { raw.into() } else { "other".into() }
}

// ---------------------------------------------------------------------------------------------
// One turn's decision

/// What a turn reports.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TurnReport {
    Partial(String),
    Final(String),
    Fallback(&'static str),
}

/// When an OpenAI turn has its final text, and when it gives up (the Mac's `CloudTurn`).
/// Deltas are partials only: the completed transcript is the one final.
#[derive(Clone, Debug)]
pub struct CloudTurn {
    deadline: f64,
    text: String,
    decided: bool,
    ended: Option<f64>,
}

impl Default for CloudTurn {
    fn default() -> Self {
        CloudTurn::new(Self::DEADLINE)
    }
}

impl CloudTurn {
    /// The completed transcript came at most 0.74 s after the end of audio in 100 live runs.
    pub const DEADLINE: f64 = 1.2;

    pub fn new(deadline: f64) -> CloudTurn {
        CloudTurn {
            deadline,
            text: String::new(),
            decided: false,
            ended: None,
        }
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn delta(&mut self, piece: &str) -> Option<TurnReport> {
        if self.decided || piece.is_empty() {
            return None;
        }
        self.text.push_str(piece);
        Some(TurnReport::Partial(self.text.clone()))
    }

    pub fn completed(&mut self, transcript: &str) -> Option<TurnReport> {
        if self.decided {
            return None;
        }
        self.decided = true;
        self.text = transcript.into();
        Some(TurnReport::Final(transcript.into()))
    }

    pub fn failed(&mut self, reason: &'static str) -> Option<TurnReport> {
        if self.decided {
            return None;
        }
        self.decided = true;
        Some(TurnReport::Fallback(reason))
    }

    pub fn end_audio(&mut self, t: f64) -> Option<TurnReport> {
        if self.ended.is_some() {
            return None;
        }
        self.ended = Some(t);
        self.tick(t)
    }

    pub fn tick(&mut self, t: f64) -> Option<TurnReport> {
        let ended = self.ended?;
        if self.decided || t < ended + self.deadline - 0.000_5 {
            return None;
        }
        self.decided = true;
        Some(TurnReport::Fallback("timeout"))
    }
}

/// 16 kHz mono `f32` as 24 kHz mono PCM16 little-endian, one stream per utterance.
pub struct Pcm24 {
    resampler: Resampler,
}

impl Default for Pcm24 {
    fn default() -> Self {
        Pcm24 {
            resampler: Resampler::new(super::mic::RATE, RATE, 1).expect("fixed rates"),
        }
    }
}

impl Pcm24 {
    pub fn convert(&mut self, samples: &[f32]) -> Vec<u8> {
        pcm16(&self.resampler.push(samples))
    }

    /// What the resampler still holds, at the end of the utterance's audio.
    pub fn flush(&mut self) -> Vec<u8> {
        pcm16(&self.resampler.flush())
    }
}

fn pcm16(samples: &[f32]) -> Vec<u8> {
    samples
        .iter()
        .flat_map(|s| ((s.clamp(-1.0, 1.0) * 32767.0).round() as i16).to_le_bytes())
        .collect()
}

// ---------------------------------------------------------------------------------------------
// The connection

/// Where the link connects.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Endpoint {
    pub secure: bool,
    pub host: String,
    pub port: u16,
    /// The path and query.
    pub path: String,
}

impl Endpoint {
    pub fn production() -> Endpoint {
        Endpoint {
            secure: true,
            host: "api.openai.com".into(),
            port: 443,
            path: "/v1/realtime?intent=transcription".into(),
        }
    }

    /// A `wss://` URL, or a plain `ws://` one on the loopback address only (a test server).
    pub fn parse(url: &str) -> Option<Endpoint> {
        let (secure, rest) = if let Some(rest) = url.strip_prefix("wss://") {
            (true, rest)
        } else {
            (false, url.strip_prefix("ws://")?)
        };
        let (authority, path) = match rest.find('/') {
            Some(i) => (&rest[..i], &rest[i..]),
            None => (rest, "/"),
        };
        let (host, port) = match authority.rsplit_once(':') {
            Some((host, port)) => (host, port.parse::<u16>().ok()?),
            None => (authority, if secure { 443 } else { 80 }),
        };
        let clean = |s: &str| !s.is_empty() && s.bytes().all(|b| (0x21..0x7f).contains(&b));
        if !clean(host) || !clean(path) || host.contains(['@', '[', ']']) {
            return None;
        }
        if !secure && !Self::loopback(host) {
            return None;
        }
        Some(Endpoint {
            secure,
            host: host.into(),
            port,
            path: path.into(),
        })
    }

    pub fn loopback(host: &str) -> bool {
        host == "127.0.0.1" || host == "localhost"
    }

    pub fn url(&self) -> String {
        let scheme = if self.secure { "wss" } else { "ws" };
        format!("{scheme}://{}:{}{}", self.host, self.port, self.path)
    }
}

/// Why a connection did not open.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConnectFailure {
    /// HTTP 401 or 403: the secret is refused or expired.
    Rejected,
    /// Anything else: no network, a timeout, a refused upgrade.
    Failed,
}

/// One open WebSocket. `send` and `receive` may run at once on two threads; `close` from any
/// thread ends a `receive` that waits.
pub trait Socket: Send + Sync {
    /// Sends one text message. False when the socket is gone.
    fn send(&self, text: &str) -> bool;
    /// The next text message, waiting for it. `None` once the socket closed or failed.
    fn receive(&self) -> Option<String>;
    fn close(&self);
}

/// Opens sockets. The secret goes only into the upgrade's `Authorization` header.
pub trait Connector: Send + Sync {
    fn connect(
        &self,
        endpoint: &Endpoint,
        secret: &str,
        limit: Duration,
    ) -> Result<Box<dyn Socket>, ConnectFailure>;
}

/// A turn's id on the link.
pub type TurnId = u64;

/// What the link tells the turn it is about.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LinkEvent {
    Delta(String),
    Completed(String),
    Failed(&'static str),
}

/// What the link hands the speech thread.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Delivery {
    Turn(TurnId, LinkEvent),
    /// The secret is expired or refused (`expired`), or a turn started with none (`no_key`).
    /// Once per key.
    KeyLost(&'static str),
}

struct Turn {
    id: TurnId,
    item: Option<String>,
    committed: bool,
    cleared: bool,
    finished: bool,
    finished_at: Option<Instant>,
    commit_event: Option<String>,
    first_sent: Option<Instant>,
}

impl Turn {
    fn new(id: TurnId) -> Turn {
        Turn {
            id,
            item: None,
            committed: false,
            cleared: false,
            finished: false,
            finished_at: None,
            commit_event: None,
            first_sent: None,
        }
    }
}

/// The link's state. Holds the secret: never `Debug`.
struct State {
    secret: Option<Secret>,
    model: String,
    generation: u64,
    expired: bool,
    key_lost_sent: bool,
    wanted: bool,
    /// The connection's number; a socket event of an older one is dropped.
    connection: u64,
    /// The key generation that opened the connection, 0 with none.
    connection_key: u64,
    opened: bool,
    connected_at: Instant,
    /// Messages for the connection's writer, `None` with no connection.
    outbox: Option<Sender<String>>,
    socket: Option<Arc<dyn Socket>>,
    turns: Vec<Turn>,
    current: Option<TurnId>,
    pending: Vec<u8>,
    commits: u64,
    next_turn: TurnId,
    sent_bytes: usize,
}

struct Inner {
    state: Mutex<State>,
    endpoint: Endpoint,
    connector: Arc<dyn Connector>,
    deliver: Sender<Delivery>,
    languages: Vec<String>,
    limit: Duration,
}

/// One WebSocket to OpenAI's transcription endpoint per listening session (the Mac's
/// `OpenAISpeechLink`). Its events go to the receiver [`Link::new`] gives back.
#[derive(Clone)]
pub struct Link {
    inner: Arc<Inner>,
}

impl Link {
    /// A link to `endpoint`, and the receiver of what it reports.
    pub fn new(
        endpoint: Endpoint,
        connector: Arc<dyn Connector>,
        languages: Vec<String>,
    ) -> (Link, Receiver<Delivery>) {
        Self::with_limit(endpoint, connector, languages, CONNECT_LIMIT)
    }

    pub fn with_limit(
        endpoint: Endpoint,
        connector: Arc<dyn Connector>,
        languages: Vec<String>,
        limit: Duration,
    ) -> (Link, Receiver<Delivery>) {
        let (deliver, deliveries) = mpsc::channel();
        let state = State {
            secret: None,
            model: "gpt-live-transcribe".into(),
            generation: 0,
            expired: false,
            key_lost_sent: false,
            wanted: false,
            connection: 0,
            connection_key: 0,
            opened: false,
            connected_at: Instant::now(),
            outbox: None,
            socket: None,
            turns: Vec::new(),
            current: None,
            pending: Vec::new(),
            commits: 0,
            next_turn: 0,
            sent_bytes: 0,
        };
        let inner = Arc::new(Inner {
            state: Mutex::new(state),
            endpoint,
            connector,
            deliver,
            languages,
            limit,
        });
        (Link { inner }, deliveries)
    }

    /// A new secret, used from the next connection. With none before, a listening link
    /// connects now.
    pub fn set_key(&self, secret: String, model: String) {
        let mut s = self.inner.lock();
        let first = s.secret.is_none() || s.expired;
        s.generation += 1;
        s.secret = Some(Secret(secret));
        s.model = model;
        s.expired = false;
        s.key_lost_sent = false;
        if first && s.wanted {
            let _ = self.inner.connect(&mut s);
        }
    }

    /// Listening started: connect now so the first utterance does not pay for it.
    pub fn warm(&self) {
        let mut s = self.inner.lock();
        s.wanted = true;
        let _ = self.inner.connect(&mut s);
    }

    /// The desktop refused this session's speech: the secret is gone and is never used again.
    pub fn forget(&self) {
        let mut s = self.inner.lock();
        s.secret = None;
        s.expired = false;
        s.wanted = false;
        s.key_lost_sent = true;
        let id = s.connection;
        self.inner.drop_connection(&mut s, id, Some("no_key"));
    }

    /// A link of its own to the same endpoint with this link's secret, for the voice check: the
    /// secret is copied inside this module and never handed out. Nothing is connected yet, and
    /// its deliveries go to the receiver it gives back. Close it when done.
    pub fn fork(&self) -> (Link, Receiver<Delivery>) {
        let (link, deliveries) = Self::with_limit(
            self.inner.endpoint.clone(),
            self.inner.connector.clone(),
            self.inner.languages.clone(),
            self.inner.limit,
        );
        {
            let from = self.inner.lock();
            let mut to = link.inner.lock();
            to.secret = from.secret.clone();
            to.model = from.model.clone();
            to.generation = from.generation;
            to.expired = from.expired;
            to.key_lost_sent = from.key_lost_sent;
        }
        (link, deliveries)
    }

    /// Whether the link holds a secret it would connect with.
    pub fn holds_secret(&self) -> bool {
        let s = self.inner.lock();
        s.secret.is_some() && !s.expired
    }

    /// Whether a connection is open and OpenAI answered it.
    pub fn opened(&self) -> bool {
        self.inner.lock().opened
    }

    /// Audio bytes handed to the socket so far.
    pub fn sent_bytes(&self) -> usize {
        self.inner.lock().sent_bytes
    }

    /// Listening ended: nothing is streamed until the next `warm` or turn.
    pub fn close(&self) {
        let mut s = self.inner.lock();
        s.wanted = false;
        let id = s.connection;
        self.inner.drop_connection(&mut s, id, None);
    }

    /// A handshake that has not opened within the limit is given up.
    pub fn tick(&self) {
        let mut s = self.inner.lock();
        if s.outbox.is_some() && !s.opened && s.connected_at.elapsed() >= self.inner.limit {
            let id = s.connection;
            self.inner
                .drop_connection(&mut s, id, Some("connect_failed"));
        }
    }

    /// A new utterance's turn, and why it cannot start (`no_key`, `expired`), when it cannot.
    pub fn turn(&self) -> (TurnId, Option<&'static str>) {
        let mut s = self.inner.lock();
        if let Some(current) = s.current {
            self.inner.commit(&mut s, current);
        }
        s.turns
            .retain(|t| !t.finished || t.finished_at.is_none_or(|at| at.elapsed() < PRUNE_AFTER));
        s.next_turn += 1;
        let id = s.next_turn;
        if let Some(reason) = self.inner.connect(&mut s) {
            self.inner.key_lost(&mut s, reason);
            return (id, Some(reason));
        }
        s.turns.push(Turn::new(id));
        s.current = Some(id);
        (id, None)
    }

    pub fn append(&self, turn: TurnId, pcm: &[u8]) {
        let mut s = self.inner.lock();
        if s.current != Some(turn) || pcm.is_empty() {
            return;
        }
        s.pending.extend_from_slice(pcm);
        if s.pending.len() >= FRAME_BYTES {
            self.inner.send_audio(&mut s, turn);
        }
    }

    pub fn commit(&self, turn: TurnId) {
        let mut s = self.inner.lock();
        self.inner.commit(&mut s, turn);
    }

    /// Nothing more is reported for this turn. Uncommitted audio is discarded on the server.
    pub fn cancel(&self, turn: TurnId) {
        let mut s = self.inner.lock();
        if s.current == Some(turn) {
            s.current = None;
            s.pending.clear();
            if let Some(t) = s.turns.iter_mut().find(|t| t.id == turn) {
                t.cleared = true;
            }
            Inner::send(&s, json!({"type": "input_audio_buffer.clear"}));
        }
        Inner::finish(&mut s, turn);
    }

    /// When the turn's first audio went to the socket.
    pub fn first_sent(&self, turn: TurnId) -> Option<Instant> {
        let s = self.inner.lock();
        s.turns.iter().find(|t| t.id == turn)?.first_sent
    }
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Opens the connection unless one is open. `Some` with why it cannot.
    fn connect(self: &Arc<Self>, s: &mut State) -> Option<&'static str> {
        let Some(secret) = s.secret.clone() else {
            return Some("no_key");
        };
        if s.expired {
            return Some("expired");
        }
        if s.outbox.is_some() {
            return None;
        }
        s.connection += 1;
        let id = s.connection;
        s.connection_key = s.generation;
        s.opened = false;
        s.connected_at = Instant::now();
        let (outbox, messages) = mpsc::channel::<String>();
        let _ = outbox.send(session_update(&s.model, &self.languages).to_string());
        s.outbox = Some(outbox);
        let inner = self.clone();
        let spawned = std::thread::Builder::new()
            .name("persi-speech-cloud".into())
            .spawn(move || inner.run(id, secret, messages));
        if spawned.is_err() {
            self.drop_connection(s, id, Some("connect_failed"));
        }
        None
    }

    /// The connection's writer: connects, starts the reader, then sends what is queued.
    fn run(self: Arc<Self>, id: u64, secret: Secret, messages: Receiver<String>) {
        let opened = self
            .connector
            .connect(&self.endpoint, secret.as_str(), self.limit);
        drop(secret);
        let socket: Arc<dyn Socket> = match opened {
            Ok(socket) => Arc::from(socket),
            Err(failure) => {
                let mut s = self.lock();
                match failure {
                    ConnectFailure::Rejected => self.auth_failed(&mut s, id),
                    ConnectFailure::Failed => {
                        let reason = if s.expired {
                            "expired"
                        } else {
                            "connect_failed"
                        };
                        self.drop_connection(&mut s, id, Some(reason));
                    }
                }
                return;
            }
        };
        {
            let mut s = self.lock();
            if s.connection != id || s.outbox.is_none() {
                socket.close();
                return;
            }
            s.socket = Some(socket.clone());
        }
        let reader = {
            let inner = self.clone();
            let socket = socket.clone();
            std::thread::Builder::new()
                .name("persi-speech-cloud-read".into())
                .spawn(move || {
                    while let Some(text) = socket.receive() {
                        inner.handle(id, &text);
                    }
                    let mut s = inner.lock();
                    let reason = if s.expired {
                        "expired"
                    } else {
                        "connect_failed"
                    };
                    inner.drop_connection(&mut s, id, Some(reason));
                })
        };
        if reader.is_err() {
            let mut s = self.lock();
            self.drop_connection(&mut s, id, Some("connect_failed"));
            return;
        }
        for text in messages {
            if !socket.send(&text) {
                let mut s = self.lock();
                let reason = if s.expired {
                    "expired"
                } else {
                    "connect_failed"
                };
                self.drop_connection(&mut s, id, Some(reason));
                return;
            }
        }
    }

    /// One message from OpenAI on connection `id`.
    fn handle(self: &Arc<Self>, id: u64, text: &str) {
        let Ok(event) = serde_json::from_str::<Value>(text) else {
            return;
        };
        let Some(kind) = event.get("type").and_then(Value::as_str) else {
            return;
        };
        let mut s = self.lock();
        if s.connection != id || s.outbox.is_none() {
            return;
        }
        let item = event
            .get("item_id")
            .and_then(Value::as_str)
            .map(String::from);
        match kind {
            "session.created" | "session.updated" => s.opened = true,
            "input_audio_buffer.committed" => {
                let _ = Self::owner(&mut s, item, true);
            }
            "input_audio_buffer.cleared" => s.turns.retain(|t| !(t.cleared && t.item.is_none())),
            "conversation.item.input_audio_transcription.delta" => {
                let Some(at) = Self::owner(&mut s, item, false) else {
                    return;
                };
                if s.turns[at].finished {
                    return;
                }
                let delta = event.get("delta").and_then(Value::as_str).unwrap_or("");
                self.send_delivery(Delivery::Turn(
                    s.turns[at].id,
                    LinkEvent::Delta(delta.into()),
                ));
            }
            "conversation.item.input_audio_transcription.completed" => {
                let Some(at) = Self::owner(&mut s, item, true) else {
                    return;
                };
                let turn = s.turns.remove(at);
                if turn.finished {
                    return;
                }
                let transcript = event
                    .get("transcript")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                self.send_delivery(Delivery::Turn(
                    turn.id,
                    LinkEvent::Completed(transcript.into()),
                ));
            }
            "conversation.item.input_audio_transcription.failed" => {
                let Some(at) = Self::owner(&mut s, item, true) else {
                    return;
                };
                let turn = s.turns.remove(at);
                if !turn.finished {
                    self.send_delivery(Delivery::Turn(
                        turn.id,
                        LinkEvent::Failed("provider_error"),
                    ));
                }
            }
            "error" => {
                let code = error_code(&event);
                // Only the secret itself needs a new one. A session that ran out is a plain
                // close: the next turn reconnects with the same secret.
                if code.contains("api_key") || code.contains("secret") || code == "unauthorized" {
                    self.auth_failed(&mut s, id);
                    return;
                }
                if code == "session_expired" {
                    self.drop_connection(&mut s, id, Some("connect_failed"));
                    return;
                }
                // The commit it refused gets no committed event: its turn falls back, and so
                // does a turn appending after it, whose audio the clear takes too.
                let cause = event
                    .get("error")
                    .and_then(|e| e.get("event_id"))
                    .and_then(Value::as_str);
                if let Some(at) = cause.and_then(|c| {
                    s.turns
                        .iter()
                        .position(|t| t.commit_event.as_deref() == Some(c))
                }) {
                    let turn = s.turns.remove(at);
                    Self::send(&s, json!({"type": "input_audio_buffer.clear"}));
                    if let Some(next) = s.current
                        && next != turn.id
                    {
                        s.current = None;
                        s.pending.clear();
                        if let Some(n) = s.turns.iter().position(|t| t.id == next) {
                            let next = s.turns.remove(n);
                            if !next.finished {
                                self.send_delivery(Delivery::Turn(
                                    next.id,
                                    LinkEvent::Failed("provider_error"),
                                ));
                            }
                        }
                    }
                    if !turn.finished {
                        self.send_delivery(Delivery::Turn(
                            turn.id,
                            LinkEvent::Failed("provider_error"),
                        ));
                    }
                    return;
                }
                // An error that names no turn: every turn owed an answer falls back and the
                // next one reconnects.
                self.drop_connection(&mut s, id, Some("provider_error"));
            }
            _ => {}
        }
    }

    /// The turn an event is about: the one with its `item_id`, else the oldest without one.
    fn owner(s: &mut State, item: Option<String>, committed: bool) -> Option<usize> {
        if let Some(item) = &item
            && let Some(at) = s.turns.iter().position(|t| t.item.as_ref() == Some(item))
        {
            return Some(at);
        }
        let open = |t: &Turn| t.item.is_none() && !(t.cleared && !t.committed);
        let at = committed
            .then(|| s.turns.iter().position(|t| open(t) && t.committed))
            .flatten()
            .or_else(|| s.turns.iter().position(open))?;
        if item.is_some() {
            s.turns[at].item = item;
        }
        Some(at)
    }

    fn finish(s: &mut State, turn: TurnId) {
        if let Some(t) = s.turns.iter_mut().find(|t| t.id == turn)
            && !t.finished
        {
            t.finished = true;
            t.finished_at = Some(Instant::now());
        }
    }

    fn commit(&self, s: &mut State, turn: TurnId) {
        if s.current != Some(turn) {
            return;
        }
        self.send_audio(s, turn);
        s.current = None;
        s.commits += 1;
        let event = format!("commit-{}", s.commits);
        if let Some(t) = s.turns.iter_mut().find(|t| t.id == turn) {
            t.committed = true;
            t.commit_event = Some(event.clone());
        }
        Self::send(
            s,
            json!({"type": "input_audio_buffer.commit", "event_id": event}),
        );
    }

    fn send_audio(&self, s: &mut State, turn: TurnId) {
        let bytes = s.pending.len() - s.pending.len() % 2;
        if bytes == 0 {
            return;
        }
        let chunk: Vec<u8> = s.pending.drain(..bytes).collect();
        if let Some(t) = s.turns.iter_mut().find(|t| t.id == turn)
            && t.first_sent.is_none()
        {
            t.first_sent = Some(Instant::now());
        }
        s.sent_bytes += bytes;
        Self::send(
            s,
            json!({"type": "input_audio_buffer.append", "audio": base64(&chunk)}),
        );
    }

    fn send(s: &State, message: Value) {
        if let Some(outbox) = &s.outbox {
            let _ = outbox.send(message.to_string());
        }
    }

    fn send_delivery(&self, delivery: Delivery) {
        let _ = self.deliver.send(delivery);
    }

    /// The secret was refused: it belongs to the latest key only when the connection opened
    /// with it. A fresher key reconnects instead.
    fn auth_failed(self: &Arc<Self>, s: &mut State, id: u64) {
        if id != s.connection {
            return;
        }
        if s.connection_key == s.generation {
            s.expired = true;
            self.key_lost(s, "expired");
            self.drop_connection(s, id, Some("expired"));
            return;
        }
        self.drop_connection(s, id, Some("connect_failed"));
        if s.wanted {
            let _ = self.connect(s);
        }
    }

    /// The connection is gone: every turn still owed an answer fails with `reason`.
    fn drop_connection(&self, s: &mut State, id: u64, reason: Option<&'static str>) {
        if id != s.connection || s.outbox.is_none() {
            return;
        }
        s.outbox = None;
        s.connection_key = 0;
        s.opened = false;
        if let Some(socket) = s.socket.take() {
            socket.close();
        }
        let owed: Vec<TurnId> = s
            .turns
            .iter()
            .filter(|t| !t.finished)
            .map(|t| t.id)
            .collect();
        s.turns.clear();
        s.current = None;
        s.pending.clear();
        for turn in owed {
            self.send_delivery(Delivery::Turn(
                turn,
                LinkEvent::Failed(reason.unwrap_or("connect_failed")),
            ));
        }
    }

    fn key_lost(&self, s: &mut State, reason: &'static str) {
        if s.key_lost_sent || !matches!(reason, "no_key" | "expired") {
            return;
        }
        s.key_lost_sent = true;
        self.send_delivery(Delivery::KeyLost(reason));
    }
}

// ---------------------------------------------------------------------------------------------
// One utterance on the link

/// What a cloud segment reports.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SegmentReport {
    Partial(String),
    Final(String),
    /// OpenAI could not answer and nothing here can: the utterance is a cancel.
    Failed,
}

/// One utterance's audio to OpenAI and its text back (the Mac's `OpenAISpeechSegment`, with no
/// recognizer under it).
pub struct CloudSegment {
    turn: TurnId,
    cloud: CloudTurn,
    pcm: Pcm24,
    done: bool,
    reason: Option<&'static str>,
    first_partial: Option<Instant>,
}

impl CloudSegment {
    /// A segment for a new utterance, its preroll sent at once. A turn that cannot start
    /// reports `Failed` at once.
    pub fn new(link: &Link, preroll: &[f32]) -> (CloudSegment, Vec<SegmentReport>) {
        let (turn, failure) = link.turn();
        let mut segment = CloudSegment {
            turn,
            cloud: CloudTurn::default(),
            pcm: Pcm24::default(),
            done: false,
            reason: None,
            first_partial: None,
        };
        let reports = match failure {
            Some(reason) => segment.fall_back(link, reason),
            None => {
                if !preroll.is_empty() {
                    let pcm = segment.pcm.convert(preroll);
                    link.append(turn, &pcm);
                }
                Vec::new()
            }
        };
        (segment, reports)
    }

    pub fn turn(&self) -> TurnId {
        self.turn
    }

    pub fn done(&self) -> bool {
        self.done
    }

    /// Why OpenAI could not answer, as the fallback note says it: `lost`, since nothing here
    /// stands in for it.
    pub fn fallback(&self) -> Option<&'static str> {
        self.reason.map(|_| "lost")
    }

    /// Why OpenAI could not answer, as it said.
    pub fn reason(&self) -> Option<&'static str> {
        self.reason
    }

    pub fn first_partial(&self) -> Option<Instant> {
        self.first_partial
    }

    pub fn append(&mut self, link: &Link, samples: &[f32]) {
        if self.done || self.reason.is_some() {
            return;
        }
        let pcm = self.pcm.convert(samples);
        link.append(self.turn, &pcm);
    }

    pub fn end_audio(&mut self, link: &Link, t: f64) -> Vec<SegmentReport> {
        if self.done {
            return Vec::new();
        }
        if self.reason.is_none() {
            let tail = self.pcm.flush();
            link.append(self.turn, &tail);
            link.commit(self.turn);
        }
        let report = self.cloud.end_audio(t);
        self.decide(link, report)
    }

    pub fn event(&mut self, link: &Link, event: LinkEvent) -> Vec<SegmentReport> {
        if self.done || self.reason.is_some() {
            return Vec::new();
        }
        let report = match event {
            LinkEvent::Delta(piece) => self.cloud.delta(&piece),
            LinkEvent::Completed(text) => self.cloud.completed(&text),
            LinkEvent::Failed(reason) => self.cloud.failed(reason),
        };
        self.decide(link, report)
    }

    pub fn tick(&mut self, link: &Link, t: f64) -> Vec<SegmentReport> {
        if self.done {
            return Vec::new();
        }
        let report = self.cloud.tick(t);
        self.decide(link, report)
    }

    pub fn cancel(&mut self, link: &Link) {
        self.done = true;
        link.cancel(self.turn);
    }

    fn decide(&mut self, link: &Link, report: Option<TurnReport>) -> Vec<SegmentReport> {
        match report {
            Some(TurnReport::Partial(text)) => {
                self.first_partial.get_or_insert_with(Instant::now);
                vec![SegmentReport::Partial(super::local::line(
                    &text,
                    super::local::LocalSegment::MAX_TEXT,
                ))]
            }
            Some(TurnReport::Final(text)) => {
                self.done = true;
                link.cancel(self.turn);
                vec![SegmentReport::Final(super::local::line(
                    &text,
                    super::local::LocalSegment::MAX_TEXT,
                ))]
            }
            Some(TurnReport::Fallback(reason)) => self.fall_back(link, reason),
            None => Vec::new(),
        }
    }

    fn fall_back(&mut self, link: &Link, reason: &'static str) -> Vec<SegmentReport> {
        if self.reason.is_some() || self.done {
            return Vec::new();
        }
        self.reason = Some(reason);
        self.done = true;
        link.cancel(self.turn);
        vec![SegmentReport::Failed]
    }
}

// ---------------------------------------------------------------------------------------------
// Plain WebSocket for the loopback test server

/// A minimal WebSocket client over plain TCP, for a test server on the loopback address only:
/// it refuses any other host and any `wss` endpoint. Text frames only, client frames masked.
pub struct Loopback;

impl Connector for Loopback {
    fn connect(
        &self,
        endpoint: &Endpoint,
        secret: &str,
        limit: Duration,
    ) -> Result<Box<dyn Socket>, ConnectFailure> {
        use std::io::{Read, Write};
        if endpoint.secure || !Endpoint::loopback(&endpoint.host) {
            return Err(ConnectFailure::Failed);
        }
        let address = std::net::SocketAddr::from(([127, 0, 0, 1], endpoint.port));
        let mut stream = std::net::TcpStream::connect_timeout(&address, limit)
            .map_err(|_| ConnectFailure::Failed)?;
        stream
            .set_read_timeout(Some(limit))
            .map_err(|_| ConnectFailure::Failed)?;
        let key = base64(&mask_seed().to_le_bytes().repeat(2));
        let start = format!(
            "GET {} HTTP/1.1\r\nHost: {}:{}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\
             Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer ",
            endpoint.path, endpoint.host, endpoint.port
        );
        // The secret's copy is made at its final size, so no growth leaves one behind, and is
        // wiped once written.
        let mut request = Secret(String::with_capacity(start.len() + secret.len() + 4));
        request.0.push_str(&start);
        request.0.push_str(secret);
        request.0.push_str("\r\n\r\n");
        stream
            .write_all(request.as_str().as_bytes())
            .map_err(|_| ConnectFailure::Failed)?;
        drop(request);
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            if head.len() > 8192 || stream.read(&mut byte).map_err(|_| ConnectFailure::Failed)? == 0
            {
                return Err(ConnectFailure::Failed);
            }
            head.push(byte[0]);
        }
        let status = String::from_utf8_lossy(&head)
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(0);
        match status {
            101 => {}
            401 | 403 => return Err(ConnectFailure::Rejected),
            _ => return Err(ConnectFailure::Failed),
        }
        stream
            .set_read_timeout(None)
            .map_err(|_| ConnectFailure::Failed)?;
        let reader = stream.try_clone().map_err(|_| ConnectFailure::Failed)?;
        let control = stream.try_clone().map_err(|_| ConnectFailure::Failed)?;
        Ok(Box::new(LoopbackSocket {
            reader: Mutex::new(reader),
            writer: Mutex::new(stream),
            control,
        }))
    }
}

fn mask_seed() -> u64 {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos() as u64);
    nanos ^ 0x9E37_79B9_7F4A_7C15
}

struct LoopbackSocket {
    reader: Mutex<std::net::TcpStream>,
    writer: Mutex<std::net::TcpStream>,
    /// Shuts the stream down without waiting for the reader or the writer.
    control: std::net::TcpStream,
}

impl Socket for LoopbackSocket {
    fn send(&self, text: &str) -> bool {
        use std::io::Write;
        let mut writer = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        writer
            .write_all(&frame(text.as_bytes(), mask_seed() as u32))
            .is_ok()
    }

    fn receive(&self) -> Option<String> {
        use std::io::Read;
        let mut reader = self.reader.lock().unwrap_or_else(|e| e.into_inner());
        let mut message = Vec::new();
        loop {
            let mut head = [0u8; 2];
            reader.read_exact(&mut head).ok()?;
            let fin = head[0] & 0x80 != 0;
            let opcode = head[0] & 0x0f;
            let mut len = u64::from(head[1] & 0x7f);
            if len == 126 {
                let mut b = [0u8; 2];
                reader.read_exact(&mut b).ok()?;
                len = u64::from(u16::from_be_bytes(b));
            } else if len == 127 {
                let mut b = [0u8; 8];
                reader.read_exact(&mut b).ok()?;
                len = u64::from_be_bytes(b);
            }
            if len > 1 << 24 {
                return None;
            }
            let mut payload = vec![0u8; len as usize];
            reader.read_exact(&mut payload).ok()?;
            match opcode {
                0x8 => return None,
                0x9 | 0xA => continue,
                _ => message.extend_from_slice(&payload),
            }
            if fin {
                return String::from_utf8(message).ok();
            }
        }
    }

    fn close(&self) {
        // Shuts both halves, so a receive waiting on the other thread returns.
        let _ = self.control.shutdown(std::net::Shutdown::Both);
    }
}

/// One masked client text frame.
fn frame(payload: &[u8], mask: u32) -> Vec<u8> {
    let mut out = vec![0x81];
    let len = payload.len();
    if len < 126 {
        out.push(0x80 | len as u8);
    } else if len <= 0xffff {
        out.push(0x80 | 126);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        out.push(0x80 | 127);
        out.extend_from_slice(&(len as u64).to_be_bytes());
    }
    let mask = mask.to_be_bytes();
    out.extend_from_slice(&mask);
    out.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
    out
}

/// The connector this build uses: WinHTTP on Windows; elsewhere only the loopback client, since
/// nothing off Windows streams speech.
pub fn connector() -> Arc<dyn Connector> {
    #[cfg(windows)]
    {
        Arc::new(WinHttp)
    }
    #[cfg(not(windows))]
    {
        Arc::new(Loopback)
    }
}

/// How the wait for one WebSocket operation of [`WinHttp`] (a send or a receive) ends.
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OpEnd {
    /// Its completion came.
    Done,
    /// Its own error came, or the handle's last callback: WinHTTP holds none of its buffers.
    Failed,
    /// An error on the socket that names no operation: this one may still be pending, so the
    /// waiter closes the socket and keeps its buffer until the handle's last callback.
    Broken,
}

/// The end of one operation's wait from what WinHTTP reported, or `None` to go on waiting:
/// `done` its completion, `failed` its own error, `closing` the handle's last callback,
/// `broken` an error that names no operation. Only the first three free its buffer; an error
/// that names no operation never does by itself, so a buffer WinHTTP may still write is never
/// released. Pure.
#[cfg_attr(not(windows), allow(dead_code))]
fn op_end(done: bool, failed: bool, closing: bool, broken: bool) -> Option<OpEnd> {
    if done {
        Some(OpEnd::Done)
    } else if failed || closing {
        Some(OpEnd::Failed)
    } else if broken {
        Some(OpEnd::Broken)
    } else {
        None
    }
}

/// Whether WinHTTP is done reading the upgrade's `Authorization` header, so its copy may be
/// wiped in place: `sent` its send completed, `closing` the request's last callback came. An
/// error or a timed out wait says neither, since a send may still be reading it then; the
/// context's own drop wipes it after the last callback instead. Pure.
#[cfg_attr(not(windows), allow(dead_code))]
fn header_read(sent: bool, closing: bool) -> bool {
    sent || closing
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_header_is_wiped_only_once_winhttp_is_done_reading_it() {
        // A send in flight (a wait that timed out, or an error that ends no send by itself):
        // WinHTTP may still read the header, so it is left for the last callback.
        assert!(!header_read(false, false));
        // Its send completed, or the request's last callback came: nothing reads it any more.
        assert!(header_read(true, false));
        assert!(header_read(false, true));
        assert!(header_read(true, true));
    }

    #[test]
    fn an_error_that_names_no_operation_never_frees_a_pending_buffer() {
        // Nothing reported yet: the operation still waits.
        assert_eq!(op_end(false, false, false, false), None);
        // Its completion, its own error or the last callback ends it: its buffer is free.
        assert_eq!(op_end(true, false, false, false), Some(OpEnd::Done));
        assert_eq!(op_end(false, true, false, false), Some(OpEnd::Failed));
        assert_eq!(op_end(false, false, true, false), Some(OpEnd::Failed));
        // An error that names no operation: the waiter must close and wait for the last
        // callback, never return as failed while WinHTTP may still use the buffer.
        assert_eq!(op_end(false, false, false, true), Some(OpEnd::Broken));
        // What the operation itself reported wins over it: that one is settled.
        assert_eq!(op_end(true, false, false, true), Some(OpEnd::Done));
        assert_eq!(op_end(false, true, false, true), Some(OpEnd::Failed));
        assert_eq!(op_end(false, false, true, true), Some(OpEnd::Failed));
    }
}

#[cfg(windows)]
pub use self::win::WinHttp;

#[cfg(windows)]
mod win {
    //! WinHTTP in asynchronous mode. Closing a handle is how an operation that waits is ended,
    //! and Microsoft documents that only for asynchronous handles: closing a synchronous one
    //! while another thread is inside a call on it is a race inside winhttp.dll. So every call
    //! starts under the lock that closing takes (no call ever starts on a closed handle), the
    //! thread that started it waits for its completion, and each handle's context lives until
    //! WinHTTP's last callback for it (`WINHTTP_CALLBACK_STATUS_HANDLE_CLOSING`), as do the
    //! buffers its operations use. An error on the socket that names no operation ends no wait
    //! by itself: the waiter closes the socket and waits for that last callback ([`op_end`]).

    use super::{ConnectFailure, Connector, Endpoint, OpEnd, Socket, header_read, op_end, wipe};
    use std::ffi::c_void;
    use std::sync::{Arc, Condvar, Mutex, MutexGuard};
    use std::time::{Duration, Instant};
    use windows::Win32::Networking::WinHttp::{
        WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_CALLBACK_FLAG_HEADERS_AVAILABLE,
        WINHTTP_CALLBACK_FLAG_READ_COMPLETE, WINHTTP_CALLBACK_FLAG_REQUEST_ERROR,
        WINHTTP_CALLBACK_FLAG_SENDREQUEST_COMPLETE, WINHTTP_CALLBACK_FLAG_WRITE_COMPLETE,
        WINHTTP_CALLBACK_STATUS_HANDLE_CLOSING, WINHTTP_CALLBACK_STATUS_HANDLE_CREATED,
        WINHTTP_CALLBACK_STATUS_HEADERS_AVAILABLE, WINHTTP_CALLBACK_STATUS_READ_COMPLETE,
        WINHTTP_CALLBACK_STATUS_REQUEST_ERROR, WINHTTP_CALLBACK_STATUS_SENDREQUEST_COMPLETE,
        WINHTTP_CALLBACK_STATUS_WRITE_COMPLETE, WINHTTP_DISABLE_REDIRECTS, WINHTTP_FLAG_ASYNC,
        WINHTTP_FLAG_SECURE, WINHTTP_OPEN_REQUEST_FLAGS, WINHTTP_OPTION_CONTEXT_VALUE,
        WINHTTP_OPTION_DISABLE_FEATURE, WINHTTP_OPTION_RECEIVE_TIMEOUT,
        WINHTTP_OPTION_UPGRADE_TO_WEB_SOCKET, WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
        WINHTTP_WEB_SOCKET_ASYNC_RESULT, WINHTTP_WEB_SOCKET_BINARY_FRAGMENT_BUFFER_TYPE,
        WINHTTP_WEB_SOCKET_BINARY_MESSAGE_BUFFER_TYPE, WINHTTP_WEB_SOCKET_BUFFER_TYPE,
        WINHTTP_WEB_SOCKET_RECEIVE_OPERATION, WINHTTP_WEB_SOCKET_SEND_OPERATION,
        WINHTTP_WEB_SOCKET_STATUS, WINHTTP_WEB_SOCKET_UTF8_FRAGMENT_BUFFER_TYPE,
        WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE, WinHttpCloseHandle, WinHttpConnect,
        WinHttpOpen, WinHttpOpenRequest, WinHttpQueryHeaders, WinHttpReceiveResponse,
        WinHttpSendRequest, WinHttpSetOption, WinHttpSetStatusCallback, WinHttpSetTimeouts,
        WinHttpWebSocketCompleteUpgrade, WinHttpWebSocketReceive, WinHttpWebSocketSend,
    };
    use windows::core::{PCWSTR, w};

    /// WinHTTP's WebSocket: the writer sends while the reader waits for a message, each on its
    /// own thread, and a close from any thread ends both.
    pub struct WinHttp;

    /// Completions, errors and the last callback of each handle
    /// (`WINHTTP_CALLBACK_FLAG_ALL_COMPLETIONS` without the proxy ones, and
    /// `WINHTTP_CALLBACK_FLAG_HANDLES`).
    const NOTIFICATIONS: u32 = WINHTTP_CALLBACK_FLAG_SENDREQUEST_COMPLETE
        | WINHTTP_CALLBACK_FLAG_HEADERS_AVAILABLE
        | WINHTTP_CALLBACK_FLAG_READ_COMPLETE
        | WINHTTP_CALLBACK_FLAG_WRITE_COMPLETE
        | WINHTTP_CALLBACK_FLAG_REQUEST_ERROR
        | WINHTTP_CALLBACK_STATUS_HANDLE_CREATED
        | WINHTTP_CALLBACK_STATUS_HANDLE_CLOSING;

    /// Closes a WinHTTP handle once, when dropped.
    struct Handle(*mut c_void);

    impl Drop for Handle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: a handle WinHTTP gave, closed once.
                let _ = unsafe { WinHttpCloseHandle(self.0) };
            }
        }
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain([0]).collect()
    }

    fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
        m.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// What WinHTTP reported for one handle.
    #[derive(Default)]
    struct Progress {
        sent: bool,
        headers: bool,
        /// The request failed (`WINHTTP_ASYNC_RESULT`).
        failed: bool,
        wrote: bool,
        send_failed: bool,
        read: Option<(u32, WINHTTP_WEB_SOCKET_BUFFER_TYPE)>,
        read_failed: bool,
        /// An error on the socket that named no operation: either may still be pending. It
        /// stays set; a waiter that sees it closes the socket and waits for `closing`.
        broken: bool,
        /// The handle's last callback came: WinHTTP uses none of its buffers any more.
        closing: bool,
    }

    /// One handle's context: what its callbacks reported, and for the request the
    /// `Authorization` header, which lives as long as WinHTTP may read it.
    struct Signal {
        /// A WebSocket handle, whose errors name the operation that failed.
        socket: bool,
        progress: Mutex<Progress>,
        changed: Condvar,
        header: Mutex<Vec<u16>>,
    }

    impl Signal {
        fn new(socket: bool, header: Vec<u16>) -> Arc<Signal> {
            Arc::new(Signal {
                socket,
                progress: Mutex::new(Progress::default()),
                changed: Condvar::new(),
                header: Mutex::new(header),
            })
        }

        fn update(&self, change: impl FnOnce(&mut Progress)) {
            change(&mut lock(&self.progress));
            self.changed.notify_all();
        }

        /// Waits until `decide` answers, or `deadline` passes (`None`).
        fn wait<T>(
            &self,
            deadline: Option<Instant>,
            decide: impl Fn(&Progress) -> Option<T>,
        ) -> Option<T> {
            let mut progress = lock(&self.progress);
            loop {
                if let Some(answer) = decide(&progress) {
                    return Some(answer);
                }
                progress = match deadline {
                    None => self
                        .changed
                        .wait(progress)
                        .unwrap_or_else(|e| e.into_inner()),
                    Some(deadline) => {
                        let left = deadline.checked_duration_since(Instant::now())?;
                        self.changed
                            .wait_timeout(progress, left)
                            .unwrap_or_else(|e| e.into_inner())
                            .0
                    }
                };
            }
        }

        /// The secret is sent: its copy is wiped in place. The memory stays WinHTTP's to read
        /// until the handle's last callback, so it is never freed early.
        fn wipe_header(&self) {
            wipe(&mut lock(&self.header));
        }

        /// Wipes the header only once WinHTTP is done reading it ([`header_read`]); otherwise
        /// leaves it for the context's drop, which runs after the request's last callback. A
        /// send still in flight after a timed out wait is never written under. The flags only
        /// ever turn on, so what this reads stays true while it wipes.
        fn wipe_header_once_read(&self) {
            let read = {
                let p = lock(&self.progress);
                header_read(p.sent, p.closing)
            };
            if read {
                self.wipe_header();
            }
        }

        /// A count on this context for WinHTTP, given back by the handle's last callback.
        fn lend(this: &Arc<Signal>) -> usize {
            Arc::into_raw(this.clone()) as usize
        }

        /// Takes back a count WinHTTP never took (the call that would have taken it failed).
        ///
        /// # Safety
        /// `context` came from [`Signal::lend`] and no handle holds it.
        unsafe fn reclaim(context: usize) {
            // SAFETY: the caller's promise: this count is not WinHTTP's.
            drop(unsafe { Arc::from_raw(context as *const Signal) });
        }
    }

    impl Drop for Signal {
        fn drop(&mut self) {
            wipe(&mut lock(&self.header));
        }
    }

    /// WinHTTP's callback for every handle this module makes.
    unsafe extern "system" fn status(
        _handle: *mut c_void,
        context: usize,
        code: u32,
        info: *mut c_void,
        length: u32,
    ) {
        if context == 0 {
            // The session and the connection, which carry no context.
            return;
        }
        // SAFETY: a non-zero context is a count on a `Signal` lent to WinHTTP; it is given back
        // only below, on the handle's last callback, so it is alive here.
        let signal = unsafe { &*(context as *const Signal) };
        let fits = |size: usize| !info.is_null() && length as usize >= size;
        match code {
            WINHTTP_CALLBACK_STATUS_SENDREQUEST_COMPLETE => signal.update(|p| p.sent = true),
            WINHTTP_CALLBACK_STATUS_HEADERS_AVAILABLE => signal.update(|p| p.headers = true),
            WINHTTP_CALLBACK_STATUS_WRITE_COMPLETE => signal.update(|p| p.wrote = true),
            WINHTTP_CALLBACK_STATUS_READ_COMPLETE => {
                let status = fits(std::mem::size_of::<WINHTTP_WEB_SOCKET_STATUS>()).then(|| {
                    // SAFETY: WinHTTP's status for a WebSocket read, `length` bytes long.
                    unsafe { std::ptr::read_unaligned(info as *const WINHTTP_WEB_SOCKET_STATUS) }
                });
                signal.update(|p| match status {
                    Some(s) => p.read = Some((s.dwBytesTransferred, s.eBufferType)),
                    None => p.read_failed = true,
                });
            }
            WINHTTP_CALLBACK_STATUS_REQUEST_ERROR if signal.socket => {
                if !fits(std::mem::size_of::<WINHTTP_WEB_SOCKET_ASYNC_RESULT>()) {
                    // An error that does not say which operation failed ends neither by itself:
                    // the other may still use its buffer. A waiter that sees it closes the
                    // socket and returns only after the last callback, so none waits forever
                    // and no buffer is freed while WinHTTP may still use it.
                    signal.update(|p| p.broken = true);
                    return;
                }
                // SAFETY: on a WebSocket handle the error is a WINHTTP_WEB_SOCKET_ASYNC_RESULT.
                let result = unsafe {
                    std::ptr::read_unaligned(info as *const WINHTTP_WEB_SOCKET_ASYNC_RESULT)
                };
                // Only the operation that failed ends: the other may still write its buffer.
                signal.update(|p| match result.Operation {
                    WINHTTP_WEB_SOCKET_SEND_OPERATION => p.send_failed = true,
                    WINHTTP_WEB_SOCKET_RECEIVE_OPERATION => p.read_failed = true,
                    // A close or shutdown, which this module never starts.
                    _ => {}
                });
            }
            WINHTTP_CALLBACK_STATUS_REQUEST_ERROR => signal.update(|p| p.failed = true),
            WINHTTP_CALLBACK_STATUS_HANDLE_CLOSING => {
                signal.update(|p| p.closing = true);
                // SAFETY: the handle's last callback gives back WinHTTP's count, once.
                unsafe { Signal::reclaim(context) };
            }
            _ => {}
        }
    }

    /// Registers [`status`] on `handle` for every notification this module waits on. Handles
    /// made from it afterwards inherit it.
    ///
    /// # Safety
    /// `handle` is an open WinHTTP handle.
    unsafe fn hear(handle: *mut c_void) -> bool {
        // SAFETY: the caller's open handle; `status` is a plain function that lives forever.
        let previous = unsafe { WinHttpSetStatusCallback(handle, Some(status), NOTIFICATIONS, 0) };
        // WINHTTP_INVALID_STATUS_CALLBACK, ((WINHTTP_STATUS_CALLBACK)(-1)), is the failure.
        previous.map(|f| f as usize) != Some(usize::MAX)
    }

    /// The upgrade's `Authorization` header, made at its final size so no growth leaves a copy
    /// of the secret behind.
    fn authorization(secret: &str) -> Vec<u16> {
        const NAME: &str = "Authorization: Bearer ";
        const END: &str = "\r\n";
        let units = NAME.len() + secret.encode_utf16().count() + END.len();
        let mut header = Vec::with_capacity(units);
        header.extend(NAME.encode_utf16());
        header.extend(secret.encode_utf16());
        header.extend(END.encode_utf16());
        header
    }

    impl Connector for WinHttp {
        fn connect(
            &self,
            endpoint: &Endpoint,
            secret: &str,
            limit: Duration,
        ) -> Result<Box<dyn Socket>, ConnectFailure> {
            // A plain connection only to the loopback test server (Endpoint::parse keeps it so).
            if !endpoint.secure && !Endpoint::loopback(&endpoint.host) {
                return Err(ConnectFailure::Failed);
            }
            let ms = i32::try_from(limit.as_millis()).unwrap_or(i32::MAX);
            // WinHTTP's own timeouts bound each step of the handshake; this bounds the whole of
            // it, should a completion never come.
            let deadline = Instant::now().checked_add(limit.saturating_mul(4));
            let host = wide(&endpoint.host);
            let path = wide(&endpoint.path);
            let request_signal = Signal::new(false, authorization(secret));
            let socket_signal = Signal::new(true, Vec::new());
            // SAFETY: every string is NUL-terminated and outlives the call it is passed to; the
            // header lives in its handle's context. Every handle is closed once by its guard, a
            // child before its parent, and each lent context is given back exactly once: by the
            // handle's last callback, or here when no handle took it.
            let opened = unsafe {
                let session = Handle(WinHttpOpen(
                    w!("Persi Jarvis"),
                    WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                    PCWSTR::null(),
                    PCWSTR::null(),
                    WINHTTP_FLAG_ASYNC,
                ));
                if session.0.is_null() || !hear(session.0) {
                    return Err(ConnectFailure::Failed);
                }
                // The handshake is bounded; the open socket's receive is not (below).
                let _ = WinHttpSetTimeouts(session.0, ms, ms, ms, ms);
                let connection = Handle(WinHttpConnect(
                    session.0,
                    PCWSTR(host.as_ptr()),
                    endpoint.port,
                    0,
                ));
                if connection.0.is_null() {
                    return Err(ConnectFailure::Failed);
                }
                let flags = if endpoint.secure {
                    WINHTTP_FLAG_SECURE
                } else {
                    WINHTTP_OPEN_REQUEST_FLAGS(0)
                };
                let request = Handle(WinHttpOpenRequest(
                    connection.0,
                    w!("GET"),
                    PCWSTR(path.as_ptr()),
                    PCWSTR::null(),
                    PCWSTR::null(),
                    std::ptr::null(),
                    flags,
                ));
                if request.0.is_null() || !hear(request.0) {
                    return Err(ConnectFailure::Failed);
                }
                let context = Signal::lend(&request_signal);
                if WinHttpSetOption(
                    Some(request.0),
                    WINHTTP_OPTION_CONTEXT_VALUE,
                    Some(&context.to_ne_bytes()[..]),
                )
                .is_err()
                {
                    Signal::reclaim(context);
                    return Err(ConnectFailure::Failed);
                }
                let upgraded = upgrade(
                    &request,
                    context,
                    &request_signal,
                    &socket_signal,
                    ms,
                    deadline,
                );
                // The request is done with either way; a WebSocket outlives it.
                drop(request);
                upgraded.map(|socket| WinSocket {
                    socket: Mutex::new(socket),
                    sending: Mutex::new(()),
                    signal: socket_signal,
                    _connection: connection,
                    _session: session,
                })
            };
            // On success the header is already wiped (`upgrade`). On a failure WinHTTP may still
            // be reading it, the send having timed out: then it is left for the context's drop,
            // after the request's last callback.
            request_signal.wipe_header_once_read();
            opened.map(|s| Box::new(s) as Box<dyn Socket>)
        }
    }

    /// Sends the upgrade and waits for its answer. The WebSocket handle, with `socket_signal`
    /// lent to it, or why there is none.
    ///
    /// # Safety
    /// `request` is open, carries `context` (a count on `request_signal`) and hears [`status`].
    unsafe fn upgrade(
        request: &Handle,
        context: usize,
        request_signal: &Signal,
        socket_signal: &Arc<Signal>,
        ms: i32,
        deadline: Option<Instant>,
    ) -> Result<*mut c_void, ConnectFailure> {
        let failed = |_| ConnectFailure::Failed;
        // SAFETY: the caller's open request; every buffer passed lives through its call, and the
        // header through the request's context.
        unsafe {
            // The secret never follows a redirect: a request that cannot refuse one is not sent.
            let no_redirects = WINHTTP_DISABLE_REDIRECTS.to_le_bytes();
            WinHttpSetOption(
                Some(request.0),
                WINHTTP_OPTION_DISABLE_FEATURE,
                Some(&no_redirects[..]),
            )
            .map_err(failed)?;
            WinHttpSetOption(Some(request.0), WINHTTP_OPTION_UPGRADE_TO_WEB_SOCKET, None)
                .map_err(failed)?;
            {
                let header = lock(&request_signal.header);
                WinHttpSendRequest(request.0, Some(&header[..]), None, 0, 0, context)
                    .map_err(failed)?;
            }
            let ended = |p: &Progress| (p.failed || p.closing).then_some(false);
            if request_signal.wait(deadline, |p| ended(p).or(p.sent.then_some(true))) != Some(true)
            {
                return Err(ConnectFailure::Failed);
            }
            request_signal.wipe_header();
            WinHttpReceiveResponse(request.0, std::ptr::null_mut()).map_err(failed)?;
            if request_signal.wait(deadline, |p| ended(p).or(p.headers.then_some(true)))
                != Some(true)
            {
                return Err(ConnectFailure::Failed);
            }
            let mut status = 0u32;
            let mut size = std::mem::size_of::<u32>() as u32;
            WinHttpQueryHeaders(
                request.0,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                PCWSTR::null(),
                Some(&mut status as *mut u32 as *mut c_void),
                &mut size,
                std::ptr::null_mut(),
            )
            .map_err(failed)?;
            match status {
                101 => {}
                401 | 403 => return Err(ConnectFailure::Rejected),
                _ => return Err(ConnectFailure::Failed),
            }
            // The server sends nothing while an utterance streams (no turn detection, up to
            // 20 s) or while the room is quiet, so the open socket never times out a receive.
            // Set on the request handle before the upgrade, which the WebSocket handle inherits;
            // a handle that refuses it fails the connection rather than dropping every utterance
            // longer than the handshake limit.
            WinHttpSetTimeouts(request.0, ms, ms, ms, 0).map_err(failed)?;
            let lent = Signal::lend(socket_signal);
            let socket = WinHttpWebSocketCompleteUpgrade(request.0, Some(lent));
            if socket.is_null() {
                Signal::reclaim(lent);
                return Err(ConnectFailure::Failed);
            }
            // Again on the WebSocket handle itself, where WinHTTP takes it.
            let _ = WinHttpSetOption(
                Some(socket),
                WINHTTP_OPTION_RECEIVE_TIMEOUT,
                Some(&0u32.to_le_bytes()[..]),
            );
            Ok(socket)
        }
    }

    struct WinSocket {
        /// The WebSocket handle, null once closed. Every operation starts under this lock and
        /// the close takes it, so no operation starts on a closed handle.
        socket: Mutex<*mut c_void>,
        sending: Mutex<()>,
        signal: Arc<Signal>,
        _connection: Handle,
        _session: Handle,
    }

    // SAFETY: WinHTTP handles may be used from any thread; the WebSocket handle is used only
    // under its lock, with at most one send (`sending`) and one receive (the link's one reader)
    // outstanding at once, which WinHTTP allows.
    unsafe impl Send for WinSocket {}
    // SAFETY: as above.
    unsafe impl Sync for WinSocket {}

    impl WinSocket {
        /// After one operation's wait: true only for its completion. On an error that named no
        /// operation ([`OpEnd::Broken`]) the socket is closed and the handle's last callback
        /// awaited before this returns, so the caller frees the operation's buffer only once
        /// WinHTTP uses it no more.
        fn settle(&self, end: Option<OpEnd>) -> bool {
            match end {
                Some(OpEnd::Done) => true,
                Some(OpEnd::Broken) => {
                    self.close();
                    let _ = self.signal.wait(None, |p| p.closing.then_some(()));
                    false
                }
                Some(OpEnd::Failed) | None => false,
            }
        }
    }

    impl Socket for WinSocket {
        fn send(&self, text: &str) -> bool {
            // One send at a time: the completion flags below belong to it.
            let _sending = lock(&self.sending);
            self.signal.update(|p| {
                p.wrote = false;
                p.send_failed = false;
            });
            {
                let socket = lock(&self.socket);
                if socket.is_null() {
                    return false;
                }
                // SAFETY: an open WebSocket handle (closing takes this lock), and a buffer that
                // lives until the send completes or the handle closes (the wait below).
                let error = unsafe {
                    WinHttpWebSocketSend(
                        *socket,
                        WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE,
                        Some(text.as_bytes()),
                    )
                };
                if error != 0 {
                    return false;
                }
            }
            let end = self.signal.wait(None, |p| {
                op_end(p.wrote, p.send_failed, p.closing, p.broken)
            });
            self.settle(end)
        }

        fn receive(&self) -> Option<String> {
            let mut message = Vec::new();
            let mut buffer = vec![0u8; 16 * 1024];
            // Asynchronous: the completion carries these; they outlive it anyway.
            let mut read = 0u32;
            let mut kind = WINHTTP_WEB_SOCKET_BUFFER_TYPE(0);
            loop {
                self.signal.update(|p| {
                    p.read = None;
                    p.read_failed = false;
                });
                {
                    let socket = lock(&self.socket);
                    if socket.is_null() {
                        return None;
                    }
                    // SAFETY: an open WebSocket handle (closing takes this lock); the buffer
                    // lives until the read completes or the handle closes (the wait below).
                    let error = unsafe {
                        WinHttpWebSocketReceive(
                            *socket,
                            buffer.as_mut_ptr().cast(),
                            buffer.len() as u32,
                            &mut read,
                            &mut kind,
                        )
                    };
                    if error != 0 {
                        return None;
                    }
                }
                let end = self.signal.wait(None, |p| {
                    op_end(p.read.is_some(), p.read_failed, p.closing, p.broken)
                });
                if !self.settle(end) {
                    return None;
                }
                let (count, kind) = lock(&self.signal.progress).read?;
                let count = (count as usize).min(buffer.len());
                message.extend_from_slice(&buffer[..count]);
                if message.len() > 1 << 24 {
                    return None;
                }
                match kind {
                    WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE
                    | WINHTTP_WEB_SOCKET_BINARY_MESSAGE_BUFFER_TYPE => {
                        return String::from_utf8(message).ok();
                    }
                    WINHTTP_WEB_SOCKET_UTF8_FRAGMENT_BUFFER_TYPE
                    | WINHTTP_WEB_SOCKET_BINARY_FRAGMENT_BUFFER_TYPE => {}
                    // The close frame.
                    _ => return None,
                }
            }
        }

        fn close(&self) {
            let mut socket = lock(&self.socket);
            let handle = std::mem::replace(&mut *socket, std::ptr::null_mut());
            if !handle.is_null() {
                // SAFETY: taken once, under the lock every operation starts under. In
                // asynchronous mode closing ends the operations that wait (they complete
                // cancelled, then the handle's last callback), without waiting for the server,
                // so a stalled network never holds the link's lock.
                let _ = unsafe { WinHttpCloseHandle(handle) };
            }
        }
    }

    impl Drop for WinSocket {
        fn drop(&mut self) {
            // The WebSocket closes before its connection and session (the fields after this).
            self.close();
        }
    }
}
