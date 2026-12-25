/**
 * The screen as the broker shows it (2018): its displays, whose session is in
 * front, and pictures of it. A Mac's rules for frames and their sizes are used
 * as they are; only where a picture comes from differs.
 */
import { SCREEN_SHARE_FRAME_BUDGET_BYTES } from "@specweave-studio/contracts";

import type { DisplayBounds } from "../screenControl.logic.ts";
import { makeFrameGrabber, SAME_PICTURE, type Still } from "../screenCapture.logic.ts";
import { encodeWithinBudget, pictureFor } from "../screenSharePicture.logic.ts";
import type {
  ScreenShareFront,
  ScreenShareLook,
  ScreenShareSessionDeps,
} from "../screenShareSession.deps.ts";
import type { BrokerLink } from "./brokerLink.ts";
import type {
  BrokerDisplay,
  BrokerPicture,
  BrokerSessionState,
  BrokerWant,
  ToRulesMessage,
} from "./brokerMessages.ts";

/** A cold first picture takes about a third of a second; past this the look came to nothing. */
export const PICTURE_MS = 5_000;

/** The desktop says it is locked before its lock screen covers everything: measured up to 0.6 s. */
export const COVER_MS = 1_000;

type Displays = Omit<Extract<ToRulesMessage, { t: "displays" }>, "t">;
type Answer = { readonly header: BrokerPicture; readonly jpeg: Uint8Array };

export class BrokerScreen {
  private readonly link: Pick<BrokerLink, "send">;
  private readonly after: (ms: number, run: () => void) => () => void;
  private shown: Displays = { displays: [], reason: null };
  /** From 1: the windows program takes no other number, and a banner can come before any display. */
  private set = 1;
  private session: BrokerSessionState = {
    generation: 0,
    session: "none",
    locked: null,
    armed: false,
  };
  /** Counts everything after which a picture under way is not to be sent. */
  private epoch = 0;
  private nextId = 0;
  /** Just locked: what is on the screen may still be the desktop. */
  private covering = false;
  private cancelCover = () => {};
  private readonly waiting = new Map<number, (answer: Answer | null) => void>();
  private readonly desktop: ScreenShareSessionDeps["capture"]["grab"];
  private readonly login: ScreenShareSessionDeps["capture"]["grab"];

  constructor(link: Pick<BrokerLink, "send">, after: (ms: number, run: () => void) => () => void) {
    this.link = link;
    this.after = after;
    const common = {
      // The broker's own number: another one means the session changed, as a lock does. A banner
      // drawn again is no such change, and `generation` below keeps that look from being sent.
      generation: () => this.session.generation,
      // The cursor is part of the picture.
      pointer: () => undefined,
      digest: () => "",
    };
    this.desktop = makeFrameGrabber({
      ...common,
      lockState: this.lockState,
      still: (id, look) => this.still(id, look, look?.lockScreenView ? "lock" : "desktop"),
    });
    this.login = makeFrameGrabber({
      ...common,
      lockState: () => (this.front() === "login" ? "unlocked" : "unknown"),
      still: (id, look) => this.still(id, look, "login"),
    });
  }

  /** Whose screen is in front. A lock that could not be read counts as one. */
  readonly front = (): ScreenShareFront => {
    switch (this.session.session) {
      case "user":
        return this.session.locked === false ? "desktop" : "lock";
      case "greeter":
        return "login";
      default:
        return this.session.session;
    }
  };

  readonly lockState = (): "locked" | "unlocked" | "unknown" =>
    this.session.session !== "user" || this.session.locked === null
      ? "unknown"
      : this.session.locked
        ? "locked"
        : "unlocked";

  readonly generation = (): number => this.epoch;

  /** A look under way is not to be sent: the banner it was allowed by is being replaced. */
  readonly invalidate = (): void => {
    this.epoch += 1;
  };

  get armed(): boolean {
    return this.session.armed;
  }

  get unsupported(): boolean {
    return this.shown.reason === "unsupported";
  }

  readonly noDisplay = (): boolean => this.shown.reason === "no_display";

  readonly displays = (): ReturnType<ScreenShareSessionDeps["capture"]["displays"]> =>
    this.shown.displays.map(({ id, label, primary }) => ({ id, label, primary }));

  /** How many places the displays have, at least one: those that mirror each other share a banner. */
  readonly places = (): number =>
    Math.max(1, new Set(this.shown.displays.map(({ x, y }) => `${x}:${y}`)).size);

  readonly bounds = (displayId: string): DisplayBounds | null => {
    const display = this.display(displayId);
    if (display === undefined) return null;
    const { x, y, width, height } = display;
    return { x, y, width, height };
  };

  readonly grab: ScreenShareSessionDeps["capture"]["grab"] = (displayId, look) =>
    (look?.loginView ? this.login : this.desktop)(displayId, look);

  readonly keepAwake = (on: boolean): void => this.link.send({ t: "awake", on });

  /** Another number each time a display came, went, moved or changed its size. */
  readonly displaySet = (): number => this.set;

  /** Whether the banners there may no longer be where they are needed. */
  heardDisplays(displays: Displays): boolean {
    const layout = (from: Displays) =>
      from.displays
        .map(({ id, x, y, width, height }) => [id, x, y, width, height].join(" "))
        .toSorted()
        .join("\n");
    const changed = layout(displays) !== layout(this.shown);
    this.shown = displays;
    if (changed) this.set += 1;
    return changed;
  }

  heardSession(session: BrokerSessionState): void {
    this.epoch += 1;
    if (session.locked && !this.session.locked) {
      this.cancelCover();
      this.covering = true;
      this.cancelCover = this.after(COVER_MS, () => {
        this.covering = false;
      });
    }
    this.session = session;
  }

  heardPicture(answer: Answer): void {
    const settle = this.waiting.get(answer.header.id);
    this.waiting.delete(answer.header.id);
    settle?.(answer);
  }

  /** The broker is gone: no picture under way will come. */
  lost(): void {
    for (const settle of this.waiting.values()) settle(null);
    this.waiting.clear();
  }

  private display(displayId: string): BrokerDisplay | undefined {
    return this.shown.displays.find(({ id }) => id === displayId);
  }

  private ask(request: {
    readonly display: string;
    readonly maxEdge: number;
    readonly quality: number;
    readonly previousDigest: string | null;
    readonly want: BrokerWant;
  }): Promise<Answer | null> {
    const id = (this.nextId += 1);
    return new Promise((resolve) => {
      const cancel = this.after(PICTURE_MS, () => {
        this.waiting.delete(id);
        resolve(null);
      });
      this.waiting.set(id, (answer) => {
        cancel();
        resolve(answer);
      });
      this.link.send({ t: "capture", id, ...request });
    });
  }

  /**
   * One picture, asked for again rougher and then smaller while it is over the budget: the steps
   * are `encodeWithinBudget`'s, run again with the pictures there are until none is missing.
   */
  private async still(
    displayId: string,
    look: ScreenShareLook | undefined,
    want: BrokerWant,
  ): Promise<Still | typeof SAME_PICTURE | null> {
    const display = this.display(displayId);
    if (display === undefined || (want === "lock" && this.covering)) return null;
    const target = pictureFor(look?.viewport ?? null, {
      width: Math.round(display.width * display.scale),
      height: Math.round(display.height * display.scale),
    });
    const { generation } = this.session;
    const have = new Map<string, Answer>();
    for (;;) {
      let missing: { readonly maxEdge: number; readonly quality: number } | undefined;
      const encoded = encodeWithinBudget(
        (maxEdge, quality) => {
          const answer = have.get(`${maxEdge}:${quality}`);
          if (answer === undefined) missing = { maxEdge, quality };
          return answer?.jpeg ?? new Uint8Array(0);
        },
        target,
        SCREEN_SHARE_FRAME_BUDGET_BYTES,
      );
      if (missing === undefined) {
        const answer =
          encoded === null ? undefined : have.get(`${encoded.maxEdge}:${encoded.quality}`);
        if (answer === undefined) return null;
        const { header, jpeg } = answer;
        return {
          jpeg,
          width: header.width,
          height: header.height,
          digest: header.digest,
          nonBlack: header.nonBlack ? 1 : 0,
          grabMs: Math.round(header.grabMs),
          encodeMs: Math.round(header.encodeMs),
          quality: header.quality,
        };
      }
      const { maxEdge, quality } = missing;
      const answer = await this.ask({
        display: displayId,
        maxEdge,
        quality,
        previousDigest: look?.previousDigest ?? null,
        want,
      });
      // The broker's own reading of the session belongs to its answer: both must be of one moment.
      if (answer === null || answer.header.generation !== generation) return null;
      if (answer.header.kind === "same") return SAME_PICTURE;
      if (answer.header.kind !== "frame") return null;
      have.set(`${maxEdge}:${quality}`, answer);
    }
  }
}
