/**
 * The socket between the screen service and the desktop programs on Linux
 * (2018): one JSON object per line, at most 16 KiB. The session agent, the
 * windows program and Settings speak it.
 *
 * The service believes none of them. They can deny, stop and ask; only the
 * system's own dialog allows. No picture, key press, password or key crosses
 * here, in either direction.
 */
import {
  ScreenShareLocalState,
  isScreenShareSessionId,
  type ScreenShareViewerMachine,
} from "@specweave-studio/contracts";
import { Schema } from "effect";

import type { ScreenShareBannerView, ScreenSharePromptView } from "../screenShareSession.deps.ts";
import { parseViewerMachine } from "../screenShareViewerName.logic.ts";
import type { ControlPromptView } from "../screenShareWindows.logic.ts";
import { BROKER_MAX_DISPLAYS, DESKTOP_ROLES, type DesktopRole } from "./brokerMessages.ts";
import {
  asFields,
  isFiniteWithin,
  isNumber,
  isOneOf,
  isText,
  isWhole,
  readJsonFields,
  type Fields,
} from "./linkFields.ts";

export const DESKTOP_SOCKET_PATH = "/run/persi-screen/app.sock";
/** The longest line, its newline not counted. */
export const DESKTOP_MAX_LINE_BYTES = 48 * 1024;

/** The first line on every connection. */
export interface DesktopHello {
  readonly t: "hello";
  readonly v: 1;
  readonly role: DesktopRole;
}

export type ToAgentMessage = { readonly t: "windows_needed"; readonly on: boolean };

/** `id` numbers a banner, so a late answer never counts for the next one. */
export type ToWindowsMessage =
  | { readonly t: "prompt"; readonly view: ControlPromptView }
  | { readonly t: "prompt_gone" }
  | {
      readonly t: "banner";
      readonly id: number;
      /** Ready only once this many displays have a drawn banner. */
      readonly displays: number;
      /** Another number once the displays changed: a banner drawn before says nothing about these. */
      readonly set: number;
      readonly view: ScreenShareBannerView;
    }
  | { readonly t: "banner_gone" };

export type FromWindowsMessage =
  | {
      readonly t: "answer";
      readonly sid: string;
      readonly answer: "deny" | "once" | "always";
      /** Can unlock was ticked. True only with `always`. */
      readonly unlock: boolean;
    }
  | { readonly t: "banner_ready"; readonly id: number }
  | { readonly t: "banner_lost"; readonly id: number }
  | { readonly t: "stop" };

export type ToSettingsMessage = { readonly t: "state"; readonly state: ScreenShareLocalState };

export type FromSettingsMessage =
  | { readonly t: "get" }
  | { readonly t: "remove_grant"; readonly thumbprint: string }
  | { readonly t: "set_unlock"; readonly thumbprint: string; readonly on: boolean }
  | { readonly t: "set_login"; readonly thumbprint: string; readonly on: boolean }
  | { readonly t: "off" };

export type DesktopSocketMessage =
  | DesktopHello
  | ToAgentMessage
  | ToWindowsMessage
  | FromWindowsMessage
  | ToSettingsMessage
  | FromSettingsMessage;

/** The other end broke the rules of the socket: close this connection, not the service. */
export class DesktopSocketError extends Error {
  override readonly name = "DesktopSocketError";
}

/** Splits chunks into the JSON objects of their lines. After it threw it reads nothing more. */
export class DesktopLineReader {
  private readonly line = Buffer.alloc(DESKTOP_MAX_LINE_BYTES);
  private filled = 0;
  private broken = false;

  /** Calls `onObject` for each whole line, in order. Throws `DesktopSocketError`: close it. */
  push(chunk: Uint8Array, onObject: (value: Fields) => void): void {
    if (this.broken) throw new DesktopSocketError("the connection is already broken");
    try {
      let at = 0;
      while (at < chunk.length) {
        const newline = chunk.indexOf(0x0a, at);
        const end = newline === -1 ? chunk.length : newline;
        if (this.filled + end - at > DESKTOP_MAX_LINE_BYTES)
          throw new DesktopSocketError("line too long");
        this.line.set(chunk.subarray(at, end), this.filled);
        this.filled += end - at;
        if (newline === -1) return;
        at = newline + 1;
        const value = readJsonFields(this.line.subarray(0, this.filled));
        this.filled = 0;
        if (value === null) throw new DesktopSocketError("not a JSON object");
        onObject(value);
      }
    } catch (error) {
      this.broken = true;
      throw error;
    }
  }
}

/** One message as a line with its newline. Throws `DesktopSocketError` when it is too long. */
export const encodeDesktopLine = (message: DesktopSocketMessage): Buffer => {
  const line = Buffer.from(`${JSON.stringify(message)}\n`, "utf8");
  if (line.length - 1 > DESKTOP_MAX_LINE_BYTES) throw new DesktopSocketError("line too long");
  return line;
};

/**
 * The state cut to what fits one line: the oldest sessions of the list go first, then the machine
 * names on grants (each keeps its approved name). Never a grant: a permission left out would look
 * as if it were gone. Null when it still does not fit.
 */
export const fitDesktopState = (state: ScreenShareLocalState): ToSettingsMessage | null => {
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
  const plain = (grants: ScreenShareLocalState["grants"]) =>
    grants.map(({ machine: _machine, ...grant }) => grant);
  const { controlGrants } = state;
  for (const candidate of [
    state,
    {
      ...state,
      grants: plain(state.grants),
      ...(controlGrants === undefined ? {} : { controlGrants: plain(controlGrants) }),
    },
  ]) {
    let room = DESKTOP_MAX_LINE_BYTES - size({ t: "state", state: { ...candidate, audit: [] } });
    if (room < 0) continue;
    let from = candidate.audit.length;
    while (from > 0) {
      room -= size(candidate.audit[from - 1]) + 1;
      if (room < 0) break;
      from -= 1;
    }
    return { t: "state", state: { ...candidate, audit: candidate.audit.slice(from) } };
  }
  return null;
};

const MAX_NAME = 512;
const MAX_SHORT_ID = 32;
const MAX_TIME = 8.64e15;
const THUMBPRINT = /^[A-Za-z0-9_-]{1,128}$/;

const isThumbprint = (value: unknown): value is string =>
  typeof value === "string" && THUMBPRINT.test(value);

export const parseDesktopHello = (value: unknown): DesktopHello | null => {
  const fields = asFields(value);
  return fields?.t === "hello" && fields.v === 1 && isOneOf(fields.role, DESKTOP_ROLES)
    ? { t: "hello", v: 1, role: fields.role }
    : null;
};

export const parseToAgent = (value: unknown): ToAgentMessage | null => {
  const fields = asFields(value);
  return fields?.t === "windows_needed" && typeof fields.on === "boolean"
    ? { t: "windows_needed", on: fields.on }
    : null;
};

interface Named {
  readonly label: string;
  readonly shortId: string;
  readonly claimedLabel?: string;
  readonly machine?: ScreenShareViewerMachine;
}

const readNamed = (fields: Fields): Named | null => {
  const { label, shortId, claimedLabel } = fields;
  // An empty name is a name: the page shows "Unnamed device".
  const isName = (name: unknown): name is string => name === "" || isText(name, MAX_NAME);
  if (!isName(label) || !isText(shortId, MAX_SHORT_ID)) return null;
  if (claimedLabel !== undefined && !isName(claimedLabel)) return null;
  // As everywhere else: a machine that does not read costs only its name.
  const machine = parseViewerMachine(fields.machine);
  return {
    label,
    shortId,
    ...(claimedLabel === undefined ? {} : { claimedLabel }),
    ...(machine === undefined ? {} : { machine }),
  };
};

const isEpoch = (value: unknown): value is number => isFiniteWithin(value, MAX_TIME) && value >= 0;

const readPromptView = (value: unknown): ControlPromptView | null => {
  const fields = asFields(value);
  const named = fields === null ? null : readNamed(fields);
  if (fields === null || named === null) return null;
  const { sid, stage, kind, code, expiresAt, unlockSaveFailed } = fields;
  if (
    typeof sid !== "string" ||
    !isScreenShareSessionId(sid) ||
    (stage !== "ask" && stage !== "code") ||
    (kind !== undefined && kind !== "control") ||
    (code !== undefined && (typeof code !== "string" || !/^[0-9]{6}$/.test(code))) ||
    (unlockSaveFailed !== undefined && unlockSaveFailed !== true) ||
    !isEpoch(expiresAt)
  )
    return null;
  const view: ScreenSharePromptView = {
    sid,
    ...named,
    stage,
    ...(kind === undefined ? {} : { kind }),
    ...(code === undefined ? {} : { code }),
    expiresAt,
  };
  return unlockSaveFailed === true ? { ...view, unlockSaveFailed } : view;
};

const readBannerView = (value: unknown): ScreenShareBannerView | null => {
  const fields = asFields(value);
  const named = fields === null ? null : readNamed(fields);
  if (fields === null || named === null) return null;
  const { startedAt, controlling, unlocked } = fields;
  if (
    !isEpoch(startedAt) ||
    (controlling !== undefined && typeof controlling !== "boolean") ||
    (unlocked !== undefined && typeof unlocked !== "boolean")
  )
    return null;
  return {
    ...named,
    startedAt,
    ...(controlling === undefined ? {} : { controlling }),
    ...(unlocked === undefined ? {} : { unlocked }),
  };
};

export const parseToWindows = (value: unknown): ToWindowsMessage | null => {
  const fields = asFields(value);
  switch (fields?.t) {
    case "prompt": {
      const view = readPromptView(fields.view);
      return view === null ? null : { t: "prompt", view };
    }
    case "prompt_gone":
      return { t: "prompt_gone" };
    case "banner": {
      const view = readBannerView(fields.view);
      return view === null ||
        !isNumber(fields.id) ||
        !isNumber(fields.set) ||
        !isWhole(fields.displays, 1, BROKER_MAX_DISPLAYS)
        ? null
        : { t: "banner", id: fields.id, displays: fields.displays, set: fields.set, view };
    }
    case "banner_gone":
      return { t: "banner_gone" };
    default:
      return null;
  }
};

/** What the windows program said. A click is a wish: anything but `deny` only starts the system's question. */
export const parseFromWindows = (value: unknown): FromWindowsMessage | null => {
  const fields = asFields(value);
  switch (fields?.t) {
    case "answer": {
      const { sid, answer, unlock } = fields;
      return typeof sid === "string" &&
        isScreenShareSessionId(sid) &&
        (answer === "deny" || answer === "once" || answer === "always") &&
        (unlock === undefined || typeof unlock === "boolean")
        ? { t: "answer", sid, answer, unlock: answer === "always" && unlock === true }
        : null;
    }
    case "banner_ready":
      return isNumber(fields.id) ? { t: "banner_ready", id: fields.id } : null;
    case "banner_lost":
      return isNumber(fields.id) ? { t: "banner_lost", id: fields.id } : null;
    case "stop":
      return { t: "stop" };
    default:
      return null;
  }
};

const decodeState = Schema.decodeUnknownSync(ScreenShareLocalState);

export const parseToSettings = (value: unknown): ToSettingsMessage | null => {
  const fields = asFields(value);
  if (fields?.t !== "state") return null;
  try {
    return { t: "state", state: decodeState(fields.state) };
  } catch {
    return null;
  }
};

/** What Settings asked for. Taking away is done at once; giving starts the system's question. */
export const parseFromSettings = (value: unknown): FromSettingsMessage | null => {
  const fields = asFields(value);
  switch (fields?.t) {
    case "get":
      return { t: "get" };
    case "off":
      return { t: "off" };
    case "remove_grant":
      return isThumbprint(fields.thumbprint)
        ? { t: "remove_grant", thumbprint: fields.thumbprint }
        : null;
    case "set_unlock":
    case "set_login":
      return isThumbprint(fields.thumbprint) && typeof fields.on === "boolean"
        ? { t: fields.t, thumbprint: fields.thumbprint, on: fields.on }
        : null;
    default:
      return null;
  }
};
