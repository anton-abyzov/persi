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

/**
 * Failed --fork-session opens that left no fork before the source counts as
 * unforkable (empty, corrupt or rejected for a reason the CLI does not name).
 * One failure stays a retry of the fork: it can be a model API error.
 */
export const CLAUDE_UNFORKABLE_AFTER_FAILURES = 2;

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
  // Fork opens not yet settled, so a failure reported twice counts once.
  const openForks = new Set<string>();
  // Per imported session: fork opens that failed without the fork existing.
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
      openForks.add(forkId);
    },
    /** Reads a failed turn's texts for what they say about the fork or its source. */
    noteFailure: (
      providerThread: ForkThread,
      texts: ReadonlyArray<string | undefined>,
    ): "fork_exists" | "source_missing" | "fork_missing" | null => {
      const source = claudeImportForkSource(providerThread);
      const forkId = providerThread.nativeThreadRef?.nativeId;
      if (source === undefined || forkId == null) return null;
      const outcome = readFailure(source, forkId, texts);
      if (outcome !== "fork_exists" && openForks.delete(forkId)) {
        failedForks.set(source, (failedForks.get(source) ?? 0) + 1);
      }
      return outcome;
    },
    sourceMissing: (source: string): boolean => missingSources.has(source),
    /**
     * Whether forking the source again is pointless: the fork is not there and
     * enough fork opens failed. Only a fork transcript known to be absent
     * counts, so a fork that exists is always resumed instead.
     */
    sourceUnforkable: (input: {
      readonly source: string;
      readonly forkId: string;
      readonly forkTranscript: ClaudeTranscriptPresence;
    }): boolean =>
      input.forkTranscript === false &&
      !existing.has(input.forkId) &&
      (failedForks.get(input.source) ?? 0) >= CLAUDE_UNFORKABLE_AFTER_FAILURES,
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

export type ClaudeImportForks = ReturnType<typeof makeClaudeImportForks>;
