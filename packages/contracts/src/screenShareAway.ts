import { Schema } from "effect";

export const ScreenShareLockWhy = Schema.Literals([
  "no_control_grant",
  "no_unlock_grant",
  "not_linked",
  "not_app",
]);
export const ScreenShareControlWhy = Schema.Literals([
  "locked_no_grant",
  "hard_lock",
  "relock_pending",
  "helper_blocked",
  "live_control_busy",
  "store_unwritable",
  "not_opted_in",
]);
export type ScreenShareControlWhy = typeof ScreenShareControlWhy.Type;

/** Epoch milliseconds. Only the authenticated viewer's grants travel on the sealed channel. */
export const awayLiveFields = {
  lockScreenWhy: Schema.optionalKey(ScreenShareLockWhy),
  viewEndsAt: Schema.optionalKey(Schema.Number),
  controlEndsAt: Schema.optionalKey(Schema.Number),
  unlockEndsAt: Schema.optionalKey(Schema.Number),
};

const check = Schema.Literals(["pass", "warn", "fail", "unknown"]);
const update = Schema.Struct({
  status: Schema.Literals(["current", "held", "failed", "waiting", "unknown"]),
  since: Schema.optionalKey(Schema.Number),
  /** 2101: the installed version. */
  version: Schema.optionalKey(Schema.String),
});
/** Local desktop IPC only. Never attach this to the network readiness endpoint. */
export const ScreenShareAwayReadiness = Schema.Struct({
  power: check,
  sleep: check,
  fileVault: check,
  installs: check,
  lockDelay: check,
  loginItem: Schema.optionalKey(check),
  autoLogout: Schema.optionalKey(check),
  clamshell: Schema.optionalKey(check),
  /** 2101: `warn` while the system waits for a restart. */
  restart: Schema.optionalKey(check),
  /**
   * 2101: what only a Linux computer has. There `power`, `sleep` (the session's automatic suspend),
   * `clamshell` (the lid) and `restart` hold too, and the Mac's other rows say `unknown`.
   */
  linux: Schema.optionalKey(
    Schema.Struct({
      /** Persi's screen service and its background service start before anyone signs in. */
      boot: check,
      /** The network connects before anyone signs in. */
      network: check,
      /** Automatic suspend at the login screen. */
      loginSleep: check,
      /** `warn` when the disk asks for a passphrase before the system starts. */
      disk: check,
    }),
  ),
  app: update,
  service: update,
  linked: Schema.optionalKey(Schema.Array(Schema.String)),
  helper: Schema.optionalKey(Schema.Boolean),
});
export type ScreenShareAwayReadiness = typeof ScreenShareAwayReadiness.Type;
