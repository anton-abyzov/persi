// Packaged app entry. Enables the compile cache before the main bundle loads,
// so the cache also covers main.cjs itself.
const { restartWithoutNoNewPrivileges } = require("./linuxCleanRestart.cjs");

if (
  // oxlint-disable-next-line studio/no-global-process-runtime -- Loads before any Effect runtime.
  process.platform === "linux" &&
  process.argv.includes("--screen-share-windows")
) {
  // The screen service's prompt and banner (2018): not the app, so none of it loads. Before the
  // clean restart, whose copy would not be the process the session agent started.
  require("./screenShareWindowsProgram.cjs");
} else if (restartWithoutNoNewPrivileges()) {
  process.exit(0);
} else {
  require("./compileCache.cjs");
  require("./main.cjs");
}
