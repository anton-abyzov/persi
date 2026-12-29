/**
 * The desktop user's programs, as the service sees them (2018): the session
 * agent, which starts the windows program, the windows program, which draws
 * the prompt and the banner, and Settings.
 *
 * Nothing they say is believed further than this: a click can deny or stop, a
 * banner counts only once the program that was given its number said it is
 * drawn, and one that is gone is a lost banner. Everything that gives a
 * permission goes on to the system's own dialog.
 */
import type { ScreenShareLocalState } from "@specweave-studio/contracts";

import type {
  ScreenShareBannerView,
  ScreenShareFront,
  ScreenSharePromptView,
  ScreenShareSessionDeps,
} from "../screenShareSession.deps.ts";
import type { BrokerLink } from "./brokerLink.ts";
import type { DesktopRole } from "./brokerMessages.ts";
import {
  fitDesktopState,
  parseFromSettings,
  parseFromWindows,
  type FromSettingsMessage,
  type ToAgentMessage,
  type ToSettingsMessage,
  type ToWindowsMessage,
} from "./desktopSocket.ts";

/** How long a banner may take: the windows program starts cold when it is not there yet. */
export const BANNER_WAIT_MS = 15_000;
/** The same, counted from a sign-in: the desktop itself is still starting. */
export const BANNER_AFTER_SIGN_IN_MS = 45_000;
/** The windows program is kept this long after its last use. */
export const WINDOWS_IDLE_MS = 30_000;
/** Settings hears of changes at most this often, however fast it asks. */
export const SETTINGS_EVERY_MS = 250;
/** Settings pages connected at once; one more is refused. */
const MAX_SETTINGS = 8;
const MAX_LABEL = 200;

interface Handlers {
  readonly answer: (sid: string, answer: "deny" | "once" | "always", unlock: boolean) => void;
  readonly stop: () => void;
  readonly bannerLost: () => void;
  /** The banner changed: a look taken under the last one is not sent. */
  readonly bannerChanged: () => void;
  readonly promptGone: () => void;
  /** Resolves when the request is settled: a permission only after the person's answer. */
  readonly settings: (message: Exclude<FromSettingsMessage, { t: "get" }>) => Promise<void>;
  readonly state: () => ScreenShareLocalState;
}

interface Banner {
  readonly id: number;
  readonly view: ScreenShareBannerView;
  readonly cancel: () => void;
  ready: boolean;
}

const cut = <V extends { readonly label: string; readonly claimedLabel?: string }>(view: V): V => {
  const short = (text: string) => text.slice(0, MAX_LABEL).toWellFormed();
  return {
    ...view,
    label: short(view.label),
    ...(view.claimedLabel === undefined ? {} : { claimedLabel: short(view.claimedLabel) }),
  };
};

export class DesktopPrograms {
  private readonly link: Pick<BrokerLink, "send">;
  private readonly deps: {
    readonly after: (ms: number, run: () => void) => () => void;
    readonly now: () => number;
    readonly front: () => ScreenShareFront;
    /** How many banners cover the displays there are now. */
    readonly places: () => number;
    /** Another number once those displays changed. */
    readonly displaySet: () => number;
  };
  private readonly handlers: Handlers;
  private readonly roles = new Map<number, DesktopRole>();
  /** The one windows program; a second is refused while it is here. */
  private windows: number | null = null;
  private prompt: ScreenSharePromptView | null = null;
  private banner: Banner | null = null;
  private bannerId = 0;
  private waiters: Array<(ready: boolean) => void> = [];
  private needed = false;
  private cancelIdle: (() => void) | null = null;
  private signedInAt = Number.NEGATIVE_INFINITY;
  private wasUser = false;
  /** Settings pages that hear the state with the next push. */
  private readonly due = new Set<number>();
  /** Settings pages whose request is not settled: a state now would read as its answer. */
  private readonly unsettled = new Set<number>();
  private cancelPush: (() => void) | null = null;

  constructor(link: DesktopPrograms["link"], deps: DesktopPrograms["deps"], handlers: Handlers) {
    this.link = link;
    this.deps = deps;
    this.handlers = handlers;
  }

  // -------------------------------------------------------------------------
  // What the session rules use.

  readonly promptDeps: ScreenShareSessionDeps["prompt"] = {
    show: (view) => {
      // Only this user's own unlocked session can show a question to them.
      if (this.deps.front() !== "desktop") return;
      this.prompt = cut(view);
      this.need();
      this.toWindows({ t: "prompt", view: this.prompt });
    },
    hide: () => {
      this.handlers.promptGone();
      if (this.prompt === null) return;
      this.prompt = null;
      this.toWindows({ t: "prompt_gone" });
      this.idle();
    },
  };

  readonly bannerDeps: ScreenShareSessionDeps["banner"] = {
    show: (view) => {
      const front = this.deps.front();
      // `lock` too: an unlock is answered before the session is read as unlocked. Nothing is shown
      // on this promise, only on the banner being drawn.
      if (front !== "desktop" && front !== "lock") return false;
      this.banner?.cancel();
      const id = (this.bannerId += 1);
      const cancel = this.deps.after(this.bannerWaitMs(), () => this.loseBanner());
      this.banner = { id, view: cut(view), cancel, ready: false };
      this.handlers.bannerChanged();
      this.need();
      this.toWindows(this.bannerMessage(this.banner));
      return true;
    },
    hide: () => {
      if (this.banner === null) return;
      this.dropBanner();
      this.toWindows({ t: "banner_gone" });
      this.idle();
    },
    ready: () => this.windows !== null && this.banner?.ready === true,
    whenReady: () => {
      if (this.banner === null) return Promise.resolve(false);
      if (this.banner.ready) return Promise.resolve(true);
      return new Promise((resolve) => this.waiters.push(resolve));
    },
  };

  /** From now: a program that starts cold, or the rest of a sign-in's longer wait. */
  readonly bannerWaitMs = (): number =>
    Math.max(BANNER_WAIT_MS, this.signedInAt + BANNER_AFTER_SIGN_IN_MS - this.deps.now());

  private bannerMessage({ id, view }: Banner): ToWindowsMessage {
    const { places, displaySet } = this.deps;
    return { t: "banner", id, displays: places(), set: displaySet(), view };
  }

  private dropBanner(): void {
    this.banner?.cancel();
    this.banner = null;
    this.handlers.bannerChanged();
    this.settle(false);
  }

  private loseBanner(): void {
    if (this.banner === null) return;
    this.dropBanner();
    this.idle();
    this.handlers.bannerLost();
  }

  private settle(ready: boolean): void {
    const { waiters } = this;
    this.waiters = [];
    for (const waiter of waiters) waiter(ready);
  }

  // -------------------------------------------------------------------------
  // The programs coming, speaking and going.

  frontChanged(): void {
    const front = this.deps.front();
    const user = front === "desktop" || front === "lock";
    if (user && !this.wasUser) this.signedInAt = this.deps.now();
    this.wasUser = user;
  }

  opened(conn: number, role: DesktopRole): void {
    const full =
      (role === "windows" && this.windows !== null) ||
      (role === "settings" &&
        [...this.roles.values()].filter((other) => other === "settings").length >= MAX_SETTINGS);
    if (full || this.roles.has(conn)) return this.refuse(conn);
    this.roles.set(conn, role);
    if (role === "agent" && this.needed) this.toAgent(conn, true);
    if (role !== "windows") return;
    this.windows = conn;
    if (this.banner !== null) this.toWindows(this.bannerMessage(this.banner));
    if (this.prompt !== null) this.toWindows({ t: "prompt", view: this.prompt });
    if (!this.needed) this.toAgents(false);
  }

  closed(conn: number): void {
    this.roles.delete(conn);
    this.due.delete(conn);
    this.unsettled.delete(conn);
    if (this.windows !== conn) return;
    this.windows = null;
    this.loseBanner();
  }

  heard(conn: number, data: unknown): void {
    switch (this.roles.get(conn)) {
      case "windows": {
        const message = parseFromWindows(data);
        if (message === null) return this.refuse(conn);
        if (message.t === "stop") return this.handlers.stop();
        if (message.t === "answer")
          return this.handlers.answer(message.sid, message.answer, message.unlock);
        // Only about the banner last asked for; a late word about another one is nothing.
        if (this.banner?.id !== message.id) return;
        if (message.t === "banner_lost") return this.loseBanner();
        this.banner.ready = true;
        this.banner.cancel();
        return this.settle(true);
      }
      case "settings": {
        const message = parseFromSettings(data);
        if (message === null) return this.refuse(conn);
        if (message.t === "get") return this.answerSettings(conn);
        this.unsettled.add(conn);
        const settled = () => {
          this.unsettled.delete(conn);
          this.answerSettings(conn);
        };
        void this.handlers.settings(message).then(settled, settled);
        return;
      }
      // The agent only listens after its hello.
      case "agent":
        return this.refuse(conn);
      case undefined:
        return;
    }
  }

  /** Something Settings shows changed. */
  changed(): void {
    for (const [conn, role] of this.roles)
      if (role === "settings" && !this.unsettled.has(conn)) this.due.add(conn);
    if (this.due.size > 0) this.pushSoon();
  }

  private answerSettings(conn: number): void {
    if (!this.roles.has(conn)) return;
    this.due.add(conn);
    this.pushSoon();
  }

  private pushSoon(): void {
    this.cancelPush ??= this.deps.after(SETTINGS_EVERY_MS, () => {
      this.cancelPush = null;
      const message = this.stateMessage();
      if (message !== null)
        for (const conn of this.due)
          this.link.send({ t: "desktop_message", conn, data: { ...message } });
      this.due.clear();
    });
  }

  private stateMessage(): ToSettingsMessage | null {
    // Oldest first while it is cut to one line, so the newest stay; the page wants the newest first.
    const fitted = fitDesktopState(this.handlers.state());
    return fitted === null
      ? null
      : { t: "state", state: { ...fitted.state, audit: fitted.state.audit.toReversed() } };
  }

  private refuse(conn: number): void {
    this.link.send({ t: "desktop_closed", conn });
    this.closed(conn);
  }

  private toWindows(message: ToWindowsMessage): void {
    if (this.windows !== null)
      this.link.send({ t: "desktop_message", conn: this.windows, data: { ...message } });
  }

  private toAgent(conn: number, on: boolean): void {
    const message: ToAgentMessage = { t: "windows_needed", on };
    this.link.send({ t: "desktop_message", conn, data: { ...message } });
  }

  private toAgents(on: boolean): void {
    for (const [conn, role] of this.roles) if (role === "agent") this.toAgent(conn, on);
  }

  private need(): void {
    this.cancelIdle?.();
    this.cancelIdle = null;
    if (this.needed) return;
    this.needed = true;
    this.toAgents(true);
  }

  private idle(): void {
    if (!this.needed || this.prompt !== null || this.banner !== null) return;
    this.cancelIdle?.();
    this.cancelIdle = this.deps.after(WINDOWS_IDLE_MS, () => {
      this.cancelIdle = null;
      this.needed = false;
      this.toAgents(false);
    });
  }
}
