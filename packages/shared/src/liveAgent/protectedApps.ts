/** Shared between the capture selector and the action rules. */
export const DENYLIST_BUNDLE_IDS: ReadonlySet<string> = new Set([
  "com.1password.1password",
  "com.agilebits.onepassword7",
  "com.agilebits.onepassword-osx",
  "com.bitwarden.desktop",
  "com.lastpass.LastPass",
  "com.dashlane.Dashlane",
  "com.dashlane.dashlanephonefinal",
  "org.keepassxc.keepassxc",
  "com.apple.keychainaccess",
  "com.apple.Passwords",
  "com.apple.systempreferences",
  "com.apple.Settings",
  "com.apple.SecurityAgent",
]);

export const PERSI_BUNDLE_PREFIXES: ReadonlyArray<string> = [
  "com.specweave.studio",
  "com.specweave.SpecWeaveStudio",
];

const lower = (value: string) => value.toLowerCase();

/** Bundle ids compare without regard to case, as macOS treats them. */
const DENYLIST_LOWER = new Set([...DENYLIST_BUNDLE_IDS].map(lower));

export function isPersiBundleId(bundleId: string): boolean {
  const id = lower(bundleId);
  return PERSI_BUNDLE_PREFIXES.some((prefix) => {
    const p = lower(prefix);
    return id === p || id.startsWith(`${p}.`);
  });
}

export function isDeniedApp(bundleId: string): boolean {
  return DENYLIST_LOWER.has(lower(bundleId)) || isPersiBundleId(bundleId);
}

// Windows (increment 1954). Apps are named by `windowsAppId`: the executable's file name in lower
// case, `-` for any other character. The `denylistWindows` section of fixtures.json holds the
// same lists; liveAgent.test.ts compares them.

/** Never captured, shared or driven on Windows: password managers, sign-in and system prompts. */
export const WINDOWS_DENIED_APP_IDS: ReadonlySet<string> = new Set([
  "1password.exe",
  "bitwarden.exe",
  "keepass.exe",
  "keepassxc.exe",
  "dashlane.exe",
  "lastpass.exe",
  "credentialuibroker.exe",
  "consent.exe",
  "lockapp.exe",
  "logonui.exe",
  "systemsettings.exe",
]);

/** Persi's own executables on Windows, every channel. */
export const WINDOWS_PERSI_APP_IDS: ReadonlySet<string> = new Set([
  "persi.exe",
  "persi--nightly-.exe",
  "specwithcode.exe",
  "specwithcode--nightly-.exe",
  "persi-live-control.exe",
]);

/**
 * Terminals, shells, WSL launchers and SSH clients Persi Jarvis never types in on Windows. Each id
 * is `windowsAppId` of the executable (`powershell_ise.exe` reads as `powershell-ise.exe`).
 */
export const WINDOWS_TERMINAL_APP_IDS: ReadonlySet<string> = new Set([
  "windowsterminal.exe",
  "wt.exe",
  "openconsole.exe",
  "conhost.exe",
  "cmd.exe",
  "powershell.exe",
  "pwsh.exe",
  "wsl.exe",
  "bash.exe",
  "git-bash.exe",
  "git-cmd.exe",
  "mintty.exe",
  "sh.exe",
  "zsh.exe",
  "fish.exe",
  "nu.exe",
  "powershell-ise.exe",
  "alacritty.exe",
  "wezterm.exe",
  "wezterm-gui.exe",
  "kitty.exe",
  "warp.exe",
  "hyper.exe",
  "ghostty.exe",
  "tabby.exe",
  "rio.exe",
  "cmder.exe",
  "conemu.exe",
  "conemu64.exe",
  "mobaxterm.exe",
  "putty.exe",
  "termius.exe",
  "msys2.exe",
  "mingw32.exe",
  "mingw64.exe",
  "ucrt64.exe",
  "clang64.exe",
  "ubuntu.exe",
  "ubuntu1804.exe",
  "ubuntu2004.exe",
  "ubuntu2204.exe",
  "ubuntu2404.exe",
  "debian.exe",
  "kali.exe",
  "opensuse-tumbleweed.exe",
  "opensuse-leap-15.6.exe",
  "sles-15-sp6.exe",
  "alpine.exe",
  "arch.exe",
  "fedoraremix.exe",
  "pengwin.exe",
  "oraclelinux-9-1.exe",
  "almalinux9.exe",
  "xonsh.exe",
  "elvish.exe",
  "tcsh.exe",
  "ksh.exe",
  "dash.exe",
  "busybox.exe",
  "xshell.exe",
  "securecrt.exe",
  "fluentterminal.app.exe",
  "mremoteng.exe",
  "bvterm.exe",
  "kitty-portable.exe",
]);

/**
 * An id in `windowsAppId` form, valid or not: lower case, `-` for any UTF-16 unit outside
 * `[a-z0-9.-]`. The Windows lists compare in this form, as the helper's protocol.rs does.
 */
const appIdForm = (value: string) => lower(value).replace(/[^a-z0-9.-]/g, "-");

export function isDeniedWindowsApp(appId: string): boolean {
  const id = appIdForm(appId);
  return WINDOWS_DENIED_APP_IDS.has(id) || WINDOWS_PERSI_APP_IDS.has(id);
}

export function isWindowsTerminalApp(appId: string): boolean {
  return WINDOWS_TERMINAL_APP_IDS.has(appIdForm(appId));
}

/**
 * WSL launchers the Store names by version, by app id: `ubuntu2204.exe`, `opensuse-leap-15.6.exe`,
 * `sles-15-sp6.exe`, `oraclelinux-9-1.exe`, `almalinux9.exe`. A new release keeps its family's
 * shape, so these match where `WINDOWS_TERMINAL_APP_IDS` names one release of each. The helper's
 * protocol.rs `is_wsl_launcher` matches the same ids; the `denylistWindows.patterns` fixture rows
 * hold both to it.
 */
const WINDOWS_WSL_LAUNCHER_ID =
  /^(?:ubuntu\d*(?:-?lts)?|opensuse-[a-z0-9.-]+|sles-[a-z0-9.-]+|oraclelinux[a-z0-9.-]*|almalinux[a-z0-9.-]*)\.exe$/;

/** A versioned WSL launcher by app id, in any case or spelling `windowsAppId` reads the same. */
export function isWindowsWslLauncher(appId: string): boolean {
  return WINDOWS_WSL_LAUNCHER_ID.test(appIdForm(appId));
}

/**
 * Remote-desktop, mirroring and display-sharing apps whose control grants stay
 * independent of Full access (increment 2011).
 */
export const REMOTE_DESKTOP_APP_NAMES: ReadonlyArray<string> = [
  "iPhone Mirroring",
  "Screen Sharing",
  "Windows App",
  "Microsoft Remote Desktop",
  "TeamViewer",
  "AnyDesk",
  "VNC Viewer",
  "RealVNC Viewer",
  "Jump Desktop",
  "Parsec",
  "RustDesk",
  "Chrome Remote Desktop",
];

export const REMOTE_DESKTOP_BUNDLE_IDS: ReadonlyArray<string> = [
  "com.apple.ScreenContinuity",
  "com.apple.ScreenSharing",
  "com.microsoft.rdc.macos",
  "com.teamviewer.TeamViewer",
  "com.philandro.anydesk",
  "com.realvnc.vncviewer",
  "com.p5sys.jump.mac.viewer",
  "tv.parsec.www",
  "com.carriez.rustdesk",
];
