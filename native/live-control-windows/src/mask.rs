//! Masking of protected windows in a captured frame (design D-06).
//!
//! Windows Graphics Capture has no process filter, so the helper blacks out every window of
//! Persi, of a protected app and of the helper itself, by its visible frame plus a margin. It
//! samples masked windows every few milliseconds and before and after each copy, retries while
//! the list is changing, and masks every place a window held around the frame's composition
//! time ([`covering`]), so a window that moved during the capture cannot leak. Windows that Windows
//! itself keeps out of capture (the helper's overlays) need no mask and get none.
//!
//! It serves no capability by itself: capture.rs uses it for `observe`.

use crate::displays::Rect;

/// The hello capabilities this module serves. dispatch.rs lists only what a module names here.
pub const CAPABILITIES: &[&str] = &[];

/// Pixels added on every side of a masked window's visible frame, for resize borders and the
/// edge pixels of a scaled frame.
pub const MARGIN: i32 = 4;

/// The process that draws every Store app's frame (`ApplicationFrameHost.exe`): the frame
/// belongs to it, the app to the process of the `Windows.UI.Core.CoreWindow` inside it.
pub const FRAME_HOST: &str = "applicationframehost.exe";

/// Window classes of a console or terminal, whatever process owns them.
pub const TERMINAL_CLASSES: &[&str] = &[
    "ConsoleWindowClass",
    "CASCADIA_HOSTING_WINDOW_CLASS",
    "PseudoConsoleWindow",
];

/// The app id of a process that could be read, by its image file name: empty when the name maps
/// to no app id (`Ünlü.exe`, `_tool.exe`). Every protected and Persi app id is plain ASCII, so
/// such an app is none of them; only a process that cannot be read fails closed.
pub fn app_of_image(name: &str) -> String {
    crate::protocol::windows_app_id(name).unwrap_or_default()
}

/// The most `Windows.UI.Core.CoreWindow` children of one Store app frame [`framed_app`] reads.
pub const MAX_FRAME_CHILDREN: usize = 16;

/// The app process a Store app's frame shows, from the owners of its `CoreWindow` children in
/// order (0: unreadable). The frame host's own children and unreadable ones are skipped. `None`
/// when no child is another process's, or when children of two different processes are there:
/// then the frame cannot say which app it shows, and every caller fails closed on it.
pub fn framed_app(frame_pid: u32, children: impl IntoIterator<Item = u32>) -> Option<u32> {
    let mut found = None;
    for pid in children
        .into_iter()
        .take(MAX_FRAME_CHILDREN)
        .filter(|&p| p != 0 && p != frame_pid)
    {
        match found {
            None => found = Some(pid),
            Some(seen) if seen == pid => {}
            Some(_) => return None,
        }
    }
    found
}

/// The process and app id a top-level window shows, from its owner `pid` and that process's
/// image file name (`None`: unreadable). A Store app's frame (`FRAME_HOST`) shows the app inside
/// it: `framed` reads that app's process and image name. `None` when a process cannot be read or
/// the frame holds no app: every caller fails closed on it (withheld, refused, masked).
pub fn shown_app(
    pid: u32,
    image: Option<&str>,
    framed: impl FnOnce() -> Option<(u32, Option<String>)>,
) -> Option<(u32, String)> {
    let app = app_of_image(image?);
    if app != FRAME_HOST {
        return Some((pid, app));
    }
    let (inner, image) = framed()?;
    Some((inner, app_of_image(&image?)))
}

/// Whether `policy` masks the top-level window `hwnd` of process `pid`, whose image file name is
/// `image` (`None`: unreadable). Its own window or process first; then, with protected apps on,
/// the app it shows ([`shown_app`]: a Store app's frame by the app inside it, which `framed`
/// reads). A window whose process cannot be read, or a frame that holds no readable app, is
/// masked: what cannot be read may be a protected app, so it fails closed. A readable process
/// whose name maps to no app id is an ordinary app and is not masked.
pub fn masks_window(
    policy: &Policy,
    hwnd: isize,
    pid: u32,
    image: Option<&str>,
    framed: impl FnOnce() -> Option<(u32, Option<String>)>,
) -> bool {
    if policy.masks(hwnd, pid, None) {
        return true;
    }
    if !policy.protected_apps {
        return false;
    }
    match shown_app(pid, image, framed) {
        None => true,
        Some((shown, app)) => policy.masks(hwnd, shown, Some(&app)),
    }
}

/// What to mask. The helper builds it with [`Policy::helper`]; a test names its own windows.
#[derive(Clone, Debug, Default)]
pub struct Policy {
    /// Every window of these processes.
    pub pids: Vec<u32>,
    /// These windows, by HWND value.
    pub windows: Vec<isize>,
    /// Every window of Persi and of the protected apps (`WINDOWS_DENIED_APP_IDS` and
    /// `WINDOWS_PERSI_APP_IDS`), by app id.
    pub protected_apps: bool,
}

impl Policy {
    /// The helper's policy: its own windows, its parent's (Persi) and every protected app.
    pub fn helper(own_pid: u32, parent_pid: Option<u32>) -> Self {
        let mut pids = vec![own_pid];
        pids.extend(parent_pid);
        Policy {
            pids,
            windows: Vec::new(),
            protected_apps: true,
        }
    }

    /// True when a window of `pid` with app id `app` (if readable) is masked.
    pub fn masks(&self, hwnd: isize, pid: u32, app: Option<&str>) -> bool {
        self.windows.contains(&hwnd)
            || self.pids.contains(&pid)
            || (self.protected_apps && app.is_some_and(crate::protocol::is_denied_windows_app))
    }
}

/// True when two mask lists cover the same windows at the same places, in any order.
pub fn same(a: &[Rect], b: &[Rect]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut a = a.to_vec();
    let mut b = b.to_vec();
    let key = |r: &Rect| (r.left, r.top, r.right, r.bottom);
    a.sort_by_key(key);
    b.sort_by_key(key);
    a == b
}

/// How long the compositor may lag a window move, in 100 ns units (inferred: a few display
/// refreshes, with room for a busy machine).
pub const COMPOSE_LAG: i64 = 50 * 10_000;

/// The mask for a frame composed at `composed`, from timed mask lists (oldest first, times in
/// 100 ns units on the clock of `composed`): every list read since `composed - COMPOSE_LAG`, plus
/// the newest list read before then. The capturer samples masked windows every few
/// milliseconds, so a window that moved around the composition is masked at every place it held.
pub fn covering(history: &[(i64, Vec<Rect>)], composed: i64) -> Vec<Rect> {
    let since = composed.saturating_sub(COMPOSE_LAG);
    let first = history.iter().rposition(|(t, _)| *t <= since).unwrap_or(0);
    let mut out: Vec<Rect> = Vec::new();
    for (_, list) in &history[first..] {
        for r in list {
            if !out.contains(r) {
                out.push(*r);
            }
        }
    }
    out
}

/// Blacks out every rectangle in a BGRA buffer of `width` by `height` pixels whose top left pixel
/// is the physical pixel `origin`. Rectangles are physical pixels; each is grown by [`MARGIN`].
/// Returns the number of pixels blacked out.
pub fn apply(
    bgra: &mut [u8],
    width: u32,
    height: u32,
    stride: usize,
    origin: (i32, i32),
    rects: &[Rect],
) -> usize {
    let buffer = Rect::new(origin.0, origin.1, width as i32, height as i32);
    let mut count = 0;
    for r in rects {
        let clip = r.outset(MARGIN).intersect(&buffer);
        if clip.is_empty() {
            continue;
        }
        let x0 = (clip.left - origin.0) as usize;
        let x1 = (clip.right - origin.0) as usize;
        for y in (clip.top - origin.1) as usize..(clip.bottom - origin.1) as usize {
            let row = &mut bgra[y * stride + x0 * 4..y * stride + x1 * 4];
            for px in row.chunks_exact_mut(4) {
                px.copy_from_slice(&[0, 0, 0, 255]);
            }
            count += x1 - x0;
        }
    }
    count
}

#[cfg(windows)]
pub use self::win::*;

#[cfg(windows)]
mod win {
    use super::Policy;
    use crate::displays::Rect;
    use std::collections::HashMap;
    use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT};
    use windows::Win32::Graphics::Dwm::{
        DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
        QueryFullProcessImageNameW,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, FindWindowExW, GetClassNameW, GetWindowDisplayAffinity, GetWindowRect,
        GetWindowThreadProcessId, IsIconic, IsWindowVisible, WDA_EXCLUDEFROMCAPTURE,
    };
    use windows::core::{BOOL, PCWSTR, PWSTR, w};

    /// A window's visible frame: DWM's extended frame bounds, which leave out the drop shadow,
    /// else its window rectangle.
    pub fn frame_bounds(hwnd: HWND) -> Option<Rect> {
        let mut r = RECT::default();
        // SAFETY: `r` is a RECT and the size passed is its size.
        let dwm = unsafe {
            DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                &mut r as *mut RECT as *mut _,
                size_of::<RECT>() as u32,
            )
        };
        // SAFETY: out pointer to a local.
        if dwm.is_err() && unsafe { GetWindowRect(hwnd, &mut r) }.is_err() {
            return None;
        }
        let rect = crate::displays::rect(&r);
        (!rect.is_empty()).then_some(rect)
    }

    /// True when the window is on screen: visible, not minimized and not cloaked (another virtual
    /// desktop, a suspended Store app).
    pub fn on_screen(hwnd: HWND) -> bool {
        // SAFETY: plain queries on a window handle; a stale handle reads as not visible.
        unsafe {
            if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
                return false;
            }
            let mut cloaked: u32 = 0;
            let _ = DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED,
                &mut cloaked as *mut u32 as *mut _,
                size_of::<u32>() as u32,
            );
            cloaked == 0
        }
    }

    /// The image file name of a process (`Notepad.exe`), or `None` when it cannot be read.
    pub fn image_name(pid: u32) -> Option<String> {
        // SAFETY: the handle is closed below; the buffer outlives the call.
        unsafe {
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
            let mut buf = [0u16; 1024];
            let mut len = buf.len() as u32;
            let read = QueryFullProcessImageNameW(
                process,
                PROCESS_NAME_WIN32,
                PWSTR(buf.as_mut_ptr()),
                &mut len,
            );
            let _ = CloseHandle(process);
            read.ok()?;
            let path = String::from_utf16_lossy(&buf[..len as usize]);
            path.rsplit(['\\', '/']).next().map(str::to_string)
        }
    }

    /// The app id of a process (its exe file name, `protocol::windows_app_id`), or `None` when
    /// it cannot be read or its name maps to no app id.
    pub fn app_id(pid: u32) -> Option<String> {
        crate::protocol::windows_app_id(&image_name(pid)?)
    }

    /// The process that owns a window, or `None` when unreadable.
    pub fn owner(hwnd: HWND) -> Option<u32> {
        let mut pid = 0u32;
        // SAFETY: an out pointer to a local; a stale handle gives 0.
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        (pid != 0).then_some(pid)
    }

    /// A window's class name, empty when unreadable.
    pub fn class_name(hwnd: HWND) -> String {
        let mut buf = [0u16; 128];
        // SAFETY: the buffer outlives the call; a stale handle reads as no class.
        let n = unsafe { GetClassNameW(hwnd, &mut buf) };
        String::from_utf16_lossy(&buf[..n.clamp(0, 128) as usize])
    }

    /// The app process inside a Store app's frame, by every `Windows.UI.Core.CoreWindow` child
    /// it holds, not only the first ([`super::framed_app`]). `None` when the frame holds no app
    /// yet, every child is the frame host's own, or children of two apps are there.
    pub fn framed_pid(frame: HWND, frame_pid: u32) -> Option<u32> {
        let mut owners: Vec<u32> = Vec::new();
        let mut after: Option<HWND> = None;
        while owners.len() < super::MAX_FRAME_CHILDREN {
            // SAFETY: a child lookup by class on a window handle, after the previous child
            // found; a stale handle finds nothing.
            let Ok(core) = (unsafe {
                FindWindowExW(
                    Some(frame),
                    after,
                    w!("Windows.UI.Core.CoreWindow"),
                    PCWSTR::null(),
                )
            }) else {
                break;
            };
            if core.is_invalid() {
                break;
            }
            owners.push(owner(core).unwrap_or(0));
            after = Some(core);
        }
        super::framed_app(frame_pid, owners)
    }

    /// The process and app id a top-level window shows: its own, or for a Store app's frame
    /// the app's inside it ([`framed_pid`]). The app id is empty for a name that maps to none.
    /// `None` when a process cannot be read or the frame holds no app ([`super::shown_app`]):
    /// every caller fails closed on it (withheld, refused, masked).
    pub fn window_app(hwnd: HWND) -> Option<(u32, String)> {
        let pid = owner(hwnd)?;
        super::shown_app(pid, image_name(pid).as_deref(), || {
            let inner = framed_pid(hwnd, pid)?;
            Some((inner, image_name(inner)))
        })
    }

    /// One top-level window on screen.
    #[derive(Clone, Debug)]
    pub struct Window {
        pub hwnd: isize,
        pub pid: u32,
        pub bounds: Rect,
    }

    unsafe extern "system" fn collect(hwnd: HWND, data: LPARAM) -> BOOL {
        // SAFETY: `data` is the `Vec<HWND>` that `windows` passed in and outlives the call.
        let list = unsafe { &mut *(data.0 as *mut Vec<HWND>) };
        list.push(hwnd);
        BOOL(1)
    }

    /// Every top-level window on screen, front to back.
    pub fn windows() -> Vec<Window> {
        let mut handles: Vec<HWND> = Vec::new();
        // SAFETY: the callback only pushes into `handles`, which lives across the call.
        unsafe {
            let _ = EnumWindows(
                Some(collect),
                LPARAM(&mut handles as *mut Vec<HWND> as isize),
            );
        }
        handles
            .into_iter()
            .filter(|&h| on_screen(h))
            .filter_map(|h| {
                let mut pid = 0u32;
                // SAFETY: out pointer to a local.
                unsafe { GetWindowThreadProcessId(h, Some(&mut pid)) };
                Some(Window {
                    hwnd: h.0 as isize,
                    pid,
                    bounds: frame_bounds(h)?,
                })
            })
            .collect()
    }

    /// True when Windows keeps the window out of every capture (`WDA_EXCLUDEFROMCAPTURE`), as
    /// it does the helper's own overlays: it never reaches a frame, so it needs no mask.
    pub fn excluded_from_capture(hwnd: isize) -> bool {
        let mut affinity = 0u32;
        // SAFETY: out pointer to a local; a stale handle fails and reads as not excluded.
        unsafe { GetWindowDisplayAffinity(HWND(hwnd as *mut _), &mut affinity) }.is_ok()
            && affinity == WDA_EXCLUDEFROMCAPTURE.0
    }

    /// Every on-screen window the policy masks, now ([`super::masks_window`]). A window Windows
    /// already excludes from capture is left out, so the helper's own overlays never black out
    /// what they point at. A Store app's frame is judged by the app inside it (Settings is
    /// masked); a window whose process cannot be read, or a frame whose app cannot be read, is
    /// masked.
    pub fn protected_windows(policy: &Policy) -> Vec<Window> {
        let mut images: HashMap<u32, Option<String>> = HashMap::new();
        let mut image_of = |pid: u32| images.entry(pid).or_insert_with(|| image_name(pid)).clone();
        windows()
            .into_iter()
            .filter(|w| !excluded_from_capture(w.hwnd))
            .filter(|w| {
                // Nothing is read for a window the policy names by itself or its process.
                if policy.masks(w.hwnd, w.pid, None) {
                    return true;
                }
                if !policy.protected_apps {
                    return false;
                }
                let image = image_of(w.pid);
                super::masks_window(policy, w.hwnd, w.pid, image.as_deref(), || {
                    let inner = framed_pid(HWND(w.hwnd as *mut _), w.pid)?;
                    Some((inner, image_of(inner)))
                })
            })
            .collect()
    }

    /// The visible frames of every window the policy masks, now.
    pub fn protected_rects(policy: &Policy) -> Vec<Rect> {
        protected_windows(policy)
            .into_iter()
            .map(|w| w.bounds)
            .collect()
    }

    /// The visible frames of these windows now, skipping any no longer on screen. Cheap enough
    /// to call every few milliseconds.
    pub fn bounds_of(hwnds: &[isize]) -> Vec<Rect> {
        hwnds
            .iter()
            .map(|&h| HWND(h as *mut _))
            .filter(|&h| on_screen(h))
            .filter_map(frame_bounds)
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_store_frame_shows_the_one_app_among_all_its_core_windows() {
        const HOST: u32 = 40;
        // The first CoreWindow child is the frame host's own or unreadable: a later one shows
        // the app, so the frame is not left unread.
        assert_eq!(framed_app(HOST, [HOST, 0, 77]), Some(77));
        assert_eq!(framed_app(HOST, [77, 77]), Some(77));
        // No app yet, or children of two apps: the frame cannot say, and callers fail closed.
        assert_eq!(framed_app(HOST, []), None);
        assert_eq!(framed_app(HOST, [HOST, 0]), None);
        assert_eq!(framed_app(HOST, [77, 78]), None);
        assert_eq!(framed_app(HOST, [0, 77, HOST, 78]), None);
        // Bounded: children past the limit are not read.
        let many = std::iter::repeat_n(HOST, MAX_FRAME_CHILDREN).chain([77]);
        assert_eq!(framed_app(HOST, many), None);
    }

    #[test]
    fn lists_compare_in_any_order() {
        let a = Rect::new(0, 0, 10, 10);
        let b = Rect::new(5, 5, 10, 10);
        assert!(same(&[a, b], &[b, a]));
        assert!(!same(&[a, b], &[a]));
        assert!(!same(&[a], &[Rect::new(0, 0, 10, 11)]));
    }

    #[test]
    fn a_frame_is_masked_wherever_a_window_was_while_it_was_composed() {
        let ms = |v: i64| v * 10_000;
        let (a, b, c, d) = (
            Rect::new(0, 0, 10, 10),
            Rect::new(20, 0, 10, 10),
            Rect::new(40, 0, 10, 10),
            Rect::new(60, 0, 10, 10),
        );
        let history = vec![
            (ms(0), vec![a]),
            (ms(500), vec![b]),
            (ms(990), vec![c]),
            (ms(1000), vec![d]),
        ];
        // Composed at 1000: the lag reaches back to 950, so b (the newest list before 950), c
        // and d.
        assert_eq!(covering(&history, ms(1000)), vec![b, c, d]);
        // Composed long after: only the newest list.
        assert_eq!(covering(&history, ms(2000)), vec![d]);
        // Composed before every list: all of them.
        let early = vec![(ms(200), vec![a]), (ms(250), vec![b])];
        assert_eq!(covering(&early, ms(210)), vec![a, b]);
        assert!(covering(&[], 0).is_empty());
    }

    #[test]
    fn the_policy_masks_by_window_process_and_app() {
        let p = Policy::helper(10, Some(20));
        assert!(p.masks(1, 10, None));
        assert!(p.masks(1, 20, None));
        assert!(p.masks(1, 30, Some("persi.exe")));
        assert!(p.masks(1, 30, Some("1password.exe")));
        assert!(!p.masks(1, 30, Some("notepad.exe")));
        assert!(!p.masks(1, 30, None));
        let only = Policy {
            windows: vec![7],
            ..Policy::default()
        };
        assert!(only.masks(7, 1, None));
        assert!(!only.masks(8, 1, Some("persi.exe")));
    }

    #[test]
    fn only_an_unreadable_process_or_an_empty_store_frame_fails_closed() {
        let no_frame = || None;
        assert_eq!(
            shown_app(7, Some("Notepad.exe"), no_frame),
            Some((7, "notepad.exe".to_string()))
        );
        // A readable process whose name maps to no app id is an ordinary app, not elevated.
        for name in ["Ünlü.exe", "_tool.exe", "微信.exe"] {
            assert_eq!(shown_app(7, Some(name), no_frame), Some((7, String::new())));
        }
        assert_eq!(shown_app(7, None, no_frame), None);
        // A Store app's frame shows the app inside it; unreadable or empty fails closed.
        let host = Some("ApplicationFrameHost.exe");
        assert_eq!(
            shown_app(3, host, || Some((9, Some("SystemSettings.exe".into())))),
            Some((9, "systemsettings.exe".to_string()))
        );
        assert_eq!(
            shown_app(3, host, || Some((9, Some("Ünlü.exe".into())))),
            Some((9, String::new()))
        );
        assert_eq!(shown_app(3, host, || Some((9, None))), None);
        assert_eq!(shown_app(3, host, no_frame), None);
    }

    #[test]
    fn an_unreadable_window_is_masked_under_the_helper_policy() {
        let p = Policy::helper(10, Some(20));
        let none = || -> Option<(u32, Option<String>)> { panic!("only a frame is opened") };
        // An ordinary app, and one whose name maps to no app id, are left alone.
        assert!(!masks_window(&p, 1, 30, Some("Notepad.exe"), none));
        assert!(!masks_window(&p, 1, 30, Some("Ünlü.exe"), none));
        // A protected app or Persi by name, and the helper's and Persi's processes.
        assert!(masks_window(&p, 1, 30, Some("KeePassXC.exe"), none));
        assert!(masks_window(&p, 1, 30, Some("Persi.exe"), none));
        assert!(masks_window(&p, 1, 10, None, none));
        assert!(masks_window(&p, 1, 20, Some("anything.exe"), none));
        // A process that cannot be read may be a protected app: masked.
        assert!(masks_window(&p, 1, 30, None, none));
        // A Store app's frame: by the app inside; an unreadable or empty frame is masked.
        let host = Some("ApplicationFrameHost.exe");
        assert!(!masks_window(&p, 1, 3, host, || Some((
            9,
            Some("Calc.exe".into())
        ))));
        assert!(masks_window(&p, 1, 3, host, || {
            Some((9, Some("SystemSettings.exe".into())))
        }));
        assert!(masks_window(&p, 1, 3, host, || Some((
            20,
            Some("x.exe".into())
        ))));
        assert!(masks_window(&p, 1, 3, host, || Some((9, None))));
        assert!(masks_window(&p, 1, 3, host, || None));
        // Without protected apps (a test that names its own windows) nothing is read.
        let named = Policy {
            windows: vec![7],
            ..Policy::default()
        };
        assert!(masks_window(&named, 7, 30, None, none));
        assert!(!masks_window(&named, 8, 30, None, none));
    }

    #[test]
    fn apply_blacks_out_with_the_margin_and_clips() {
        let (w, h) = (40u32, 30u32);
        let stride = w as usize * 4;
        let mut buf = vec![200u8; stride * h as usize];
        // The buffer's top left is physical (100, 50). A 10x10 window at (110, 60).
        let n = apply(
            &mut buf,
            w,
            h,
            stride,
            (100, 50),
            &[Rect::new(110, 60, 10, 10)],
        );
        let side = (10 + 2 * MARGIN) as usize;
        assert_eq!(n, side * side);
        let px = |x: usize, y: usize| &buf[y * stride + x * 4..y * stride + x * 4 + 4];
        assert_eq!(px(6, 6), [0, 0, 0, 255]);
        assert_eq!(px(23, 23), [0, 0, 0, 255]);
        assert_eq!(px(5, 6), [200, 200, 200, 200]);
        assert_eq!(px(24, 24), [200, 200, 200, 200]);
        // Partly off the buffer: clipped, no panic.
        let n = apply(
            &mut buf,
            w,
            h,
            stride,
            (100, 50),
            &[Rect::new(90, 40, 15, 15)],
        );
        assert_eq!(n, (5 + MARGIN as usize) * (5 + MARGIN as usize));
        assert_eq!(
            apply(&mut buf, w, h, stride, (100, 50), &[Rect::new(0, 0, 5, 5)]),
            0
        );
    }
}
