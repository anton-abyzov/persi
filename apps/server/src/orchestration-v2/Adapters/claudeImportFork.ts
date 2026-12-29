import type { OrchestrationV2ProviderThread } from "@specweave-studio/contracts";

/**
 * An imported Claude session is forked by the CLI itself, in the instance's
 * own config home: `--resume <original> --fork-session --session-id <fork>`.
 * The fork id is bound and persisted before the first turn, so every later
 * attempt knows it; this decides, per attempt, whether that fork still has
 * to be made or already exists and is resumed. The original id never reaches
 * the CLI without the fork flag.
 */

/** What a transcript check found: "unknown" when the home cannot be read. */
export type ClaudeTranscriptPresence = boolean | "unknown";

const CLAUDE_SESSION_IN_USE = /Session ID \S+ is already in use/i;
const CLAUDE_MISSING_CONVERSATION = /No conversation found with session ID/i;
// The CLI naming the conversation or session it was told to open as the problem.
const CLAUDE_SESSION_ERROR =
  /\b(?:(?:failed to|could not|cannot|can't|unable to) (?:load|resume|fork|read|parse|open) (?:the )?(?:conversation|session)|(?:conversation|session) (?:file |transcript )?(?:is )?(?:corrupt(?:ed)?|invalid|malformed|empty))\b/i;
// The model API or the network failing: says nothing about the source session.
const CLAUDE_TRANSIENT_ERROR =
  /\b(?:API Errors?|api_error|overloaded(?:_error)?|rate[ _-]?limit(?:ed)?|server[ _]error|(?:HTTP|status(?: code)?) ?(?:408|429|5\d\d)|(?:429|5\d\d) (?:Internal|Bad Gateway|Service Unavailable|Gateway Timeout|Too Many)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|fetch failed|network|timed out|timeout)\b/i;

/**
 * Fork-specific failures of one pending fork before its source counts as
 * unforkable (empty, corrupt or rejected for a reason the CLI does not name).
 * Only an exit before the session started with no recognised API or network
 * error, or an explicit error about the session, counts: model API failures
 * and the person's Stop never do, so a healthy original keeps being forked.
 */
export const CLAUDE_UNFORKABLE_AFTER_FAILURES = 2;

/** How a failed turn of a pending fork ended. */
export interface ClaudeForkFailureContext {
  /** The person stopped the turn. */
  readonly interrupted?: boolean;
  /** The failure's class, when the adapter classified it. */
  readonly failureClass?: string | undefined;
  /** The CLI's own result says the model API failed (its reason or status). */
  readonly apiFailure?: boolean | undefined;
}

type ForkThread = Pick<OrchestrationV2ProviderThread, "nativeThreadRef" | "nativeMetadata">;

/** The imported session a provider thread forks, while its own id is the fork's. */
export function claudeImportForkSource(providerThread: ForkThread): string | undefined {
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  const source = providerThread.nativeMetadata?.forkSourceNativeId;
  return nativeId == null || source === undefined || source === nativeId ? undefined : source;
}

/**
 * Per session runtime: what this process learned about each fork. Lost on an
 * idle release or a restart, where the transcript check decides alone. A
 * persisted turn row on the fork proves nothing: the adapter writes one when
 * the process opens, before the CLI accepts the fork. The service drops the
 * pending source once a turn on the fork completed.
 */
export function makeClaudeImportForks() {
  // Fork ids this process opened with --fork-session.
  const attempted = new Set<string>();
  // Fork ids the CLI reported as already existing.
  const existing = new Set<string>();
  // Imported sessions the CLI could not find.
  const missingSources = new Set<string>();
  // Fork opens not yet settled, so a failure reported twice counts once; true
  // once the CLI started the session (its init frame), so the fork was accepted.
  const openForks = new Map<string, boolean>();
  // Per pending fork id: opens that failed for a fork-specific reason.
  const failedForks = new Map<string, number>();
  return {
    /**
     * Whether the fork exists and is resumed. An unreadable home after a fork
     * this process already tried resumes it: forking again would fail with
     * "already in use" every time, and a resume of a fork that was never made
     * fails once with "No conversation found", which sends the next attempt
     * back to forking. Neither writes the original.
     */
    forkExists: (input: {
      readonly forkId: string;
      readonly transcript: ClaudeTranscriptPresence;
    }): boolean =>
      existing.has(input.forkId) ||
      input.transcript === true ||
      (input.transcript === "unknown" && attempted.has(input.forkId)),
    noteForkOpened: (forkId: string) => {
      attempted.add(forkId);
      openForks.set(forkId, false);
    },
    /** The CLI started the session of an open: a later failure is not the fork's. */
    noteSessionStarted: (forkId: string) => {
      if (openForks.has(forkId)) openForks.set(forkId, true);
    },
    /** A turn ended without failing: its open is settled and counts nothing. */
    noteSettled: (providerThread: ForkThread) => {
      const forkId = providerThread.nativeThreadRef?.nativeId;
      if (forkId != null) openForks.delete(forkId);
    },
    /** Reads a failed turn's texts for what they say about the fork or its source. */
    noteFailure: (
      providerThread: ForkThread,
      texts: ReadonlyArray<string | undefined>,
      context: ClaudeForkFailureContext = {},
    ): "fork_exists" | "source_missing" | "fork_missing" | null => {
      const source = claudeImportForkSource(providerThread);
      const forkId = providerThread.nativeThreadRef?.nativeId;
      if (source === undefined || forkId == null) return null;
      // Every outcome settles the open, so a later failure cannot reuse it.
      const started = openForks.get(forkId);
      openForks.delete(forkId);
      const outcome = readFailure(source, forkId, texts);
      if (
        started !== undefined &&
        outcome === null &&
        context.interrupted !== true &&
        context.apiFailure !== true &&
        forkSpecificFailure(texts, started, context.failureClass)
      ) {
        failedForks.set(forkId, (failedForks.get(forkId) ?? 0) + 1);
      }
      return outcome;
    },
    sourceMissing: (source: string): boolean => missingSources.has(source),
    /**
     * Whether forking the source again is pointless: the fork is not there and
     * enough opens of this pending fork failed for a fork-specific reason. Only a fork transcript known to be absent
     * counts, so a fork that exists is always resumed instead.
     */
    sourceUnforkable: (input: {
      readonly source: string;
      readonly forkId: string;
      readonly forkTranscript: ClaudeTranscriptPresence;
    }): boolean =>
      input.forkTranscript === false &&
      !existing.has(input.forkId) &&
      (failedForks.get(input.forkId) ?? 0) >= CLAUDE_UNFORKABLE_AFTER_FAILURES,
  };
  function readFailure(
    source: string,
    forkId: string,
    texts: ReadonlyArray<string | undefined>,
  ): "fork_exists" | "source_missing" | "fork_missing" | null {
    for (const text of texts) {
      if (text === undefined) continue;
      if (CLAUDE_SESSION_IN_USE.test(text) && text.includes(forkId)) {
        existing.add(forkId);
        return "fork_exists";
      }
      if (!CLAUDE_MISSING_CONVERSATION.test(text)) continue;
      if (text.includes(forkId)) {
        attempted.delete(forkId);
        existing.delete(forkId);
        return "fork_missing";
      }
      if (text.includes(source)) {
        missingSources.add(source);
        return "source_missing";
      }
    }
    return null;
  }
}

function forkSpecificFailure(
  texts: ReadonlyArray<string | undefined>,
  started: boolean,
  failureClass: string | undefined,
): boolean {
  const said = texts.filter((text): text is string => text !== undefined);
  // An account limit or an API or network failure says nothing about the source, even
  // when the same message also says the session could not be loaded.
  if (failureClass === "usage_limit" || failureClass === "permission_error") return false;
  if (said.some((text) => CLAUDE_TRANSIENT_ERROR.test(text))) return false;
  if (said.some((text) => CLAUDE_SESSION_ERROR.test(text))) return true;
  // A session that started was forked.
  return !started;
}

export type ClaudeImportForks = ReturnType<typeof makeClaudeImportForks>;
