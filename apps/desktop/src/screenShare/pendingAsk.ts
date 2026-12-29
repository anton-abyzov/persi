// @effect-diagnostics globalDate:off -- A plain class outside any Effect fiber; its clock is handed in and only formatted here.
/**
 * The one unanswered ask to set up screen sharing on this Mac (2081): a
 * person's approved device wants to view it and something here is missing.
 *
 * The app's window shows it until a person here answers or nothing is missing
 * any more, also after a reload or a restart, so it is kept in a small plain
 * file. The file names an approved device and a time, no secret (2081 D-05);
 * one that does not read only loses a reminder.
 *
 * An ask turns nothing on and grants nothing (1490 D-01). `turn-on` is a
 * person's answer in this app's own window, and it runs what the switch runs.
 */
import {
  SCREEN_SHARE_ASK_ID_PATTERN,
  type ScreenShareAskAnswer,
  type ScreenShareAskMissing,
  type ScreenSharePendingAsk,
  type ScreenShareSetupAck,
  type ScreenShareViewerDevice,
} from "@specweave-studio/contracts";

/** The longest device name kept for the reminder. */
export const ASK_LABEL_MAX = 80;
/** The longest device name in the notification, so the text after it is never cut off. */
export const ASK_NOTICE_LABEL_MAX = 40;
const SHORT_ID_MAX = 20;

export interface PendingAskDeps {
  /** The file's text, or null when there is none. */
  readonly read: () => string | null;
  /** Replaces the file; null removes it. */
  readonly write: (text: string | null) => void;
  /**
   * The first thing missing here now, or null when nothing is. Undefined while this app has not
   * checked yet, as right after its start: the ask then waits, neither shown nor cleared.
   */
  readonly missing: () => ScreenShareAskMissing | null | undefined;
  /** What this Mac's macOS calls the list that gives the app control. */
  readonly controlList: string;
  /** Tells the server what became of an ask; false when no link is up to tell it. */
  readonly ack: (id: string, state: ScreenShareSetupAck) => boolean;
  /** What the switch in Settings runs, with the system's own dialog. */
  readonly turnOn: () => Promise<unknown>;
  /** The ask a window should show changed. */
  readonly changed: (ask: ScreenSharePendingAsk | null) => void;
  readonly now: () => number;
}

interface StoredAsk {
  readonly v: 1;
  readonly id: string;
  readonly label: string;
  readonly shortId: string;
  readonly at: string;
  /** `waiting`: no window showed it yet. `closed`: answered "Not now"; kept so it stays closed. */
  readonly state: "waiting" | "shown" | "closed";
}

/** One plain line: no control or direction characters, cut without splitting a character. */
const plain = (text: string, max: number): string => {
  const line = text
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return line.length <= max
    ? line
    : line
        .slice(0, max)
        .replace(/[\ud800-\udbff]$/u, "")
        .trim();
};

/** The approved list's name for the device, never what the device calls itself. */
const nameOf = (device: ScreenShareViewerDevice, max: number): string =>
  plain(device.label, max) || `Device ${plain(device.shortId, SHORT_ID_MAX)}`;

/** The notification's text. It names the place in words: a click on it may never come. */
export const setupAskNotice = (device: ScreenShareViewerDevice): string =>
  `${nameOf(device, ASK_NOTICE_LABEL_MAX)} wants to view or control this Mac. Open Persi > Settings > Machines > Screen sharing to see what is missing.`;

const parseStored = (text: string | null): StoredAsk | null => {
  if (text === null) return null;
  try {
    const { v, id, label, shortId, at, state } = JSON.parse(text) as Record<string, unknown>;
    if (
      v !== 1 ||
      typeof id !== "string" ||
      !SCREEN_SHARE_ASK_ID_PATTERN.test(id) ||
      typeof label !== "string" ||
      typeof shortId !== "string" ||
      typeof at !== "string" ||
      Number.isNaN(Date.parse(at)) ||
      (state !== "waiting" && state !== "shown" && state !== "closed")
    )
      return null;
    const name = plain(label, ASK_LABEL_MAX);
    if (name === "") return null;
    return { v, id, label: name, shortId: plain(shortId, SHORT_ID_MAX), at, state };
  } catch {
    return null;
  }
};

export class PendingAskStore {
  private stored: StoredAsk | null = null;
  /** The ask was shown while no link was up: said on the next one, also if it was closed since. */
  private shownUntold = false;
  /** What the windows were last told; undefined before the first time. */
  private announced: string | undefined;
  private turningOn: Promise<unknown> | null = null;
  private readonly deps: PendingAskDeps;

  constructor(deps: PendingAskDeps) {
    this.deps = deps;
    try {
      this.stored = parseStored(deps.read());
    } catch {
      // Unreadable is no ask.
    }
  }

  /** An ask arrived. `fresh` is false for one this app already has: no second notification. */
  received(
    device: ScreenShareViewerDevice,
    id: string,
  ): { readonly ack: "queued"; readonly fresh: boolean } {
    if (this.stored?.id === id) return { ack: "queued", fresh: false };
    this.shownUntold = false;
    this.keep({
      v: 1,
      id,
      label: nameOf(device, ASK_LABEL_MAX),
      shortId: plain(device.shortId, SHORT_ID_MAX),
      at: new Date(this.deps.now()).toISOString(),
      state: "waiting",
    });
    return { ack: "queued", fresh: true };
  }

  /** The ask a window should show now. Once nothing is missing it is gone for good. */
  current(): ScreenSharePendingAsk | null {
    const { stored } = this;
    if (stored === null || stored.state === "closed") return null;
    const missing = this.deps.missing();
    if (missing === undefined) return null;
    if (missing === null) {
      this.shownUntold = false;
      this.keep(null);
      return null;
    }
    const { id, label, shortId, at } = stored;
    return {
      id,
      label,
      shortId,
      at,
      missing,
      ...(missing === "control" ? { controlList: this.deps.controlList } : {}),
    };
  }

  /** A window showed the ask to whoever is here. */
  shown(id: string): void {
    const { stored } = this;
    if (stored === null || stored.id !== id || stored.state !== "waiting") return;
    this.keep({ ...stored, state: "shown" });
    this.shownUntold = !this.deps.ack(id, "shown");
  }

  /** The server took this app's link: says again where the ask stands, for what a drop lost. */
  attached(): void {
    // A cleared ask has nothing left to say.
    this.current();
    const { stored } = this;
    if (stored === null || (stored.state === "closed" && !this.shownUntold)) return;
    if (this.deps.ack(stored.id, stored.state === "waiting" ? "queued" : "shown"))
      this.shownUntold = false;
  }

  /** The answer of the person here. Answers what waits afterwards. */
  async answer(answer: ScreenShareAskAnswer): Promise<ScreenSharePendingAsk | null> {
    const asked = this.current();
    if (answer === "not-now") {
      if (this.stored !== null) this.keep({ ...this.stored, state: "closed" });
    } else if (asked?.missing === "off") {
      // A second press while the dialog is up joins the first: another use of the switch would
      // make the answer to that dialog count for nothing.
      this.turningOn ??= Promise.resolve()
        .then(() => this.deps.turnOn())
        // Refused or cancelled: the switch stays off and the ask stays as it was.
        .catch(() => false)
        .finally(() => {
          this.turningOn = null;
        });
      await this.turningOn;
    }
    return this.refresh();
  }

  /** Looks again at what is missing and tells the windows when what they should show changed. */
  refresh(): ScreenSharePendingAsk | null {
    const ask = this.current();
    // Not checked yet: "no ask" would be a guess.
    if (ask === null && this.stored !== null && this.stored.state !== "closed") return null;
    const text = JSON.stringify(ask);
    if (text !== this.announced) {
      this.announced = text;
      this.deps.changed(ask);
    }
    return ask;
  }

  private keep(ask: StoredAsk | null): void {
    this.stored = ask;
    try {
      this.deps.write(ask === null ? null : JSON.stringify(ask));
    } catch {
      // Not written: it holds until the app quits.
    }
  }
}
