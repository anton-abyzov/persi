// Clears the settings a running Persi service hands to the agents it starts. A suite
// run from such an agent would otherwise read the live service's home and port as its
// own: with STUDIO_PORT set, a CLI command also writes port-ownership.json. Tests that
// need one set it themselves.
for (const name of [
  "STUDIO_AUTO_BOOTSTRAP_PROJECT_FROM_CWD",
  "STUDIO_BOOTSTRAP_FD",
  "STUDIO_CLI_NAME",
  "STUDIO_DEV_ALLOWED_ORIGINS",
  "STUDIO_DEV_AUTH_TOKEN",
  "STUDIO_HOME",
  "STUDIO_HOST",
  "STUDIO_LOG_LEVEL",
  "STUDIO_MODE",
  "STUDIO_NO_BROWSER",
  "STUDIO_PORT",
  "STUDIO_TAILSCALE_SERVE",
  "STUDIO_TAILSCALE_SERVE_PORT",
]) {
  delete process.env[name];
}
