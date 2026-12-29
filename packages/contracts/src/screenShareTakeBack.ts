import { Schema } from "effect";

/**
 * 2101: which devices may open a machine's screen without asking, and taking that back from another
 * approved device of the owner. Nothing here can give, widen or extend what a device may do.
 */
const PREFIX = "/api/screen-share";
/** `POST`, no body: `ScreenShareAccess`. */
export const SCREEN_SHARE_ACCESS_PATH = `${PREFIX}/access`;
/** `POST` a `ScreenShareTakeBackRequest`: `ScreenShareTakeBackResult`. */
export const SCREEN_SHARE_TAKE_BACK_PATH = `${PREFIX}/take-back`;

/** How long the server waits for its host's answer to either. */
export const SCREEN_SHARE_ACCESS_WAIT_MS = 5_000;
/** The most devices one answer lists: a machine keeps at most 50 view and 50 control grants. */
export const SCREEN_SHARE_ACCESS_MAX = 100;
/** The most take-backs a server keeps for a host that has not confirmed them. */
export const SCREEN_SHARE_TAKE_BACKS_MAX = 64;
export const SCREEN_SHARE_THUMBPRINT_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

const Thumbprint = Schema.String.check(Schema.isPattern(SCREEN_SHARE_THUMBPRINT_PATTERN));
const Name = Schema.String.check(Schema.isMaxLength(512));
const ShortId = Schema.String.check(Schema.isMaxLength(32));

export const ScreenShareGrantKinds = Schema.Struct({
  view: Schema.Boolean,
  control: Schema.Boolean,
  unlock: Schema.Boolean,
  /** Linux: the login screen. */
  login: Schema.Boolean,
});
export type ScreenShareGrantKinds = typeof ScreenShareGrantKinds.Type;

/** Who took access back, as the host's list of sessions names them. */
export const ScreenShareTakenBackBy = Schema.Struct({ label: Name, shortId: ShortId });
export type ScreenShareTakenBackBy = typeof ScreenShareTakenBackBy.Type;

export const ScreenShareAccessDevice = Schema.Struct({
  thumbprint: Thumbprint,
  label: Name,
  shortId: ShortId,
  /** What it may do. Absent when the host did not say: the device is only on the approved list. */
  grants: Schema.optionalKey(ScreenShareGrantKinds),
  /** Taken back, and refused by the server since; the host has not confirmed it yet. */
  waiting: Schema.optionalKey(Schema.Literal(true)),
});
export type ScreenShareAccessDevice = typeof ScreenShareAccessDevice.Type;

/** Why the host itself did not answer. `old_app`: it has to be updated first. */
export const ScreenShareHostSilence = Schema.Literals(["not_running", "old_app", "no_answer"]);
export type ScreenShareHostSilence = typeof ScreenShareHostSilence.Type;

export const ScreenShareAccess = Schema.Struct({
  /** `listed`: the devices with grants, from the host. Otherwise the approved devices. */
  state: Schema.Union([Schema.Literal("listed"), ScreenShareHostSilence]),
  devices: Schema.Array(ScreenShareAccessDevice),
});
export type ScreenShareAccess = typeof ScreenShareAccess.Type;

export const ScreenShareTakeBackRequest = Schema.Struct({ thumbprint: Thumbprint });
export type ScreenShareTakeBackRequest = typeof ScreenShareTakeBackRequest.Type;

/**
 * `taken_back`: the host deleted the grants and saved that. `waiting`: the server refuses the device
 * from now on and tells the host when it can. `failed`: the server could not keep that, so a restart
 * of it may forget the refusal.
 */
export const ScreenShareTakeBackResult = Schema.Union([
  Schema.Struct({ state: Schema.Literal("taken_back") }),
  Schema.Struct({
    state: Schema.Literals(["waiting", "failed"]),
    reason: Schema.Union([ScreenShareHostSilence, Schema.Literal("not_saved")]),
  }),
]);
export type ScreenShareTakeBackResult = typeof ScreenShareTakeBackResult.Type;

/** Server to host, only to one whose status says `takesBack`. */
export const screenShareAccessInbound = [
  Schema.Struct({ t: Schema.Literal("access_request"), id: Schema.String }),
  Schema.Struct({
    t: Schema.Literal("take_back"),
    id: Schema.String,
    thumbprint: Thumbprint,
    by: ScreenShareTakenBackBy,
  }),
] as const;

/** Host to server. `saved`: the grants are gone from the host's own file. */
export const screenShareAccessOutbound = [
  Schema.Struct({
    t: Schema.Literal("access"),
    id: Schema.String,
    devices: Schema.Array(ScreenShareAccessDevice),
  }),
  Schema.Struct({ t: Schema.Literal("taken_back"), id: Schema.String, saved: Schema.Boolean }),
] as const;
