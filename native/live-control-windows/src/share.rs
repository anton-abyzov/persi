//! One-app sharing on Windows (design section 11, increment 1954 AC-07): the session sees only
//! the chosen app's windows on black and may act only inside them.
//!
//! - **The share.** `{kind: "app", bundleId, name, path}`: `path` is an absolute drive path that
//!   ends in `.exe` and is not under the Windows folder, and `bundleId` is its file's app id
//!   (`protocol::is_share`). The start refuses a share whose file is missing, whose real path
//!   (links and junctions followed) the path rule refuses ([`real_path_allowed`]), or that names
//!   Persi's own process, `bad_request`, as the Mac refuses a bundle it cannot pin. A process is
//!   the shared app only when `QueryFullProcessImageNameW` reads the same whole path, case-folded
//!   ([`same_path`]: ASCII letters only, so it never matches a file Windows tells apart). A
//!   process found once stays pinned by an open handle, so its id cannot be reused under it. A
//!   Store app's frame (`ApplicationFrameHost.exe`) counts as the app inside it, as the scene
//!   reads the front ([`shows_shared`]); a frame whose app cannot be read stays black.
//! - **The frame.** One Windows.Graphics.Capture `CreateForWindow` session per visible top-level
//!   window of the shared app (the front 16), each drawn at its screen position, back to front, on
//!   black in a frame of the display's size; Persi's and protected windows are masked over it as
//!   in a display capture. Windows Windows keeps out of capture (the helper's overlays) are never
//!   drawn, and a window whose capture cannot start stays black. Encoding, the frame map and the
//!   change grid are the display capture's code.
//! - **The rules, as on the Mac.** Another app in front: `other_app`; no visible window on a
//!   display: `shared_app_away` (`Scope::away`, in the runtime's order). A pointer step over
//!   another app's window is refused `other_app` (`Scope::admits`). Launch, files, folders, visit,
//!   place, a pair `arrange`, `handoff` and chords that leave the app are refused before any
//!   module runs ([`refusal`], the Mac's `AgentShare.permits`); `apps` and `folders` answer empty
//!   and `facts` with `openBundle` is withheld `other_app`. The element list is read from the
//!   front window only after the scene proved it is the shared app's, so it holds only that app's
//!   elements.
//! - **One order unlike the Mac's.** The runtime asks [`refusal`] before the look check, so a
//!   request that leaves the app answers `other_app` even with an unknown or stale `obs`, where
//!   the Mac answers the look first. It is deliberate: either way nothing posts, and the answer
//!   the model can use is that the share does not allow it.
//! - **A drag that loses the app.** [`holds`] tells a gesture's pacing, from any thread, whether
//!   the shared app is still in front; the gesture lets go where the pointer is when it is not.
//!
//! The rules on the share, the requests and the compositing are pure and tested on every OS; the
//! window captures and process reads are the `win` part.

use crate::displays::Rect;
use crate::protocol::{self, Platform, Request};
use crate::runtime::Away;
use serde_json::{Value, json};

/// The hello capabilities this module serves. dispatch.rs lists only what a module names here:
/// [`ONE_APP_SHARE`](crate::dispatch::ONE_APP_SHARE) lets an app share's `start` reach the
/// session, and `hello` never lists it.
pub const CAPABILITIES: &[&str] = &[crate::dispatch::ONE_APP_SHARE];

/// The most windows of the shared app captured at once, front first. Windows behind them stay
/// black.
pub const MAX_WINDOWS: usize = 16;

/// The app a one-app share names.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SharedApp {
    pub bundle_id: String,
    pub name: String,
    pub path: String,
}

/// A start's `share` as one Windows app, or `None` for the whole screen or a share the rules
/// refuse. `windows_dir` is the real Windows folder, refused wherever it is.
pub fn read_share(share: Option<&Value>, windows_dir: Option<&str>) -> Option<SharedApp> {
    if !protocol::is_share(share, Platform::Windows) {
        return None;
    }
    let share = share?;
    if share.get("kind").and_then(Value::as_str) != Some("app") {
        return None;
    }
    let field = |key: &str| share.get(key).and_then(Value::as_str).map(str::to_owned);
    let app = SharedApp {
        bundle_id: field("bundleId")?,
        name: field("name")?,
        path: field("path")?,
    };
    path_allowed(&app.path, windows_dir).then_some(app)
}

/// Whether the share's file as it really is passes the path rule too: `canonical` is the share's
/// path with every link and junction followed (`std::fs::canonicalize`). It must be a plain
/// drive path (no network path) that [`path_allowed`] takes, and not a protected app's or
/// Persi's file, so no link leads a share into the Windows folder or onto a protected app. The
/// share still matches processes by the path it names (a short `PROGRA~1` name stays as the
/// process reports it). Pure.
pub fn real_path_allowed(canonical: &str, windows_dir: Option<&str>) -> bool {
    let plain = canonical.strip_prefix(r"\\?\").unwrap_or(canonical);
    let file = plain.rsplit('\\').next().unwrap_or(plain);
    path_allowed(plain, windows_dir)
        && protocol::windows_app_id(file).is_none_or(|id| !protocol::is_denied_windows_app(&id))
}

/// Whether a top-level window shows the shared app, from what its owner process is to the share
/// (`owner`: whether it runs the shared file, whether it is the Store app frame host) and, read
/// only for a frame, whether the app process inside it runs the shared file (`inner`: `None`
/// when the frame holds no app that can be read). A Store app's frame shows the app inside it, as
/// the scene reads the front; a frame whose app cannot be read stays out, so it stays black.
/// Pure.
pub fn shows_shared(owner: (bool, bool), inner: impl FnOnce() -> Option<bool>) -> bool {
    match owner {
        (true, _) => true,
        (false, true) => inner() == Some(true),
        (false, false) => false,
    }
}

/// The share path rule: an absolute drive path (`C:\...`) with no relative part, ending in
/// `.exe`, not under a drive's `Windows` folder and not under the real Windows folder.
pub fn path_allowed(path: &str, windows_dir: Option<&str>) -> bool {
    let b = path.as_bytes();
    let drive = b.len() > 7 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\';
    if !drive || b[3] == b'\\' || !fold(path).ends_with(".exe") {
        return false;
    }
    if path[3..]
        .split('\\')
        .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return false;
    }
    let root_windows = format!("{}Windows", &path[..3]);
    !under(path, &root_windows) && !windows_dir.is_some_and(|dir| under(path, dir))
}

/// A path as [`same_path`] compares it: without a `\\?\` prefix, ASCII letters in lower case.
/// Windows folds other letters too, but never one onto an ASCII letter, while Unicode lower case
/// does (KELVIN SIGN to `k`). So this fold can miss a match Windows makes (the share then sees no
/// window of that process) and never makes one Windows would not.
pub fn fold(path: &str) -> String {
    path.strip_prefix(r"\\?\")
        .unwrap_or(path)
        .to_ascii_lowercase()
}

/// Whether two paths name the same file as Windows reads a name: the whole path, case-folded
/// ([`fold`]).
pub fn same_path(a: &str, b: &str) -> bool {
    fold(a) == fold(b)
}

/// Whether a process's image is the share's file: the image as the process reports it
/// (`image`), or as it really is when that can be read (`image_real`, every link followed),
/// against the path the share names (`path`) or the file as it really is (`real`). Any of the
/// four matching is a match, so a link to Persi's own file is Persi's file too. Pure.
pub fn runs_shared_file(image: &str, image_real: Option<&str>, path: &str, real: &str) -> bool {
    [Some(image), image_real]
        .into_iter()
        .flatten()
        .any(|i| same_path(i, path) || same_path(i, real))
}

/// Whether `path` lies inside `folder`, folded broadly: this rule refuses, so it may match more
/// than Windows does but never less.
pub fn under(path: &str, folder: &str) -> bool {
    let wide = |p: &str| p.strip_prefix(r"\\?\").unwrap_or(p).to_lowercase();
    let folder = wide(folder);
    let folder = folder.trim_end_matches('\\');
    !folder.is_empty()
        && wide(path)
            .strip_prefix(folder)
            .is_some_and(|rest| rest.starts_with('\\'))
}

/// Whether a chord leaves the shared app or reaches the shell (`oneAppChordsWindows`). A key
/// list that cannot be read leaves, so the rule fails closed.
fn chord_leaves(keys: Option<&Value>) -> bool {
    let Some(list) = keys.and_then(Value::as_array) else {
        return true;
    };
    let keys: Vec<&str> = list.iter().filter_map(Value::as_str).collect();
    keys.len() != list.len() || protocol::chord_leaves_shared_app(&keys, Platform::Windows)
}

/// Whether an act command would leave the shared app: the Mac's `AgentShare.permits`, inverted.
/// Every verb not named as staying inside leaves, so a new verb is refused until it is listed.
pub fn command_leaves(command: &Value) -> bool {
    match command.get("verb").and_then(Value::as_str).unwrap_or("") {
        "move" | "click" | "scroll" | "type" | "wait" | "window" | "pressElement"
        | "focusElement" | "typeElement" | "drag" | "draw" => false,
        "press" => {
            chord_leaves(command.get("keys"))
                || command
                    .get("then")
                    .is_some_and(|then| chord_leaves(then.get("keys")))
        }
        // Halves and fill move the front window, which is the shared app's; a pair or any named
        // app reaches another app.
        "arrange" => {
            command.get("layout").and_then(Value::as_str) == Some("pair")
                || command
                    .get("apps")
                    .and_then(Value::as_array)
                    .is_none_or(|apps| !apps.is_empty())
        }
        // open, visit, openFile, openFolder, place, and anything not listed above.
        _ => true,
    }
}

/// The whole reply that keeps a request inside the shared app, or `None` to let it run. The
/// runtime asks it before any module runs a worker request (`Scope::refuse`). `t` is the
/// helper's clock for an act reply.
pub fn refusal(request: &Request, t: f64) -> Option<Value> {
    let id = request.id;
    match request.op.as_str() {
        "act" => request
            .get("command")
            .is_none_or(command_leaves)
            .then(|| crate::runtime::act_reply(id, "refused", Some("other_app"), t)),
        "apps" => Some(json!({"id": id, "op": "apps", "generation": 0, "apps": []})),
        "folders" => Some(json!({"id": id, "op": "folders", "folders": [], "complete": false})),
        "facts" if request.get("openBundle").is_some() => {
            Some(json!({"id": id, "op": "facts", "withheld": "other_app"}))
        }
        // A handoff sends the person's words to another app: no panel opens.
        "handoff" => Some(crate::runtime::error(id, "handoff", "unsupported")),
        _ => None,
    }
}

/// Why the shared app cannot be seen or used: no visible window first, then any front window
/// that is not the shared app's (none in front counts as another app), as the Mac reads it.
pub fn away(visible: bool, front: Option<u32>, admits: impl Fn(u32) -> bool) -> Option<Away> {
    if !visible {
        return Some(Away::Gone);
    }
    match front {
        Some(pid) if admits(pid) => None,
        _ => Some(Away::OtherApp),
    }
}

/// Whether a window's visible frame `at` shows on one of the `displays`. A window parked off
/// every display (some apps keep a helper window far off screen) is no visible window of the
/// app: it neither keeps the app from being away nor picks the display.
pub fn on_a_display(displays: &[Rect], at: &Rect) -> bool {
    displays.iter().any(|d| !at.intersect(d).is_empty())
}

/// The shared app's windows to draw, back to front, from a front-to-back window list: at most
/// [`MAX_WINDOWS`], the front ones kept.
pub fn back_to_front<W>(front_to_back: Vec<W>, shared: impl Fn(&W) -> bool) -> Vec<W> {
    let mut kept: Vec<W> = front_to_back
        .into_iter()
        .filter(|w| shared(w))
        .take(MAX_WINDOWS)
        .collect();
    kept.reverse();
    kept
}

/// One window's content drawn into the frame: a `width` by `height` block from the content's
/// `src` pixel to the frame's `dst` pixel.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Blit {
    pub src_x: u32,
    pub src_y: u32,
    pub dst_x: u32,
    pub dst_y: u32,
    pub width: u32,
    pub height: u32,
}

/// Where a window's captured content lands in a frame of the display `bounds`: its top left at
/// the window's visible frame `at`, clipped to the window as it is now, to the content and to
/// the display. `None` when nothing of it is on this display.
pub fn placement(bounds: &Rect, at: &Rect, content: (u32, u32)) -> Option<Blit> {
    let cw = i32::try_from(content.0).unwrap_or(i32::MAX);
    let ch = i32::try_from(content.1).unwrap_or(i32::MAX);
    let shown = Rect::new(at.left, at.top, at.width().min(cw), at.height().min(ch));
    let clip = shown.intersect(bounds);
    if clip.is_empty() {
        return None;
    }
    Some(Blit {
        src_x: (clip.left - at.left) as u32,
        src_y: (clip.top - at.top) as u32,
        dst_x: (clip.left - bounds.left) as u32,
        dst_y: (clip.top - bounds.top) as u32,
        width: clip.width() as u32,
        height: clip.height() as u32,
    })
}

/// An opaque black BGRA frame.
pub fn black(width: u32, height: u32) -> Vec<u8> {
    [0u8, 0, 0, 255].repeat(width as usize * height as usize)
}

/// The rounded corner of a window at 100 % scale, in pixels (Windows 11).
pub const CORNER_RADIUS: u32 = 8;

/// How a window's alpha is read when it is drawn.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Alpha {
    /// A layered or composition window: each pixel's alpha is its own.
    PerPixel,
    /// An ordinary window. GDI leaves alpha unwritten, or zero where it draws, so its black text
    /// would read as clear. Only its rounded corners, `band` pixels square at each corner of its
    /// `width` by `height` content, may be clear or partly clear; every other pixel is opaque.
    Corners { width: u32, height: u32, band: u32 },
}

impl Alpha {
    /// The alpha rule of a window: `layered` for `WS_EX_LAYERED` or `WS_EX_NOREDIRECTIONBITMAP`,
    /// whose content carries real alpha; else its corners at `dpi` (96 when unreadable).
    pub fn of(layered: bool, content: (u32, u32), dpi: u32) -> Alpha {
        if layered {
            return Alpha::PerPixel;
        }
        let dpi = if dpi == 0 { 96 } else { dpi };
        Alpha::Corners {
            width: content.0,
            height: content.1,
            band: (CORNER_RADIUS * dpi).div_ceil(96),
        }
    }

    /// Whether the content pixel `x, y` keeps its own alpha.
    fn honours(&self, x: u32, y: u32) -> bool {
        match *self {
            Alpha::PerPixel => true,
            Alpha::Corners {
                width,
                height,
                band,
            } => (x < band || x + band >= width) && (y < band || y + band >= height),
        }
    }
}

/// Draws one window's BGRA content over the frame. The content is premultiplied, as the
/// compositor gives it: where `alpha` lets a pixel keep its alpha, a clear pixel (all zero)
/// keeps what is below (a rounded corner), a partly clear one is blended over it, and a pixel
/// that is not valid premultiplied (a window that never wrote its alpha) is drawn opaque. Every
/// other pixel is opaque. The frame stays opaque.
pub fn blit(
    dst: &mut [u8],
    dst_stride: usize,
    src: &[u8],
    src_stride: usize,
    b: &Blit,
    alpha: Alpha,
) {
    let n = b.width as usize * 4;
    for row in 0..b.height as usize {
        let s0 = (b.src_y as usize + row) * src_stride + b.src_x as usize * 4;
        let d0 = (b.dst_y as usize + row) * dst_stride + b.dst_x as usize * 4;
        let (Some(s), Some(d)) = (src.get(s0..s0 + n), dst.get_mut(d0..d0 + n)) else {
            return;
        };
        let y = b.src_y + row as u32;
        for (col, (sp, dp)) in s.chunks_exact(4).zip(d.chunks_exact_mut(4)).enumerate() {
            let a = if alpha.honours(b.src_x + col as u32, y) {
                sp[3]
            } else {
                255
            };
            let premultiplied = sp[..3].iter().all(|&c| c <= a);
            if a == 0 && premultiplied {
                // Clear: what is below shows.
            } else if a == 255 || !premultiplied {
                dp[..3].copy_from_slice(&sp[..3]);
            } else {
                let keep = 255 - u32::from(a);
                for (d, &s) in dp[..3].iter_mut().zip(&sp[..3]) {
                    *d = (u32::from(s) + u32::from(*d) * keep / 255).min(255) as u8;
                }
            }
            dp[3] = 255;
        }
    }
}

#[cfg(windows)]
pub use self::win::{AppScope, handle, holds};

#[cfg(windows)]
mod win {
    use super::{
        Alpha, SharedApp, away, back_to_front, black, blit, on_a_display, placement, refusal,
        same_path, shows_shared,
    };
    use crate::capture::{self, CaptureError, Frame};
    use crate::displays::{self, Display, Rect};
    use crate::mask::{self, Policy};
    use crate::protocol::Request;
    use crate::runtime::{self, Away, Front, Scope, Session};
    use serde_json::Value;
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::sync::{Arc, Condvar, Mutex};
    use std::time::{Duration, Instant};
    use windows::Foundation::TypedEventHandler;
    use windows::Graphics::Capture::{
        Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem,
        GraphicsCaptureSession,
    };
    use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
    use windows::Graphics::DirectX::DirectXPixelFormat;
    use windows::Graphics::SizeInt32;
    use windows::Win32::Foundation::{CloseHandle, HANDLE, HMODULE, HWND, WAIT_OBJECT_0};
    use windows::Win32::Graphics::Direct3D::{
        D3D_DRIVER_TYPE, D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP,
    };
    use windows::Win32::Graphics::Direct3D11::{
        D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAP_READ,
        D3D11_MAPPED_SUBRESOURCE, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
        D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
    };
    use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
    use windows::Win32::Graphics::Dxgi::IDXGIDevice;
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::System::Threading::{
        OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
        QueryFullProcessImageNameW, WaitForSingleObject,
    };
    use windows::Win32::System::WinRT::Direct3D11::{
        CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
    };
    use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
    use windows::Win32::UI::HiDpi::GetDpiForWindow;
    use windows::Win32::UI::Shell::{FOLDERID_Windows, KF_FLAG_DEFAULT, SHGetKnownFolderPath};
    use windows::Win32::UI::WindowsAndMessaging::{
        GWL_EXSTYLE, GetForegroundWindow, GetWindowLongPtrW, WS_EX_LAYERED,
        WS_EX_NOREDIRECTIONBITMAP,
    };
    use windows::core::{IInspectable, Interface, PWSTR};

    /// How long the first frames of a share may take, as the display capture's first frame.
    const FIRST_FRAME: Duration = Duration::from_secs(3);
    /// How long a window that just appeared may take to give its first frame.
    const NEW_WINDOW: Duration = Duration::from_millis(300);
    /// How often a change wait reads the window list for a window that moved, opened or closed
    /// without a new frame.
    const LAYOUT_POLL: Duration = Duration::from_millis(50);
    /// Processes remembered at once; past it only the shared app's own are kept.
    const MAX_KNOWN: usize = 512;
    const FORMAT: DirectXPixelFormat = DirectXPixelFormat::B8G8R8A8UIntNormalized;

    fn api(e: windows::core::Error) -> CaptureError {
        CaptureError::Api(format!("{:#010x}", e.code().0))
    }

    // --- Processes ---------------------------------------------------------------------------

    /// A process's image path, read with `QueryFullProcessImageNameW`.
    fn query_image(process: HANDLE) -> Option<String> {
        let mut buf = vec![0u16; 32_768];
        let mut len = buf.len() as u32;
        // SAFETY: the buffer outlives the call and `len` is its size in characters.
        unsafe {
            QueryFullProcessImageNameW(
                process,
                PROCESS_NAME_WIN32,
                PWSTR(buf.as_mut_ptr()),
                &mut len,
            )
        }
        .ok()?;
        Some(String::from_utf16_lossy(&buf[..len as usize]))
    }

    /// The image path of process `pid`, or `None` when it cannot be read.
    fn image_path(pid: u32) -> Option<String> {
        // SAFETY: the handle is closed below.
        let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
        let path = query_image(process);
        // SAFETY: opened above.
        let _ = unsafe { CloseHandle(process) };
        path
    }

    /// The real Windows folder, wherever it is.
    fn windows_dir() -> Option<String> {
        // SAFETY: the returned buffer is read once and freed with CoTaskMemFree.
        unsafe {
            let raw = SHGetKnownFolderPath(&FOLDERID_Windows, KF_FLAG_DEFAULT, None).ok()?;
            let dir = raw.to_string().ok();
            CoTaskMemFree(Some(raw.0 as *const _));
            dir
        }
    }

    /// A process seen once, pinned by an open handle: its id cannot be reused while it is open,
    /// so the answer stays true for that id until the process ends.
    struct Known {
        process: HANDLE,
        /// It runs the shared file.
        admitted: bool,
        /// It is the Store app frame host, whose frames show the app inside them.
        frame_host: bool,
    }

    impl Known {
        fn ended(&self) -> bool {
            // SAFETY: a live handle opened with SYNCHRONIZE; a zero wait only reads its state.
            unsafe { WaitForSingleObject(self.process, 0) == WAIT_OBJECT_0 }
        }
    }

    impl Drop for Known {
        fn drop(&mut self) {
            // SAFETY: opened in `AppScope::admits` and closed once, here.
            let _ = unsafe { CloseHandle(self.process) };
        }
    }

    // --- The share in front, for a gesture's pacing ----------------------------------------

    struct Pin {
        generation: u64,
        path: String,
        excluded: Vec<u32>,
    }

    static RUNNING: Mutex<Option<Pin>> = Mutex::new(None);
    static GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    /// Whether a gesture may go on in this share: true without a one-app share, else whether a
    /// window of the shared app is in front now. Cheap and callable from any thread, so a drag's
    /// pacing reads it before every step and lets go where the pointer is once it is false (the
    /// Mac's `restrictionHolds`).
    pub fn holds() -> bool {
        let pin = match RUNNING.lock() {
            Ok(guard) => guard.as_ref().map(|p| (p.path.clone(), p.excluded.clone())),
            // A poisoned registry cannot say: fail closed.
            Err(_) => return false,
        };
        let Some((path, excluded)) = pin else {
            return true;
        };
        // SAFETY: no arguments.
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.is_invalid() {
            return false;
        }
        // By the app the window shows (a Store app's, not its frame host's), as the scene reads
        // the front; a window or frame that cannot be read does not hold.
        let (Some(owner), Some((pid, _))) = (mask::owner(hwnd), mask::window_app(hwnd)) else {
            return false;
        };
        pid != 0
            && !excluded.contains(&pid)
            && !excluded.contains(&owner)
            && image_path(pid).is_some_and(|p| same_path(&p, &path))
    }

    // --- Window captures ---------------------------------------------------------------------

    /// Counts frames delivered by every window of the share, for `grab_after`.
    #[derive(Default)]
    struct Ticker {
        arrivals: Mutex<u64>,
        ready: Condvar,
    }

    impl Ticker {
        fn bump(&self) {
            if let Ok(mut n) = self.arrivals.lock() {
                *n += 1;
            }
            self.ready.notify_all();
        }

        fn count(&self) -> u64 {
            self.arrivals.lock().map(|n| *n).unwrap_or(0)
        }

        /// Waits up to `timeout` for a delivery after the count `seen`.
        fn wait_beyond(&self, seen: u64, timeout: Duration) {
            if let Ok(n) = self.arrivals.lock() {
                let _ = self.ready.wait_timeout_while(n, timeout, |n| *n <= seen);
            }
        }
    }

    #[derive(Default)]
    struct Latest {
        frame: Option<Direct3D11CaptureFrame>,
        at: Option<Instant>,
        /// Set when the capture is dropped: later deliveries are closed at once.
        closed: bool,
    }

    struct Gpu {
        device: ID3D11Device,
        context: ID3D11DeviceContext,
        d3d: IDirect3DDevice,
        interop: IGraphicsCaptureItemInterop,
    }

    fn create(kind: D3D_DRIVER_TYPE) -> windows::core::Result<(ID3D11Device, ID3D11DeviceContext)> {
        let mut device = None;
        let mut context = None;
        // SAFETY: out pointers to locals.
        unsafe {
            D3D11CreateDevice(
                None,
                kind,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )?;
        }
        match (device, context) {
            (Some(d), Some(c)) => Ok((d, c)),
            _ => Err(windows::core::Error::from(windows::core::HRESULT(-1))),
        }
    }

    impl Gpu {
        /// A Direct3D 11 device that can read frames back: the GPU, else WARP (no GPU on a
        /// hosted runner), as the display capture makes it.
        fn new() -> Result<Gpu, CaptureError> {
            capture::com_init();
            if !GraphicsCaptureSession::IsSupported().unwrap_or(false) {
                return Err(CaptureError::Unsupported);
            }
            let (device, context) = create(D3D_DRIVER_TYPE_HARDWARE)
                .or_else(|_| create(D3D_DRIVER_TYPE_WARP))
                .map_err(api)?;
            let dxgi: IDXGIDevice = device.cast().map_err(api)?;
            // SAFETY: a valid DXGI device from the line above.
            let inspectable: IInspectable =
                unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }.map_err(api)?;
            let d3d: IDirect3DDevice = inspectable.cast().map_err(api)?;
            let interop =
                windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
                    .map_err(api)?;
            Ok(Gpu {
                device,
                context,
                d3d,
                interop,
            })
        }
    }

    /// One window's capture session, cursor left out.
    struct WindowCapture {
        hwnd: isize,
        pool: Direct3D11CaptureFramePool,
        session: GraphicsCaptureSession,
        token: i64,
        latest: Arc<Mutex<Latest>>,
        size: SizeInt32,
        staging: Option<(u32, u32, ID3D11Texture2D)>,
        /// When the capture began: its first frame is waited for only for a while after it.
        started: Instant,
    }

    impl WindowCapture {
        fn new(gpu: &Gpu, hwnd: isize, ticker: &Arc<Ticker>) -> Result<Self, CaptureError> {
            // SAFETY: a window handle from the window list; a stale one fails the call.
            let item: GraphicsCaptureItem =
                unsafe { gpu.interop.CreateForWindow(HWND(hwnd as *mut _)) }.map_err(api)?;
            let size = item.Size().map_err(api)?;
            if size.Width <= 0 || size.Height <= 0 {
                return Err(CaptureError::Api("an empty window".into()));
            }
            let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(&gpu.d3d, FORMAT, 2, size)
                .map_err(api)?;
            let latest: Arc<Mutex<Latest>> = Arc::default();
            let (slot, tick) = (latest.clone(), ticker.clone());
            let token = pool
                .FrameArrived(
                    &TypedEventHandler::<Direct3D11CaptureFramePool, IInspectable>::new(
                        move |sender, _| {
                            let Some(pool) = sender.as_ref() else {
                                return Ok(());
                            };
                            let Ok(frame) = pool.TryGetNextFrame() else {
                                return Ok(());
                            };
                            let Ok(mut l) = slot.lock() else {
                                let _ = frame.Close();
                                return Ok(());
                            };
                            if l.closed {
                                let _ = frame.Close();
                                return Ok(());
                            }
                            // The frame it replaces goes back to the pool when dropped here.
                            l.frame = Some(frame);
                            l.at = Some(Instant::now());
                            drop(l);
                            tick.bump();
                            Ok(())
                        },
                    ),
                )
                .map_err(api)?;
            let session = match pool.CreateCaptureSession(&item) {
                Ok(s) => s,
                Err(e) => {
                    let _ = pool.RemoveFrameArrived(token);
                    let _ = pool.Close();
                    return Err(api(e));
                }
            };
            let capture = WindowCapture {
                hwnd,
                pool,
                session,
                token,
                latest,
                size,
                staging: None,
                started: Instant::now(),
            };
            capture
                .session
                .SetIsCursorCaptureEnabled(false)
                .map_err(api)?;
            capture.session.StartCapture().map_err(api)?;
            Ok(capture)
        }

        fn has_frame(&self) -> bool {
            self.latest.lock().is_ok_and(|l| l.frame.is_some())
        }

        fn staging(&mut self, gpu: &Gpu, w: u32, h: u32) -> Result<ID3D11Texture2D, CaptureError> {
            if let Some((sw, sh, t)) = &self.staging
                && (*sw, *sh) == (w, h)
            {
                return Ok(t.clone());
            }
            let desc = D3D11_TEXTURE2D_DESC {
                Width: w,
                Height: h,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_STAGING,
                BindFlags: 0,
                CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                MiscFlags: 0,
            };
            let mut texture = None;
            // SAFETY: a valid description and an out pointer to a local.
            unsafe { gpu.device.CreateTexture2D(&desc, None, Some(&mut texture)) }.map_err(api)?;
            let t = texture.ok_or_else(|| CaptureError::Api("no staging texture".into()))?;
            self.staging = Some((w, h, t.clone()));
            Ok(t)
        }

        /// Draws this window's newest frame into the frame `buf` of the display `bounds`, with its
        /// top left at `at`. Returns when that frame arrived, or `None` before its first frame.
        fn draw(
            &mut self,
            gpu: &Gpu,
            buf: &mut [u8],
            stride: usize,
            bounds: &Rect,
            at: &Rect,
        ) -> Result<Option<Instant>, CaptureError> {
            let (frame, arrived) = {
                let l = self
                    .latest
                    .lock()
                    .map_err(|_| CaptureError::Api("poisoned".into()))?;
                match (&l.frame, l.at) {
                    (Some(f), Some(t)) => (f.clone(), t),
                    _ => return Ok(None),
                }
            };
            let content = frame.ContentSize().map_err(api)?;
            if (content.Width, content.Height) != (self.size.Width, self.size.Height)
                && content.Width > 0
                && content.Height > 0
            {
                // The window was resized: later frames come at its new size.
                self.pool
                    .Recreate(&gpu.d3d, FORMAT, 2, content)
                    .map_err(api)?;
                self.size = content;
            }
            let surface = frame.Surface().map_err(api)?;
            let access: IDirect3DDxgiInterfaceAccess = surface.cast().map_err(api)?;
            // SAFETY: the surface is a Direct3D 11 texture of this device.
            let texture: ID3D11Texture2D = unsafe { access.GetInterface() }.map_err(api)?;
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            // SAFETY: out pointer to a local.
            unsafe { texture.GetDesc(&mut desc) };
            if desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM || desc.Width == 0 || desc.Height == 0 {
                return Err(CaptureError::Api("an unexpected window surface".into()));
            }
            let shown = (
                (content.Width.max(0) as u32).min(desc.Width),
                (content.Height.max(0) as u32).min(desc.Height),
            );
            let Some(b) = placement(bounds, at, shown) else {
                // Not on this display: nothing to draw, but the window has a frame.
                return Ok(Some(arrived));
            };
            let window = HWND(self.hwnd as *mut _);
            // SAFETY: plain reads of a window's style and scale; a stale handle reads 0 for both.
            let (style, dpi) = unsafe {
                (
                    GetWindowLongPtrW(window, GWL_EXSTYLE) as u32,
                    GetDpiForWindow(window),
                )
            };
            let layered = style & (WS_EX_LAYERED.0 | WS_EX_NOREDIRECTIONBITMAP.0) != 0;
            let alpha = Alpha::of(layered, shown, dpi);
            let staging = self.staging(gpu, desc.Width, desc.Height)?;
            // SAFETY: both textures belong to this device and have the same size and format; the
            // immediate context is used only from the worker thread.
            unsafe { gpu.context.CopyResource(&staging, &texture) };
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            // SAFETY: staging has CPU read access; `_mapped` unmaps it.
            unsafe {
                gpu.context
                    .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                    .map_err(api)?;
            }
            // Unmapped when this goes, however the draw ends; declared before the slice that
            // reads the mapping, so it goes after it.
            let _mapped = Mapped {
                context: &gpu.context,
                texture: &staging,
            };
            let pitch = mapped.RowPitch as usize;
            let row = desc.Width as usize * 4;
            if mapped.pData.is_null() || pitch < row {
                return Err(CaptureError::Api("an unexpected mapping".into()));
            }
            let len = pitch * (desc.Height as usize - 1) + row;
            // SAFETY: the mapping is not null and holds `Height` rows of `RowPitch` bytes, each
            // at least `Width * 4` long (checked above); read before `_mapped` unmaps it.
            let src = unsafe { std::slice::from_raw_parts(mapped.pData as *const u8, len) };
            blit(buf, stride, src, pitch, &b, alpha);
            Ok(Some(arrived))
        }
    }

    /// A staging texture mapped for reading, unmapped when dropped.
    struct Mapped<'a> {
        context: &'a ID3D11DeviceContext,
        texture: &'a ID3D11Texture2D,
    }

    impl Drop for Mapped<'_> {
        fn drop(&mut self) {
            // SAFETY: the texture was mapped on this context right before this was made.
            unsafe { self.context.Unmap(self.texture, 0) };
        }
    }

    impl Drop for WindowCapture {
        /// Closes the held frame before the pool it came from, so no frame outlives it.
        fn drop(&mut self) {
            let held = self.latest.lock().ok().and_then(|mut l| {
                l.closed = true;
                l.frame.take()
            });
            if let Some(frame) = held {
                let _ = frame.Close();
            }
            let _ = self.pool.RemoveFrameArrived(self.token);
            let _ = self.session.Close();
            let _ = self.pool.Close();
        }
    }

    // --- The scope ---------------------------------------------------------------------------

    /// A one-app share: the app, its window captures and the processes seen.
    pub struct AppScope {
        app: SharedApp,
        /// Persi's and this helper's processes, and what frames mask (`Session::policy`).
        policy: Policy,
        known: RefCell<HashMap<u32, Known>>,
        /// Dropped before the device they came from.
        windows: Vec<WindowCapture>,
        gpu: Gpu,
        ticker: Arc<Ticker>,
        /// The display the shared frame covers, chosen by `display`.
        shown: Option<Display>,
        /// The windows drawn into the last frame, back to front.
        layout: Vec<(isize, Rect)>,
        /// Frames that changed without a delivery (a window moved, opened or closed).
        moves: u64,
        moved_at: Instant,
        /// A window of the share has given a frame.
        delivered: bool,
        generation: u64,
    }

    impl AppScope {
        fn new(app: SharedApp, policy: Policy) -> Result<AppScope, CaptureError> {
            let gpu = Gpu::new()?;
            let generation = GENERATION.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
            if let Ok(mut running) = RUNNING.lock() {
                *running = Some(Pin {
                    generation,
                    path: app.path.clone(),
                    excluded: policy.pids.clone(),
                });
            }
            Ok(AppScope {
                app,
                policy,
                known: RefCell::default(),
                windows: Vec::new(),
                gpu,
                ticker: Arc::default(),
                shown: None,
                layout: Vec::new(),
                moves: 0,
                moved_at: Instant::now(),
                delivered: false,
                generation,
            })
        }

        /// What process `pid` is to the share, read once and pinned by an open handle: `(runs
        /// the shared file, is the Store app frame host)`. Never anything for Persi or this
        /// helper; a process that cannot be read is neither.
        fn read(&self, pid: u32) -> (bool, bool) {
            if pid == 0 || self.policy.pids.contains(&pid) {
                return (false, false);
            }
            let mut known = self.known.borrow_mut();
            if let Some(k) = known.get(&pid) {
                if !k.ended() {
                    return (k.admitted, k.frame_host);
                }
                known.remove(&pid);
            }
            // SAFETY: the handle is kept in `known` and closed when the entry goes.
            let Ok(process) = (unsafe {
                OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                    false,
                    pid,
                )
            }) else {
                // Unreadable: not the shared app.
                return (false, false);
            };
            let image = query_image(process);
            let admitted = image
                .as_deref()
                .is_some_and(|p| same_path(p, &self.app.path));
            let frame_host = image.as_deref().is_some_and(|p| {
                let name = p.rsplit(['\\', '/']).next().unwrap_or(p);
                mask::app_of_image(name) == mask::FRAME_HOST
            });
            if known.len() >= MAX_KNOWN {
                known.retain(|_, k| (k.admitted || k.frame_host) && !k.ended());
            }
            known.insert(
                pid,
                Known {
                    process,
                    admitted,
                    frame_host,
                },
            );
            (admitted, frame_host)
        }

        /// Whether process `pid` runs the shared app's file. Never Persi or this helper.
        fn is_shared(&self, pid: u32) -> bool {
            self.read(pid).0
        }

        /// Whether the top-level window `hwnd` of process `pid` shows the shared app: its own,
        /// or a Store app's frame whose app inside runs the shared file ([`shows_shared`]).
        fn shows(&self, hwnd: isize, pid: u32) -> bool {
            shows_shared(self.read(pid), || {
                mask::framed_pid(HWND(hwnd as *mut _), pid).map(|inner| self.is_shared(inner))
            })
        }

        /// The shared app's visible top-level windows, front to back: on screen, not kept out of
        /// capture by Windows (the helper's overlays), showing the shared app ([`Self::shows`]).
        fn listed(&self) -> Vec<mask::Window> {
            mask::windows()
                .into_iter()
                .filter(|w| !mask::excluded_from_capture(w.hwnd) && self.shows(w.hwnd, w.pid))
                .collect()
        }

        /// The shared app's windows that show on a display, front to back.
        fn shown_windows(&self, displays: &[Display]) -> Vec<mask::Window> {
            let screens: Vec<Rect> = displays.iter().map(|d| d.bounds).collect();
            self.listed()
                .into_iter()
                .filter(|w| on_a_display(&screens, &w.bounds))
                .collect()
        }

        /// The windows to draw now, back to front.
        fn current_layout(&self) -> Vec<(isize, Rect)> {
            back_to_front(self.listed(), |_| true)
                .into_iter()
                .map(|w| (w.hwnd, w.bounds))
                .collect()
        }

        /// Starts a capture for every window of `layout` that has none, and ends the captures of
        /// windows no longer in it. A window whose capture cannot start is tried again at the
        /// next frame and stays black until then. A capture is kept only when its window still
        /// shows the shared app once the capture holds it: a window that closed and whose handle
        /// another app's window took between the list and the capture is never drawn. (A window
        /// that closes later ends its capture: the capture holds the window, not its number.)
        fn sync(&mut self, layout: &[(isize, Rect)]) {
            self.windows
                .retain(|c| layout.iter().any(|(hwnd, _)| *hwnd == c.hwnd));
            for (hwnd, _) in layout {
                if self.windows.iter().any(|c| c.hwnd == *hwnd) {
                    continue;
                }
                let Ok(c) = WindowCapture::new(&self.gpu, *hwnd, &self.ticker) else {
                    continue;
                };
                let still =
                    mask::owner(HWND(*hwnd as *mut _)).is_some_and(|pid| self.shows(*hwnd, pid));
                if still {
                    self.windows.push(c);
                }
            }
        }

        /// Waits until every window of `layout` with a capture has a first frame, each at most
        /// [`FIRST_FRAME`] after its capture began for the share's first frames and
        /// [`NEW_WINDOW`] after that, so a window that never paints delays no later frame.
        fn wait_first(&self, layout: &[(isize, Rect)]) {
            let limit = if self.delivered {
                NEW_WINDOW
            } else {
                FIRST_FRAME
            };
            loop {
                let seen = self.ticker.count();
                let now = Instant::now();
                let until = self
                    .windows
                    .iter()
                    .filter(|c| layout.iter().any(|(h, _)| *h == c.hwnd) && !c.has_frame())
                    .map(|c| c.started + limit)
                    .filter(|until| *until > now)
                    .min();
                let Some(until) = until else {
                    return;
                };
                self.ticker
                    .wait_beyond(seen, (until - now).min(LAYOUT_POLL));
            }
        }

        /// The display the shared frame covers: the pointer's, unless the shared app's front
        /// window covers more of another (`displays::choose`); with no window, the last one.
        fn choose(&mut self) -> Option<Display> {
            let all = displays::list();
            let pointer = displays::pointer().unwrap_or((0, 0));
            let front = self.shown_windows(&all).first().map(|w| w.bounds);
            let chosen = match (front, &self.shown) {
                (Some(rect), _) => displays::choose(&all, pointer, Some(rect)).cloned(),
                (None, Some(last)) if all.contains(last) => Some(last.clone()),
                (None, _) => displays::choose(&all, pointer, None).cloned(),
            };
            self.shown = chosen.clone();
            chosen
        }

        /// The number of the newest frame: every delivery and every layout change counts, from 1.
        fn seq(&self) -> u64 {
            1 + self.ticker.count() + self.moves
        }
    }

    impl Drop for AppScope {
        fn drop(&mut self) {
            if let Ok(mut running) = RUNNING.lock()
                && running
                    .as_ref()
                    .is_some_and(|p| p.generation == self.generation)
            {
                *running = None;
            }
        }
    }

    impl Scope for AppScope {
        fn refuse(&self, request: &Request) -> Option<Value> {
            refusal(request, crate::hooks::helper_time())
        }

        fn away(&self, front: Option<&Front>) -> Option<Away> {
            let visible = !self.shown_windows(&displays::list()).is_empty();
            away(visible, front.map(|f| f.pid), |pid| self.is_shared(pid))
        }

        fn admits(&self, pid: u32) -> bool {
            self.is_shared(pid)
        }

        fn display(&mut self) -> Option<Display> {
            self.choose()
        }

        fn grab(&mut self) -> Result<Frame, CaptureError> {
            let display = match self.shown.clone() {
                Some(d) => d,
                None => self.choose().ok_or(CaptureError::DisplayChanged)?,
            };
            let first = self.current_layout();
            self.sync(&first);
            self.wait_first(&first);
            // The first frames may take seconds: the windows are read again, so each is drawn
            // where it is now, one that closed meanwhile is not drawn and one that opened gets
            // its capture (black until its first frame).
            let layout = self.current_layout();
            self.sync(&layout);
            if layout != self.layout {
                self.moves += 1;
                self.moved_at = Instant::now();
                self.layout = layout.clone();
            }
            // Numbered before any window's frame is read: a frame that arrives while this one is
            // drawn or masked counts as newer, so a change wait never misses it (at the cost of
            // one more grab).
            let seq = self.seq();
            let bounds = display.bounds;
            let (w, h) = (bounds.width() as u32, bounds.height() as u32);
            if w == 0 || h == 0 {
                return Err(CaptureError::DisplayChanged);
            }
            let stride = w as usize * 4;
            let before = mask::protected_rects(&self.policy);
            let mut bgra = black(w, h);
            let mut newest = self.moved_at;
            let (mut capturing, mut drawn) = (0usize, 0usize);
            for (hwnd, at) in &layout {
                let Some(c) = self.windows.iter_mut().find(|c| c.hwnd == *hwnd) else {
                    // Its capture could not start: it stays black.
                    continue;
                };
                capturing += 1;
                if let Ok(Some(arrived)) = c.draw(&self.gpu, &mut bgra, stride, &bounds, at) {
                    drawn += 1;
                    newest = newest.max(arrived);
                }
            }
            if capturing > 0 && drawn == 0 {
                // Window captures running and not one frame of them: capture is not working.
                return Err(CaptureError::Timeout);
            }
            self.delivered |= drawn > 0;
            // Persi's and protected windows over the shared app, wherever they were while the
            // frame was drawn.
            let mut cover = before;
            for r in mask::protected_rects(&self.policy) {
                if !cover.contains(&r) {
                    cover.push(r);
                }
            }
            let masked_pixels =
                mask::apply(&mut bgra, w, h, stride, (bounds.left, bounds.top), &cover);
            Ok(Frame {
                bgra,
                width: w,
                height: h,
                stride,
                bounds,
                masked: cover,
                masked_pixels,
                arrived: newest,
                seq,
                composed: capture::now_100ns(),
            })
        }

        fn grab_after(&mut self, seq: u64, timeout: Duration) -> Result<Frame, CaptureError> {
            let deadline = Instant::now() + timeout;
            loop {
                let seen = self.ticker.count();
                // A new frame of any window, or a window that moved, opened or closed.
                if 1 + seen + self.moves > seq || self.current_layout() != self.layout {
                    return self.grab();
                }
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return Err(CaptureError::Timeout);
                }
                self.ticker.wait_beyond(seen, left.min(LAYOUT_POLL));
            }
        }
    }

    /// The start of a one-app share, from `Session::start` before hooks, overlays or capture
    /// start: checks the share and installs its scope, then returns `None` so the start goes on.
    /// A share the rules refuse, a file that is not there or Persi's own process is
    /// `bad_request`; no Windows Graphics Capture is `no_permission`.
    pub fn handle(session: &mut Session, request: &Request) -> runtime::Reply {
        let id = request.id;
        let refuse = |code: &str| Some(runtime::error(id, "start", code));
        let windows_dir = windows_dir();
        let Some(app) = super::read_share(request.get("share"), windows_dir.as_deref()) else {
            return refuse("bad_request");
        };
        // The file as it really is, every link and junction followed, is held to the path rule
        // too (`real_path_allowed`): a share that is a link into the Windows folder or onto a
        // protected app is refused. A file that cannot be read so is refused as missing.
        let canonical = |path: &str| {
            std::fs::canonicalize(path)
                .ok()
                .and_then(|p| p.to_str().map(str::to_owned))
        };
        let Some(real) =
            canonical(&app.path).filter(|p| super::real_path_allowed(p, windows_dir.as_deref()))
        else {
            return refuse("bad_request");
        };
        if !std::path::Path::new(&app.path).is_file() {
            return refuse("bad_request");
        }
        let policy = session.policy();
        // Persi itself is never the shared app (the Mac's host check), by the path the share
        // names or by the file as it really is, so no link reaches Persi's own file.
        if policy.pids.iter().any(|&pid| {
            image_path(pid).is_some_and(|image| {
                super::runs_shared_file(&image, canonical(&image).as_deref(), &app.path, &real)
            })
        }) {
            return refuse("bad_request");
        }
        let scope = match AppScope::new(app, policy) {
            Ok(scope) => scope,
            Err(CaptureError::Unsupported) => return refuse("no_permission"),
            Err(_) => return refuse("internal"),
        };
        if !session.set_scope(Box::new(scope)) {
            return refuse("internal");
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixtures() -> Value {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/shared/src/liveAgent/fixtures.json"
        );
        serde_json::from_str(&std::fs::read_to_string(path).expect("fixtures.json"))
            .expect("fixtures.json is JSON")
    }

    fn rows(f: &Value, section: &str) -> Vec<Value> {
        f[section]["rows"]
            .as_array()
            .unwrap_or_else(|| panic!("section {section}"))
            .clone()
    }

    fn request(line: &str) -> Request {
        protocol::parse_request(line, Platform::Windows)
            .unwrap_or_else(|| panic!("the Windows reader refuses {line}"))
    }

    fn act(command: &str) -> Request {
        request(&format!(
            r#"{{"id":7,"op":"act","obs":"o1","command":{command},"dryRun":false}}"#
        ))
    }

    const CODE: &str = r"C:\Users\Ada\AppData\Local\Programs\Microsoft VS Code\Code.exe";

    #[test]
    fn the_share_capability_reaches_the_session_but_never_hello() {
        assert_eq!(CAPABILITIES, &[crate::dispatch::ONE_APP_SHARE]);
        assert!(!protocol::CAPABILITIES.contains(&crate::dispatch::ONE_APP_SHARE));
        assert!(!protocol::GESTURE_CAPABILITIES.contains(&crate::dispatch::ONE_APP_SHARE));
    }

    #[test]
    fn app_shares_read_as_the_windows_share_fixtures_say() {
        let f = fixtures();
        let mut apps = 0;
        for row in rows(&f, "windowsShares") {
            let share = &row["share"];
            let valid = row["valid"].as_bool().unwrap();
            let read = read_share(Some(share), Some(r"C:\Windows"));
            if share["kind"] == "screen" {
                assert!(read.is_none(), "the whole screen is no app share");
                continue;
            }
            apps += 1;
            assert_eq!(read.is_some(), valid, "{}", row["name"]);
            if let Some(app) = read {
                assert_eq!(app.path, share["path"].as_str().unwrap());
                assert_eq!(app.bundle_id, share["bundleId"].as_str().unwrap());
                assert_eq!(app.name, share["name"].as_str().unwrap());
            }
        }
        assert!(apps >= 8, "too few app share rows: {apps}");
    }

    #[test]
    fn the_windows_folder_is_refused_wherever_it_is() {
        assert!(path_allowed(CODE, Some(r"C:\Windows")));
        assert!(!path_allowed(r"C:\Windows\System32\notepad.exe", None));
        assert!(!path_allowed(r"c:\WINDOWS\notepad.exe", None));
        assert!(!path_allowed(r"D:\Windows\app.exe", None));
        // An installation with its Windows folder elsewhere.
        assert!(!path_allowed(
            r"E:\WINNT\System32\app.exe",
            Some(r"E:\WinNT")
        ));
        assert!(!path_allowed(
            r"E:\WINNT\System32\app.exe",
            Some(r"E:\WinNT\")
        ));
        assert!(path_allowed(r"E:\WINNTX\app.exe", Some(r"E:\WinNT")));
        assert!(path_allowed(r"C:\Windowsless\app.exe", None));
        // The form: a drive path to an exe, no relative or empty part.
        assert!(!path_allowed(r"C:\Users\Ada\..\Bob\app.exe", None));
        assert!(!path_allowed(r"C:\Users\Ada\.\app.exe", None));
        assert!(!path_allowed(r"C:\Users\\Ada\app.exe", None));
        assert!(!path_allowed(r"\\server\share\app.exe", None));
        assert!(!path_allowed(r"C:\Users\Ada\app.exe.lnk", None));
        assert!(!path_allowed(r"C:app.exe", None));
        assert!(path_allowed(r"C:\Tools\APP.EXE", None));
    }

    #[test]
    fn a_share_through_a_link_is_held_to_the_rule_where_it_leads() {
        assert!(real_path_allowed(CODE, None));
        assert!(real_path_allowed(
            &format!(r"\\?\{CODE}"),
            Some(r"C:\Windows")
        ));
        // A link or junction into the Windows folder, wherever it is.
        assert!(!real_path_allowed(r"\\?\C:\Windows\System32\cmd.exe", None));
        assert!(!real_path_allowed(
            r"\\?\E:\WinNT\notepad.exe",
            Some(r"E:\WINNT")
        ));
        // Onto a protected app or Persi under another name.
        assert!(!real_path_allowed(
            r"\\?\C:\Program Files\KeePassXC\KeePassXC.exe",
            None
        ));
        assert!(!real_path_allowed(
            r"\\?\C:\Users\Ada\AppData\Local\Programs\Persi\Persi.exe",
            None
        ));
        // A network path, or no executable at the end.
        assert!(!real_path_allowed(r"\\?\UNC\server\share\app.exe", None));
        assert!(!real_path_allowed(r"\\?\C:\Tools\app.cmd", None));
    }

    #[test]
    fn a_store_frame_shows_the_shared_app_only_when_its_app_reads_as_it() {
        let never = || -> Option<bool> { panic!("the frame is read only for a frame host") };
        assert!(shows_shared((true, false), never));
        assert!(!shows_shared((false, false), never));
        assert!(shows_shared((false, true), || Some(true)));
        assert!(!shows_shared((false, true), || Some(false)));
        // A frame whose app cannot be read stays black.
        assert!(!shows_shared((false, true), || None));
    }

    #[test]
    fn image_paths_match_whole_and_case_folded() {
        assert!(same_path(CODE, &CODE.to_uppercase()));
        assert!(same_path(&format!(r"\\?\{CODE}"), CODE));
        assert!(!same_path(CODE, &CODE.replace("Code.exe", "Code2.exe")));
        // The file name alone never matches: the whole path does.
        assert!(!same_path(CODE, r"D:\Portable\Code.exe"));
        assert!(!same_path(CODE, &format!("{CODE} ")));
        assert!(under(r"C:\Windows\x.exe", r"C:\Windows\"));
        assert!(!under(r"C:\Windows", r"C:\Windows"));
        assert!(!under(r"C:\x.exe", ""));
    }

    #[test]
    fn persi_is_never_shared_by_the_named_path_or_the_real_one() {
        let persi = r"C:\Users\Ada\AppData\Local\Programs\Persi\Persi.exe";
        let link = r"C:\Users\Ada\Tools\notes.exe";
        let real = format!(r"\\?\{persi}");
        // The share names Persi's file itself.
        assert!(runs_shared_file(persi, None, persi, &real));
        assert!(runs_shared_file(&persi.to_uppercase(), None, persi, &real));
        // The share names a link whose real file is Persi's: the named path differs, the real
        // one matches the image.
        assert!(runs_shared_file(persi, None, link, &real));
        // The process reports a short or linked name whose real file is the share's.
        let short = r"C:\Users\Ada\AppData\Local\Programs\PERSI~1\Persi.exe";
        assert!(!runs_shared_file(short, None, link, &real));
        assert!(runs_shared_file(short, Some(&real), link, &real));
        // Another file by every name: no match.
        assert!(!runs_shared_file(CODE, Some(CODE), link, link));
        assert!(!runs_shared_file(CODE, None, persi, &real));
    }

    #[test]
    fn a_letter_windows_tells_apart_never_matches_an_ascii_one() {
        // Unicode lower case folds these onto ASCII letters; Windows keeps them apart, so they
        // name other files and must not admit another process.
        let kit = r"C:\Users\Ada\Tools\kit.exe";
        for other in [
            "C:\\Users\\Ada\\Tools\\\u{212A}it.exe", // KELVIN SIGN
            "C:\\Users\\Ada\\Tools\\k\u{0131}t.exe", // dotless i
            "C:\\Users\\Ada\\Tools\\k\u{0130}t.exe", // capital I with dot
            "C:\\U\u{017F}ers\\Ada\\Tools\\kit.exe", // long s
        ] {
            assert!(!same_path(kit, other), "{other}");
        }
        assert!(same_path(kit, r"c:\USERS\ada\TOOLS\KIT.EXE"));
        // A non-ASCII name still matches itself.
        let cafe = "C:\\Users\\Zo\u{00EB}\\Caf\u{00E9}\\app.exe";
        assert!(same_path(cafe, &format!(r"\\?\{cafe}")));
        // The Windows folder rule refuses: there a broad fold may only refuse more.
        assert!(under("C:\\W\u{00CD}NDOWS\\app.exe", "C:\\W\u{00ED}ndows"));
        assert!(!path_allowed(
            "E:\\W\u{00CD}NDOWS\\app.exe",
            Some("E:\\W\u{00ED}ndows")
        ));
    }

    #[test]
    fn only_a_window_on_a_display_keeps_the_app_from_being_away() {
        let screens = [Rect::new(0, 0, 1024, 768), Rect::new(1024, 0, 1920, 1080)];
        assert!(on_a_display(&screens, &Rect::new(20, 60, 440, 340)));
        assert!(on_a_display(&screens, &Rect::new(1500, 100, 400, 300)));
        // Partly on a display counts.
        assert!(on_a_display(&screens, &Rect::new(-100, -100, 120, 120)));
        // Parked far off screen, or with no area.
        assert!(!on_a_display(&screens, &Rect::new(-32000, -32000, 160, 28)));
        assert!(!on_a_display(&screens, &Rect::new(100, 100, 0, 0)));
        assert!(!on_a_display(&[], &Rect::new(20, 60, 440, 340)));
    }

    #[test]
    fn chords_that_leave_the_app_are_refused_as_the_fixture_says() {
        let f = fixtures();
        let rows = rows(&f, "oneAppChordsWindows");
        assert!(rows.len() >= 20);
        for row in rows {
            let keys = &row["keys"];
            let leaves = row["leaves"].as_bool().unwrap();
            let press = json!({"verb": "press", "keys": keys});
            assert_eq!(command_leaves(&press), leaves, "{keys}");
            // The second key of a chord can leave the app too.
            let then = json!({
                "verb": "press", "keys": ["ctrl", "k"],
                "then": {"keys": keys, "pending": "Waiting for the second key"}
            });
            assert_eq!(command_leaves(&then), leaves, "then {keys}");
        }
        // Each chord the brief names leaves.
        for keys in [
            json!(["alt", "tab"]),
            json!(["alt", "escape"]),
            json!(["ctrl", "escape"]),
            json!(["ctrl", "shift", "escape"]),
            json!(["alt", "f4"]),
            json!(["cmd", "r"]),
        ] {
            assert!(command_leaves(&json!({"verb": "press", "keys": keys})));
        }
        // A key list that cannot be read leaves.
        assert!(command_leaves(&json!({"verb": "press"})));
        assert!(command_leaves(
            &json!({"verb": "press", "keys": ["alt", 4]})
        ));
    }

    #[test]
    fn leaving_the_app_is_refused_before_any_module_runs() {
        let t = 12.5;
        let refused = |r: &Request| {
            let reply = refusal(r, t).expect("refused");
            assert!(
                protocol::encode(&reply, Platform::Windows).is_some(),
                "the desktop would refuse {reply}"
            );
            reply
        };
        let other_app = crate::runtime::act_reply(7, "refused", Some("other_app"), t);
        for command in [
            r#"{"verb":"open","name":"Notepad"}"#,
            r#"{"verb":"visit","url":"https://www.linkedin.com/","app":null}"#,
            r#"{"verb":"openFile","path":"C:\\Users\\Ada\\code\\persi\\src\\main.ts","app":"code.exe"}"#,
            r#"{"verb":"openFolder","path":"C:\\Users\\Ada\\code\\persi","app":null}"#,
            r#"{"verb":"place","targets":[{"bundleId":"code.exe","title":null,"slot":"left-third","display":"same"},{"bundleId":"msedge.exe","title":null,"slot":"right-two-thirds","display":"same"}]}"#,
            r#"{"verb":"arrange","layout":"pair","apps":["Notepad","Microsoft Edge"]}"#,
            r#"{"verb":"press","keys":["alt","tab"]}"#,
            r#"{"verb":"press","keys":["ctrl","shift","escape"]}"#,
        ] {
            assert_eq!(refused(&act(command)), other_app, "{command}");
        }
        // Steps inside the app go on to their module, which checks the pointer and the front.
        for command in [
            r#"{"verb":"move","x":10,"y":20}"#,
            r#"{"verb":"click","x":10,"y":20,"button":"left","count":1}"#,
            r#"{"verb":"scroll","x":10,"y":20,"dx":0,"dy":120}"#,
            r#"{"verb":"type","text":"hello"}"#,
            r#"{"verb":"press","keys":["ctrl","s"]}"#,
            r#"{"verb":"wait","ms":100}"#,
            r#"{"verb":"window","action":"full"}"#,
            r#"{"verb":"arrange","layout":"left","apps":[]}"#,
            r#"{"verb":"pressElement","n":3}"#,
            r#"{"verb":"typeElement","n":3,"text":"hi"}"#,
            r#"{"verb":"focusElement","n":3}"#,
            r#"{"verb":"drag","x1":100,"y1":100,"x2":600,"y2":400,"via":[],"button":"left","holdMs":120,"ms":null,"mods":[]}"#,
            r#"{"verb":"draw","strokes":[[{"x":100,"y":100},{"x":300,"y":100}]],"speed":700,"source":"path"}"#,
        ] {
            assert_eq!(refusal(&act(command), t), None, "{command}");
        }
        assert_eq!(
            refused(&request(r#"{"id":90,"op":"apps"}"#)),
            json!({"id": 90, "op": "apps", "generation": 0, "apps": []})
        );
        assert_eq!(
            refused(&request(
                r#"{"id":93,"op":"folders","query":"billing","limit":10}"#
            )),
            json!({"id": 93, "op": "folders", "folders": [], "complete": false})
        );
        assert_eq!(
            refused(&request(
                r#"{"id":27,"op":"facts","openBundle":"code.exe"}"#
            )),
            json!({"id": 27, "op": "facts", "withheld": "other_app"})
        );
        assert_eq!(
            refused(&request(
                r#"{"id":10,"op":"handoff","text":"Find my tax documents","destination":"Persi assistant"}"#
            )),
            json!({"id": 10, "op": "handoff", "error": "unsupported"})
        );
        for line in [
            r#"{"id":1,"op":"facts"}"#,
            r#"{"id":2,"op":"observe","elements":true}"#,
            r#"{"id":3,"op":"hitTest","obs":"o1","x":10,"y":20}"#,
            r#"{"id":4,"op":"selectWindow","ticket":9,"target":123}"#,
            r#"{"id":5,"op":"confirm","obs":"o1","text":"Press Send","seconds":8,"x":10,"y":20}"#,
            r#"{"id":6,"op":"waitChange","after":10,"timeoutMs":1500}"#,
        ] {
            assert_eq!(refusal(&request(line), t), None, "{line}");
        }
    }

    #[test]
    fn the_app_away_comes_before_another_app_in_front() {
        let shared = |pid: u32| pid == 42;
        assert_eq!(away(false, Some(42), shared), Some(Away::Gone));
        assert_eq!(away(false, None, shared), Some(Away::Gone));
        assert_eq!(away(true, Some(42), shared), None);
        assert_eq!(away(true, Some(7), shared), Some(Away::OtherApp));
        // Nothing in front is not the shared app.
        assert_eq!(away(true, None, shared), Some(Away::OtherApp));
    }

    #[test]
    fn windows_are_drawn_back_to_front_and_the_front_ones_kept() {
        // Front to back: odd numbers are the shared app's.
        let list: Vec<u32> = (1..=40).collect();
        let drawn = back_to_front(list, |w| w % 2 == 1);
        assert_eq!(drawn.len(), MAX_WINDOWS);
        assert_eq!(drawn.first(), Some(&31), "the back one first");
        assert_eq!(drawn.last(), Some(&1), "the front window last, on top");
    }

    #[test]
    fn placement_clips_to_the_window_the_content_and_the_display() {
        let display = Rect::new(-1920, 0, 1920, 1080);
        // Wholly inside.
        assert_eq!(
            placement(&display, &Rect::new(-1820, 100, 400, 300), (400, 300)),
            Some(Blit {
                src_x: 0,
                src_y: 0,
                dst_x: 100,
                dst_y: 100,
                width: 400,
                height: 300
            })
        );
        // Partly off the left edge.
        assert_eq!(
            placement(&display, &Rect::new(-2000, 50, 400, 300), (400, 300)),
            Some(Blit {
                src_x: 80,
                src_y: 0,
                dst_x: 0,
                dst_y: 50,
                width: 320,
                height: 300
            })
        );
        // Content smaller than the window (a resize not drawn yet), and larger.
        assert_eq!(
            placement(&display, &Rect::new(-1820, 100, 400, 300), (200, 500))
                .map(|b| (b.width, b.height)),
            Some((200, 300))
        );
        // On another display.
        assert_eq!(
            placement(&display, &Rect::new(10, 10, 400, 300), (400, 300)),
            None
        );
        assert_eq!(
            placement(&display, &Rect::new(-1820, 100, 400, 300), (0, 300)),
            None
        );
    }

    /// A BGRA image of one colour.
    fn image(w: u32, h: u32, px: [u8; 4]) -> Vec<u8> {
        px.repeat(w as usize * h as usize)
    }

    fn at(buf: &[u8], stride: usize, x: usize, y: usize) -> [u8; 4] {
        let i = y * stride + x * 4;
        [buf[i], buf[i + 1], buf[i + 2], buf[i + 3]]
    }

    #[test]
    fn the_shared_windows_are_composited_on_black_at_their_places() {
        let bounds = Rect::new(100, 200, 64, 48);
        let (w, h) = (64u32, 48u32);
        let stride = w as usize * 4;
        let mut frame = black(w, h);
        assert!(frame.chunks_exact(4).all(|p| p == [0, 0, 0, 255]));
        // A magenta window behind, a green one over part of it.
        let back = image(20, 10, [255, 0, 255, 255]);
        let front = image(10, 10, [0, 255, 0, 255]);
        let layers = [
            (Rect::new(110, 210, 20, 10), &back),
            (Rect::new(125, 215, 10, 10), &front),
        ];
        for (rect, pixels) in layers {
            let content = (rect.width() as u32, rect.height() as u32);
            let b = placement(&bounds, &rect, content).expect("on the display");
            let alpha = Alpha::of(false, content, 96);
            blit(
                &mut frame,
                stride,
                pixels,
                rect.width() as usize * 4,
                &b,
                alpha,
            );
        }
        assert_eq!(at(&frame, stride, 10, 10), [255, 0, 255, 255]);
        assert_eq!(
            at(&frame, stride, 26, 16),
            [0, 255, 0, 255],
            "the front window on top"
        );
        assert_eq!(at(&frame, stride, 34, 24), [0, 255, 0, 255]);
        assert_eq!(
            at(&frame, stride, 9, 10),
            [0, 0, 0, 255],
            "black around them"
        );
        assert_eq!(at(&frame, stride, 40, 40), [0, 0, 0, 255]);
        assert_eq!(at(&frame, stride, 63, 47), [0, 0, 0, 255]);
    }

    #[test]
    fn clear_and_partly_clear_pixels_blend_over_what_is_below() {
        let b = Blit {
            src_x: 0,
            src_y: 0,
            dst_x: 0,
            dst_y: 0,
            width: 4,
            height: 1,
        };
        let mut frame = image(4, 1, [100, 100, 100, 255]);
        let src = [
            [0, 0, 0, 0],      // clear: a rounded corner
            [50, 50, 50, 128], // half covered, premultiplied
            [200, 10, 10, 0],  // not premultiplied: a window that never wrote its alpha
            [10, 20, 30, 255], // opaque
        ]
        .concat();
        // A layered window: every pixel's alpha is its own.
        blit(&mut frame, 16, &src, 16, &b, Alpha::PerPixel);
        assert_eq!(at(&frame, 16, 0, 0), [100, 100, 100, 255]);
        assert_eq!(at(&frame, 16, 1, 0), [99, 99, 99, 255]);
        assert_eq!(at(&frame, 16, 2, 0), [200, 10, 10, 255]);
        assert_eq!(at(&frame, 16, 3, 0), [10, 20, 30, 255]);
        // A block that would run past either buffer draws nothing past it and never panics.
        let wide = Blit { width: 8, ..b };
        blit(&mut frame, 16, &src, 16, &wide, Alpha::PerPixel);
    }

    #[test]
    fn an_ordinary_window_is_clear_only_in_its_rounded_corners() {
        assert_eq!(Alpha::of(true, (40, 30), 144), Alpha::PerPixel);
        assert_eq!(
            Alpha::of(false, (40, 30), 144),
            Alpha::Corners {
                width: 40,
                height: 30,
                band: 12
            }
        );
        assert_eq!(
            Alpha::of(false, (40, 30), 0),
            Alpha::Corners {
                width: 40,
                height: 30,
                band: 8
            },
            "an unreadable scale reads as 100 %"
        );
        // A 40 by 30 window of GDI black text: every pixel (0, 0, 0, 0), over grey.
        let (w, h) = (40u32, 30u32);
        let stride = w as usize * 4;
        let mut frame = image(w, h, [100, 100, 100, 255]);
        let text = image(w, h, [0, 0, 0, 0]);
        let b = Blit {
            src_x: 0,
            src_y: 0,
            dst_x: 0,
            dst_y: 0,
            width: w,
            height: h,
        };
        blit(
            &mut frame,
            stride,
            &text,
            stride,
            &b,
            Alpha::of(false, (w, h), 96),
        );
        // Inside, the black text is drawn: no window below shows through it.
        for (x, y) in [(20, 15), (8, 15), (20, 8), (31, 22), (7, 8), (32, 21)] {
            assert_eq!(at(&frame, stride, x, y), [0, 0, 0, 255], "{x},{y}");
        }
        // The rounded corners keep what is below.
        for (x, y) in [
            (0, 0),
            (7, 7),
            (39, 0),
            (32, 7),
            (0, 29),
            (7, 22),
            (39, 29),
            (32, 22),
        ] {
            assert_eq!(at(&frame, stride, x, y), [100, 100, 100, 255], "{x},{y}");
        }
        // Clipped content keeps its own corners: a block from (30, 20) on.
        let mut frame = image(10, 10, [100, 100, 100, 255]);
        let clipped = Blit {
            src_x: 30,
            src_y: 20,
            width: 10,
            height: 10,
            ..b
        };
        blit(
            &mut frame,
            40,
            &text,
            stride,
            &clipped,
            Alpha::of(false, (w, h), 96),
        );
        assert_eq!(at(&frame, 40, 9, 9), [100, 100, 100, 255], "the corner");
        assert_eq!(at(&frame, 40, 0, 0), [0, 0, 0, 255], "inside");
    }
}
