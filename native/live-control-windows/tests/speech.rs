//! Speech on Windows without a microphone: the sherpa-onnx struct layouts, the resampler on
//! generated tones, the endpoint and the engine on a generated clip, the OpenAI link against a
//! WebSocket server on 127.0.0.1, the fallbacks for a missing library or model, and SAPI into
//! memory. Every event the engine makes passes the protocol's Windows reader.
//!
//! Two modules: `host` holds what needs no device, DLL, WinHTTP or SAPI (the arm64 CI step runs
//! `host::` only); `system` holds the rest. No test is `#[ignore]`.
//!
//! The real decode is opt-in: set `PERSI_JARVIS_SPEECH_DIR` (the folder with
//! `onnxruntime.dll` and `sherpa-onnx-c-api.dll` v2.0.4) and `PERSI_JARVIS_SPEECH_MODEL` (the
//! Parakeet folder) on a PC with a SAPI voice. Set, it fails unless the model hears the words
//! SAPI spoke; unset, it prints the proof limit and passes.

use persi_live_control::protocol::{self, Platform};
use persi_live_control::speech::cloud::{
    self, CloudTurn, Delivery, Endpoint, Link, LinkEvent, Pcm24, TurnReport,
};
use persi_live_control::speech::local::{
    self, Decoder, Levels, LocalSegment, OfflineModelConfig, OfflineRecognizerConfig, Report, Words,
};
use persi_live_control::speech::mic::{self, MicWatch, Resampler};
use persi_live_control::speech::{
    self, Choice, EndpointEvent, Engine, ListenAction, Recognizer, SpeechEndpoint, practice,
};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

const RATE: f64 = 16_000.0;
const CHUNK: usize = 320;
const KEY: &str = "ek_test_SYNTHETIC";

fn encodes(v: &Value) -> bool {
    protocol::encode(v, Platform::Windows).is_some()
}

/// Room noise around -75 dBFS, then a voiced sound around -20 dBFS that rises and falls four
/// times a second like syllables, then room noise again.
fn clip(before: f64, speech: f64, after: f64) -> Vec<f32> {
    let mut seed = 0x1234_5678u32;
    let mut noise = move || {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        ((seed >> 8) as f32 / (1u32 << 24) as f32 - 0.5) * 6e-4
    };
    let total = ((before + speech + after) * RATE) as usize;
    (0..total)
        .map(|i| {
            let t = i as f64 / RATE;
            let voiced = t >= before && t < before + speech;
            let tone = if voiced {
                let s = t - before;
                0.2 * (2.0 * std::f64::consts::PI * 220.0 * s).sin()
                    * (0.6 + 0.4 * (2.0 * std::f64::consts::PI * 4.0 * s).sin())
            } else {
                0.0
            };
            tone as f32 + noise()
        })
        .collect()
}

/// Feeds `samples` to the engine in 20 ms chunks; returns the events and the last time.
fn feed(engine: &mut Engine, samples: &[f32], from: f64) -> (Vec<Value>, f64) {
    let mut out = Vec::new();
    let mut t = from;
    for chunk in samples.chunks(CHUNK) {
        t += chunk.len() as f64 / RATE;
        out.extend(engine.audio(chunk, t));
    }
    (out, t)
}

fn kinds(events: &[Value]) -> Vec<&str> {
    events.iter().filter_map(|e| e["event"].as_str()).collect()
}

fn tone(rate: f64, hz: f64, seconds: f64, channels: usize, amplitude: f32) -> Vec<f32> {
    let n = (rate * seconds) as usize;
    (0..n)
        .flat_map(|i| {
            let s = amplitude * (2.0 * std::f64::consts::PI * hz * i as f64 / rate).sin() as f32;
            std::iter::repeat_n(s, channels)
        })
        .collect()
}

fn rms(samples: &[f32]) -> f32 {
    (samples.iter().map(|s| s * s).sum::<f32>() / samples.len().max(1) as f32).sqrt()
}

/// Upward zero crossings per second.
fn pitch(samples: &[f32], rate: f64) -> f64 {
    let crossings = samples
        .windows(2)
        .filter(|w| w[0] < 0.0 && w[1] >= 0.0)
        .count();
    crossings as f64 * rate / samples.len() as f64
}

/// Answers every decode at once with `text`, so the engine runs without threads or a clock.
struct Fake {
    text: &'static str,
    job: Option<u64>,
}

impl Decoder for Fake {
    fn submit(&mut self, job: u64, _samples: Vec<f32>) -> bool {
        if self.job.is_some() {
            return false;
        }
        self.job = Some(job);
        true
    }

    fn take(&mut self) -> Option<(u64, Option<String>)> {
        self.job
            .take()
            .map(|job| (job, Some(self.text.to_string())))
    }
}

fn hello_line(extra: &str) -> protocol::Request {
    let line = format!(r#"{{"id":1,"op":"hello","version":7,"mode":"act"{extra}}}"#);
    protocol::parse_request(&line, Platform::Windows).expect("a valid hello")
}

#[allow(clippy::needless_range_loop)]
fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [
        0x6745_2301,
        0xEFCD_AB89,
        0x98BA_DCFE,
        0x1032_5476,
        0xC3D2_E1F0,
    ];
    let mut msg = data.to_vec();
    let bits = (data.len() as u64) * 8;
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bits.to_be_bytes());
    for block in msg.chunks(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[4 * i],
                block[4 * i + 1],
                block[4 * i + 2],
                block[4 * i + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for i in 0..80 {
            let (f, k) = match i {
                0..=19 => ((b & c) | (!b & d), 0x5A82_7999),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
                _ => (b ^ c ^ d, 0xCA62_C1D6),
            };
            let next = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(w[i]);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = next;
        }
        for (x, y) in h.iter_mut().zip([a, b, c, d, e]) {
            *x = x.wrapping_add(y);
        }
    }
    let mut out = [0u8; 20];
    for (i, word) in h.iter().enumerate() {
        out[4 * i..4 * i + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

fn accept(key: &str) -> String {
    cloud::base64(&sha1(
        format!("{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11").as_bytes(),
    ))
}

/// One client frame (masked), with continuations joined: its opcode and payload.
fn read_frame(stream: &mut TcpStream) -> Option<(u8, Vec<u8>)> {
    let mut message = Vec::new();
    loop {
        let mut head = [0u8; 2];
        stream.read_exact(&mut head).ok()?;
        let (fin, opcode, masked) = (head[0] & 0x80 != 0, head[0] & 0x0f, head[1] & 0x80 != 0);
        let mut len = u64::from(head[1] & 0x7f);
        if len == 126 {
            let mut b = [0u8; 2];
            stream.read_exact(&mut b).ok()?;
            len = u64::from(u16::from_be_bytes(b));
        } else if len == 127 {
            let mut b = [0u8; 8];
            stream.read_exact(&mut b).ok()?;
            len = u64::from_be_bytes(b);
        }
        let mut mask = [0u8; 4];
        if masked {
            stream.read_exact(&mut mask).ok()?;
        }
        let mut payload = vec![0u8; len as usize];
        stream.read_exact(&mut payload).ok()?;
        if masked {
            payload
                .iter_mut()
                .enumerate()
                .for_each(|(i, b)| *b ^= mask[i % 4]);
        }
        message.extend(payload);
        if fin {
            return Some((if opcode == 0 { 1 } else { opcode }, message));
        }
    }
}

fn write_text(stream: &mut TcpStream, v: Value) {
    let payload = v.to_string().into_bytes();
    let mut frame = vec![0x81];
    if payload.len() < 126 {
        frame.push(payload.len() as u8);
    } else {
        frame.push(126);
        frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    }
    frame.extend(payload);
    let _ = stream.write_all(&frame);
}

/// A transcription server on 127.0.0.1 that answers like OpenAI, one connection after another.
/// `head` holds the latest request head, `seen` every message the server got.
struct Server {
    url: String,
    head: Arc<Mutex<String>>,
    seen: Arc<Mutex<Vec<Value>>>,
    /// `opened` once a connection's session is created, `ended` once that connection is gone.
    events: mpsc::Receiver<&'static str>,
}

impl Server {
    fn next(&self) -> &'static str {
        self.events
            .recv_timeout(Duration::from_secs(10))
            .expect("the server reports within 10 s")
    }
}

fn server(status: u16) -> Server {
    server_after(status, Duration::ZERO)
}

/// The same server, answering each commit only after `delay`: OpenAI sends nothing while an
/// utterance streams, so a socket must wait longer than its handshake limit.
fn server_after(status: u16, delay: Duration) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!(
        "ws://127.0.0.1:{}/v1/realtime?intent=transcription",
        listener.local_addr().unwrap().port()
    );
    let head = Arc::new(Mutex::new(String::new()));
    let seen = Arc::new(Mutex::new(Vec::new()));
    let (h, s) = (head.clone(), seen.clone());
    let (tell, events) = mpsc::channel();
    std::thread::spawn(move || {
        while let Ok((stream, _)) = listener.accept() {
            answer(stream, status, delay, &h, &s, &tell);
        }
    });
    Server {
        url,
        head,
        seen,
        events,
    }
}

/// One connection to the test server.
fn answer(
    mut stream: TcpStream,
    status: u16,
    delay: Duration,
    head: &Mutex<String>,
    seen: &Mutex<Vec<Value>>,
    tell: &mpsc::Sender<&'static str>,
) {
    let mut raw = Vec::new();
    let mut byte = [0u8; 1];
    while !raw.ends_with(b"\r\n\r\n") {
        if stream.read(&mut byte).unwrap_or(0) == 0 {
            return;
        }
        raw.push(byte[0]);
    }
    let text = String::from_utf8_lossy(&raw).to_string();
    *head.lock().unwrap() = text.clone();
    if status != 101 {
        let _ = stream.write_all(
            format!(
                "HTTP/1.1 {status} Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            .as_bytes(),
        );
        return;
    }
    let key = text
        .lines()
        .find_map(|l| {
            let (name, value) = l.split_once(':')?;
            name.trim()
                .eq_ignore_ascii_case("sec-websocket-key")
                .then(|| value.trim().to_string())
        })
        .unwrap_or_default();
    let _ = stream.write_all(
        format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
            accept(&key)
        )
        .as_bytes(),
    );
    while let Some((opcode, payload)) = read_frame(&mut stream) {
        match opcode {
            8 => {
                let _ = stream.write_all(&[0x88, 0]);
                break;
            }
            1 => {
                let Ok(v) = serde_json::from_slice::<Value>(&payload) else {
                    continue;
                };
                seen.lock().unwrap().push(v.clone());
                match v["type"].as_str() {
                    Some("session.update") => {
                        write_text(&mut stream, json!({"type": "session.created"}));
                        let _ = tell.send("opened");
                    }
                    Some("input_audio_buffer.commit") => {
                        // Real time on purpose: only a socket that waits proves the receive
                        // timeout is off.
                        std::thread::sleep(delay);
                        let item = json!("item_1");
                        write_text(
                            &mut stream,
                            json!({"type": "input_audio_buffer.committed", "item_id": item}),
                        );
                        for delta in ["Open ", "Notepad."] {
                            write_text(
                                &mut stream,
                                json!({"type": "conversation.item.input_audio_transcription.delta", "item_id": item, "delta": delta}),
                            );
                        }
                        write_text(
                            &mut stream,
                            json!({"type": "conversation.item.input_audio_transcription.completed", "item_id": item, "transcript": "Open Notepad."}),
                        );
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
    let _ = tell.send("ended");
}

// =============================================================================================
// Host-neutral: pure logic, generated clips and files in a temp folder. The arm64 CI step runs
// only this module (`host::`), so nothing here needs a device, a DLL, WinHTTP or SAPI.

mod host {
    use super::*;

    // ---------------------------------------------------------------------------------------------
    // sherpa-onnx v2.0.4

    #[test]
    fn sherpa_structs_match_the_v2_0_4_layout() {
        use std::mem::{align_of, offset_of, size_of};
        assert_eq!(size_of::<OfflineModelConfig>(), 520);
        assert_eq!(size_of::<OfflineRecognizerConfig>(), 640);
        assert_eq!(align_of::<OfflineRecognizerConfig>(), 8);
        assert_eq!(offset_of!(OfflineModelConfig, tokens), 96);
        assert_eq!(offset_of!(OfflineModelConfig, num_threads), 104);
        assert_eq!(offset_of!(OfflineModelConfig, provider), 112);
        assert_eq!(offset_of!(OfflineModelConfig, model_type), 120);
        assert_eq!(offset_of!(OfflineModelConfig, canary), 248);
        assert_eq!(offset_of!(OfflineModelConfig, funasr_nano), 312);
        assert_eq!(offset_of!(OfflineModelConfig, qwen3_asr), 408);
        assert_eq!(offset_of!(OfflineModelConfig, cohere_transcribe), 472);
        assert_eq!(offset_of!(OfflineModelConfig, kaldi), 512);
        assert_eq!(offset_of!(OfflineRecognizerConfig, model_config), 8);
        assert_eq!(offset_of!(OfflineRecognizerConfig, lm_config), 528);
        assert_eq!(offset_of!(OfflineRecognizerConfig, decoding_method), 544);
        assert_eq!(offset_of!(OfflineRecognizerConfig, hr), 600);
        assert_eq!(
            offset_of!(OfflineRecognizerConfig, ctc_fst_decoder_config),
            624
        );
        let zero = OfflineRecognizerConfig::zeroed();
        assert!(zero.model_config.tokens.is_null() && zero.decoding_method.is_null());
        assert_eq!(local::VERSION, "2.0.4");
        assert_eq!(local::DLLS, ["onnxruntime.dll", "sherpa-onnx-c-api.dll"]);
        assert!((2..=8).contains(&local::threads()));
    }

    // ---------------------------------------------------------------------------------------------
    // Resampling

    #[test]
    fn the_resampler_keeps_speech_and_drops_what_would_fold_back() {
        // 48 kHz stereo, the usual shared-mode mix format: a 1 kHz tone keeps its level and pitch.
        let mut r = Resampler::new(48_000, 16_000, 2).unwrap();
        let out = r.push(&tone(48_000.0, 1000.0, 1.0, 2, 0.5));
        assert!(
            (out.len() as i64 - 16_000).abs() < 40,
            "{} samples",
            out.len()
        );
        let body = &out[200..out.len() - 200];
        assert!(
            (rms(body) - 0.5 / 2f32.sqrt()).abs() < 0.01,
            "rms {}",
            rms(body)
        );
        assert!((pitch(body, RATE) - 1000.0).abs() < 5.0);

        // 12 kHz is above 16 kHz's Nyquist frequency: it is filtered, never folded to 4 kHz.
        let mut r = Resampler::new(48_000, 16_000, 1).unwrap();
        let out = r.push(&tone(48_000.0, 12_000.0, 0.5, 1, 0.5));
        assert!(rms(&out[200..]) < 0.01, "alias rms {}", rms(&out[200..]));

        // 44.1 kHz mono, cut into odd buffers, gives the same samples as one call.
        let input = tone(44_100.0, 440.0, 0.5, 1, 0.3);
        let whole = Resampler::new(44_100, 16_000, 1).unwrap().push(&input);
        let mut r = Resampler::new(44_100, 16_000, 1).unwrap();
        let pieces: Vec<f32> = input.chunks(441).flat_map(|c| r.push(c)).collect();
        assert_eq!(whole.len(), pieces.len());
        assert!(whole.iter().zip(&pieces).all(|(a, b)| (a - b).abs() < 1e-6));
        assert!(
            Resampler::new(0, 16_000, 1).is_none() && Resampler::new(48_000, 16_000, 0).is_none()
        );

        // 16 kHz to OpenAI's 24 kHz PCM16, with the tail flushed at the end of the utterance.
        let mut pcm = Pcm24::default();
        let mut bytes = pcm.convert(&tone(RATE, 500.0, 1.0, 1, 0.5));
        bytes.extend(pcm.flush());
        assert_eq!(bytes.len() % 2, 0);
        let samples = bytes.len() / 2;
        assert!((24_000..24_100).contains(&samples), "{samples} samples");
    }

    #[test]
    fn sample_formats_and_levels() {
        let i16s: Vec<u8> = [i16::MAX, 0, i16::MIN]
            .iter()
            .flat_map(|s| s.to_le_bytes())
            .collect();
        let f = mic::to_f32(&i16s, mic::SampleFormat::I16);
        assert!((f[0] - 1.0).abs() < 1e-3 && f[1] == 0.0 && (f[2] + 1.0).abs() < 1e-3);
        assert_eq!(
            mic::sample_format(true, 32),
            Some(mic::SampleFormat::F32),
            "the shared-mode mix format"
        );
        // A mix format reads only as integer PCM or float, by tag or extensible subtype, and
        // only in whole samples: anything else would stream noise as speech.
        let (pcm, float) = (Some(mic::SUBTYPE_PCM), Some(mic::SUBTYPE_FLOAT));
        for (tag, sub, channels, block, want) in [
            (
                mic::TAG_FLOAT,
                None,
                2,
                8,
                Some((2, 8, mic::SampleFormat::F32)),
            ),
            (
                mic::TAG_EXTENSIBLE,
                float,
                2,
                8,
                Some((2, 8, mic::SampleFormat::F32)),
            ),
            (
                mic::TAG_EXTENSIBLE,
                pcm,
                2,
                6,
                Some((2, 6, mic::SampleFormat::I24)),
            ),
            (
                mic::TAG_PCM,
                None,
                1,
                2,
                Some((1, 2, mic::SampleFormat::I16)),
            ),
            // An extensible format with another subtype, or none (a short cbSize).
            (mic::TAG_EXTENSIBLE, Some(1u128 << 100), 2, 8, None),
            (mic::TAG_EXTENSIBLE, None, 2, 8, None),
            // A compressed tag whose block happens to look like 16-bit stereo.
            (0x0092, None, 2, 4, None),
            // A block that is not whole samples, and a block too wide for any sample.
            (mic::TAG_PCM, None, 3, 8, None),
            (mic::TAG_PCM, None, 1, 8192, None),
            (mic::TAG_PCM, None, 0, 4, None),
        ] {
            assert_eq!(
                mic::mix_format(tag, sub, channels, block),
                want,
                "tag {tag:#06x}, {channels} channels, block {block}"
            );
        }
        assert_eq!(mic::level_db(&[0.0; 320]), -100.0);
        let loud = tone(RATE, 300.0, 0.02, 1, 1.0);
        assert!((mic::level_db(&loud) + 3.0).abs() < 0.2);
    }

    #[test]
    fn the_mic_watch_says_silent_after_two_seconds_and_flowing_again() {
        let mut watch = MicWatch::default();
        watch.reset(Some(0.0));
        assert!(!watch.tick(1.9));
        assert!(watch.tick(2.0), "no buffer for 2 s");
        assert!(!watch.tick(2.5), "said once");
        assert!(watch.buffer(2.6), "the next buffer flows again");
        assert!(!watch.buffer(2.7));
        assert_eq!(
            mic::access_of(mic::E_ACCESSDENIED),
            Some(mic::Access::Denied)
        );
        assert_eq!(mic::failure_of(mic::E_NOTFOUND), mic::MicFailure::NoDevice);
    }

    // ---------------------------------------------------------------------------------------------
    // The endpoint and the engine

    #[test]
    fn the_endpoint_finds_where_speech_starts_and_ends() {
        let samples = clip(0.6, 1.2, 1.0);
        let mut endpoint = SpeechEndpoint::default();
        let mut events = Vec::new();
        let mut t = 0.0;
        for chunk in samples.chunks(CHUNK) {
            t += chunk.len() as f64 / RATE;
            let slices: Vec<f32> = chunk.chunks(160).map(mic::level_db).collect();
            if let Some(e) = endpoint.feed(mic::level_db(chunk), t, &slices) {
                events.push(e);
            }
        }
        assert_eq!(events.len(), 2, "{events:?}");
        let EndpointEvent::Start(start) = events[0] else {
            panic!("{events:?}")
        };
        let EndpointEvent::End(end) = events[1] else {
            panic!("{events:?}")
        };
        assert!((0.6..0.72).contains(&start), "start {start}");
        let until = endpoint.spoke_until().unwrap();
        assert!((1.78..1.86).contains(&until), "spoke until {until}");
        assert!(
            (end - until - SpeechEndpoint::SILENCE).abs() < 0.03,
            "end {end} after {until}"
        );
        assert_eq!(endpoint.last_end(), "silence");
    }

    #[test]
    fn a_steady_hum_ends_an_utterance_as_noise() {
        // Speech, then a fan 14 dB under it that never stops.
        let mut samples = clip(0.6, 0.8, 0.0);
        let n = (1.5 * RATE) as usize;
        samples.extend(
            (0..n).map(|i| {
                0.04 * (2.0 * std::f64::consts::PI * 120.0 * i as f64 / RATE).sin() as f32
            }),
        );
        let mut endpoint = SpeechEndpoint::default();
        let mut t = 0.0;
        let mut ended = None;
        for chunk in samples.chunks(CHUNK) {
            t += chunk.len() as f64 / RATE;
            if let Some(EndpointEvent::End(at)) = endpoint.feed(mic::level_db(chunk), t, &[]) {
                ended = Some(at);
            }
        }
        assert!(ended.is_some());
        assert_eq!(endpoint.last_end(), "noise");
    }

    #[test]
    fn the_engine_sends_partials_quiet_and_one_final() {
        let mut engine = Engine::new(Recognizer::Local(Box::new(Fake {
            text: "open notepad please",
            job: None,
        })));
        let (events, end) = feed(&mut engine, &clip(0.6, 1.2, 1.0), 0.0);
        for e in &events {
            assert!(encodes(e), "{e}");
        }
        let partials: Vec<&Value> = events.iter().filter(|e| e["event"] == "partial").collect();
        assert_eq!(partials[0]["text"], "open notepad", "the last word waits");
        assert_eq!(partials[0]["revision"], 1);
        assert!(
            partials.iter().any(|p| p["text"] == "open notepad please"),
            "the quiet tail shows the whole decode: {events:?}"
        );
        let quiet: Vec<&Value> = events.iter().filter(|e| e["event"] == "quiet").collect();
        assert_eq!(quiet.len(), 1, "once per utterance");
        assert_eq!(quiet[0]["utterance"], 1);
        let finals: Vec<&Value> = events.iter().filter(|e| e["event"] == "final").collect();
        assert_eq!(finals.len(), 1, "{events:?}");
        let last = finals[0];
        assert_eq!(last["utterance"], 1);
        assert_eq!(last["text"], "open notepad please");
        assert_eq!(last["end"], "silence");
        let ago = last["audioEndMsAgo"].as_i64().unwrap();
        assert!((400..520).contains(&ago), "audio ended {ago} ms ago");
        assert_eq!(
            last["revision"],
            partials.last().unwrap()["revision"],
            "the final repeats the last revision when its text was already shown"
        );
        assert!(
            last.get("speech").is_none(),
            "only an OpenAI final names its speech"
        );
        assert!(engine.drained());
        assert!(end > 2.7);
    }

    #[test]
    fn persi_speaking_cancels_the_open_utterance() {
        let mut engine = Engine::new(Recognizer::Local(Box::new(Fake {
            text: "open notepad please",
            job: None,
        })));
        // Into the middle of the speech.
        let (_, t) = feed(&mut engine, &clip(0.6, 0.8, 0.0), 0.0);
        assert!(engine.speaking());
        let out = engine.cancel_all(t);
        assert_eq!(kinds(&out), ["final"]);
        assert_eq!(out[0]["text"], "");
        assert!(out[0].get("end").is_none() && out[0].get("audioEndMsAgo").is_none());
        assert!(encodes(&out[0]));
        assert!(engine.drained());
    }

    #[test]
    fn turning_the_mic_off_still_gives_the_words_their_final() {
        let mut engine = Engine::new(Recognizer::Local(Box::new(Fake {
            text: "open notepad",
            job: None,
        })));
        let (_, t) = feed(&mut engine, &clip(0.6, 0.8, 0.0), 0.0);
        let out = engine.finish(t);
        let last = out.iter().find(|e| e["event"] == "final").expect("a final");
        assert_eq!(last["text"], "open notepad");
        assert_eq!(last["end"], "finish");
        assert!(encodes(last));
        // No new utterance opens after it.
        let (more, _) = feed(&mut engine, &clip(0.0, 0.8, 0.6), t);
        assert!(more.iter().all(|e| e["event"] != "final"), "{more:?}");
    }

    #[test]
    fn with_nothing_to_hear_an_utterance_is_a_cancel() {
        let mut engine = Engine::new(Recognizer::None);
        let (events, _) = feed(&mut engine, &clip(0.6, 1.0, 1.0), 0.0);
        assert_eq!(kinds(&events), ["final"]);
        assert_eq!(events[0]["text"], "");
        assert!(encodes(&events[0]));
    }

    #[test]
    fn a_model_still_loading_holds_the_words_until_it_is_ready() {
        let mut engine = Engine::new(Recognizer::Local(Box::new(speech::NoDecoder)));
        let (events, t) = feed(&mut engine, &clip(0.6, 1.0, 0.6), 0.0);
        assert!(
            events.iter().all(|e| e["event"] != "final"),
            "nothing decodes yet: {events:?}"
        );
        engine.set_decoder(Box::new(Fake {
            text: "type hello",
            job: None,
        }));
        let out = engine.tick(t + 0.02);
        let last = out.iter().find(|e| e["event"] == "final").expect("a final");
        assert_eq!(last["text"], "type hello");
    }

    #[test]
    fn words_show_only_what_two_decodes_agree_on() {
        assert_eq!(Words::shown(None, "open note", false), "");
        assert_eq!(
            Words::shown(Some("open notepad and"), "open notepad and type", false),
            "open notepad"
        );
        assert_eq!(Words::shown(Some("open"), "close it", true), "close it");
        assert_eq!(Words::spoken("Open it."), "Open it.");
        assert_eq!(Words::spoken("Mm-hmm."), "", "a hum is not a request");
        assert_eq!(local::line("  open\n\tnotepad  ", 2000), "open notepad");
        // Format characters a model or the network may carry break words like the Mac's
        // AgentText.line, so the words reach the protocol as a label it reads.
        let marked = "\u{FEFF}stop\u{200B}now\u{2028}please\u{00AD}";
        assert_eq!(local::line(marked, 2000), "stop now please");
        let mut levels = Levels::default();
        levels.add(&clip(0.0, 0.5, 0.3));
        assert!(levels.tail_quiet());
        assert!(levels.loud_end() > 7000 && levels.loud_end() < 8500);
    }

    #[test]
    fn a_long_utterance_commits_at_a_pause() {
        // 6 s of speech with a pause at 3 s: the first part is committed there and joins the final.
        let mut samples = clip(0.0, 3.0, 0.3);
        samples.extend(clip(0.0, 3.0, 0.3));
        let mut decoder = Fake {
            text: "words",
            job: None,
        };
        let mut segment = LocalSegment::new(&[]);
        let mut reports = Vec::new();
        for chunk in samples.chunks(CHUNK) {
            segment.append(chunk, &mut decoder);
            while let Some((job, text)) = decoder.take() {
                reports.extend(segment.decoded(job, text, &mut decoder));
            }
        }
        reports.extend(segment.end_audio(&mut decoder));
        while let Some((job, text)) = decoder.take() {
            reports.extend(segment.decoded(job, text, &mut decoder));
        }
        let last = reports.last().unwrap();
        assert_eq!(*last, Report::Final("words words".into()), "{reports:?}");
    }

    /// The Mac's `ListenTurn.request` table (ListenTurnTests.swift), row by row.
    #[test]
    fn listen_decides_like_the_mac() {
        use ListenAction::*;
        struct Row {
            on: bool,
            shortcut: bool,
            listening: bool,
            starting: bool,
            paused: bool,
            speaking: bool,
            resuming: bool,
            missing: bool,
            reason: bool,
        }
        const OFF: Row = Row {
            on: true,
            shortcut: false,
            listening: false,
            starting: false,
            paused: false,
            speaking: false,
            resuming: false,
            missing: false,
            reason: false,
        };
        let a = |r: Row| {
            speech::listen_action(
                r.on,
                r.shortcut,
                r.listening,
                r.starting,
                r.starting,
                r.paused,
                r.speaking,
                r.resuming,
                r.missing,
                r.reason,
            )
        };
        assert_eq!(a(OFF), Enable);
        assert_eq!(
            a(Row {
                listening: true,
                ..OFF
            }),
            Keep
        );
        assert_eq!(
            a(Row {
                shortcut: true,
                listening: true,
                ..OFF
            }),
            Stop
        );
        let line = Row {
            shortcut: true,
            listening: true,
            paused: true,
            ..OFF
        };
        assert_eq!(
            a(Row {
                speaking: true,
                ..line
            }),
            Interrupt,
            "a press while Persi's line plays"
        );
        assert_eq!(
            a(Row {
                resuming: true,
                ..line
            }),
            Interrupt,
            "a press in the tail after the line listens now, never stops"
        );
        assert_eq!(a(line), Stop, "paused with neither the line nor its tail");
        assert_eq!(
            a(Row {
                shortcut: true,
                starting: true,
                ..OFF
            }),
            Cancel
        );
        assert_eq!(
            a(Row {
                missing: true,
                ..OFF
            }),
            Missing
        );
        assert_eq!(
            a(Row {
                on: false,
                listening: true,
                missing: true,
                reason: true,
                ..OFF
            }),
            Off
        );
        assert_eq!(
            a(Row {
                on: false,
                listening: true,
                ..OFF
            }),
            Off
        );
    }

    #[test]
    fn the_mic_steps_follow_the_mac_listen_arms() {
        use ListenAction::*;
        use speech::MicStep;
        let step = speech::mic_step;
        assert_eq!(step(Keep, true, false, false), MicStep::Yield);
        assert_eq!(step(Interrupt, true, false, false), MicStep::Interrupt);
        assert_eq!(step(Enable, false, false, false), MicStep::Enable);
        // The shortcut stops a mic that stays on: the words already spoken give their final.
        assert_eq!(step(Stop, true, false, false), MicStep::Finish);
        // A second press while they finish stops at once (`turn.owed != nil`).
        assert_eq!(step(Stop, true, true, false), MicStep::End);
        // A plain off ends at once: half-spoken words are cancelled, never run later.
        assert_eq!(step(Off, true, false, false), MicStep::End);
        assert_eq!(step(Off, true, true, false), MicStep::End);
        // A desktop refusal reason finishes the words, and the first reason stands.
        assert_eq!(step(Off, true, false, true), MicStep::Finish);
        assert_eq!(step(Off, true, true, true), MicStep::Continue);
        assert_eq!(step(Off, false, false, true), MicStep::End);
        assert_eq!(step(Cancel, false, false, false), MicStep::End);
        assert_eq!(step(Missing, true, false, false), MicStep::End);
        // A finishing mic is on: a second press reaches Stop, never Enable, so the mic never
        // turns back on and the owed final is never dropped.
        let pressed = speech::listen_action(
            true, true, true, false, false, false, false, false, false, false,
        );
        assert_eq!(step(pressed, true, true, false), MicStep::End);
    }

    #[test]
    fn a_cancel_leaves_listening_on() {
        use persi_live_control::runtime::Notice;
        use speech::NoticeEffect;
        assert_eq!(
            speech::notice_effect(&Notice::Cancel),
            NoticeEffect::EndCheck,
            "a cancel only ends a voice check; the mic and its utterance stay"
        );
        assert_eq!(speech::notice_effect(&Notice::Stop), NoticeEffect::Stop);
        assert_eq!(
            speech::notice_effect(&Notice::Microphone),
            NoticeEffect::Microphone
        );
        assert_eq!(
            speech::notice_effect(&Notice::State(json!({"state": "idle"}))),
            NoticeEffect::None
        );
    }

    #[test]
    fn a_mic_closed_while_finishing_still_ends_its_utterance() {
        // The decode never answers: the finishing utterance still owes its final.
        let mut engine = Engine::new(Recognizer::Local(Box::new(speech::NoDecoder)));
        let (_, t) = feed(&mut engine, &clip(0.6, 0.8, 0.0), 0.0);
        let finishing = engine.finish(t);
        assert!(
            finishing.iter().all(|e| e["event"] != "final"),
            "{finishing:?}"
        );
        assert!(!engine.drained());
        // Closing the mic now (a second press) ends it as a cancel: exactly one final.
        let closed = engine.cancel_all(t + 0.1);
        assert_eq!(kinds(&closed), ["final"]);
        assert_eq!(closed[0]["utterance"], 1);
        assert_eq!(closed[0]["text"], "");
        assert!(encodes(&closed[0]) && engine.drained());
        assert!(
            engine.cancel_all(t + 0.2).is_empty(),
            "never a second final"
        );
    }

    #[test]
    fn nothing_to_hear_names_its_reason() {
        let ready = Choice::Local {
            model: Some("C:\\Persi\\parakeet".into()),
        };
        assert_eq!(speech::unheard_reason(&ready, Ok(()), true), None);
        assert_eq!(
            speech::unheard_reason(&ready, Err(local::LoadError::Missing), true),
            Some("not_built")
        );
        assert_eq!(
            speech::unheard_reason(&ready, Ok(()), false),
            Some("model_missing")
        );
        assert_eq!(
            speech::unheard_reason(&Choice::Local { model: None }, Ok(()), true),
            Some("model_missing"),
            "no folder from the desktop is no model"
        );
        assert_eq!(
            speech::unheard_reason(&Choice::Cloud, Err(local::LoadError::Missing), false),
            None
        );
        assert_eq!(
            speech::unheard_reason(&Choice::of(Some("apple"), None), Ok(()), true),
            Some("not_built")
        );
    }

    #[test]
    fn a_model_folder_reaches_sherpa_as_an_ascii_path() {
        let ascii = "C:\\Users\\Ann\\AppData\\Roaming\\Persi\\parakeet";
        assert_eq!(local::narrow_path(ascii, None).as_deref(), Some(ascii));
        let long = "C:\\Users\\Jörg\\AppData\\Roaming\\Persi\\parakeet";
        let short = "C:\\Users\\JRG~1\\AppData\\Roaming\\Persi\\parakeet";
        assert_eq!(
            local::narrow_path(long, Some(short)).as_deref(),
            Some(short)
        );
        assert_eq!(
            local::narrow_path(long, Some(long)),
            None,
            "8.3 names off: the load fails as model_failed, never another file"
        );
        assert_eq!(local::narrow_path(long, None), None);
        assert_eq!(local::narrow_path(long, Some("")), None);
    }

    #[test]
    fn a_fork_carries_the_secret_and_connects_nothing() {
        let endpoint = Endpoint::parse("ws://127.0.0.1:9/v1/realtime").unwrap();
        let (link, _deliveries) = Link::new(endpoint, cloud::connector(), cloud::languages(None));
        let (empty, _) = link.fork();
        assert!(!empty.holds_secret(), "no secret, no fork with one");
        link.set_key(KEY.into(), "gpt-live-transcribe".into());
        let (fork, fork_deliveries) = link.fork();
        assert!(fork.holds_secret());
        assert!(
            !fork.opened() && fork.sent_bytes() == 0,
            "nothing connected"
        );
        // The session forgetting its secret later leaves the check's own link alone, and the
        // check closing its link leaves the session's.
        link.forget();
        assert!(fork.holds_secret() && !link.holds_secret());
        fork.close();
        assert!(fork_deliveries.try_recv().is_err());
        link.close();
    }

    #[test]
    fn the_voice_check_meter_and_scenes() {
        assert_eq!(practice::meter(-56.0), 0);
        assert_eq!(practice::meter(-20.0), 83);
        assert_eq!(practice::meter(0.0), 100);
        assert_eq!(practice::scene("Make it sunset, please"), "sunset");
        assert_eq!(practice::scene("night"), "night");
        assert_eq!(practice::scene("can you hear me"), "heard");
        assert_eq!(practice::scene(" ... "), "missed");
        assert_eq!(practice::timed_out(true), "missed");
        assert_eq!(practice::timed_out(false), "silence");
        for signal in [
            json!(practice::meter(-30.0)),
            json!(practice::said("open notepad")),
            json!("listening"),
            json!("noRecognizer"),
        ] {
            assert!(encodes(&json!({"event": "practice", "signal": signal})));
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Fallbacks

    #[test]
    fn a_missing_library_or_model_falls_back_and_is_never_listed() {
        let local_choice = Choice::Local { model: None };
        let none = speech::hello_for(&local_choice, Err(local::LoadError::Missing), false);
        assert_eq!(none.fallback, Some(("parakeet-v3".into(), "not_built")));
        assert!(
            !none.capabilities.contains(&"localSpeech") && !none.capabilities.contains(&"speech")
        );
        assert!(
            none.capabilities.contains(&"listen") && none.capabilities.contains(&"cloudSpeech")
        );

        let no_model = speech::hello_for(&local_choice, Ok(()), false);
        assert_eq!(
            no_model.fallback,
            Some(("parakeet-v3".into(), "model_missing"))
        );
        assert!(!no_model.capabilities.contains(&"localSpeech"));

        let ready = speech::hello_for(&local_choice, Ok(()), true);
        assert_eq!(ready.fallback, None);
        assert!(
            ready.capabilities.contains(&"localSpeech") && ready.capabilities.contains(&"speech")
        );

        let openai = speech::hello_for(&Choice::Cloud, Err(local::LoadError::Missing), false);
        assert_eq!(openai.fallback, None);
        assert!(
            openai.capabilities.contains(&"speech")
                && !openai.capabilities.contains(&"localSpeech")
        );
        let apple = speech::hello_for(&Choice::of(Some("apple"), None), Ok(()), true);
        assert_eq!(apple.fallback, Some(("apple".into(), "not_built")));

        // This build, here and on CI: no DLL beside the test, so nothing local is listed even with
        // a complete model folder.
        let model = std::env::temp_dir().join(format!("persi-speech-model-{}", std::process::id()));
        std::fs::create_dir_all(&model).unwrap();
        for file in local::FILES {
            std::fs::write(model.join(file), b"x").unwrap();
        }
        assert!(local::model_complete(&model));
        // The wire takes a Windows folder only.
        let folder = if cfg!(windows) {
            model.to_string_lossy().into_owned()
        } else {
            "C:\\Persi\\voice\\parakeet".to_string()
        };
        let hello = speech::hello(&hello_line(&format!(
            r#","speechBackend":"parakeet-v3","speechModel":{}"#,
            json!(folder)
        )));
        assert_eq!(hello.fallback, Some(("parakeet-v3".into(), "not_built")));
        assert!(
            !hello.capabilities.contains(&"localSpeech"),
            "{:?}",
            hello.capabilities
        );
        assert!(
            !hello.capabilities.contains(&"speech"),
            "{:?}",
            hello.capabilities
        );
        assert_eq!(
            speech::choice(),
            Choice::of(Some("parakeet-v3"), Some(&folder))
        );
        let (from, reason) = hello.fallback.clone().unwrap_or_default();
        if !from.is_empty() {
            assert!(encodes(
                &json!({"event": "speechFallback", "from": from, "reason": reason})
            ));
        }
        std::fs::write(model.join(local::FILES[0]), b"").unwrap();
        assert!(
            !local::model_complete(&model),
            "an empty file is not a model"
        );
        let _ = std::fs::remove_dir_all(&model);
        assert!(!local::model_complete(std::path::Path::new(
            "Z:\\no\\such\\folder"
        )));

        for event in [
            json!({"event": "speechFallback", "from": "parakeet-v3", "reason": "model_failed"}),
            json!({"event": "speechKeyLost", "reason": "expired"}),
            json!({"event": "mic", "state": "silent"}),
            json!({"event": "mute", "on": true}),
            json!({"event": "speaking", "on": false}),
        ] {
            assert!(encodes(&event), "{event}");
        }
    }

    #[test]
    fn the_test_server_answers_the_rfc_handshake() {
        // RFC 6455 section 1.3.
        assert_eq!(
            accept("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
        assert_eq!(cloud::base64(b"Persi"), "UGVyc2k=");
        assert_eq!(cloud::base64(b""), "");
    }

    #[test]
    fn without_a_key_an_openai_turn_is_lost_and_says_why() {
        let endpoint = Endpoint::parse("ws://127.0.0.1:9/v1/realtime").unwrap();
        let (link, deliveries) = Link::new(endpoint, cloud::connector(), cloud::languages(None));
        let mut engine = Engine::new(Recognizer::Cloud(link));
        let (events, _) = feed(&mut engine, &clip(0.6, 1.0, 1.0), 0.0);
        assert_eq!(kinds(&events), ["speechFallback", "final"], "{events:?}");
        assert_eq!(
            events[0],
            json!({"event": "speechFallback", "from": "openai-realtime", "reason": "lost"})
        );
        assert_eq!(events[1]["text"], "");
        assert!(events.iter().all(encodes));
        assert_eq!(deliveries.try_recv().unwrap(), Delivery::KeyLost("no_key"));
        assert!(deliveries.try_recv().is_err(), "once per key");
    }

    #[test]
    fn an_openai_turn_gives_up_after_its_deadline() {
        let mut turn = CloudTurn::default();
        assert_eq!(turn.delta("Open"), Some(TurnReport::Partial("Open".into())));
        assert_eq!(turn.end_audio(10.0), None);
        assert_eq!(turn.tick(11.0), None);
        assert_eq!(turn.tick(11.2), Some(TurnReport::Fallback("timeout")));
        assert_eq!(turn.completed("late"), None, "decided once");
        let mut turn = CloudTurn::default();
        assert_eq!(
            turn.completed("Open Notepad."),
            Some(TurnReport::Final("Open Notepad.".into()))
        );
        assert_eq!(turn.end_audio(1.0), None);
    }

    #[test]
    fn the_secret_crosses_a_network_only_over_tls() {
        let production = Endpoint::production();
        assert_eq!(
            production.url(),
            "wss://api.openai.com:443/v1/realtime?intent=transcription"
        );
        assert!(Endpoint::parse("ws://api.openai.com/v1/realtime").is_none());
        assert!(Endpoint::parse("ws://10.0.0.2:80/").is_none());
        assert!(Endpoint::parse("http://127.0.0.1/").is_none());
        assert!(Endpoint::parse("wss://user@api.openai.com/").is_none());
        assert_eq!(
            Endpoint::parse("wss://api.openai.com/v1/realtime?intent=transcription"),
            Some(production)
        );
        let update = cloud::session_update("whisper-1", &cloud::languages(Some("en")));
        assert!(
            update["session"]["audio"]["input"]["transcription"]
                .get("keywords")
                .is_none(),
            "only gpt-live-transcribe documents keywords"
        );
        assert_eq!(cloud::languages(Some("EN")), ["en"]);
        assert_eq!(cloud::languages(Some("zh-Hans")), ["en"]);
        assert_eq!(
            cloud::error_code(&json!({"error": {"code": "invalid_api_key", "message": "sk-..."}})),
            "invalid_api_key"
        );
        assert_eq!(
            cloud::error_code(&json!({"error": {"code": "Bad Code!"}})),
            "other"
        );
    }
}

// =============================================================================================
// The system: the DLL loader, the OpenAI link over the loopback (WinHTTP on Windows), SAPI and
// the opt-in real decode. The x64 CI step runs these with the host tests.

mod system {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn the_library_loads_only_by_full_path_from_its_folder() {
        let dir = std::env::temp_dir().join(format!("persi-speech-dll-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(
            local::Library::load(&dir).err(),
            Some(local::LoadError::Missing),
            "no DLL: not_built"
        );
        // Only a full path: never the search order, so never System32's onnxruntime.dll.
        assert_eq!(
            local::Library::load(std::path::Path::new("relative")).err(),
            Some(local::LoadError::Missing)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Decoys in the DLLs' names are refused: files that are not libraries never load, and real
    /// libraries without the sherpa-onnx API load by their full path only, are refused, and are
    /// let go again, so nothing of a refused folder stays in the process.
    #[cfg(windows)]
    #[test]
    fn decoy_libraries_are_refused_and_let_go() {
        use std::os::windows::ffi::OsStrExt;
        use windows::Win32::System::LibraryLoader::GetModuleHandleW;
        let dir = std::env::temp_dir().join(format!("persi-speech-decoy-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let loaded = |path: &std::path::Path| {
            let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
            // SAFETY: a NUL-terminated path that lives through the call; no reference is taken.
            unsafe { GetModuleHandleW(windows::core::PCWSTR(wide.as_ptr())) }.is_ok()
        };
        // Not libraries at all: Windows refuses them, and nothing else is searched.
        for dll in local::DLLS {
            std::fs::write(dir.join(dll), b"MZ, not a library").unwrap();
        }
        assert_eq!(
            local::Library::load(&dir).err(),
            Some(local::LoadError::Missing)
        );
        // Real libraries that export none of the API: refused, and both unloaded again.
        let system = std::path::PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"))
            .join("System32")
            .join("version.dll");
        for dll in local::DLLS {
            std::fs::copy(&system, dir.join(dll)).unwrap();
        }
        assert_eq!(
            local::Library::load(&dir).err(),
            Some(local::LoadError::Symbol)
        );
        for dll in local::DLLS {
            assert!(
                !loaded(&dir.join(dll)),
                "{dll} stayed loaded after the refusal"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---------------------------------------------------------------------------------------------
    // OpenAI over a local WebSocket

    #[test]
    fn openai_hears_the_utterance_through_the_link() {
        let server = server(101);
        let endpoint = Endpoint::parse(&server.url).expect("a loopback ws endpoint");
        let (link, deliveries) =
            Link::new(endpoint, cloud::connector(), cloud::languages(Some("de")));
        link.set_key(KEY.into(), "gpt-live-transcribe".into());
        link.warm();
        let mut engine = Engine::new(Recognizer::Cloud(link.clone()));
        let (mut events, end) = feed(&mut engine, &clip(0.6, 1.2, 1.0), 0.0);
        while !events.iter().any(|e| e["event"] == "final") {
            let delivery = deliveries
                .recv_timeout(Duration::from_secs(10))
                .expect("the server answers the commit");
            if let Delivery::Turn(turn, event) = delivery {
                events.extend(engine.cloud_event(turn, event, end + 0.01));
            }
        }
        for e in &events {
            assert!(encodes(e), "{e}");
        }
        let last = events.iter().find(|e| e["event"] == "final").unwrap();
        assert_eq!(last["text"], "Open Notepad.");
        assert_eq!(last["speech"], "openai-realtime");
        assert_eq!(last["end"], "silence");
        assert!(last["firstSentMsAgo"].as_i64().is_some());
        assert!(
            events.iter().all(|e| e["event"] != "speechFallback"),
            "{events:?}"
        );
        assert!(link.sent_bytes() > 30_000, "about 1.5 s of 24 kHz PCM16");

        let head = server.head.lock().unwrap().to_ascii_lowercase();
        assert!(head.starts_with("get /v1/realtime?intent=transcription http/1.1"));
        assert!(head.contains(&format!(
            "authorization: bearer {}",
            KEY.to_ascii_lowercase()
        )));
        let seen = server.seen.lock().unwrap().clone();
        let update = &seen[0];
        assert_eq!(update["type"], "session.update", "the session first");
        let input = &update["session"]["audio"]["input"];
        assert_eq!(input["format"], json!({"type": "audio/pcm", "rate": 24000}));
        assert_eq!(input["transcription"]["model"], "gpt-live-transcribe");
        assert_eq!(input["transcription"]["languages"], json!(["de", "en"]));
        assert!(
            input["transcription"]["keywords"]
                .as_array()
                .unwrap()
                .contains(&json!("Persi Jarvis"))
        );
        assert!(input["turn_detection"].is_null());
        let appends: Vec<&Value> = seen
            .iter()
            .filter(|v| v["type"] == "input_audio_buffer.append")
            .collect();
        assert!(!appends.is_empty());
        assert!(
            appends
                .iter()
                .all(|a| a["audio"].as_str().is_some_and(|s| s.len() % 4 == 0))
        );
        let commit = seen
            .iter()
            .find(|v| v["type"] == "input_audio_buffer.commit")
            .unwrap();
        assert_eq!(commit["event_id"], "commit-1");

        // The reader now waits in a receive. A close from this thread ends it and the
        // connection, every time, and the next listen connects again.
        link.close();
        assert_eq!(server.next(), "opened");
        assert_eq!(server.next(), "ended", "the close reached the connection");
        link.warm();
        assert_eq!(server.next(), "opened", "a new connection after the close");
        link.close();
        assert_eq!(server.next(), "ended");
        assert!(!link.opened());
        // Every thread on the link holds its sender, the reader's included: once all ended,
        // the receiver disconnects instead of waiting.
        drop(engine);
        drop(link);
        let gone = loop {
            match deliveries.recv_timeout(Duration::from_secs(10)) {
                Ok(_) => continue,
                Err(end) => break end,
            }
        };
        assert_eq!(gone, mpsc::RecvTimeoutError::Disconnected);
    }

    #[test]
    fn a_refused_key_is_lost_once_and_its_turn_falls_back() {
        let server = server(401);
        let endpoint = Endpoint::parse(&server.url).unwrap();
        let (link, deliveries) = Link::new(endpoint, cloud::connector(), cloud::languages(None));
        link.set_key(KEY.into(), "gpt-live-transcribe".into());
        // The turn is registered before the connection can fail.
        let (turn, failure) = link.turn();
        assert_eq!(failure, None);
        let first = deliveries.recv_timeout(Duration::from_secs(10)).unwrap();
        let second = deliveries.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!(first, Delivery::KeyLost("expired"));
        assert_eq!(second, Delivery::Turn(turn, LinkEvent::Failed("expired")));
        assert!(!link.holds_secret());
        // The next turn fails at once and says nothing new: once per key.
        let (_, failure) = link.turn();
        assert_eq!(failure, Some("expired"));
        assert!(deliveries.try_recv().is_err());
        // A new key is used again.
        link.set_key(KEY.into(), "gpt-live-transcribe".into());
        assert!(link.holds_secret());
        link.close();
    }

    /// The open socket never times out a receive: an answer 2.5 s after the commit still
    /// arrives on a link whose handshake limit is 1 s (WinHTTP on Windows would otherwise drop
    /// the connection at that limit and the utterance would fall back `lost`).
    #[test]
    fn a_slow_answer_outlives_the_handshake_limit() {
        let server = server_after(101, Duration::from_millis(2500));
        let endpoint = Endpoint::parse(&server.url).unwrap();
        let (link, deliveries) = Link::with_limit(
            endpoint,
            cloud::connector(),
            cloud::languages(None),
            Duration::from_secs(1),
        );
        link.set_key(KEY.into(), "gpt-live-transcribe".into());
        link.warm();
        let mut engine = Engine::new(Recognizer::Cloud(link.clone()));
        let (mut events, end) = feed(&mut engine, &clip(0.6, 1.2, 1.0), 0.0);
        while !events.iter().any(|e| e["event"] == "final") {
            let delivery = deliveries
                .recv_timeout(Duration::from_secs(10))
                .expect("the late answer arrives");
            if let Delivery::Turn(turn, event) = delivery {
                events.extend(engine.cloud_event(turn, event, end + 0.01));
            }
        }
        let last = events.iter().find(|e| e["event"] == "final").unwrap();
        assert_eq!(last["text"], "Open Notepad.", "{events:?}");
        assert!(
            events.iter().all(|e| e["event"] != "speechFallback"),
            "{events:?}"
        );
        link.close();
    }

    /// The voice check with OpenAI chosen hears on a link of its own, with the session's secret.
    #[test]
    fn the_voice_check_hears_openai_on_a_forked_link() {
        let server = server(101);
        let endpoint = Endpoint::parse(&server.url).unwrap();
        let (session, _) = Link::new(endpoint, cloud::connector(), cloud::languages(None));
        session.set_key(KEY.into(), "gpt-live-transcribe".into());
        let (fork, deliveries) = session.fork();
        fork.warm();
        let mut engine = Engine::new(Recognizer::Cloud(fork.clone()));
        let (mut events, end) = feed(&mut engine, &clip(0.6, 1.2, 1.0), 0.0);
        while !events.iter().any(|e| e["event"] == "final") {
            let delivery = deliveries
                .recv_timeout(Duration::from_secs(10))
                .expect("the server answers the fork's commit");
            if let Delivery::Turn(turn, event) = delivery {
                events.extend(engine.cloud_event(turn, event, end + 0.01));
            }
        }
        let last = events.iter().find(|e| e["event"] == "final").unwrap();
        assert_eq!(last["text"], "Open Notepad.");
        let head = server.head.lock().unwrap().to_ascii_lowercase();
        assert!(head.contains(&format!(
            "authorization: bearer {}",
            KEY.to_ascii_lowercase()
        )));
        assert_eq!(
            session.sent_bytes(),
            0,
            "the session's own link sent nothing"
        );
        fork.close();
        session.close();
    }

    // ---------------------------------------------------------------------------------------------
    // SAPI and the real decode

    #[test]
    fn sapi_speaks_into_memory_or_says_no_voice() {
        match speech::voice::speak_to_memory("Persi Jarvis can hear you.") {
            Ok(pcm) => assert!(pcm.len() > 16_000, "{} bytes of 16 kHz audio", pcm.len()),
            Err(speech::voice::VoiceError::NoVoice) => {
                // Documented fallback: `say` answers `spoken: false` and nothing else changes.
                println!("proof limit: no SAPI voice on this PC, so say answers spoken false");
            }
            Err(speech::voice::VoiceError::NotWindows) if !cfg!(windows) => {}
            Err(e) => panic!("SAPI failed: {e:?}"),
        }
        assert_eq!(speech::voice::CAPABILITIES, ["voice"]);
    }

    #[test]
    fn the_real_model_hears_what_sapi_says_when_asked() {
        let (Some(dir), Some(model)) = (
            std::env::var_os("PERSI_JARVIS_SPEECH_DIR"),
            std::env::var_os("PERSI_JARVIS_SPEECH_MODEL"),
        ) else {
            println!(
                "proof limit: PERSI_JARVIS_SPEECH_DIR and PERSI_JARVIS_SPEECH_MODEL are unset, so no real decode ran"
            );
            return;
        };
        #[cfg(not(windows))]
        {
            let _ = (dir, model);
            panic!("the real decode runs on Windows only");
        }
        #[cfg(windows)]
        {
            let dir = std::path::PathBuf::from(dir);
            let model = std::path::PathBuf::from(model);
            let library = local::Library::load(&dir).expect("sherpa-onnx 2.0.4 loads");
            assert!(
                local::model_complete(&model),
                "the Parakeet files are there"
            );
            let recognizer = local::Recognizer::create(Arc::new(library), &model, local::threads())
                .expect("the model loads");
            let pcm = speech::voice::speak_to_memory("Open Notepad and type hello.")
                .expect("a SAPI voice speaks the clip");
            let samples: Vec<f32> = pcm
                .chunks_exact(2)
                .map(|b| f32::from(i16::from_le_bytes([b[0], b[1]])) / 32768.0)
                .collect();
            let text = recognizer.decode(&samples);
            let heard: String = text
                .to_lowercase()
                .chars()
                .filter(|c| c.is_alphanumeric() || c.is_whitespace())
                .collect();
            assert!(
                heard.contains("notepad") && heard.contains("hello"),
                "the model heard {text:?}"
            );
        }
    }
}
