//! The Windows this helper needs: Windows 10 version 2004, build 19041, or later (design
//! sections 1 and 8; parity row 1).
//!
//! The macOS helper refuses an old macOS before it serves anything: `LiveAgent.run()` exits with
//! status 3 (`guard #available(macOS 14, *) else { _exit(3) }`), so the desktop gets no hello and
//! the session does not start. main.rs does the same here, before it opens the pipe: on a build
//! below [`MIN_BUILD`], or one it cannot read, the helper exits with [`EXIT_UNSUPPORTED`] and
//! answers nothing. Off Windows nothing is checked: this crate builds no session there.
//!
//! 19041 is the first build where `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` keeps the
//! overlays out of every capture (design section 8). An older build already gets no overlay
//! (overlay/mod.rs destroys a window whose affinity does not read back), so this check turns a
//! late failure into a refusal before the session starts.
//!
//! The build comes from `RtlGetVersion`. `GetVersionExW` and `VerifyVersionInfoW` answer what the
//! process's manifest declares, and a process with no manifest (a test executable) reads
//! Windows 8, build 9200, on every newer Windows. `RtlGetVersion` reads the real build in every
//! process.

/// The oldest build the helper runs on: Windows 10 version 2004.
pub const MIN_BUILD: u32 = 19041;

/// The exit status on an older build, the Mac helper's status for an older macOS.
pub const EXIT_UNSUPPORTED: i32 = 3;

/// Whether a build may run the helper. A build that could not be read never may.
pub fn supported(build: Option<u32>) -> bool {
    build.is_some_and(|b| b >= MIN_BUILD)
}

/// The build the check reads when a test names one (`--os-build`): the lower of the two, so a
/// test can only make the helper refuse, never let an older Windows run it.
pub fn effective(real: Option<u32>, injected: Option<u32>) -> Option<u32> {
    match (real, injected) {
        (Some(real), Some(injected)) => Some(real.min(injected)),
        (real, None) => real,
        (None, Some(_)) => None,
    }
}

/// The check main.rs runs before the pipe, with the build reader passed in so a test can give
/// another one: `Ok(build)` when this Windows may run the helper, `Err(build as read)` when not.
pub fn check(read: impl FnOnce() -> Option<u32>) -> Result<u32, Option<u32>> {
    let build = read();
    match build {
        Some(b) if supported(build) => Ok(b),
        _ => Err(build),
    }
}

/// The real build of this Windows, from `RtlGetVersion`; `None` if it did not answer.
#[cfg(windows)]
pub fn build() -> Option<u32> {
    /// `OSVERSIONINFOW`, declared here: the crate's Win32 surface leaves out SystemInformation.
    #[repr(C)]
    struct OsVersionInfo {
        size: u32,
        major: u32,
        minor: u32,
        build: u32,
        platform: u32,
        service_pack: [u16; 128],
    }
    windows::core::link!("ntdll.dll" "system" fn RtlGetVersion(info: *mut OsVersionInfo) -> i32);
    let mut info = OsVersionInfo {
        size: std::mem::size_of::<OsVersionInfo>() as u32,
        major: 0,
        minor: 0,
        build: 0,
        platform: 0,
        service_pack: [0; 128],
    };
    // SAFETY: `info` is a writable OSVERSIONINFOW with its size set, as RtlGetVersion requires.
    let status = unsafe { RtlGetVersion(&mut info) };
    (status == 0 && info.major > 0).then_some(info.build)
}

/// Off Windows there is no Windows build.
#[cfg(not(windows))]
pub fn build() -> Option<u32> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_a_build_before_19041_or_one_it_cannot_read() {
        assert!(!supported(Some(18363)), "Windows 10 version 1909");
        assert!(
            !supported(Some(19040)),
            "one build before Windows 10 version 2004"
        );
        assert!(supported(Some(19041)), "Windows 10 version 2004");
        assert!(supported(Some(26100)), "Windows 11 24H2 and Server 2025");
        assert!(!supported(Some(9200)), "what a shimmed GetVersionExW reads");
        assert!(!supported(None), "an unreadable build fails closed");
        assert_eq!(check(|| Some(19040)), Err(Some(19040)));
        assert_eq!(check(|| None), Err(None));
        assert_eq!(check(|| Some(19041)), Ok(19041));
        assert_eq!(check(|| Some(22631)), Ok(22631));
    }

    #[test]
    fn an_injected_build_can_only_make_the_helper_refuse() {
        assert_eq!(effective(Some(26100), None), Some(26100));
        assert_eq!(effective(Some(26100), Some(19040)), Some(19040));
        assert_eq!(effective(Some(18363), Some(26100)), Some(18363));
        assert_eq!(effective(None, Some(26100)), None);
        assert_eq!(effective(None, None), None);
        assert!(!supported(effective(Some(18363), Some(u32::MAX))));
    }

    /// On the Windows runners (x64 and arm64) the real build reads and passes.
    #[cfg(windows)]
    #[test]
    fn this_windows_reads_its_real_build() {
        let build = build();
        assert!(supported(build), "this Windows read as build {build:?}");
    }
}
