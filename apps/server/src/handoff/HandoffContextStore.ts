// @effect-diagnostics nodeBuiltinImport:off globalDate:off - one private file per record, written with fsync and rename; its age is wall time, as its mtime is.
/**
 * The full handoff record of a continuation whose opening message left things
 * out (handoffSeedPlan.ts). One file per thread and digest under the state
 * directory, readable by this user only. The digest is in the file's name and in
 * the thread's own record, so a file is never changed in place: a repeated
 * takeover writes the same file or another one, and a read that does not hash to
 * the digest is no record at all.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { HandoffIncomingReplica, ThreadId } from "@specweave-studio/contracts";

import {
  findIncoming,
  type HandoffContextRecord,
  type HandoffDocument,
  type HandoffIncomingDetail,
  incomingKey,
} from "./handoffState.ts";
import { planHandoffSeed, renderHandoffRecord } from "./handoffSeedPlan.ts";
import type { TakeoverRequest } from "./handoffWire.ts";

const FOLDER = "handoff-context";
/** A file no thread names is kept this long: its takeover may still be about to name it. */
const UNNAMED_KEPT_MS = 24 * 60 * 60 * 1000;

const sha256 = (bytes: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const fileName = (threadId: string, digest: string) =>
  `${sha256(threadId).slice(0, 32)}-${digest}.txt`;

/** The record's text, or null when it is missing or does not hash to its digest. */
async function readRecord(stateDir: string, threadId: string, digest: string) {
  const bytes = await NodeFSP.readFile(
    NodePath.join(stateDir, FOLDER, fileName(threadId, digest)),
  ).catch(() => null);
  return bytes === null || sha256(bytes) !== digest ? null : bytes.toString("utf8");
}

/** Saves the record, reads it back, and answers its digest. Throws when it does not read back. */
async function saveHandoffContext(
  stateDir: string,
  threadId: string,
  text: string,
): Promise<string> {
  const bytes = Buffer.from(text, "utf8");
  const digest = sha256(bytes);
  if ((await readRecord(stateDir, threadId, digest)) !== null) return digest;
  const folder = NodePath.join(stateDir, FOLDER);
  await NodeFSP.mkdir(folder, { recursive: true, mode: 0o700 });
  const target = NodePath.join(folder, fileName(threadId, digest));
  const temporary = `${target}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    const file = await NodeFSP.open(temporary, "wx", 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await NodeFSP.rename(temporary, target);
  } catch (error) {
    await NodeFSP.rm(temporary, { force: true });
    throw error;
  }
  if ((await readRecord(stateDir, threadId, digest)) === null) {
    throw new Error("The handoff record did not read back as it was written.");
  }
  return digest;
}

/**
 * Removes old files that no thread names: a takeover that was refused after it wrote
 * one. `keep` is the file a takeover is about to name; a repeat may find it that old.
 */
async function pruneHandoffContexts(
  stateDir: string,
  document: Pick<HandoffDocument, "threads">,
  keep: string,
): Promise<void> {
  const now = Date.now();
  const folder = NodePath.join(stateDir, FOLDER);
  const named = new Set([
    keep,
    ...Object.entries(document.threads).flatMap(([threadId, record]) =>
      record.contextRecord == null ? [] : [fileName(threadId, record.contextRecord.digest)],
    ),
  ]);
  for (const name of await NodeFSP.readdir(folder).catch(() => [])) {
    if (named.has(name)) continue;
    const path = NodePath.join(folder, name);
    const written = await NodeFSP.stat(path).catch(() => null);
    if (written === null || now - written.mtimeMs < UNNAMED_KEPT_MS) continue;
    await NodeFSP.rm(path, { force: true });
  }
}

/**
 * What a takeover opens the thread with. A message that leaves things out is
 * answered only once its record is on disk and reads back; `saved` goes into the
 * thread's own record in the same write as the message.
 */
export async function openContinuation(
  stateDir: string,
  document: HandoffDocument,
  input: {
    readonly replica: HandoffIncomingReplica;
    readonly detail: Pick<HandoffIncomingDetail, "transcript">;
    readonly request: Pick<TakeoverRequest, "reason" | "epoch">;
    readonly threadId: ThreadId;
    readonly resume: boolean;
  },
): Promise<{
  readonly seed: string;
  readonly saved: { readonly contextRecord?: HandoffContextRecord };
}> {
  const { replica, request, threadId } = input;
  const plan = planHandoffSeed(
    { replica, transcript: input.detail.transcript, reason: request.reason },
    { threadId, resume: input.resume },
  );
  if (plan.record === null) return { seed: plan.seed, saved: {} };
  const digest = await saveHandoffContext(stateDir, threadId, plan.record);
  await pruneHandoffContexts(stateDir, document, fileName(threadId, digest)).catch(() => undefined);
  return {
    seed: plan.seed,
    saved: {
      contextRecord: {
        digest,
        sourceEnvironmentId: replica.sourceEnvironmentId,
        sourceLabel: replica.sourceLabel,
        sourceThreadId: replica.sourceThreadId,
        sequence: replica.checkpoint.sequence,
        epoch: request.epoch,
        reason: request.reason,
      },
    },
  };
}

/**
 * A thread's record, read by the digest saved with its opening message. A file
 * that is gone or changed is built again from this machine's copy of the source
 * thread, and used only when that gives the same digest. "none": the opening
 * message left nothing out.
 */
export async function loadHandoffContext(
  stateDir: string,
  document: HandoffDocument,
  threadId: string,
): Promise<{ readonly kind: "none" | "lost" } | { readonly kind: "read"; readonly text: string }> {
  const named = document.threads[threadId]?.contextRecord ?? null;
  if (named === null) return { kind: "none" };
  const kept = await readRecord(stateDir, threadId, named.digest);
  if (kept !== null) return { kind: "read", text: kept };
  const replica = findIncoming(document, named.sourceEnvironmentId, named.sourceThreadId);
  const detail =
    document.incomingDetails?.[incomingKey(named.sourceEnvironmentId, named.sourceThreadId)];
  if (replica === undefined || detail === undefined) return { kind: "lost" };
  const text = renderHandoffRecord({
    replica: { ...replica, sourceLabel: named.sourceLabel },
    transcript: detail.transcript,
    reason: named.reason,
  });
  if (sha256(Buffer.from(text, "utf8")) !== named.digest) return { kind: "lost" };
  // The text is proven either way; a file that cannot be written is built again next time.
  await saveHandoffContext(stateDir, threadId, text).catch(() => undefined);
  return { kind: "read", text: Buffer.from(text, "utf8").toString("utf8") };
}

/** Why a continuation's first turn may not start, or null. Later turns have already read it. */
export async function firstTurnRefusal(
  stateDir: string,
  document: HandoffDocument,
  threadId: string,
): Promise<string | null> {
  const record = document.threads[threadId];
  if (record?.contextRecord == null || Object.keys(record.runEpochs).length > 0) return null;
  const { kind } = await loadHandoffContext(stateDir, document, threadId);
  return kind === "lost"
    ? `This thread's handoff record from ${record.contextRecord.sourceLabel} is missing or was changed on this machine. It holds the children and receipts its opening message left out, so no turn starts here without it. The original thread on ${record.contextRecord.sourceLabel} still has them.`
    : null;
}

export const HANDOFF_CONTEXT_PAGE_CHARS = 8_000;
export const HANDOFF_CONTEXT_PAGE_MAX_CHARS = 20_000;

/** One page of a record; the pages in order are the whole text, and no character is split. */
export function handoffContextPage(text: string, offset: number, limit: number) {
  const splits = (at: number) =>
    at > 0 &&
    at < text.length &&
    /[\uD800-\uDBFF]/.test(text[at - 1]!) &&
    /[\uDC00-\uDFFF]/.test(text[at]!);
  const start = Math.min(offset, text.length);
  const from = splits(start) ? start - 1 : start;
  const wanted = Math.min(from + Math.max(limit, 2), text.length);
  const end = splits(wanted) ? wanted - 1 : wanted;
  return {
    text: text.slice(from, end),
    offset: from,
    totalCharacters: text.length,
    nextOffset: end < text.length ? end : null,
  };
}
