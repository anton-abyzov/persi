//! Local speech to text: NVIDIA Parakeet TDT 0.6B v3 (int8) through sherpa-onnx v2.0.4, inside
//! this process (design section 10, D-09). Audio never leaves it and nothing is written to disk.
//!
//! - **The library** is loaded at run time, never linked: `onnxruntime.dll` first, then
//!   `sherpa-onnx-c-api.dll`, each with `LoadLibraryExW` by full path from the helper's own
//!   folder and `LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32`, so the older
//!   `C:\Windows\System32\onnxruntime.dll` of Windows ML and a DLL planted in the working folder
//!   are never used. It refuses to run unless `SherpaOnnxGetVersionStr` answers `2.0.4`: the
//!   structs below are hand-declared for that tag only (v2.0.4 inserted fields mid-struct).
//! - **The model** comes from the `speechModel` folder the desktop sends in `hello`: the four
//!   files of [`FILES`], downloaded and hash-checked by the server's model service.
//! - **Words** ([`Words`]) and **levels** ([`Levels`]) are the Mac's `LocalSpeechWords` and
//!   `LocalSpeechLevels`, and [`LocalSegment`] is its `LocalSpeechSegment`: a partial decode every
//!   0.3 s of audio and when a word ends, a commit at a pause once speech passes 5 s (forced at
//!   9 s), and one final when the audio ends.
//! - When the library or the model is missing or fails, speech/mod.rs sends `speechFallback`
//!   (`not_built`, `model_missing`, `model_failed`) and typed requests keep working; `localSpeech`
//!   is listed only once the library loaded and the model folder is complete.
//!
//! Struct layouts, words, levels and segments are pure and tested on every OS; the DLL calls are
//! in the `win` part.

use std::ffi::{c_char, c_void};
use std::path::Path;

/// The hello capabilities this module serves. `localSpeech` depends on what loads at `hello`,
/// so speech/mod.rs adds it there (`speech::hello`); this list stays empty.
pub const CAPABILITIES: &[&str] = &[];

/// The backend id the desktop sends for this model.
pub const BACKEND: &str = "parakeet-v3";
/// The files the model needs, as the server's model service writes them.
pub const FILES: [&str; 4] = [
    "encoder.int8.onnx",
    "decoder.int8.onnx",
    "joiner.int8.onnx",
    "tokens.txt",
];
/// The only sherpa-onnx version the structs below match.
pub const VERSION: &str = "2.0.4";
/// The DLLs beside the helper, in load order.
pub const DLLS: [&str; 2] = ["onnxruntime.dll", "sherpa-onnx-c-api.dll"];
/// The rate the model takes.
pub const RATE: usize = 16_000;

/// Why the library cannot run. Each is `not_built` on the wire: this helper has no engine.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoadError {
    /// A DLL is not beside the helper, or Windows would not load it (Smart App Control too).
    Missing,
    /// `SherpaOnnxGetVersionStr` did not answer [`VERSION`].
    Version,
    /// A function the helper calls is not exported.
    Symbol,
    /// Not Windows.
    NotWindows,
}

/// Every model file is there and is a file with bytes. Their bytes were checked when they were
/// downloaded, as on the Mac.
pub fn model_complete(dir: &Path) -> bool {
    FILES
        .iter()
        .all(|file| std::fs::metadata(dir.join(file)).is_ok_and(|m| m.is_file() && m.len() > 0))
}

/// The `speechFallback` reason for the local choice, or `None` when it can run: the engine
/// first (`not_built`), then the model folder (`model_missing`), as the Mac's `chooseSpeech`.
pub fn fallback_reason(
    library: Result<(), LoadError>,
    model_complete: bool,
) -> Option<&'static str> {
    if library.is_err() {
        return Some("not_built");
    }
    if !model_complete {
        return Some("model_missing");
    }
    None
}

/// The model folder as sherpa-onnx can open it (pure). On Windows sherpa-onnx opens its files
/// through narrow `char*` paths, read in the process's ANSI code page, so only an ASCII path
/// reads the same in every code page: the folder itself when it is ASCII, else its 8.3 short
/// form when that is ASCII. `None` when neither is (8.3 names off for that folder): the model
/// then fails to load and says `model_failed`, instead of reading another file.
pub fn narrow_path(long: &str, short: Option<&str>) -> Option<String> {
    if long.is_ascii() {
        return Some(long.to_string());
    }
    short
        .filter(|s| s.is_ascii() && !s.is_empty())
        .map(String::from)
}

/// Half the cores, between 2 and 8, as the Mac: 8 threads decode 20 s of speech in about 1.1 s.
pub fn threads() -> i32 {
    let cores = std::thread::available_parallelism().map_or(4, |n| n.get());
    (cores / 2).clamp(2, 8) as i32
}

/// One display line of at most `max` UTF-16 units (the Mac's `AgentText.line`), cleaned of
/// exactly what the desktop's label reader refuses, so every transcript the recognizers give
/// passes `protocol::encode`. It lives with the reader it must satisfy.
pub use crate::protocol::line;

// ---------------------------------------------------------------------------------------------
// Words

/// What a growing utterance may show before it ends (the Mac's `LocalSpeechWords`). A decode of
/// unfinished audio guesses at the word being spoken, and a stop word in a partial stops the
/// task. So only words two decodes in a row agree on are shown, never the last of them, unless
/// the audio ends in quiet: then the decode stands.
pub struct Words;

impl Words {
    /// Sounds the model writes for a hum or a tone; measured on the Mac.
    pub const HUMS: &[&str] = &[
        "m", "mm", "mmm", "hm", "hmm", "mhm", "mmhmm", "mmhm", "uh", "um", "uhhuh", "ah", "eh",
    ];

    pub fn key(word: &str) -> String {
        word.to_lowercase()
            .chars()
            .filter(|c| c.is_alphanumeric())
            .collect()
    }

    pub fn words(text: &str) -> Vec<&str> {
        text.split([' ', '\n', '\t'])
            .filter(|w| !w.is_empty())
            .collect()
    }

    /// The decode, or nothing when it holds no word: a hum is not a request.
    pub fn spoken(text: &str) -> String {
        let real = Self::words(text).iter().any(|w| {
            let key = Self::key(w);
            !key.is_empty() && !Self::HUMS.contains(&key.as_str())
        });
        if real {
            text.to_string()
        } else {
            String::new()
        }
    }

    /// The text to show for the newest decode.
    pub fn shown(previous: Option<&str>, current: &str, tail_quiet: bool) -> String {
        if tail_quiet {
            return current.to_string();
        }
        let Some(previous) = previous else {
            return String::new();
        };
        let before: Vec<String> = Self::words(previous).iter().map(|w| Self::key(w)).collect();
        let now = Self::words(current);
        let mut agreed = 0;
        while agreed < before.len()
            && agreed < now.len()
            && !before[agreed].is_empty()
            && before[agreed] == Self::key(now[agreed])
        {
            agreed += 1;
        }
        if agreed < 2 {
            return String::new();
        }
        now[..agreed - 1].join(" ")
    }
}

// ---------------------------------------------------------------------------------------------
// Levels

/// Where the sound of a segment is loud and where it is quiet, in 30 ms frames of 16 kHz audio
/// (the Mac's `LocalSpeechLevels`). For pauses, quiet is 20 dB under the loudest frame so far.
/// For the end of a word, it is 20 dB under the speech level: the 4th loudest frame of the last
/// 1.5 s, held while no frame is loud and falling 0.3 dB a frame.
#[derive(Clone, Debug)]
pub struct Levels {
    peak: f32,
    loud_end: usize,
    voice_end: usize,
    recent: Vec<f32>,
    speech: f32,
    levels: Vec<f32>,
    carry: Vec<f32>,
    measured: usize,
}

impl Default for Levels {
    fn default() -> Self {
        Levels {
            peak: -100.0,
            loud_end: 0,
            voice_end: 0,
            recent: Vec::new(),
            speech: -100.0,
            levels: Vec::new(),
            carry: Vec::new(),
            measured: 0,
        }
    }
}

impl Levels {
    pub const FRAME: usize = 480;
    pub const UNDER: f32 = 20.0;
    pub const FLOOR: f32 = -70.0;
    pub const WINDOW: usize = 50;
    pub const RANK: usize = 4;
    pub const DECAY: f32 = 0.3;

    /// The sample just past the last loud frame, 0 before any.
    pub fn loud_end(&self) -> usize {
        self.loud_end
    }

    pub fn add(&mut self, samples: &[f32]) {
        self.carry.extend_from_slice(samples);
        let mut start = 0;
        while self.carry.len() - start >= Self::FRAME {
            let frame = &self.carry[start..start + Self::FRAME];
            let sum: f32 = frame.iter().map(|s| s * s).sum();
            let level = 20.0 * (sum / Self::FRAME as f32).sqrt().max(1e-7).log10();
            self.levels.push(level);
            self.measured += Self::FRAME;
            if level > Self::FLOOR {
                self.peak = self.peak.max(level);
                if level > self.peak - Self::UNDER {
                    self.loud_end = self.measured;
                }
                self.recent.push(level);
                if self.recent.len() > Self::WINDOW {
                    self.recent.remove(0);
                }
                self.speech -= Self::DECAY;
                if self.recent.len() >= Self::RANK {
                    let mut sorted = self.recent.clone();
                    sorted.sort_by(|a, b| b.total_cmp(a));
                    let reference = sorted[Self::RANK - 1];
                    if level > reference.max(self.speech) - Self::UNDER {
                        self.voice_end = self.measured;
                        self.speech = reference;
                    }
                }
            }
            start += Self::FRAME;
        }
        self.carry.drain(..start);
    }

    /// Speech was heard and at least 0.15 s of quiet follows it.
    pub fn tail_quiet(&self) -> bool {
        self.voice_end > 0 && self.measured - self.voice_end >= (0.15 * RATE as f64) as usize
    }

    /// The middle of the longest quiet stretch between `from` and `to` (samples), `None` when
    /// none lasts 150 ms. With `force`, the quietest 150 ms is taken instead.
    pub fn pause(&self, from: usize, to: usize, force: bool) -> Option<usize> {
        let first = from / Self::FRAME;
        let last = self.levels.len().min(to / Self::FRAME);
        if last < first + 5 {
            return None;
        }
        let mut best: Option<(usize, usize)> = None;
        let mut run = 0;
        for index in first..last {
            if self.levels[index] <= self.peak - Self::UNDER {
                run += 1;
                if run > best.map_or(0, |b| b.1) {
                    best = Some((index + 1 - run, run));
                }
            } else {
                run = 0;
            }
        }
        if let Some((start, count)) = best
            && count >= 5
        {
            return Some((start + count / 2) * Self::FRAME);
        }
        if !force {
            return None;
        }
        let (mut lowest, mut at) = (f32::INFINITY, first);
        for index in first..last - 4 {
            let mean = self.levels[index..index + 5].iter().sum::<f32>() / 5.0;
            if mean < lowest {
                lowest = mean;
                at = index;
            }
        }
        Some((at + 2) * Self::FRAME)
    }

    /// The first `count` samples were committed: positions now start after them.
    pub fn drop_front(&mut self, count: usize) {
        let frames = self.levels.len().min(count / Self::FRAME);
        self.levels.drain(..frames);
        self.measured -= frames * Self::FRAME;
        self.loud_end = self.loud_end.saturating_sub(frames * Self::FRAME);
        self.voice_end = self.voice_end.saturating_sub(frames * Self::FRAME);
    }
}

// ---------------------------------------------------------------------------------------------
// Decoding

/// One decode at a time, answered later: a model on its own thread in the helper, a closure in
/// a test.
pub trait Decoder: Send {
    /// Starts decoding `samples` as job `job`. False when a decode runs.
    fn submit(&mut self, job: u64, samples: Vec<f32>) -> bool;
    /// The finished decode, if any: its job and the text, `None` when the model failed.
    fn take(&mut self) -> Option<(u64, Option<String>)>;
}

/// A decode function on a thread of its own, one job at a time.
pub struct DecodeThread {
    jobs: std::sync::mpsc::Sender<(u64, Vec<f32>)>,
    results: std::sync::mpsc::Receiver<(u64, Option<String>)>,
    busy: bool,
}

impl DecodeThread {
    /// `None` when the thread cannot start. It ends when this is dropped.
    pub fn spawn(
        mut decode: impl FnMut(&[f32]) -> Option<String> + Send + 'static,
    ) -> Option<DecodeThread> {
        let (jobs, job_rx) = std::sync::mpsc::channel::<(u64, Vec<f32>)>();
        let (result_tx, results) = std::sync::mpsc::channel();
        std::thread::Builder::new()
            .name("persi-speech-decode".into())
            .spawn(move || {
                for (job, samples) in job_rx {
                    if result_tx.send((job, decode(&samples))).is_err() {
                        break;
                    }
                }
            })
            .ok()?;
        Some(DecodeThread {
            jobs,
            results,
            busy: false,
        })
    }

    /// Waits up to `limit` for the running decode (tests and the opt-in decode check).
    pub fn wait(&mut self, limit: std::time::Duration) -> Option<(u64, Option<String>)> {
        let got = self.results.recv_timeout(limit).ok();
        if got.is_some() {
            self.busy = false;
        }
        got
    }
}

impl Decoder for DecodeThread {
    fn submit(&mut self, job: u64, samples: Vec<f32>) -> bool {
        if self.busy || self.jobs.send((job, samples)).is_err() {
            return false;
        }
        self.busy = true;
        true
    }

    fn take(&mut self) -> Option<(u64, Option<String>)> {
        let got = self.results.try_recv().ok();
        if got.is_some() {
            self.busy = false;
        }
        got
    }
}

/// A new decode job id, unique in this process.
pub fn next_job() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
}

/// What a segment reports.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Report {
    Partial(String),
    Final(String),
    /// The model could not decode: the utterance is a cancel.
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Job {
    Partial,
    Commit(usize),
    Final,
}

/// One utterance's audio in, text out (the Mac's `LocalSpeechSegment`).
#[derive(Debug, Default)]
pub struct LocalSegment {
    samples: Vec<f32>,
    levels: Levels,
    committed: Vec<String>,
    /// The decode running: its job id, kind, sample count and whether the tail was quiet.
    busy: Option<(u64, Job, usize, bool)>,
    ended: bool,
    done: bool,
    /// The newest decode of the uncommitted audio: its text and the samples it covered.
    last: Option<(String, usize)>,
    before: Option<String>,
    decoded_count: usize,
    /// Samples since the last timed partial.
    since_tick: usize,
}

impl LocalSegment {
    /// A partial decode this often while audio arrives (0.3 s).
    pub const EVERY: usize = RATE * 3 / 10;
    /// Speech this long is committed up to a pause.
    pub const COMMIT_AFTER: usize = 5 * RATE;
    pub const COMMIT_FORCE: usize = 9 * RATE;
    /// The longest text a partial or final carries (protocol `MAX_TEXT`).
    pub const MAX_TEXT: usize = 2000;

    pub fn new(preroll: &[f32]) -> LocalSegment {
        let mut segment = LocalSegment::default();
        if !preroll.is_empty() {
            segment.samples.extend_from_slice(preroll);
            segment.levels.add(preroll);
        }
        segment
    }

    pub fn done(&self) -> bool {
        self.done
    }

    /// The decode job this segment waits for.
    pub fn waiting_for(&self) -> Option<u64> {
        self.busy.map(|b| b.0)
    }

    pub fn append(&mut self, fresh: &[f32], decoder: &mut dyn Decoder) {
        if self.done || self.ended || fresh.is_empty() {
            return;
        }
        let was_quiet = self.levels.tail_quiet();
        self.samples.extend_from_slice(fresh);
        self.levels.add(fresh);
        self.since_tick += fresh.len();
        // The word just ended: decode now, not at the next tick.
        if !was_quiet && self.levels.tail_quiet() && self.samples.len() > self.decoded_count {
            self.run(Job::Partial, decoder);
        } else if self.since_tick >= Self::EVERY && self.samples.len() > self.decoded_count {
            self.since_tick = 0;
            self.run(Job::Partial, decoder);
        }
    }

    /// The audio ended: the final follows, now or after the decode that runs.
    pub fn end_audio(&mut self, decoder: &mut dyn Decoder) -> Vec<Report> {
        if self.done || self.ended {
            return Vec::new();
        }
        self.ended = true;
        if self.busy.is_none() {
            return self.finish(decoder);
        }
        Vec::new()
    }

    /// Work still owed runs once the decoder takes it: the final after the audio ended, or a
    /// partial for a word that ended while another decode ran.
    pub fn pump(&mut self, decoder: &mut dyn Decoder) -> Vec<Report> {
        if self.done || self.busy.is_some() {
            return Vec::new();
        }
        if self.ended {
            return self.finish(decoder);
        }
        if self.samples.len() > self.decoded_count && self.levels.tail_quiet() {
            self.run(Job::Partial, decoder);
        }
        Vec::new()
    }

    /// Nothing more is reported.
    pub fn cancel(&mut self) {
        self.done = true;
        self.busy = None;
    }

    fn run(&mut self, job: Job, decoder: &mut dyn Decoder) {
        if self.busy.is_some() || self.done {
            return;
        }
        let audio = match job {
            Job::Commit(cut) => self.samples[..cut].to_vec(),
            _ => self.samples.clone(),
        };
        let count = audio.len();
        let quiet = self.levels.tail_quiet();
        let id = next_job();
        if decoder.submit(id, audio) {
            self.busy = Some((id, job, count, quiet));
        }
    }

    /// A decode this segment waited for came back.
    pub fn decoded(
        &mut self,
        job: u64,
        text: Option<String>,
        decoder: &mut dyn Decoder,
    ) -> Vec<Report> {
        let Some((id, kind, count, quiet)) = self.busy else {
            return Vec::new();
        };
        if id != job {
            return Vec::new();
        }
        self.busy = None;
        if self.done {
            return Vec::new();
        }
        let Some(text) = text else {
            self.done = true;
            return vec![Report::Failed];
        };
        let mut out = Vec::new();
        match kind {
            Job::Final => return vec![self.deliver(&text)],
            Job::Commit(cut) => {
                if !text.is_empty() {
                    self.committed.push(text);
                }
                self.samples.drain(..cut);
                self.levels.drop_front(cut);
                self.last = None;
                self.before = None;
                self.decoded_count = 0;
            }
            Job::Partial => {
                self.decoded_count = count;
                let shown = Words::shown(self.before.as_deref(), &text, quiet);
                self.before = Some(text.clone());
                self.last = Some((text, count));
                if !self.ended && !shown.is_empty() {
                    out.push(Report::Partial(self.joined(&shown)));
                }
            }
        }
        if self.ended {
            out.extend(self.finish(decoder));
            return out;
        }
        let n = self.samples.len();
        if n >= Self::COMMIT_AFTER
            && let Some(cut) = self
                .levels
                .pause(2 * RATE, n - RATE, n >= Self::COMMIT_FORCE)
                .filter(|cut| *cut > 0 && *cut <= n)
        {
            self.run(Job::Commit(cut), decoder);
        } else if n > self.decoded_count && self.levels.tail_quiet() {
            self.run(Job::Partial, decoder);
        }
        out
    }

    /// The last decode heard every sound of the segment, so its text is the final.
    fn finish(&mut self, decoder: &mut dyn Decoder) -> Vec<Report> {
        let heard_all = self.last.as_ref().is_some_and(|(_, count)| {
            *count >= self.samples.len().min(self.levels.loud_end() + 1600)
        });
        if heard_all && let Some((text, _)) = self.last.clone() {
            return vec![self.deliver(&text)];
        }
        // A decoder that is busy (another utterance) or still loading takes it later
        // (`pump`); one that never does leaves the utterance to expire as a cancel.
        self.run(Job::Final, decoder);
        Vec::new()
    }

    fn joined(&self, tail: &str) -> String {
        let all: Vec<&str> = self
            .committed
            .iter()
            .map(String::as_str)
            .chain(std::iter::once(tail))
            .filter(|t| !t.is_empty())
            .collect();
        line(&all.join(" "), Self::MAX_TEXT)
    }

    fn deliver(&mut self, text: &str) -> Report {
        self.done = true;
        Report::Final(self.joined(text))
    }
}

// ---------------------------------------------------------------------------------------------
// The C API of sherpa-onnx v2.0.4, declared by hand (speech-libs/notes.md section 2)

#[repr(C)]
#[derive(Clone, Copy)]
pub struct FeatureConfig {
    pub sample_rate: i32,
    pub feature_dim: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct TransducerConfig {
    pub encoder: *const c_char,
    pub decoder: *const c_char,
    pub joiner: *const c_char,
}

/// A config of one model path (`paraformer`, `nemo_ctc`, `tdnn`, `dolphin` and the like).
#[repr(C)]
#[derive(Clone, Copy)]
pub struct OneModel {
    pub model: *const c_char,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct WhisperConfig {
    pub encoder: *const c_char,
    pub decoder: *const c_char,
    pub language: *const c_char,
    pub task: *const c_char,
    pub tail_paddings: i32,
    pub enable_token_timestamps: i32,
    pub enable_segment_timestamps: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct SenseVoiceConfig {
    pub model: *const c_char,
    pub language: *const c_char,
    pub use_itn: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct MoonshineConfig {
    pub preprocessor: *const c_char,
    pub encoder: *const c_char,
    pub uncached_decoder: *const c_char,
    pub cached_decoder: *const c_char,
    pub merged_decoder: *const c_char,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct EncoderDecoderConfig {
    pub encoder: *const c_char,
    pub decoder: *const c_char,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct CanaryConfig {
    pub encoder: *const c_char,
    pub decoder: *const c_char,
    pub src_lang: *const c_char,
    pub tgt_lang: *const c_char,
    pub use_pnc: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct FunAsrNanoConfig {
    pub encoder_adaptor: *const c_char,
    pub llm: *const c_char,
    pub embedding: *const c_char,
    pub tokenizer: *const c_char,
    pub system_prompt: *const c_char,
    pub user_prompt: *const c_char,
    pub max_new_tokens: i32,
    pub temperature: f32,
    pub top_p: f32,
    pub seed: i32,
    pub language: *const c_char,
    pub itn: i32,
    pub hotwords: *const c_char,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Qwen3AsrConfig {
    pub conv_frontend: *const c_char,
    pub encoder: *const c_char,
    pub decoder: *const c_char,
    pub tokenizer: *const c_char,
    pub max_total_len: i32,
    pub max_new_tokens: i32,
    pub temperature: f32,
    pub top_p: f32,
    pub seed: i32,
    pub hotwords: *const c_char,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct CohereTranscribeConfig {
    pub encoder: *const c_char,
    pub decoder: *const c_char,
    pub language: *const c_char,
    pub use_punct: i32,
    pub use_itn: i32,
}

/// `SherpaOnnxOfflineModelConfig`, 520 bytes.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct OfflineModelConfig {
    pub transducer: TransducerConfig,
    pub paraformer: OneModel,
    pub nemo_ctc: OneModel,
    pub whisper: WhisperConfig,
    pub tdnn: OneModel,
    pub tokens: *const c_char,
    pub num_threads: i32,
    pub debug: i32,
    pub provider: *const c_char,
    pub model_type: *const c_char,
    pub modeling_unit: *const c_char,
    pub bpe_vocab: *const c_char,
    pub telespeech_ctc: *const c_char,
    pub sense_voice: SenseVoiceConfig,
    pub moonshine: MoonshineConfig,
    pub fire_red_asr: EncoderDecoderConfig,
    pub dolphin: OneModel,
    pub zipformer_ctc: OneModel,
    pub canary: CanaryConfig,
    pub wenet_ctc: OneModel,
    pub omnilingual: OneModel,
    pub medasr: OneModel,
    pub funasr_nano: FunAsrNanoConfig,
    pub fire_red_asr_ctc: OneModel,
    pub qwen3_asr: Qwen3AsrConfig,
    pub cohere_transcribe: CohereTranscribeConfig,
    pub w2v_bert_ctc: OneModel,
    /// `{ model_dir }`.
    pub kaldi: OneModel,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct LmConfig {
    pub model: *const c_char,
    pub scale: f32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct HomophoneReplacerConfig {
    pub dict_dir: *const c_char,
    pub lexicon: *const c_char,
    pub rule_fsts: *const c_char,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct CtcFstDecoderConfig {
    pub graph: *const c_char,
    pub max_active: i32,
}

/// `SherpaOnnxOfflineRecognizerConfig`, 640 bytes. A null pointer means "unset" to the library,
/// so it starts all zero, as the Mac's `memset`.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct OfflineRecognizerConfig {
    pub feat_config: FeatureConfig,
    pub model_config: OfflineModelConfig,
    pub lm_config: LmConfig,
    pub decoding_method: *const c_char,
    pub max_active_paths: i32,
    pub hotwords_file: *const c_char,
    pub hotwords_score: f32,
    pub rule_fsts: *const c_char,
    pub rule_fars: *const c_char,
    pub blank_penalty: f32,
    pub hr: HomophoneReplacerConfig,
    pub ctc_fst_decoder_config: CtcFstDecoderConfig,
}

impl OfflineRecognizerConfig {
    /// Every field zero: null pointers and zero numbers.
    pub fn zeroed() -> OfflineRecognizerConfig {
        // SAFETY: every field is a raw pointer, an i32 or an f32, for which all-zero bits are a
        // valid value (null, 0, 0.0).
        unsafe { std::mem::MaybeUninit::<OfflineRecognizerConfig>::zeroed().assume_init() }
    }
}

/// The first field of `SherpaOnnxOfflineRecognizerResult` (128 bytes, allocated by the library
/// and only read through its pointer): `text`.
#[repr(C)]
pub struct OfflineRecognizerResultText {
    pub text: *const c_char,
}

// The layout the v2.0.4 DLL reads (speech-libs layouts.txt, clang for Windows x64 and arm64).
#[cfg(target_pointer_width = "64")]
const _: () = {
    use std::mem::{offset_of, size_of};
    type M = OfflineModelConfig;
    type R = OfflineRecognizerConfig;
    assert!(size_of::<M>() == 520);
    assert!(size_of::<R>() == 640);
    assert!(std::mem::align_of::<R>() == 8);
    let model = [
        offset_of!(M, transducer),
        offset_of!(M, paraformer),
        offset_of!(M, nemo_ctc),
        offset_of!(M, whisper),
        offset_of!(M, tdnn),
        offset_of!(M, tokens),
        offset_of!(M, num_threads),
        offset_of!(M, debug),
        offset_of!(M, provider),
        offset_of!(M, model_type),
        offset_of!(M, modeling_unit),
        offset_of!(M, bpe_vocab),
        offset_of!(M, telespeech_ctc),
        offset_of!(M, sense_voice),
        offset_of!(M, moonshine),
        offset_of!(M, fire_red_asr),
        offset_of!(M, dolphin),
        offset_of!(M, zipformer_ctc),
        offset_of!(M, canary),
        offset_of!(M, wenet_ctc),
        offset_of!(M, omnilingual),
        offset_of!(M, medasr),
        offset_of!(M, funasr_nano),
        offset_of!(M, fire_red_asr_ctc),
        offset_of!(M, qwen3_asr),
        offset_of!(M, cohere_transcribe),
        offset_of!(M, w2v_bert_ctc),
        offset_of!(M, kaldi),
    ];
    let model_want = [
        0, 24, 32, 40, 88, 96, 104, 108, 112, 120, 128, 136, 144, 152, 176, 216, 232, 240, 248,
        288, 296, 304, 312, 400, 408, 472, 504, 512,
    ];
    let mut i = 0;
    while i < model.len() {
        assert!(model[i] == model_want[i]);
        i += 1;
    }
    let recognizer = [
        offset_of!(R, feat_config),
        offset_of!(R, model_config),
        offset_of!(R, lm_config),
        offset_of!(R, decoding_method),
        offset_of!(R, max_active_paths),
        offset_of!(R, hotwords_file),
        offset_of!(R, hotwords_score),
        offset_of!(R, rule_fsts),
        offset_of!(R, rule_fars),
        offset_of!(R, blank_penalty),
        offset_of!(R, hr),
        offset_of!(R, ctc_fst_decoder_config),
    ];
    let recognizer_want = [0, 8, 528, 544, 552, 560, 568, 576, 584, 592, 600, 624];
    let mut j = 0;
    while j < recognizer.len() {
        assert!(recognizer[j] == recognizer_want[j]);
        j += 1;
    }
    // The fields the helper sets, by their offset from the start of the recognizer config.
    assert!(offset_of!(R, model_config) + offset_of!(M, tokens) == 104);
    assert!(offset_of!(R, model_config) + offset_of!(M, model_type) == 128);
    assert!(offset_of!(OfflineRecognizerResultText, text) == 0);
};

/// The functions of the C API the helper calls.
pub type CreateRecognizer = unsafe extern "C" fn(*const OfflineRecognizerConfig) -> *const c_void;
pub type DestroyRecognizer = unsafe extern "C" fn(*const c_void);
pub type CreateStream = unsafe extern "C" fn(*const c_void) -> *const c_void;
pub type DestroyStream = unsafe extern "C" fn(*const c_void);
pub type AcceptWaveform = unsafe extern "C" fn(*const c_void, i32, *const f32, i32);
pub type DecodeStream = unsafe extern "C" fn(*const c_void, *const c_void);
pub type GetResult = unsafe extern "C" fn(*const c_void) -> *const OfflineRecognizerResultText;
pub type DestroyResult = unsafe extern "C" fn(*const OfflineRecognizerResultText);
pub type VersionStr = unsafe extern "C" fn() -> *const c_char;

/// The library state of the local model, as the hello probe and the loader see it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    /// Nothing asked for it yet.
    Idle,
    Loading,
    Ready,
    Failed,
}

/// Whether the library beside the helper loads and answers [`VERSION`]. Off Windows it never
/// does.
#[cfg(not(windows))]
pub fn library() -> Result<(), LoadError> {
    Err(LoadError::NotWindows)
}

#[cfg(not(windows))]
pub fn status() -> Status {
    Status::Idle
}

/// Whether both DLLs are beside the helper, without loading them. Off Windows they never are.
#[cfg(not(windows))]
pub fn library_present() -> Result<(), LoadError> {
    Err(LoadError::NotWindows)
}

#[cfg(windows)]
pub use self::win::{Library, Recognizer, library, library_present, prepare, recognizer, status};

#[cfg(windows)]
mod win {
    use super::{
        AcceptWaveform, CreateRecognizer, CreateStream, DLLS, DecodeStream, DestroyRecognizer,
        DestroyResult, DestroyStream, FILES, GetResult, LoadError, OfflineRecognizerConfig, Status,
        VERSION, VersionStr, Words,
    };
    use std::ffi::{CStr, CString, c_void};
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Condvar, Mutex, OnceLock};
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::{FreeLibrary, HMODULE};
    use windows::Win32::System::LibraryLoader::{
        GetProcAddress, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32,
        LoadLibraryExW,
    };
    use windows::core::{PCSTR, PCWSTR};

    // The C API is called through `extern "C"` pointers made from GetProcAddress's
    // `extern "system"` one, and its structs are laid out for 64-bit pointers: one convention and
    // one layout on x64 and arm64, the only Windows targets this helper builds for. On 32-bit x86
    // the two conventions differ, so it does not build there at all.
    #[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
    compile_error!("the sherpa-onnx loader is written for 64-bit Windows (x64 and arm64) only");

    /// A DLL this load took a count on. The count is given back unless the load succeeds, so a
    /// refused version or a missing export leaves nothing of it in the process; a library that
    /// loads is never unloaded.
    struct Loaded(HMODULE);

    impl Loaded {
        fn keep(self) {
            std::mem::forget(self);
        }
    }

    impl Drop for Loaded {
        fn drop(&mut self) {
            // SAFETY: a module LoadLibraryExW gave this load, freed once, before any of its
            // functions was kept.
            let _ = unsafe { FreeLibrary(self.0) };
        }
    }

    /// The sherpa-onnx C API, loaded from one folder. Never unloaded.
    pub struct Library {
        create: CreateRecognizer,
        destroy: DestroyRecognizer,
        create_stream: CreateStream,
        destroy_stream: DestroyStream,
        accept: AcceptWaveform,
        decode: DecodeStream,
        result: GetResult,
        destroy_result: DestroyResult,
    }

    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain([0]).collect()
    }

    /// Loads one DLL by its full path; its own dependencies come from its folder or System32.
    fn load_dll(path: &Path) -> Result<Loaded, LoadError> {
        if !path.is_absolute() || !path.is_file() {
            return Err(LoadError::Missing);
        }
        let name = wide(path);
        // SAFETY: a NUL-terminated absolute path that lives through the call.
        unsafe {
            LoadLibraryExW(
                PCWSTR(name.as_ptr()),
                None,
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
            )
        }
        .map(Loaded)
        .map_err(|_| LoadError::Missing)
    }

    impl Library {
        /// Loads `onnxruntime.dll`, then `sherpa-onnx-c-api.dll`, from `dir` (absolute), and
        /// refuses any version but [`VERSION`]. A refusal unloads both again, the API first.
        pub fn load(dir: &Path) -> Result<Library, LoadError> {
            let runtime = load_dll(&dir.join(DLLS[0]))?;
            let api = load_dll(&dir.join(DLLS[1]))?;
            // SAFETY: each name is a NUL-terminated literal, and each pointer GetProcAddress
            // gives is the export of that name, whose C signature at v2.0.4 is the type it is
            // turned into (speech-libs/notes.md section 2); "system" and "C" are one convention
            // on the 64-bit targets this builds for (the compile_error above). The version is
            // checked before any struct is handed over.
            let library = unsafe {
                macro_rules! symbol {
                    ($name:literal, $ty:ty) => {{
                        let f = GetProcAddress(api.0, PCSTR(concat!($name, "\0").as_ptr()))
                            .ok_or(LoadError::Symbol)?;
                        std::mem::transmute::<unsafe extern "system" fn() -> isize, $ty>(f)
                    }};
                }
                let version: VersionStr = symbol!("SherpaOnnxGetVersionStr", VersionStr);
                let answered = version();
                if answered.is_null() || CStr::from_ptr(answered).to_bytes() != VERSION.as_bytes() {
                    return Err(LoadError::Version);
                }
                Library {
                    create: symbol!("SherpaOnnxCreateOfflineRecognizer", CreateRecognizer),
                    destroy: symbol!("SherpaOnnxDestroyOfflineRecognizer", DestroyRecognizer),
                    create_stream: symbol!("SherpaOnnxCreateOfflineStream", CreateStream),
                    destroy_stream: symbol!("SherpaOnnxDestroyOfflineStream", DestroyStream),
                    accept: symbol!("SherpaOnnxAcceptWaveformOffline", AcceptWaveform),
                    decode: symbol!("SherpaOnnxDecodeOfflineStream", DecodeStream),
                    result: symbol!("SherpaOnnxGetOfflineStreamResult", GetResult),
                    destroy_result: symbol!(
                        "SherpaOnnxDestroyOfflineRecognizerResult",
                        DestroyResult
                    ),
                }
            };
            // The functions above point into both DLLs from now on.
            api.keep();
            runtime.keep();
            Ok(library)
        }
    }

    /// The 8.3 short form of an existing path, when Windows has one.
    fn short_path(path: &Path) -> Option<String> {
        use windows::Win32::Storage::FileSystem::GetShortPathNameW;
        let long = wide(path);
        // SAFETY: a NUL-terminated path; the first call asks for the length, the second fills a
        // buffer of that length, which outlives the call.
        unsafe {
            let need = GetShortPathNameW(PCWSTR(long.as_ptr()), None);
            if need == 0 {
                return None;
            }
            let mut buffer = vec![0u16; need as usize];
            let got = GetShortPathNameW(PCWSTR(long.as_ptr()), Some(&mut buffer));
            if got == 0 || got as usize >= buffer.len() {
                return None;
            }
            String::from_utf16(&buffer[..got as usize]).ok()
        }
    }

    /// The helper's own folder, where packaging puts the DLLs.
    fn own_folder() -> Option<PathBuf> {
        std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(Path::to_path_buf))
    }

    static LIBRARY: OnceLock<Result<Arc<Library>, LoadError>> = OnceLock::new();

    fn shared_library() -> Result<Arc<Library>, LoadError> {
        LIBRARY
            .get_or_init(|| {
                let dir = own_folder().ok_or(LoadError::Missing)?;
                Library::load(&dir).map(Arc::new)
            })
            .clone()
    }

    /// Whether the library beside the helper loads and answers [`VERSION`]. Loaded once.
    pub fn library() -> Result<(), LoadError> {
        shared_library().map(|_| ())
    }

    /// Whether both DLLs are beside the helper, without loading them.
    pub fn library_present() -> Result<(), LoadError> {
        let dir = own_folder().ok_or(LoadError::Missing)?;
        if DLLS.iter().all(|dll| dir.join(dll).is_file()) {
            Ok(())
        } else {
            Err(LoadError::Missing)
        }
    }

    /// One loaded model. Decodes one stream at a time (the decode thread owns the calls).
    pub struct Recognizer {
        library: Arc<Library>,
        ptr: *const c_void,
    }

    // SAFETY: the recognizer is used from one thread at a time (the decode thread, or the
    // loader before it hands it over); sherpa-onnx keeps no thread affinity.
    unsafe impl Send for Recognizer {}
    // SAFETY: `decode` holds a process-wide lock, so the library never sees two calls on one
    // recognizer at once; creation and destruction are not shared.
    unsafe impl Sync for Recognizer {}

    impl Recognizer {
        /// Loads the model in `dir` (about a second or two). `None` when it does not load.
        pub fn create(library: Arc<Library>, dir: &Path, threads: i32) -> Option<Recognizer> {
            // An account name like `Jörg` puts non-ASCII in the folder (super::narrow_path).
            let folder = super::narrow_path(dir.to_str()?, short_path(dir).as_deref())?;
            let folder = PathBuf::from(folder);
            let path = |file: &str| -> Option<CString> {
                CString::new(folder.join(file).to_str()?.as_bytes()).ok()
            };
            let encoder = path(FILES[0])?;
            let decoder = path(FILES[1])?;
            let joiner = path(FILES[2])?;
            let tokens = path(FILES[3])?;
            let model_type = c"nemo_transducer";
            let provider = c"cpu";
            let method = c"greedy_search";
            let mut config = OfflineRecognizerConfig::zeroed();
            config.feat_config.sample_rate = 16_000;
            config.feat_config.feature_dim = 80;
            config.model_config.transducer.encoder = encoder.as_ptr();
            config.model_config.transducer.decoder = decoder.as_ptr();
            config.model_config.transducer.joiner = joiner.as_ptr();
            config.model_config.tokens = tokens.as_ptr();
            config.model_config.model_type = model_type.as_ptr();
            config.model_config.provider = provider.as_ptr();
            config.model_config.num_threads = threads;
            config.decoding_method = method.as_ptr();
            // SAFETY: the config matches the v2.0.4 layout (checked at compile time and by the
            // version at load), and every string it points to lives through the call.
            let ptr = unsafe { (library.create)(&config) };
            (!ptr.is_null()).then_some(Recognizer { library, ptr })
        }

        /// The words in `samples` (16 kHz mono), a hum or silence as empty text.
        pub fn decode(&self, samples: &[f32]) -> String {
            if samples.is_empty() {
                return String::new();
            }
            let lib = &self.library;
            // One decode at a time in this process, whichever thread asks.
            static DECODING: Mutex<()> = Mutex::new(());
            let _one = DECODING.lock().unwrap_or_else(|e| e.into_inner());
            // SAFETY: the recognizer is live; the stream and result are the library's own and
            // are destroyed with its own functions (each DLL has its own heap), once each.
            unsafe {
                let stream = (lib.create_stream)(self.ptr);
                if stream.is_null() {
                    return String::new();
                }
                (lib.accept)(stream, 16_000, samples.as_ptr(), samples.len() as i32);
                (lib.decode)(self.ptr, stream);
                let result = (lib.result)(stream);
                let text = if result.is_null() || (*result).text.is_null() {
                    String::new()
                } else {
                    CStr::from_ptr((*result).text)
                        .to_string_lossy()
                        .trim()
                        .to_string()
                };
                if !result.is_null() {
                    (lib.destroy_result)(result);
                }
                (lib.destroy_stream)(stream);
                Words::spoken(&text)
            }
        }
    }

    impl Drop for Recognizer {
        fn drop(&mut self) {
            // SAFETY: created by this library, destroyed once.
            unsafe { (self.library.destroy)(self.ptr) };
        }
    }

    struct Model {
        dir: String,
        status: Status,
        recognizer: Option<Arc<Recognizer>>,
        /// The newest load's number: only that load sets the status and speaks of a failure.
        load: u64,
    }

    static MODEL: Mutex<Model> = Mutex::new(Model {
        dir: String::new(),
        status: Status::Idle,
        recognizer: None,
        load: 0,
    });
    static CHANGED: Condvar = Condvar::new();

    fn model() -> std::sync::MutexGuard<'static, Model> {
        MODEL.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Where the model of `dir` is.
    pub fn status() -> Status {
        model().status
    }

    /// Loads the model of `dir` ahead of the first words, on a thread of its own, unless it is
    /// loaded or loading already. `failed` runs once when this load fails: on the loader's
    /// thread, or here when that thread cannot start. A load a newer one replaced says nothing,
    /// since its model is no longer the one asked for.
    pub fn prepare(dir: &str, failed: impl FnOnce() + Send + 'static) {
        let load = {
            let mut m = model();
            if m.dir == dir && m.status != Status::Idle {
                return;
            }
            m.dir = dir.to_string();
            m.status = Status::Loading;
            m.recognizer = None;
            m.load += 1;
            m.load
        };
        // Held outside the thread too, so a load that cannot start still says `model_failed`.
        let failed = Arc::new(Mutex::new(Some(failed)));
        let report = failed.clone();
        // The status of this load, unless a newer one replaced it. True when it is current.
        let settle = move |loaded: Option<Recognizer>| -> bool {
            let ok = loaded.is_some();
            let current = {
                let mut m = model();
                let current = m.load == load;
                if current {
                    m.status = if ok { Status::Ready } else { Status::Failed };
                    m.recognizer = loaded.map(Arc::new);
                }
                current
            };
            CHANGED.notify_all();
            current
        };
        fn say<F: FnOnce()>(failed: &Mutex<Option<F>>) {
            let taken = failed.lock().unwrap_or_else(|e| e.into_inner()).take();
            if let Some(failed) = taken {
                failed();
            }
        }
        let dir = dir.to_string();
        let spawned = std::thread::Builder::new()
            .name("persi-speech-load".into())
            .spawn(move || {
                let loaded = shared_library()
                    .ok()
                    .and_then(|lib| Recognizer::create(lib, Path::new(&dir), super::threads()));
                let ok = loaded.is_some();
                if settle(loaded) && !ok {
                    say(&report);
                }
            });
        if spawned.is_err() && settle(None) {
            say(&failed);
        }
    }

    /// The loaded model, waiting up to `limit` while it loads. `None` when it failed, was never
    /// asked for, or is still loading after `limit`.
    pub fn recognizer(limit: Duration) -> Option<Arc<Recognizer>> {
        let deadline = Instant::now() + limit;
        let mut m = model();
        loop {
            match m.status {
                Status::Ready => return m.recognizer.clone(),
                Status::Loading => {
                    let left = deadline.checked_duration_since(Instant::now())?;
                    m = CHANGED
                        .wait_timeout(m, left)
                        .unwrap_or_else(|e| e.into_inner())
                        .0;
                }
                Status::Idle | Status::Failed => return None,
            }
        }
    }
}
