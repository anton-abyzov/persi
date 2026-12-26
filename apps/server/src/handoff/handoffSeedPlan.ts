/**
 * The opening message of a continuation, whatever the thread carries. What fits
 * is `handoffSeed`, word for word. What does not opens with a compact message
 * instead: the rules that hold, the counts, and where the rest is. The rest is
 * the record: everything the checkpoint and transcript say, kept on this machine
 * (HandoffContextStore) and read in pages with `studio_handoff_context`.
 *
 * Pure, so the check before a move and the takeover give one answer for one
 * checkpoint. The record's text decides its digest: the same copy of the thread
 * always renders the same bytes, so a lost record can be built again and proven.
 */
import type {
  HandoffChildDisposition,
  HandoffIncomingReplica,
  HandoffPreflightFailure,
  ThreadId,
} from "@specweave-studio/contracts";

import {
  HANDOFF_CONTINUE_TEXT,
  HANDOFF_SEED_MAX_CHARS,
  handoffOrigin,
  handoffSeed,
} from "./handoffPreflight.ts";
import {
  hasUnsettledChild,
  UNKNOWN_CHILD_REFUSAL,
  UNSETTLED_CHILD_REFUSAL,
} from "./handoffResume.ts";
import type { HandoffIncomingDetail } from "./handoffState.ts";
import { hasContextFit, type PeerPreflightResponse } from "./handoffWire.ts";

/** What both texts are made from: this machine's copy of the thread, and why it moved. */
export interface HandoffContextSource {
  readonly replica: Pick<
    HandoffIncomingReplica,
    "sourceEnvironmentId" | "sourceLabel" | "sourceThreadId" | "checkpoint"
  >;
  readonly transcript: HandoffIncomingDetail["transcript"];
  readonly reason: string;
}

export interface HandoffSeedPlan {
  /** What the first turn opens with, framed for a resumed or an idle continuation. */
  readonly seed: string;
  /** The full record, when `seed` leaves anything out; null when it holds everything. */
  readonly record: string | null;
}

/**
 * The seed an idle continuation keeps for its first turn: the same note and
 * transcript, framed as context for the user's message rather than an order
 * to resume.
 */
export const idleSeed = (seed: string) =>
  `Context from the handoff (the user's message follows):${
    seed.startsWith(HANDOFF_CONTINUE_TEXT)
      ? seed.slice(HANDOFF_CONTINUE_TEXT.length)
      : `\n\n${seed}`
  }`;

/** The older opening message, which holds everything or does not fit. */
const wholeSeed = (source: HandoffContextSource) =>
  handoffSeed({
    sourceLabel: source.replica.sourceLabel,
    reason: source.reason,
    checkpoint: source.replica.checkpoint,
    lastMessages: source.transcript,
  });

export function planHandoffSeed(
  source: HandoffContextSource,
  target: { readonly threadId: ThreadId; readonly resume: boolean },
): HandoffSeedPlan {
  const frame = target.resume ? (seed: string) => seed : idleSeed;
  const whole = frame(wholeSeed(source));
  if (whole.length <= HANDOFF_SEED_MAX_CHARS) return { seed: whole, record: null };
  const record = renderHandoffRecord(source);
  return { seed: compactSeed(source, target.threadId, record.length, frame), record };
}

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

/** At most `max` UTF-16 units, never half of a character. */
const cut = (text: string, max: number) => {
  if (text.length <= max) return text;
  const end = max - 1;
  const last = text.charCodeAt(end - 1);
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end)}…`;
};

function compactSeed(
  source: HandoffContextSource,
  threadId: ThreadId,
  recordLength: number,
  frame: (seed: string) => string,
): string {
  const { checkpoint } = source.replica;
  const children = checkpoint.children ?? [];
  const settled = children.filter((child) => child.disposition === "settled").length;
  const live = children.filter((child) => child.disposition !== "settled");
  const receipts =
    checkpoint.sideEffects.length +
    children.reduce((sum, child) => sum + (child.effects?.length ?? 0), 0);
  // Bounded by the checkpoint's schema (label, branch), so this part always fits.
  const mandatory = [
    HANDOFF_CONTINUE_TEXT,
    "",
    handoffOrigin(source.replica.sourceLabel, source.reason, checkpoint),
    "",
    `This message leaves things out: the full handoff record is ${recordLength} characters (the note, ${plural(receipts, "receipt")}, ${plural(children.length, "child record")} and the last messages). It is kept on this machine. Read it before you act: studio_handoff_context({threadId:"${threadId}",offset:0}), then again with offset set to nextOffset until nextOffset is null.`,
    "",
    "These rules hold now:",
    "- A person's Stop stays final, for this thread and for its children.",
    "- Do not repeat an operation that has a receipt. Before any push, pull request, message, deploy or other outside action, read every receipt in the record. A missing receipt is not proof that nothing ran.",
    `- ${settled} of ${plural(children.length, "child", "children")} settled; ${live.length} still belong to their owning machine. Do not start replacements for those. Query the owning host; local absence is not death.`,
    "- Existing lease epochs, grants, approvals and machine limits remain authoritative.",
  ].join("\n");
  let out = mandatory;
  const fits = (text: string) => frame(out + text).length <= HANDOFF_SEED_MAX_CHARS;
  /** Whole lines only: every one of them, else as many as fit and a count of the rest. */
  const add = (heading: string, lines: ReadonlyArray<string>, one: string, many?: string) => {
    if (lines.length === 0) return;
    const all = `\n\n${heading}\n${lines.join("\n")}`;
    if (fits(all)) {
      out += all;
      return;
    }
    const left = (count: number) => `\n(${plural(count, one, many)} more, only in the record)`;
    let kept = "";
    let count = 0;
    for (const line of lines) {
      const next = `${kept}\n${line}`;
      if (!fits(`\n\n${heading}${next}${left(lines.length - count - 1)}`)) break;
      kept = next;
      count += 1;
    }
    if (count > 0) out += `\n\n${heading}${kept}${left(lines.length - count)}`;
  };
  const note = checkpoint.note;
  if (note !== null && note.next.length > 0) add("Next:", [note.next], "part");
  add(
    "Children still running on their owning machine:",
    live.map(childLine),
    "running child",
    "running children",
  );
  add(
    "Do not repeat these; they are already done:",
    [
      ...checkpoint.sideEffects.map((effect) => shortReceipt(effect)),
      ...children.flatMap((child) =>
        (child.effects ?? []).map((effect) => shortReceipt(effect, child.taskId)),
      ),
    ],
    "receipt",
  );
  if (note !== null && note.done.length > 0) add("Done:", [note.done], "part");
  if (note !== null && note.openQuestions.length > 0)
    add("Open questions:", [note.openQuestions], "part");
  add(
    "Not carried over:",
    checkpoint.skipped.map((file) => `- ${file.path}`),
    "path",
  );
  // The newest messages that fit, oldest first.
  const tail: Array<string> = [];
  for (const message of source.transcript.toReversed().slice(0, 4)) {
    const line = `${message.role === "user" ? "User" : "Assistant"}: ${cut(message.text, 600)}`;
    if (!fits(`\n\nLast messages:\n${[line, ...tail].join("\n\n")}`)) break;
    tail.unshift(line);
  }
  if (tail.length > 0) out += `\n\nLast messages:\n${tail.join("\n\n")}`;
  return frame(out);
}

const childLine = (child: HandoffChildDisposition) =>
  `- Child ${child.taskId}: ${child.disposition}; owner ${child.sourceEnvironmentId}; epoch ${child.ownerEpoch}; thread ${child.childThreadId ?? "unavailable"}.`;

type Receipt = HandoffIncomingReplica["checkpoint"]["sideEffects"][number];

const shortReceipt = (effect: Receipt, taskId?: string) =>
  `- ${effect.kind} ${effect.target}${effect.result ? ` (${effect.result})` : ""}${
    taskId === undefined ? "" : `, by child ${taskId}`
  }`;

const receiptLine = (effect: Receipt) =>
  `- ${effect.kind} ${effect.target}; result ${effect.result ?? "not recorded"}; turn ${effect.turnKey}; epoch ${effect.epoch}; machine ${effect.environmentId}; at ${effect.at}`;

/** Everything the copy holds that a turn may need; child briefs stay verbatim. */
export function renderHandoffRecord(source: HandoffContextSource): string {
  const { checkpoint, sourceEnvironmentId, sourceLabel, sourceThreadId } = source.replica;
  const children = checkpoint.children ?? [];
  const note = checkpoint.note;
  return [
    `Handoff record of thread ${sourceThreadId} from ${sourceLabel} (${sourceEnvironmentId}), checkpoint ${checkpoint.sequence} at ${checkpoint.createdAt}. Reference only: it does not authorize a replacement, a replay or another executor.`,
    handoffOrigin(sourceLabel, source.reason, checkpoint),
    ...(note === null
      ? []
      : [
          `Done:\n${note.done || "Nothing noted."}`,
          `Next:\n${note.next || "Nothing noted."}`,
          `Open questions:\n${note.openQuestions || "None noted."}`,
        ]),
    [
      `This thread's receipts (${checkpoint.sideEffects.length}). Do not repeat these; they are already done:`,
      ...checkpoint.sideEffects.map(receiptLine),
    ].join("\n"),
    [
      `Not carried over (${checkpoint.skipped.length}):`,
      ...checkpoint.skipped.map((file) => `- ${file.path} (${file.reason}, ${file.bytes} bytes)`),
    ].join("\n"),
    `Children (${children.length}). Do not start replacements for a child that still belongs to its owning machine.`,
    ...children.map((child) =>
      [
        childLine(child),
        ...(child.effects === undefined
          ? []
          : [`Its receipts (${child.effects.length}):`, ...child.effects.map(receiptLine)]),
        child.context,
      ].join("\n"),
    ),
    [
      "Last messages:",
      ...source.transcript.map(
        (message) => `${message.role === "user" ? "User" : "Assistant"}: ${message.text}`,
      ),
    ].join("\n\n"),
  ].join("\n\n");
}

/**
 * Why a destination from before the handoff record cannot open this thread, or
 * null. It is asked on the source, with the formatter that destination runs, so
 * the thread is refused before it is held.
 */
export function olderDestinationFailure(
  destination: Pick<PeerPreflightResponse, "machineLabel" | "capabilities">,
  thread: {
    readonly sourceLabel: string;
    readonly reason: string;
    readonly checkpoint: HandoffIncomingReplica["checkpoint"];
  },
): HandoffPreflightFailure | null {
  if (hasContextFit(destination.capabilities)) return null;
  // The label as it travels. The transcript never overflows it: that formatter drops messages.
  const sourceLabel = thread.sourceLabel.slice(0, 120);
  const seed = handoffSeed({ ...thread, sourceLabel, lastMessages: [] });
  if (seed.length <= HANDOFF_SEED_MAX_CHARS) return null;
  const label = destination.machineLabel;
  return {
    check: "version",
    message: `${label} runs Persi from before large handoffs, and this thread's children and receipts are more than it can open. Update ${label} first.`,
  };
}

/**
 * The destination's answer for one thread with what this machine can tell from
 * the checkpoint itself, so the check says what the takeover would.
 */
export function withSourceFailures(
  response: PeerPreflightResponse,
  thread: Parameters<typeof olderDestinationFailure>[1] & { readonly threadId: ThreadId },
): Array<HandoffPreflightFailure> {
  const answered =
    response.results.find((result) => result.sourceThreadId === thread.threadId)?.failures ?? [];
  const older = olderDestinationFailure(response, thread);
  const unsettled =
    hasUnsettledChild(thread.checkpoint) &&
    !answered.some((failure) => failure.message.endsWith(UNKNOWN_CHILD_REFUSAL));
  return [
    ...(older === null ? [] : [older]),
    ...answered,
    ...(unsettled ? [{ check: "checkpoint" as const, message: UNSETTLED_CHILD_REFUSAL }] : []),
  ];
}
