//! Microphone capture (design section 10): WASAPI in shared mode, event driven, on a
//! single-threaded apartment of its own ("the first use of IAudioClient ... should be on the STA
//! thread"), resampled here to 16 kHz mono `f32` for the recognizers.
//!
//! - [`Resampler`] turns the device's mix format (any rate, any channel count) into 16 kHz mono
//!   with a windowed-sinc filter, so a 48 kHz device loses nothing below 7 kHz and folds nothing
//!   above 8 kHz back into speech. The cloud path uses it again for 24 kHz.
//! - [`MicWatch`] is the Mac's fix 11: while listening, no buffer for 2 s makes the microphone
//!   silent (`mic` event `silent`), and the next buffer makes it flow again.
//! - [`permission`] is the `microphone` permission as design 7.1 derives it: `missing` before the
//!   first try, `granted` once a capture opened and delivered a buffer, `denied` after an access
//!   error. Windows has one switch for every desktop app, "Let desktop apps access your
//!   microphone", and no prompt.
//!
//! The pure parts build and are tested on every OS; the WASAPI calls are in the `win` part.

/// The hello capabilities this module serves. speech/mod.rs names what speech serves as a whole
/// (dispatch.rs reads only `speech::CAPABILITIES`), so this stays empty.
pub const CAPABILITIES: &[&str] = &[];

/// The rate every recognizer here takes.
pub const RATE: u32 = 16_000;
/// One chunk the capture hands on: 20 ms at 16 kHz, close to the Mac's 1024-frame tap.
pub const CHUNK: usize = 320;

// ---------------------------------------------------------------------------------------------
// Resampling

/// The kernel's half width, in output-rate samples: 16 either side.
const HALF_TAPS: f64 = 16.0;
/// The pass band ends at 45 % of the lower of the two rates, below its Nyquist frequency.
const CUTOFF: f64 = 0.45;
/// Kernel table steps per output-rate sample.
const TABLE_STEPS: f64 = 64.0;

/// Any rate and channel count to one channel at another rate: each output sample is the
/// band-limited (windowed sinc, Blackman window) interpolation of the input at its own time.
/// Channels are averaged first. State carries across calls, so a stream cut into buffers of any
/// size gives the same samples as one call.
#[derive(Clone, Debug)]
pub struct Resampler {
    channels: usize,
    /// Input samples per output sample.
    step: f64,
    /// `min(1, out / in)`: kernel distances are scaled by it when downsampling.
    scale: f64,
    /// The kernel's half width in input samples.
    half: f64,
    table: Vec<f32>,
    /// Mono input from absolute index `start` on.
    history: Vec<f32>,
    start: i64,
    /// Output samples made so far.
    made: u64,
}

impl Resampler {
    /// `None` for a zero rate or no channel.
    pub fn new(input_rate: u32, output_rate: u32, channels: usize) -> Option<Resampler> {
        if input_rate == 0 || output_rate == 0 || channels == 0 {
            return None;
        }
        let step = f64::from(input_rate) / f64::from(output_rate);
        let scale = (1.0 / step).min(1.0);
        let entries = (HALF_TAPS * TABLE_STEPS) as usize + 2;
        let table = (0..entries)
            .map(|i| kernel(i as f64 / TABLE_STEPS) as f32)
            .collect();
        Some(Resampler {
            channels,
            step,
            scale,
            half: HALF_TAPS / scale,
            table,
            history: Vec::new(),
            start: 0,
            made: 0,
        })
    }

    /// The kernel at `u` output-rate samples from the centre, from the table.
    fn weight(&self, u: f64) -> f64 {
        let at = u.abs() * TABLE_STEPS;
        let i = at as usize;
        if i + 1 >= self.table.len() {
            return 0.0;
        }
        let frac = at - i as f64;
        f64::from(self.table[i]) * (1.0 - frac) + f64::from(self.table[i + 1]) * frac
    }

    /// Interleaved input in, mono output at the new rate out. A trailing partial frame is
    /// ignored (WASAPI hands whole frames).
    pub fn push(&mut self, interleaved: &[f32]) -> Vec<f32> {
        let ch = self.channels;
        self.history.extend(
            interleaved
                .chunks_exact(ch)
                .map(|frame| frame.iter().sum::<f32>() / ch as f32),
        );
        let end = self.start + self.history.len() as i64;
        let mut out = Vec::new();
        loop {
            let t = self.made as f64 * self.step;
            let hi = (t + self.half).floor() as i64;
            if hi >= end {
                break;
            }
            let lo = (t - self.half).ceil() as i64;
            let (mut acc, mut total) = (0.0f64, 0.0f64);
            for k in lo..=hi {
                let w = self.weight((t - k as f64) * self.scale);
                // Before the first sample the input is silence.
                if k >= self.start {
                    acc += f64::from(self.history[(k - self.start) as usize]) * w;
                }
                total += w;
            }
            out.push(if total.abs() > 1e-9 {
                (acc / total) as f32
            } else {
                0.0
            });
            self.made += 1;
        }
        let next = (self.made as f64 * self.step - self.half).ceil() as i64;
        if next > self.start {
            let drop = ((next - self.start) as usize).min(self.history.len());
            self.history.drain(..drop);
            self.start += drop as i64;
        }
        out
    }

    /// The samples still held for the kernel's right half, at the end of a stream: the input
    /// goes on as silence until every input sample has its output.
    pub fn flush(&mut self) -> Vec<f32> {
        let pad = (self.half.ceil() as usize + 1) * self.channels;
        let out = self.push(&vec![0.0; pad]);
        self.history.clear();
        self.start = 0;
        self.made = 0;
        out
    }
}

/// The windowed sinc at `u` output-rate samples: cut off at [`CUTOFF`], Blackman window over
/// [`HALF_TAPS`].
fn kernel(u: f64) -> f64 {
    use std::f64::consts::PI;
    if u.abs() >= HALF_TAPS {
        return 0.0;
    }
    let x = 2.0 * CUTOFF * u;
    let sinc = if x.abs() < 1e-12 {
        1.0
    } else {
        (PI * x).sin() / (PI * x)
    };
    let r = u / HALF_TAPS;
    let window = 0.42 + 0.5 * (PI * r).cos() + 0.08 * (2.0 * PI * r).cos();
    2.0 * CUTOFF * sinc * window
}

// ---------------------------------------------------------------------------------------------
// Sample formats

/// How the device's mix format stores one sample.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SampleFormat {
    F32,
    I16,
    /// Packed 24-bit little-endian.
    I24,
    /// 32-bit integer, also 24 valid bits left-justified in 32.
    I32,
}

/// The sample format of a mix format: `float` for IEEE float (tag 3, or the extensible float
/// subtype), `container` the bits each sample takes. `None` for a format this helper cannot read.
pub fn sample_format(float: bool, container: u16) -> Option<SampleFormat> {
    match (float, container) {
        (true, 32) => Some(SampleFormat::F32),
        (false, 16) => Some(SampleFormat::I16),
        (false, 24) => Some(SampleFormat::I24),
        (false, 32) => Some(SampleFormat::I32),
        _ => None,
    }
}

/// `WAVE_FORMAT_PCM`, `WAVE_FORMAT_IEEE_FLOAT` and `WAVE_FORMAT_EXTENSIBLE`.
pub const TAG_PCM: u16 = 1;
pub const TAG_FLOAT: u16 = 3;
pub const TAG_EXTENSIBLE: u16 = 0xFFFE;
/// `KSDATAFORMAT_SUBTYPE_PCM` and `KSDATAFORMAT_SUBTYPE_IEEE_FLOAT`.
pub const SUBTYPE_PCM: u128 = 0x00000001_0000_0010_8000_00aa00389b71;
pub const SUBTYPE_FLOAT: u128 = 0x00000003_0000_0010_8000_00aa00389b71;

/// How a mix format's frames read (pure): its channels, the bytes of one frame and the sample
/// format. Only integer PCM and IEEE float are read, given by their tag or, for
/// `WAVE_FORMAT_EXTENSIBLE`, by the subtype `sub` (`None` when the extensible part is missing).
/// `None` for anything else (A-law, mu-law, a compressed or pass-through format would read as
/// noise) and for a frame that is not whole samples.
pub fn mix_format(
    tag: u16,
    sub: Option<u128>,
    channels: u16,
    block_align: u16,
) -> Option<(usize, usize, SampleFormat)> {
    let float = match (tag, sub) {
        (TAG_PCM, _) => false,
        (TAG_FLOAT, _) => true,
        (TAG_EXTENSIBLE, Some(SUBTYPE_PCM)) => false,
        (TAG_EXTENSIBLE, Some(SUBTYPE_FLOAT)) => true,
        _ => return None,
    };
    if channels == 0 || block_align == 0 || block_align % channels != 0 {
        return None;
    }
    let container = (block_align / channels).checked_mul(8)?;
    let format = sample_format(float, container)?;
    Some((usize::from(channels), usize::from(block_align), format))
}

/// Raw little-endian samples as `f32` in -1..1.
pub fn to_f32(data: &[u8], format: SampleFormat) -> Vec<f32> {
    match format {
        SampleFormat::F32 => data
            .chunks_exact(4)
            .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
            .collect(),
        SampleFormat::I16 => data
            .chunks_exact(2)
            .map(|b| f32::from(i16::from_le_bytes([b[0], b[1]])) / 32_768.0)
            .collect(),
        SampleFormat::I24 => data
            .chunks_exact(3)
            .map(|b| (i32::from_le_bytes([0, b[0], b[1], b[2]]) >> 8) as f32 / 8_388_608.0)
            .collect(),
        SampleFormat::I32 => data
            .chunks_exact(4)
            .map(|b| i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f32 / 2_147_483_648.0)
            .collect(),
    }
}

/// The RMS level of `samples` in dBFS; -100 for none or digital silence.
pub fn level_db(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return -100.0;
    }
    let sum: f32 = samples.iter().map(|s| s * s).sum();
    let rms = (sum / samples.len() as f32).sqrt();
    if rms <= 1e-5 {
        return -100.0;
    }
    (20.0 * rms.log10()).max(-100.0)
}

// ---------------------------------------------------------------------------------------------
// Buffers that stop

/// Fix 11 of the Mac helper: whether microphone buffers still arrive while listening. Silent
/// after [`MicWatch::GAP`] seconds without one; the next buffer makes it flow again.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct MicWatch {
    silent: bool,
    last: Option<f64>,
}

impl MicWatch {
    pub const GAP: f64 = 2.0;

    /// Listening started (`Some(now)`) or stopped (`None`): nothing is owed.
    pub fn reset(&mut self, t: Option<f64>) {
        self.last = t;
        self.silent = false;
    }

    /// A buffer arrived. True when the microphone was silent until now.
    pub fn buffer(&mut self, t: f64) -> bool {
        self.last = Some(t);
        std::mem::take(&mut self.silent)
    }

    /// A clock tick while listening. True when the microphone just went silent.
    pub fn tick(&mut self, t: f64) -> bool {
        match self.last {
            Some(last) if !self.silent && t - last >= Self::GAP => {
                self.silent = true;
                true
            }
            _ => false,
        }
    }

    pub fn silent(&self) -> bool {
        self.silent
    }
}

// ---------------------------------------------------------------------------------------------
// The microphone permission

/// What one try to open the microphone proved.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    /// A capture opened and delivered a buffer.
    Granted,
    /// Windows refused it with an access error: the privacy switch is off.
    Denied,
}

/// `E_ACCESSDENIED`, what WASAPI answers when "Let desktop apps access your microphone" is off.
pub const E_ACCESSDENIED: i32 = 0x8007_0005_u32 as i32;
/// `E_NOTFOUND` (`HRESULT_FROM_WIN32(ERROR_NOT_FOUND)`): no capture endpoint at all.
pub const E_NOTFOUND: i32 = 0x8007_0490_u32 as i32;
/// `AUDCLNT_E_DEVICE_INVALIDATED`: the device went away while it ran.
pub const DEVICE_INVALIDATED: i32 = 0x8889_0004_u32 as i32;

/// The permission an error of the capture proves, or `None` when it proves nothing about access
/// (no device, a device that went away, another failure).
pub fn access_of(hresult: i32) -> Option<Access> {
    (hresult == E_ACCESSDENIED).then_some(Access::Denied)
}

/// 0 missing, 1 granted, 2 denied.
static PERMISSION: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

/// Records what a try proved; the newest proof wins (the switch can change at any time).
pub fn note(access: Access) {
    let v = match access {
        Access::Granted => 1,
        Access::Denied => 2,
    };
    PERMISSION.store(v, std::sync::atomic::Ordering::SeqCst);
}

/// The `microphone` permission state now: `missing` before any try.
pub fn permission() -> &'static str {
    match PERMISSION.load(std::sync::atomic::Ordering::SeqCst) {
        1 => "granted",
        2 => "denied",
        _ => "missing",
    }
}

/// A permission report with the microphone as this module knows it (access.rs reports
/// `missing` until it reads [`permission`]).
pub fn with_microphone(mut report: serde_json::Value) -> serde_json::Value {
    if let Some(map) = report.as_object_mut() {
        map.insert("microphone".into(), permission().into());
    }
    report
}

/// What the capture thread hands on.
#[derive(Clone, Debug, PartialEq)]
pub enum MicEvent {
    /// The stream started.
    Opened,
    /// One [`CHUNK`] of 16 kHz mono audio.
    Audio(Vec<f32>),
    /// The capture could not start or stopped for good.
    Failed(MicFailure),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MicFailure {
    /// The privacy switch is off.
    Denied,
    /// No capture device.
    NoDevice,
    /// Any other failure, a device that kept going away included.
    Other,
}

/// The failure an `HRESULT` of the capture is.
pub fn failure_of(hresult: i32) -> MicFailure {
    match hresult {
        E_ACCESSDENIED => MicFailure::Denied,
        E_NOTFOUND => MicFailure::NoDevice,
        _ => MicFailure::Other,
    }
}

#[cfg(windows)]
pub use self::win::{Capture, probe};

#[cfg(windows)]
mod win {
    use super::{
        Access, CHUNK, DEVICE_INVALIDATED, MicEvent, MicFailure, RATE, Resampler, SampleFormat,
        TAG_EXTENSIBLE, failure_of, mix_format, note, to_f32,
    };
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use std::thread::JoinHandle;
    use std::time::Duration;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::Media::Audio::{
        AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
        IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator, MMDeviceEnumerator, WAVEFORMATEX,
        WAVEFORMATEXTENSIBLE, eCapture, eConsole,
    };
    use windows::Win32::System::Com::{
        CLSCTX_ALL, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree,
        CoUninitialize,
    };
    use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};
    use windows::core::PCWSTR;

    /// 200 ms of buffer, in 100 ns units.
    const BUFFER_100NS: i64 = 2_000_000;
    /// How often the capture loop checks its stop flag when no buffer comes.
    const WAIT_MS: u32 = 100;
    /// A device that goes away is opened again this many times before the capture gives up.
    const REOPENS: u32 = 3;

    /// One running capture on its own thread. Dropping it stops the thread within about 100 ms;
    /// the drop never waits for it, so a stuck driver cannot hold the stop path.
    pub struct Capture {
        stop: Arc<AtomicBool>,
        thread: Option<JoinHandle<()>>,
    }

    impl Capture {
        /// Opens the default capture device on a new thread and hands every event to `sink`,
        /// on that thread. `None` when the thread cannot start: nothing captures.
        pub fn start(mut sink: impl FnMut(MicEvent) + Send + 'static) -> Option<Capture> {
            let stop = Arc::new(AtomicBool::new(false));
            let flag = stop.clone();
            let thread = std::thread::Builder::new()
                .name("persi-speech-mic".into())
                .spawn(move || run(&flag, &mut sink))
                .ok()?;
            Some(Capture {
                stop,
                thread: Some(thread),
            })
        }

        /// Whether the thread still runs.
        pub fn running(&self) -> bool {
            self.thread.as_ref().is_some_and(|t| !t.is_finished())
        }
    }

    impl Drop for Capture {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            // Detached: it sees the flag at its next wait.
            self.thread.take();
        }
    }

    /// `request microphone`: opens one capture, waits up to 1.5 s for its first buffer and
    /// closes it, so Windows shows its microphone indicator once. Returns what it proved, `None`
    /// when it proved nothing (no device, no buffer in time).
    pub fn probe() -> Option<Access> {
        let (tx, rx) = mpsc::channel();
        let capture = Capture::start(move |event| {
            let _ = tx.send(event);
        })?;
        let deadline = std::time::Instant::now() + Duration::from_millis(1500);
        let mut proved = None;
        while let Some(left) = deadline.checked_duration_since(std::time::Instant::now()) {
            match rx.recv_timeout(left) {
                Ok(MicEvent::Audio(_)) => {
                    proved = Some(Access::Granted);
                    break;
                }
                Ok(MicEvent::Failed(MicFailure::Denied)) => {
                    proved = Some(Access::Denied);
                    break;
                }
                Ok(MicEvent::Failed(_)) => break,
                Ok(MicEvent::Opened) => {}
                Err(_) => break,
            }
        }
        drop(capture);
        proved
    }

    struct Ended(i32);

    fn run(stop: &AtomicBool, sink: &mut dyn FnMut(MicEvent)) {
        // SAFETY: COM setup on this new thread, left before it ends.
        let joined = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok();
        let mut reopened = 0;
        loop {
            match pump(stop, sink) {
                Ok(()) => break,
                Err(Ended(code))
                    if code == DEVICE_INVALIDATED
                        && reopened < REOPENS
                        && !stop.load(Ordering::SeqCst) =>
                {
                    reopened += 1;
                    std::thread::sleep(Duration::from_millis(300));
                }
                Err(Ended(code)) => {
                    let failure = failure_of(code);
                    if failure == MicFailure::Denied {
                        note(Access::Denied);
                    }
                    if !stop.load(Ordering::SeqCst) {
                        sink(MicEvent::Failed(failure));
                    }
                    break;
                }
            }
        }
        if joined {
            // SAFETY: balances the CoInitializeEx above, on the same thread.
            unsafe { CoUninitialize() };
        }
    }

    /// Frees the mix format and closes the event however `pump` leaves, after the audio client
    /// is gone.
    struct Owned {
        mix: *mut WAVEFORMATEX,
        event: HANDLE,
    }

    impl Drop for Owned {
        fn drop(&mut self) {
            // SAFETY: the mix format came from GetMixFormat (CoTaskMemAlloc) and the event from
            // CreateEventW; each is released once, here.
            unsafe {
                if !self.mix.is_null() {
                    CoTaskMemFree(Some(self.mix as *const _));
                }
                if !self.event.is_invalid() {
                    let _ = CloseHandle(self.event);
                }
            }
        }
    }

    /// Reads the mix format: channels, rate, the bytes of one frame and the sample format.
    /// `None` for a null pointer or a format [`mix_format`] does not read.
    ///
    /// # Safety
    /// `mix` is null or points to a mix format from `GetMixFormat`.
    unsafe fn format(mix: *const WAVEFORMATEX) -> Option<(usize, u32, usize, SampleFormat)> {
        if mix.is_null() {
            return None;
        }
        // SAFETY: the caller's pointer; both structs are packed, so they are read unaligned.
        let base = unsafe { std::ptr::read_unaligned(mix) };
        let sub = (base.wFormatTag == TAG_EXTENSIBLE && base.cbSize >= 22).then(|| {
            // SAFETY: cbSize says the extensible part is there.
            let ext = unsafe { std::ptr::read_unaligned(mix as *const WAVEFORMATEXTENSIBLE) };
            let sub = ext.SubFormat;
            sub.to_u128()
        });
        let (channels, frame_bytes, fmt) =
            mix_format(base.wFormatTag, sub, base.nChannels, base.nBlockAlign)?;
        Some((channels, base.nSamplesPerSec, frame_bytes, fmt))
    }

    fn pump(stop: &AtomicBool, sink: &mut dyn FnMut(MicEvent)) -> Result<(), Ended> {
        let fail = |e: windows::core::Error| Ended(e.code().0);
        // SAFETY: COM calls on this thread's apartment; every pointer passed lives through its
        // call, and the mix format and event are released by `Owned`.
        unsafe {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).map_err(fail)?;
            let device = enumerator
                .GetDefaultAudioEndpoint(eCapture, eConsole)
                .map_err(fail)?;
            // Declared before the client and its capture service, so it drops after them: the
            // audio client that holds the event handle is released before the handle closes, on
            // every path out.
            let mut owned = Owned {
                mix: std::ptr::null_mut(),
                event: HANDLE::default(),
            };
            let client: IAudioClient = device.Activate(CLSCTX_ALL, None).map_err(fail)?;
            owned.mix = client.GetMixFormat().map_err(fail)?;
            let Some((channels, rate, frame_bytes, fmt)) = format(owned.mix) else {
                return Err(Ended(0));
            };
            client
                .Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                    BUFFER_100NS,
                    0,
                    owned.mix,
                    None,
                )
                .map_err(fail)?;
            owned.event = CreateEventW(None, false, false, PCWSTR::null()).map_err(fail)?;
            client.SetEventHandle(owned.event).map_err(fail)?;
            let capture: IAudioCaptureClient = client.GetService().map_err(fail)?;
            let Some(mut resampler) = Resampler::new(rate, RATE, channels) else {
                return Err(Ended(0));
            };
            client.Start().map_err(fail)?;
            sink(MicEvent::Opened);
            let mut pending: Vec<f32> = Vec::with_capacity(CHUNK * 4);
            let result = loop {
                if stop.load(Ordering::SeqCst) {
                    break Ok(());
                }
                WaitForSingleObject(owned.event, WAIT_MS);
                let drained = (|| -> windows::core::Result<()> {
                    loop {
                        let packet = capture.GetNextPacketSize()?;
                        if packet == 0 {
                            return Ok(());
                        }
                        let mut data: *mut u8 = std::ptr::null_mut();
                        let mut frames = 0u32;
                        let mut flags = 0u32;
                        capture.GetBuffer(&mut data, &mut frames, &mut flags, None, None)?;
                        if frames == 0 {
                            // AUDCLNT_S_BUFFER_EMPTY: nothing was handed out, so nothing is
                            // released; the next event brings the packet.
                            return Ok(());
                        }
                        let count = frames as usize;
                        let samples = if flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32) != 0
                            || data.is_null()
                        {
                            vec![0.0; count * channels]
                        } else {
                            to_f32(std::slice::from_raw_parts(data, count * frame_bytes), fmt)
                        };
                        capture.ReleaseBuffer(frames)?;
                        note(Access::Granted);
                        pending.extend(resampler.push(&samples));
                        while pending.len() >= CHUNK {
                            let chunk: Vec<f32> = pending.drain(..CHUNK).collect();
                            sink(MicEvent::Audio(chunk));
                        }
                    }
                })();
                if let Err(e) = drained {
                    break Err(fail(e));
                }
            };
            let _ = client.Stop();
            result
        }
    }
}
