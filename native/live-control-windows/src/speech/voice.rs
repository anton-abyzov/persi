//! Spoken replies (`say`) with SAPI's `SpVoice`, on a single-threaded apartment of its own that
//! pumps its messages whenever it waits, as an apartment thread must (COM's own window there
//! answers broadcasts and calls), and wakes at once for a new job.
//!
//! - Off by default: a line is spoken only when the start's `speak` flag and the request's
//!   `speak` are both on. Otherwise `say` answers `spoken: false` at once.
//! - Asynchronous: the reply comes when the line ends (`{spoken, t}`), and `speaking` `on`
//!   brackets it, so listening pauses while Persi speaks (speech/mod.rs).
//! - A cancel or the stop purges the line and every queued one, and the runtime answers them
//!   `stopped` (the Mac's `abortPending`). A `listen` press while Persi speaks purges it too
//!   ([`interrupt`]); the line it cut answers `spoken: true`, since it started playing.
//! - No voice installed (Server Core, a stripped image): `spoken: false`, nothing else changes.
//!
//! The pill's reply bubble is the overlay's; this module speaks and answers.

use std::time::Duration;

/// The hello capabilities this module serves.
pub const CAPABILITIES: &[&str] = &["voice"];

/// The longest one line may play before it is cut off.
pub const LINE_LIMIT: Duration = Duration::from_secs(55);

/// Why SAPI could not speak.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VoiceError {
    /// No voice is installed.
    NoVoice,
    /// SAPI failed otherwise.
    Failed,
    /// Not Windows.
    NotWindows,
}

/// `SPERR_NOT_FOUND`: SAPI has no voice token.
pub const SPERR_NOT_FOUND: i32 = 0x8004_503A_u32 as i32;

/// `SPDFID_WaveFormatEx`, the format id `ISpStream::SetBaseStream` takes for a WAVEFORMATEX.
pub const SPDFID_WAVEFORMATEX: u128 = 0xC31ADBAE_527F_4FF5_A230_F62BB61FF70C;

/// Speaks `text` into memory as 16 kHz 16-bit mono PCM and returns it: the check that a voice
/// exists and speaks, without a speaker, and a clip the local model can hear.
#[cfg(not(windows))]
pub fn speak_to_memory(_text: &str) -> Result<Vec<u8>, VoiceError> {
    Err(VoiceError::NotWindows)
}

#[cfg(windows)]
pub use self::win::{cut, handle, interrupt, speak_blocking, speak_to_memory};

#[cfg(windows)]
mod win {
    use super::{LINE_LIMIT, SPDFID_WAVEFORMATEX, SPERR_NOT_FOUND, VoiceError};
    use crate::protocol::Request;
    use crate::runtime::{Events, Notice, Reply, Session, error};
    use serde_json::{Value, json};
    use std::collections::VecDeque;
    use std::sync::Mutex;
    use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_TIMEOUT};
    use windows::Win32::Media::Audio::WAVEFORMATEX;
    use windows::Win32::Media::Speech::{
        ISpStream, ISpVoice, SPF_ASYNC, SPF_IS_NOT_XML, SPF_PURGEBEFORESPEAK, SpStream, SpVoice,
    };
    use windows::Win32::System::Com::{
        CLSCTX_ALL, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize,
        STREAM_SEEK_END, STREAM_SEEK_SET,
    };
    use windows::Win32::System::Threading::{CreateEventW, INFINITE, SetEvent};
    use windows::Win32::UI::Shell::SHCreateMemStream;
    use windows::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, MSG, MWMO_INPUTAVAILABLE, MsgWaitForMultipleObjectsEx, PM_REMOVE,
        PeekMessageW, QS_ALLINPUT, TranslateMessage,
    };
    use windows::core::{GUID, PCWSTR};

    /// How a line ended.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum Ended {
        /// It played (true), or never started (false).
        Spoken(bool),
        /// A cancel or the stop cut it: its request is answered `stopped`.
        Stopped,
    }

    type Done = Box<dyn FnOnce(Ended) + Send>;

    enum Job {
        Say {
            text: String,
            events: Option<Events>,
            done: Done,
        },
        /// Ends the line and every queued one; `stopped` for a cancel or the stop.
        Purge { stopped: bool },
    }

    /// The event that wakes the voice thread for a job. Never closed: the thread and its
    /// mailbox live as long as the process.
    #[derive(Clone, Copy)]
    struct Wake(HANDLE);

    // SAFETY: an event handle may be set and waited on from any thread, and this one is never
    // closed.
    unsafe impl Send for Wake {}
    // SAFETY: as above.
    unsafe impl Sync for Wake {}

    /// The voice thread's jobs, and the event that wakes it for them.
    #[derive(Clone)]
    struct Mailbox {
        jobs: Sender<Job>,
        wake: Wake,
    }

    impl Mailbox {
        /// Queues `job` and wakes the thread. False when the thread is gone.
        fn send(&self, job: Job) -> bool {
            let sent = self.jobs.send(job).is_ok();
            // SAFETY: the thread's own event, never closed.
            let _ = unsafe { SetEvent(self.wake.0) };
            sent
        }
    }

    static VOICE: Mutex<Option<Mailbox>> = Mutex::new(None);

    fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
        m.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The voice thread, started on first use.
    fn voice() -> Option<Mailbox> {
        let mut slot = lock(&VOICE);
        if let Some(mailbox) = slot.as_ref() {
            return Some(mailbox.clone());
        }
        // SAFETY: an unnamed auto-reset event, owned by the mailbox for the process's life.
        let wake = Wake(unsafe { CreateEventW(None, false, false, PCWSTR::null()) }.ok()?);
        let (jobs, rx) = mpsc::channel();
        let spawned = std::thread::Builder::new()
            .name("persi-speech-voice".into())
            .spawn(move || run(rx, wake));
        if spawned.is_err() {
            // SAFETY: the event made above, which no thread and no mailbox holds.
            let _ = unsafe { CloseHandle(wake.0) };
            return None;
        }
        let mailbox = Mailbox { jobs, wake };
        *slot = Some(mailbox.clone());
        Some(mailbox)
    }

    fn purge_all(stopped: bool) {
        if let Some(mailbox) = lock(&VOICE).as_ref() {
            let _ = mailbox.send(Job::Purge { stopped });
        }
    }

    /// Persi's line ends now, and every queued one with it (a `listen` press): the line that
    /// played answers `spoken: true`.
    pub fn interrupt() {
        purge_all(false);
    }

    /// A cancel or the stop: the line and every queued one end, and their requests are
    /// answered `stopped`.
    pub fn cut() {
        purge_all(true);
    }

    /// Speaks `text` and waits for it, up to `limit`. False when nothing played.
    pub fn speak_blocking(text: &str, limit: Duration) -> bool {
        let Some(mailbox) = voice() else {
            return false;
        };
        let (done, played) = mpsc::channel();
        let job = Job::Say {
            text: text.into(),
            events: None,
            done: Box::new(move |ended| {
                let _ = done.send(ended == Ended::Spoken(true));
            }),
        };
        mailbox.send(job) && played.recv_timeout(limit).unwrap_or(false)
    }

    /// `say`: speaks when the session and the request both ask for it, and answers when the
    /// line ends.
    pub fn handle(session: &mut Session, request: &Request) -> Reply {
        let id = request.id;
        let t = crate::hooks::helper_time;
        let Some(text) = request.get("text").and_then(Value::as_str) else {
            return Some(error(id, "say", "bad_request"));
        };
        let speak = request.get("speak").and_then(Value::as_bool) == Some(true) && session.speak();
        if !speak {
            return Some(json!({"id": id, "op": "say", "spoken": false, "t": t()}));
        }
        let Some(mailbox) = voice() else {
            return Some(json!({"id": id, "op": "say", "spoken": false, "t": t()}));
        };
        let Some(later) = session.later() else {
            return Some(error(id, "say", "busy"));
        };
        let events = session.events();
        // A cancel or the stop ends the line; its request is answered `stopped`.
        events.on("voice", |notice| {
            if matches!(notice, Notice::Cancel | Notice::Stop) {
                cut();
            }
        });
        let job = Job::Say {
            text: text.into(),
            events: Some(events),
            done: Box::new(move |ended| match ended {
                Ended::Spoken(spoken) => {
                    later.answer(json!({"id": id, "op": "say", "spoken": spoken, "t": t()}));
                }
                // A no-op when the runtime answered it first.
                Ended::Stopped => later.answer(error(id, "say", "stopped")),
            }),
        };
        // A job the thread never takes drops its answer, which answers `internal`.
        let _ = mailbox.send(job);
        None
    }

    fn flags(f: &[windows::Win32::Media::Speech::SPEAKFLAGS]) -> u32 {
        f.iter().fold(0, |a, f| a | f.0 as u32)
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain([0]).collect()
    }

    fn purge(voice: &ISpVoice) {
        // SAFETY: a null text with the purge flag stops the line and clears SAPI's queue.
        let _ = unsafe { voice.Speak(PCWSTR::null(), flags(&[SPF_PURGEBEFORESPEAK]), None) };
    }

    /// What the thread's mailbox held when it looked.
    #[derive(Default)]
    struct Taken {
        /// A purge came: `Some(true)` when one of them was a cancel or the stop.
        purged: Option<bool>,
        /// Every mailbox is gone.
        gone: bool,
    }

    /// Moves every job waiting in `rx` into `queue`, in order. A purge ends the lines queued
    /// before it at once; lines sent after it stay queued. The caller ends the playing line.
    fn take(rx: &Receiver<Job>, queue: &mut VecDeque<Job>) -> Taken {
        let mut taken = Taken::default();
        loop {
            match rx.try_recv() {
                Ok(Job::Purge { stopped }) => {
                    let queued = if stopped {
                        Ended::Stopped
                    } else {
                        Ended::Spoken(false)
                    };
                    for job in queue.drain(..) {
                        if let Job::Say { done, .. } = job {
                            done(queued);
                        }
                    }
                    taken.purged = Some(taken.purged == Some(true) || stopped);
                }
                Ok(job) => queue.push_back(job),
                Err(TryRecvError::Empty) => return taken,
                Err(TryRecvError::Disconnected) => {
                    taken.gone = true;
                    return taken;
                }
            }
        }
    }

    /// Dispatches every message waiting for this thread: COM's own window on an apartment
    /// thread answers broadcasts and calls only when its messages are pumped.
    fn pump() {
        let mut message = MSG::default();
        // SAFETY: a message struct that outlives each call, filled by PeekMessageW before it is
        // translated and dispatched to the window it names.
        unsafe {
            while PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
    }

    /// Why a wait ended.
    #[derive(PartialEq)]
    enum Woke {
        /// The handle at this index is set.
        Handle(usize),
        /// A message came, a job's wake, or the time ran out: look again.
        Again,
        /// The wait itself failed: a handle is invalid.
        Failed,
    }

    /// Waits for one of `handles`, a message or `ms`, then pumps what came.
    fn wait(handles: &[HANDLE], ms: u32) -> Woke {
        // SAFETY: handles that stay open through the wait.
        let event = unsafe {
            MsgWaitForMultipleObjectsEx(Some(handles), ms, QS_ALLINPUT, MWMO_INPUTAVAILABLE)
        };
        pump();
        let n = handles.len() as u32;
        match event.0 {
            i if i < n => Woke::Handle(i as usize),
            i if i == n || event == WAIT_TIMEOUT => Woke::Again,
            _ => Woke::Failed,
        }
    }

    fn run(rx: Receiver<Job>, wake: Wake) {
        // SAFETY: COM on this new thread, left before it ends.
        let joined = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok();
        // SAFETY: a COM object made on this thread's apartment and used only here.
        let voice: Option<ISpVoice> = unsafe { CoCreateInstance(&SpVoice, None, CLSCTX_ALL) }.ok();
        let mut queue: VecDeque<Job> = VecDeque::new();
        loop {
            // Every job sent so far is read before the next line starts, so a purge sent behind
            // a queued line ends that line unplayed.
            if take(&rx, &mut queue).gone && queue.is_empty() {
                break;
            }
            let Some(job) = queue.pop_front() else {
                if wait(&[wake.0], INFINITE) == Woke::Failed {
                    break;
                }
                continue;
            };
            let Job::Say { text, events, done } = job else {
                continue;
            };
            let Some(voice) = &voice else {
                done(Ended::Spoken(false));
                continue;
            };
            let line = wide(&text);
            // SAFETY: the text is NUL-terminated and lives until the line ends (below).
            let started = unsafe {
                voice.Speak(
                    PCWSTR(line.as_ptr()),
                    flags(&[SPF_ASYNC, SPF_PURGEBEFORESPEAK, SPF_IS_NOT_XML]),
                    None,
                )
            };
            if started.is_err() {
                done(Ended::Spoken(false));
                continue;
            }
            // SAFETY: the voice's own event handle, valid while the voice lives.
            let finished = unsafe { voice.SpeakCompleteEvent() };
            if finished.is_invalid() {
                // Nothing would say when the line ends, and a wait on it fails at once: the line
                // is cut now rather than held for a minute with the microphone paused.
                purge(voice);
                drop(line);
                done(Ended::Spoken(false));
                continue;
            }
            let say = |on: bool| {
                if let Some(events) = &events {
                    events.emit(json!({"event": "speaking", "on": on}));
                    super::super::speaking(on);
                }
            };
            say(true);
            let deadline = Instant::now() + LINE_LIMIT;
            // It started playing, so the person heard at least part of it.
            let mut ended = Ended::Spoken(true);
            loop {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    purge(voice);
                    break;
                }
                let ms = u32::try_from(left.as_millis()).unwrap_or(u32::MAX).max(1);
                match wait(&[finished, wake.0], ms) {
                    Woke::Handle(0) => break,
                    Woke::Failed => {
                        purge(voice);
                        break;
                    }
                    Woke::Handle(_) | Woke::Again => {}
                }
                let taken = take(&rx, &mut queue);
                if let Some(stopped) = taken.purged {
                    purge(voice);
                    if stopped {
                        ended = Ended::Stopped;
                    }
                    break;
                }
                if taken.gone {
                    purge(voice);
                    break;
                }
            }
            drop(line);
            say(false);
            done(ended);
        }
        for job in queue {
            if let Job::Say { done, .. } = job {
                done(Ended::Spoken(false));
            }
        }
        drop(voice);
        if joined {
            // SAFETY: balances the CoInitializeEx above, on the same thread.
            unsafe { CoUninitialize() };
        }
    }

    /// Speaks `text` into a memory stream as 16 kHz 16-bit mono PCM, on the calling thread, and
    /// returns what SAPI wrote.
    pub fn speak_to_memory(text: &str) -> Result<Vec<u8>, VoiceError> {
        // SAFETY: COM on the calling thread; every object is used and released here, and every
        // pointer passed lives through its call.
        unsafe {
            let joined = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
            let result = (|| {
                let voice: ISpVoice = CoCreateInstance(&SpVoice, None, CLSCTX_ALL)
                    .map_err(|_| VoiceError::NoVoice)?;
                if let Err(e) = voice.GetVoice() {
                    return Err(if e.code().0 == SPERR_NOT_FOUND {
                        VoiceError::NoVoice
                    } else {
                        VoiceError::Failed
                    });
                }
                let stream: ISpStream = CoCreateInstance(&SpStream, None, CLSCTX_ALL)
                    .map_err(|_| VoiceError::Failed)?;
                let memory = SHCreateMemStream(None).ok_or(VoiceError::Failed)?;
                let format = WAVEFORMATEX {
                    wFormatTag: 1,
                    nChannels: 1,
                    nSamplesPerSec: 16_000,
                    nAvgBytesPerSec: 32_000,
                    nBlockAlign: 2,
                    wBitsPerSample: 16,
                    cbSize: 0,
                };
                let id = GUID::from_u128(SPDFID_WAVEFORMATEX);
                stream
                    .SetBaseStream(&memory, &id, &format)
                    .map_err(|_| VoiceError::Failed)?;
                voice
                    .SetOutput(&stream, true)
                    .map_err(|_| VoiceError::Failed)?;
                let line = wide(text);
                voice
                    .Speak(PCWSTR(line.as_ptr()), flags(&[SPF_IS_NOT_XML]), None)
                    .map_err(|e| {
                        if e.code().0 == SPERR_NOT_FOUND {
                            VoiceError::NoVoice
                        } else {
                            VoiceError::Failed
                        }
                    })?;
                let mut end = 0u64;
                memory
                    .Seek(0, STREAM_SEEK_END, Some(&mut end))
                    .map_err(|_| VoiceError::Failed)?;
                memory
                    .Seek(0, STREAM_SEEK_SET, None)
                    .map_err(|_| VoiceError::Failed)?;
                let mut pcm = vec![0u8; usize::try_from(end).map_err(|_| VoiceError::Failed)?];
                let mut read = 0u32;
                memory
                    .Read(pcm.as_mut_ptr().cast(), pcm.len() as u32, Some(&mut read))
                    .ok()
                    .map_err(|_| VoiceError::Failed)?;
                pcm.truncate(read as usize);
                Ok(pcm)
            })();
            if joined {
                CoUninitialize();
            }
            result
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::sync::Arc;

        /// A purge sent behind queued lines ends them unplayed before the next line starts,
        /// while a line sent after the purge still plays.
        #[test]
        fn a_purge_behind_queued_lines_ends_them_and_keeps_later_ones() {
            let answers = Arc::new(Mutex::new(Vec::new()));
            let line = |text: &str| {
                let answers = answers.clone();
                let text = text.to_string();
                let said = text.clone();
                Job::Say {
                    text,
                    events: None,
                    done: Box::new(move |ended| lock(&answers).push((said, ended))),
                }
            };
            let (jobs, rx) = mpsc::channel();
            let mut queue = VecDeque::new();
            for job in [
                line("first"),
                line("second"),
                Job::Purge { stopped: false },
                Job::Purge { stopped: true },
                line("after"),
            ] {
                jobs.send(job).unwrap();
            }
            let taken = take(&rx, &mut queue);
            assert_eq!(taken.purged, Some(true), "one of the purges was the stop");
            assert!(!taken.gone);
            assert_eq!(
                *lock(&answers),
                [
                    ("first".to_string(), Ended::Spoken(false)),
                    ("second".to_string(), Ended::Spoken(false)),
                ]
            );
            assert!(matches!(queue.front(), Some(Job::Say { text, .. }) if text == "after"));
            drop(jobs);
            assert!(take(&rx, &mut queue).gone);
        }
    }
}
