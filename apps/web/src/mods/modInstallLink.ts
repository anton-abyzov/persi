/**
 * What the window shows for a `studio://install-mod` link (1627), once the
 * machine answered. The machine downloaded and checked the mod; nothing here
 * decides whether it is safe, and nothing here approves it.
 */
import {
  MOD_APPROVE_DECLINE,
  MOD_APPROVE_LABEL,
  MOD_APPROVE_QUESTION_ID,
  modApproveRequestId,
  type ModInstallLinkResult,
  RuntimeRequestId,
} from "@specweave-studio/contracts";

import type { ModCardItem } from "./ModApprovalCard";

export type ModInstallView =
  /** The approval card of the mod at exactly the link's hash. */
  | {
      readonly kind: "card";
      readonly name: string;
      readonly sha256: string;
      /** This link's call wrote the files; otherwise they were in the folder already. */
      readonly saved: boolean;
      /** It wrote them where no folder was: the only folder a notice asks to take away again. */
      readonly created: boolean;
    }
  /** Another mod of this name is in the mods folder; the person chooses. */
  | {
      readonly kind: "replace";
      readonly name: string;
      readonly sha256: string;
      readonly existingSha256: string;
    }
  /** Nothing to decide: a plain sentence, and for a starter the place to turn it on. */
  | {
      readonly kind: "message";
      readonly tone: "error" | "info";
      readonly title: string;
      readonly text: string;
      /** The mod to show in Settings > Mods. */
      readonly showInSettings?: string;
    };

export function modInstallView(result: ModInstallLinkResult): ModInstallView {
  switch (result.status) {
    case "review":
      return {
        kind: "card",
        name: result.name,
        sha256: result.sha256,
        saved: result.saved === true,
        created: result.created === true,
      };
    case "replace":
      return {
        kind: "replace",
        name: result.name,
        sha256: result.sha256,
        existingSha256: result.existingSha256,
      };
    case "approved":
      return {
        kind: "message",
        tone: "info",
        title: `${result.name} is already approved`,
        text: "You approved exactly these contents before, so nothing changed.",
      };
    case "starter":
      return {
        kind: "message",
        tone: "info",
        title: result.hidden
          ? `${result.name} is in your mods folder`
          : `${result.name} comes with Persi`,
        text: result.hidden
          ? "A folder of that name in your mods folder takes the place of the one that comes with Persi. Nothing was downloaded. Review it here in Settings > Mods."
          : "Nothing was downloaded. Review and approve it here in Settings > Mods.",
        showInSettings: result.name,
      };
    case "discarded":
      // Kept for a reason only the machine knows: a person approved it, turned
      // it off or changed it meanwhile, so nothing is said about its state.
      return {
        kind: "message",
        tone: "info",
        title: result.removed ? `${result.name} was not installed` : `${result.name} was kept`,
        text: result.removed
          ? "Its files were removed from your mods folder again."
          : "Its files were left in your mods folder. Check its status in Settings > Mods.",
      };
    case "refused":
      return {
        kind: "message",
        tone: "error",
        title: "The mod was not installed",
        text: result.message,
      };
  }
}

/** The machine could not be asked to take a declined mod's folder away, so it is still there. */
export const modDiscardFailedView = (name: string): ModInstallView => ({
  kind: "message",
  tone: "error",
  title: `${name} could not be removed`,
  text: "This machine could not be asked to remove its files, so they are still in your mods folder. Check its status in Settings > Mods.",
});

/** A link waiting for its notice: the same mod at the same hash is asked about once. */
export function queueModLink<
  Item extends { readonly machine: string; readonly slug: string; readonly sha256: string },
>(queue: ReadonlyArray<Item>, item: Item, limit: number): ReadonlyArray<Item> {
  const waiting = queue.some(
    (other) =>
      other.machine === item.machine && other.slug === item.slug && other.sha256 === item.sha256,
  );
  return waiting || queue.length >= limit ? queue : [...queue, item];
}

/** How the person answered the notice's card. */
export type ModInstallAnswer = "approved" | "declined" | null;

/**
 * The card's item for a mod no thread proposed. Its id carries the name and
 * the hash, like a thread's card, so the card reads and approves exactly them.
 * An answer is recorded in the words a thread's card is resolved with.
 */
export function modInstallCardItem(
  mod: { readonly name: string; readonly sha256: string },
  nonce: string,
  answer: ModInstallAnswer,
): ModCardItem {
  const requestId = RuntimeRequestId.make(modApproveRequestId(mod.name, mod.sha256, nonce));
  const text =
    answer === "approved"
      ? `${MOD_APPROVE_LABEL}.`
      : answer === "declined"
        ? `${MOD_APPROVE_DECLINE}.`
        : null;
  return {
    requestId,
    status: text === null ? "waiting" : "completed",
    questions: [],
    ...(text === null
      ? {}
      : {
          questionAnswer: {
            requestId,
            answers: { [MOD_APPROVE_QUESTION_ID]: text },
            attachmentsByQuestionId: {},
          },
        }),
  };
}
