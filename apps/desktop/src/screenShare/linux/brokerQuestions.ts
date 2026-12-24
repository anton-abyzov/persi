/**
 * The system's own dialog, asked for through the broker (2018). A person at
 * the machine authenticates there; a click in Persi's prompt only starts it.
 * One question at a time, and any answer but `approved` is a no.
 */
import { deviceLongIdOfThumbprint } from "@specweave-studio/shared/deviceShortId";

import type { ScreenShareApproval } from "../screenShareSession.deps.ts";
import type { BrokerLink } from "./brokerLink.ts";
import { BROKER_MAX_DEVICE_NAME, type BrokerAction, type BrokerAnswer } from "./brokerMessages.ts";

/** The broker gives a person two minutes; a little more for its answer to come back. */
export const QUESTION_MS = 125_000;

/** One plain line in the system's dialog, whatever a device is called: no control or direction marks. */
const plain = (text: string, max: number): string => {
  const line = text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
  return line.isWellFormed() ? line : line.toWellFormed();
};

export class BrokerQuestions {
  private readonly link: Pick<BrokerLink, "send">;
  private readonly deps: {
    readonly after: (ms: number, run: () => void) => () => void;
    /** This user's own unlocked session is in front: nobody is asked anywhere else. */
    readonly desktop: () => boolean;
    readonly log: (line: string) => void;
  };
  private nextId = 0;
  private open: {
    readonly id: number;
    readonly forPrompt: boolean;
    readonly settle: (approved: boolean) => void;
  } | null = null;

  constructor(link: BrokerQuestions["link"], deps: BrokerQuestions["deps"]) {
    this.link = link;
    this.deps = deps;
  }

  /** `authenticate` of the session rules. */
  readonly approve = async (
    approval: ScreenShareApproval | undefined,
  ): Promise<boolean | "without_unlock"> => {
    if (approval === undefined) return false;
    const { action, unlock } = approval;
    if (!(await this.ask(action, approval))) return false;
    // Each dialog names one permission, so the second one is asked for by itself.
    if (unlock !== true) return true;
    return (await this.ask("unlock", approval, true)) || "without_unlock";
  };

  /** The prompt is gone: the question it started goes too. One from Settings stays. */
  readonly promptGone = (): void => {
    if (this.open?.forPrompt !== true) return;
    this.link.send({ t: "ask_cancel", id: this.open.id });
    this.open.settle(false);
  };

  heard(id: number, result: BrokerAnswer): void {
    if (this.open?.id !== id) return;
    if (result === "silent")
      this.deps.log(
        "The system approved a screen sharing permission without asking a person. It was not given.",
      );
    if (result === "unavailable")
      this.deps.log("The system could not ask a person about a screen sharing permission.");
    this.open.settle(result === "approved" && this.deps.desktop());
  }

  private ask(
    action: BrokerAction,
    { label, thumbprint, once }: ScreenShareApproval,
    forPrompt = action === "view" || action === "control",
  ): Promise<boolean> {
    const shortId = deviceLongIdOfThumbprint(thumbprint);
    if (this.open !== null || shortId === undefined || !this.deps.desktop())
      return Promise.resolve(false);
    const id = (this.nextId += 1);
    return new Promise((resolve) => {
      const cancel = this.deps.after(QUESTION_MS, () => {
        this.link.send({ t: "ask_cancel", id });
        this.open?.settle(false);
      });
      this.open = {
        id,
        forPrompt,
        settle: (approved) => {
          this.open = null;
          cancel();
          resolve(approved);
        },
      };
      this.link.send({
        t: "ask",
        id,
        action,
        device: plain(label, BROKER_MAX_DEVICE_NAME) || "Unnamed device",
        shortId,
        // Without a word it is the narrower one that is asked about, and given.
        ...(action === "view" ? { once: once !== false } : {}),
      });
    });
  }
}
