//! Integrity levels (design section 7.2): Windows lets a process inject input only into windows
//! at an equal or lower integrity level, and says nothing when it drops the rest. So before every
//! `observe` and `act` the helper reads the level of the front window's process, and for an act
//! the level of the target window's process: higher than its own, or unreadable, means
//! `observe` answers `withheld: elevated_front` and `act` answers `refused: elevated_target`.
//!
//! The level is the last subauthority of the token's mandatory label (`TokenIntegrityLevel`):
//! low 0x1000, medium 0x2000, high 0x3000, system 0x4000. The comparison is pure and tested on
//! every OS; the reads are Windows only.
//!
//! It serves no capability by itself: runtime.rs checks it before every look and act.

/// The hello capabilities this module serves. dispatch.rs lists only what a module names here.
pub const CAPABILITIES: &[&str] = &[];

/// `SECURITY_MANDATORY_LOW_RID`.
pub const LOW: u32 = 0x1000;
/// `SECURITY_MANDATORY_MEDIUM_RID`: a standard user's apps.
pub const MEDIUM: u32 = 0x2000;
/// `SECURITY_MANDATORY_HIGH_RID`: an app run as administrator.
pub const HIGH: u32 = 0x3000;
/// `SECURITY_MANDATORY_SYSTEM_RID`.
pub const SYSTEM: u32 = 0x4000;

/// True when this helper, at level `own`, must not look at or act on a window of a process at
/// level `other`: the other is higher, or either level could not be read.
pub fn blocks(own: Option<u32>, other: Option<u32>) -> bool {
    match (own, other) {
        (Some(own), Some(other)) => other > own,
        _ => true,
    }
}

/// A level's name, for logs and test output.
pub fn name(level: u32) -> &'static str {
    match level {
        l if l >= SYSTEM => "system",
        l if l >= HIGH => "high",
        l if l >= MEDIUM => "medium",
        l if l >= LOW => "low",
        _ => "untrusted",
    }
}

#[cfg(windows)]
pub use self::win::*;

#[cfg(windows)]
mod win {
    use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND};
    use windows::Win32::Security::{
        GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TOKEN_MANDATORY_LABEL,
        TOKEN_QUERY, TokenIntegrityLevel,
    };
    use windows::Win32::System::Threading::{
        GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;

    /// The integrity level of a process's token, or `None` when it cannot be read.
    fn token_level(process: HANDLE) -> Option<u32> {
        let mut token = HANDLE::default();
        // SAFETY: `token` is an out pointer to a local; it is closed below.
        unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) }.ok()?;
        // The label holds a SID right after it; 64 bytes of `u64` keep both aligned.
        let mut buffer = [0u64; 16];
        let mut needed = 0u32;
        // SAFETY: the buffer is writable for the size given; `needed` is a local.
        let read = unsafe {
            GetTokenInformation(
                token,
                TokenIntegrityLevel,
                Some(buffer.as_mut_ptr().cast()),
                std::mem::size_of_val(&buffer) as u32,
                &mut needed,
            )
        };
        // SAFETY: the token was opened above.
        let _ = unsafe { CloseHandle(token) };
        read.ok()?;
        // SAFETY: GetTokenInformation filled the buffer with a TOKEN_MANDATORY_LABEL whose SID
        // points inside the same buffer, which lives until the end of this function.
        unsafe {
            let label = &*(buffer.as_ptr() as *const TOKEN_MANDATORY_LABEL);
            let sid = label.Label.Sid;
            if sid.0.is_null() {
                return None;
            }
            let count = GetSidSubAuthorityCount(sid);
            if count.is_null() || *count == 0 {
                return None;
            }
            let last = GetSidSubAuthority(sid, u32::from(*count - 1));
            (!last.is_null()).then(|| *last)
        }
    }

    /// This helper's own level.
    pub fn own_level() -> Option<u32> {
        // SAFETY: the pseudo handle of this process needs no closing.
        token_level(unsafe { GetCurrentProcess() })
    }

    /// The level of a process, or `None` when it cannot be opened or read (an elevated process
    /// may refuse a token read from a lower level: that reads as blocked).
    pub fn process_level(pid: u32) -> Option<u32> {
        // SAFETY: the handle is closed below.
        let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
        let level = token_level(process);
        // SAFETY: opened above.
        let _ = unsafe { CloseHandle(process) };
        level
    }

    /// The process that owns a window.
    pub fn window_pid(hwnd: HWND) -> Option<u32> {
        let mut pid = 0u32;
        // SAFETY: an out pointer to a local; a stale handle gives thread 0.
        let thread = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        (thread != 0 && pid != 0).then_some(pid)
    }

    /// True when this helper must not look at or act on `hwnd` (see [`super::blocks`]).
    pub fn blocks_window(hwnd: HWND) -> bool {
        super::blocks(own_level(), window_pid(hwnd).and_then(process_level))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_higher_or_unreadable_level_blocks() {
        assert!(!blocks(Some(MEDIUM), Some(MEDIUM)), "equal levels pass");
        assert!(!blocks(Some(MEDIUM), Some(LOW)), "a lower level passes");
        assert!(
            !blocks(Some(HIGH), Some(HIGH)),
            "CI runs elevated: equal passes"
        );
        assert!(!blocks(Some(HIGH), Some(MEDIUM)));
        assert!(
            blocks(Some(MEDIUM), Some(HIGH)),
            "an administrator window blocks"
        );
        assert!(blocks(Some(MEDIUM), Some(SYSTEM)));
        assert!(blocks(Some(HIGH), Some(SYSTEM)));
        assert!(blocks(Some(MEDIUM), None), "an unreadable window blocks");
        assert!(blocks(None, Some(LOW)), "an unreadable own level blocks");
        assert!(blocks(None, None));
        assert!(
            blocks(Some(MEDIUM), Some(MEDIUM + 0x100)),
            "medium plus is above medium"
        );
    }

    #[test]
    fn names_the_levels() {
        assert_eq!(name(0), "untrusted");
        assert_eq!(name(LOW), "low");
        assert_eq!(name(MEDIUM), "medium");
        assert_eq!(name(MEDIUM + 0x100), "medium");
        assert_eq!(name(HIGH), "high");
        assert_eq!(name(SYSTEM), "system");
        assert_eq!(name(0x5000), "system");
    }
}
