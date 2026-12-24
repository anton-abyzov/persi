/**
 * What the native broker and the session rules say to each other on Linux
 * (2018), one message per frame of `brokerFrames.ts`.
 *
 * A parser returns only the fields named here and null for a frame that does
 * not hold them; the reader then closes the link. Neither side guesses.
 */
import { BROKER_FRAME, encodeBrokerFrame, type BrokerFrame } from "./brokerFrames.ts";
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

export const BROKER_WANTS = ["desktop", "lock", "login"] as const;
/** The screen a picture is asked of. The broker refuses when another one is in front. */
export type BrokerWant = (typeof BROKER_WANTS)[number];

export const BROKER_ACTIONS = ["view", "control", "unlock", "login"] as const;
export type BrokerAction = (typeof BROKER_ACTIONS)[number];

/** `silent`: the system approved with no person asked, which counts as denied. */
export const BROKER_ANSWERS = ["approved", "denied", "silent", "unavailable"] as const;
export type BrokerAnswer = (typeof BROKER_ANSWERS)[number];

export const DESKTOP_ROLES = ["agent", "windows", "settings"] as const;
export type DesktopRole = (typeof DESKTOP_ROLES)[number];

export const BROKER_SESSIONS = ["user", "greeter", "other", "none"] as const;
export type BrokerSessionKind = (typeof BROKER_SESSIONS)[number];

export interface BrokerCapture {
  readonly id: number;
  /** A display id from the last `displays`. */
  readonly display: string;
  readonly maxEdge: number;
  readonly quality: number;
  /** The digest of the picture sent last, or null to get one whatever it shows. */
  readonly previousDigest: string | null;
  readonly want: BrokerWant;
}

export interface BrokerAsk {
  readonly id: number;
  readonly action: BrokerAction;
  /** The device's name, cleaned, as the system's dialog shows it. */
  readonly device: string;
  /** Made from the key the device proved (`deviceLongIdOfThumbprint`). */
  readonly shortId: string;
  /** With `view`, and only there: this once, or from now on. The dialog says which. */
  readonly once?: boolean;
}

/** One message on a desktop program's connection. `data` is read by `desktopSocket.ts`. */
export interface BrokerDesktopMessage {
  readonly t: "desktop_message";
  readonly conn: number;
  readonly data: Fields;
}
export interface BrokerDesktopClosed {
  readonly t: "desktop_closed";
  readonly conn: number;
}
/** One helper protocol line without its newline. It can hold a password: never log it, and wipe it. */
export interface BrokerControlLine {
  readonly t: "control";
  readonly line: Uint8Array;
}

export type ToBrokerMessage =
  | { readonly t: "control_open" }
  | BrokerControlLine
  | { readonly t: "control_close" }
  | ({ readonly t: "capture" } & BrokerCapture)
  | { readonly t: "awake"; readonly on: boolean }
  | ({ readonly t: "ask" } & BrokerAsk)
  | { readonly t: "ask_cancel"; readonly id: number }
  | { readonly t: "hosting_off" }
  | BrokerDesktopMessage
  | BrokerDesktopClosed;

export interface BrokerPicture {
  readonly id: number;
  /** `same`: nothing changed since `previousDigest`. `none`: no picture exists. `refused`: not `want`. */
  readonly kind: "frame" | "same" | "none" | "refused";
  /** The session's generation the answer belongs to. */
  readonly generation: number;
  /** With `frame` only; 0 and "" otherwise. */
  readonly width: number;
  readonly height: number;
  readonly digest: string;
  readonly nonBlack: boolean;
  readonly grabMs: number;
  readonly encodeMs: number;
  readonly quality: number;
}

export interface BrokerDisplay {
  readonly id: string;
  readonly label: string;
  readonly primary: boolean;
  /** Logical layout units; pointer places in `control` lines use them too. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
}

export interface BrokerSessionState {
  readonly generation: number;
  readonly session: BrokerSessionKind;
  /** Null when it could not be read. A program of the same user can forge it: it opens nothing. */
  readonly locked: boolean | null;
  /** A remote unlock or sign-in is still to be undone. */
  readonly armed: boolean;
}

export type ToRulesMessage =
  | BrokerControlLine
  /** 0: everything pressed was let go. */
  | { readonly t: "control_ended"; readonly code: number }
  | { readonly t: "desktop_opened"; readonly conn: number; readonly role: DesktopRole }
  | BrokerDesktopMessage
  | BrokerDesktopClosed
  | { readonly t: "picture"; readonly header: BrokerPicture; readonly jpeg: Uint8Array }
  | {
      readonly t: "displays";
      readonly displays: ReadonlyArray<BrokerDisplay>;
      readonly reason: "no_display" | "unsupported" | null;
    }
  | ({ readonly t: "session" } & BrokerSessionState)
  /** The first message on the link: the enrolled user. */
  | {
      readonly t: "hello";
      readonly v: 1;
      readonly uid: number;
      readonly user: string;
      readonly hostname: string;
    }
  | { readonly t: "ask_answer"; readonly id: number; readonly result: BrokerAnswer };

export const BROKER_MAX_DISPLAYS = 16;
export const BROKER_MAX_DEVICE_NAME = 200;
export const BROKER_MAX_SHORT_ID = 32;
/** The longest side of a picture either side names, in pixels. */
export const BROKER_MAX_EDGE = 16_384;
const MAX_DISPLAY_ID = 64;
const MAX_DISPLAY_LABEL = 200;
const MAX_DIGEST = 128;
const MAX_LAYOUT = 1_000_000;
const MAX_UID = 0xffff_fffe;
const MAX_PICTURE_HEADER_BYTES = 4096;
const NEWLINE = 0x0a;

const readControl = (payload: Uint8Array): BrokerControlLine | null =>
  payload.length === 0 || payload.includes(NEWLINE) ? null : { t: "control", line: payload };

const readDesktopMessage = (fields: Fields): BrokerDesktopMessage | null => {
  const data = asFields(fields.data);
  return isNumber(fields.conn) && data !== null
    ? { t: "desktop_message", conn: fields.conn, data }
    : null;
};

const readDesktopClosed = (fields: Fields): BrokerDesktopClosed | null =>
  isNumber(fields.conn) ? { t: "desktop_closed", conn: fields.conn } : null;

/** What the rules said, or null: close the link. */
export const parseToBroker = ({ type, payload }: BrokerFrame): ToBrokerMessage | null => {
  switch (type) {
    case BROKER_FRAME.controlOpen:
      return payload.length === 0 ? { t: "control_open" } : null;
    case BROKER_FRAME.controlClose:
      return payload.length === 0 ? { t: "control_close" } : null;
    case BROKER_FRAME.hostingOff:
      return payload.length === 0 ? { t: "hosting_off" } : null;
    case BROKER_FRAME.control:
      return readControl(payload);
  }
  const fields = readJsonFields(payload);
  if (fields === null) return null;
  switch (type) {
    case BROKER_FRAME.capture: {
      const { id, display, maxEdge, quality, previousDigest, want } = fields;
      return isNumber(id) &&
        isText(display, MAX_DISPLAY_ID) &&
        isWhole(maxEdge, 1, BROKER_MAX_EDGE) &&
        isWhole(quality, 1, 100) &&
        (previousDigest === null || isText(previousDigest, MAX_DIGEST)) &&
        isOneOf(want, BROKER_WANTS)
        ? { t: "capture", id, display, maxEdge, quality, previousDigest, want }
        : null;
    }
    case BROKER_FRAME.awake:
      return typeof fields.on === "boolean" ? { t: "awake", on: fields.on } : null;
    case BROKER_FRAME.ask: {
      const { id, action, device, shortId, once } = fields;
      return isNumber(id) &&
        isOneOf(action, BROKER_ACTIONS) &&
        isText(device, BROKER_MAX_DEVICE_NAME) &&
        isText(shortId, BROKER_MAX_SHORT_ID) &&
        (action === "view" ? typeof once === "boolean" : once === undefined)
        ? {
            t: "ask",
            id,
            action,
            device,
            shortId,
            ...(typeof once === "boolean" ? { once } : {}),
          }
        : null;
    }
    case BROKER_FRAME.askCancel:
      return isNumber(fields.id) ? { t: "ask_cancel", id: fields.id } : null;
    case BROKER_FRAME.desktopMessage:
      return readDesktopMessage(fields);
    case BROKER_FRAME.desktopClosed:
      return readDesktopClosed(fields);
    default:
      return null;
  }
};

const readDisplay = (value: unknown): BrokerDisplay | null => {
  const fields = asFields(value);
  if (fields === null) return null;
  const { id, label, primary, x, y, width, height, scale } = fields;
  return isText(id, MAX_DISPLAY_ID) &&
    isText(label, MAX_DISPLAY_LABEL) &&
    typeof primary === "boolean" &&
    isFiniteWithin(x, MAX_LAYOUT) &&
    isFiniteWithin(y, MAX_LAYOUT) &&
    isFiniteWithin(width, MAX_LAYOUT) &&
    width > 0 &&
    isFiniteWithin(height, MAX_LAYOUT) &&
    height > 0 &&
    isFiniteWithin(scale, 16) &&
    scale > 0
    ? { id, label, primary, x, y, width, height, scale }
    : null;
};

const isTime = (value: unknown): value is number => isFiniteWithin(value, 600_000) && value >= 0;

/** The header length, the header, then the JPEG; a view into `payload`, not a copy. */
const readPicture = (payload: Uint8Array): Extract<ToRulesMessage, { t: "picture" }> | null => {
  if (payload.length < 2) return null;
  const length = (payload[0]! << 8) | payload[1]!;
  if (length > MAX_PICTURE_HEADER_BYTES || 2 + length > payload.length) return null;
  const fields = readJsonFields(payload.subarray(2, 2 + length));
  if (fields === null) return null;
  const jpeg = payload.subarray(2 + length);
  const { id, kind, generation } = fields;
  if (!isNumber(id) || !isWhole(generation, 0, Number.MAX_SAFE_INTEGER)) return null;
  if (kind === "same" || kind === "none" || kind === "refused") {
    // A picture beside a refusal is exactly what the refusal is there to stop.
    if (jpeg.length > 0) return null;
    const rest = { width: 0, height: 0, digest: "", nonBlack: false } as const;
    const times = { grabMs: 0, encodeMs: 0, quality: 0 } as const;
    return { t: "picture", header: { id, kind, generation, ...rest, ...times }, jpeg };
  }
  const { width, height, digest, nonBlack, grabMs, encodeMs, quality } = fields;
  return kind === "frame" &&
    jpeg.length > 0 &&
    isWhole(width, 1, BROKER_MAX_EDGE) &&
    isWhole(height, 1, BROKER_MAX_EDGE) &&
    isText(digest, MAX_DIGEST) &&
    typeof nonBlack === "boolean" &&
    isTime(grabMs) &&
    isTime(encodeMs) &&
    isWhole(quality, 1, 100)
    ? {
        t: "picture",
        header: {
          id,
          kind,
          generation,
          width,
          height,
          digest,
          nonBlack,
          grabMs,
          encodeMs,
          quality,
        },
        jpeg,
      }
    : null;
};

/** What the broker said, or null: close the link. */
export const parseToRules = ({ type, payload }: BrokerFrame): ToRulesMessage | null => {
  if (type === BROKER_FRAME.control) return readControl(payload);
  if (type === BROKER_FRAME.picture) return readPicture(payload);
  const fields = readJsonFields(payload);
  if (fields === null) return null;
  switch (type) {
    case BROKER_FRAME.controlEnded:
      return isWhole(fields.code, 0, 255) ? { t: "control_ended", code: fields.code } : null;
    case BROKER_FRAME.desktopOpened:
      return isNumber(fields.conn) && isOneOf(fields.role, DESKTOP_ROLES)
        ? { t: "desktop_opened", conn: fields.conn, role: fields.role }
        : null;
    case BROKER_FRAME.desktopMessage:
      return readDesktopMessage(fields);
    case BROKER_FRAME.desktopClosed:
      return readDesktopClosed(fields);
    case BROKER_FRAME.displays: {
      const { displays, reason } = fields;
      if (
        !Array.isArray(displays) ||
        displays.length > BROKER_MAX_DISPLAYS ||
        (reason !== null && reason !== "no_display" && reason !== "unsupported")
      )
        return null;
      const read = displays.map(readDisplay).filter((display) => display !== null);
      return read.length === displays.length &&
        new Set(read.map(({ id }) => id)).size === read.length
        ? { t: "displays", displays: read, reason }
        : null;
    }
    case BROKER_FRAME.session: {
      const { generation, session, locked, armed } = fields;
      return isWhole(generation, 0, Number.MAX_SAFE_INTEGER) &&
        isOneOf(session, BROKER_SESSIONS) &&
        (locked === null || typeof locked === "boolean") &&
        typeof armed === "boolean"
        ? { t: "session", generation, session, locked, armed }
        : null;
    }
    case BROKER_FRAME.hello: {
      const { v, uid, user, hostname } = fields;
      // Root is never the enrolled user.
      return v === 1 && isWhole(uid, 1, MAX_UID) && isText(user, 256) && isText(hostname, 255)
        ? { t: "hello", v, uid, user, hostname }
        : null;
    }
    case BROKER_FRAME.askAnswer:
      return isNumber(fields.id) && isOneOf(fields.result, BROKER_ANSWERS)
        ? { t: "ask_answer", id: fields.id, result: fields.result }
        : null;
    default:
      return null;
  }
};

/** The broker refuses the whole link over half a surrogate pair, which a cut name may end in. */
const json = (value: unknown): Buffer =>
  Buffer.from(
    JSON.stringify(value, (_key, item: unknown) =>
      typeof item === "string" ? item.toWellFormed() : item,
    ),
    "utf8",
  );

const TO_BROKER = {
  control_open: BROKER_FRAME.controlOpen,
  control: BROKER_FRAME.control,
  control_close: BROKER_FRAME.controlClose,
  capture: BROKER_FRAME.capture,
  awake: BROKER_FRAME.awake,
  ask: BROKER_FRAME.ask,
  ask_cancel: BROKER_FRAME.askCancel,
  hosting_off: BROKER_FRAME.hostingOff,
  desktop_message: BROKER_FRAME.desktopMessage,
  desktop_closed: BROKER_FRAME.desktopClosed,
} as const satisfies Record<ToBrokerMessage["t"], number>;

const TO_RULES = {
  control: BROKER_FRAME.control,
  control_ended: BROKER_FRAME.controlEnded,
  desktop_opened: BROKER_FRAME.desktopOpened,
  desktop_message: BROKER_FRAME.desktopMessage,
  desktop_closed: BROKER_FRAME.desktopClosed,
  picture: BROKER_FRAME.picture,
  displays: BROKER_FRAME.displays,
  session: BROKER_FRAME.session,
  hello: BROKER_FRAME.hello,
  ask_answer: BROKER_FRAME.askAnswer,
} as const satisfies Record<ToRulesMessage["t"], number>;

/**
 * One message as a frame. Throws `BrokerLinkError` when it is over the limit. The frame of a
 * `control` line is a copy of it: wipe both once written, or write `encodeBrokerFrameHead` and
 * the line itself.
 */
export const encodeToBroker = (message: ToBrokerMessage): Buffer => {
  const type = TO_BROKER[message.t];
  switch (message.t) {
    case "control_open":
    case "control_close":
    case "hosting_off":
      return encodeBrokerFrame("toBroker", type);
    case "control":
      return encodeBrokerFrame("toBroker", type, message.line);
    default: {
      const { t: _t, ...payload } = message;
      return encodeBrokerFrame("toBroker", type, json(payload));
    }
  }
};

/** The broker's side of the same, for a stand-in broker in tests. */
export const encodeToRules = (message: ToRulesMessage): Buffer => {
  const type = TO_RULES[message.t];
  if (message.t === "control") return encodeBrokerFrame("toRules", type, message.line);
  if (message.t === "picture") {
    const header = json(message.header);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(header.length);
    return encodeBrokerFrame("toRules", type, Buffer.concat([length, header, message.jpeg]));
  }
  const { t: _t, ...payload } = message;
  return encodeBrokerFrame("toRules", type, json(payload));
};
