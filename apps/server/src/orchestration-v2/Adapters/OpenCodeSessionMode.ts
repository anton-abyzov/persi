import type { PermissionRuleset } from "@opencode-ai/sdk/v2";
import type {
  OrchestrationV2ProviderTurn,
  ProviderDriverKind,
  RunId,
  RuntimeMode,
  ThreadId,
  TurnItemId,
} from "@specweave-studio/contracts";
import { teamRulesModeLabel } from "@specweave-studio/shared/teamRules";
import * as Cause from "effect/Cause";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ProviderAdapterV2Event, ProviderAdapterV2RuntimePolicy } from "../ProviderAdapter.ts";
import { openCodeRulesWider, openCodeSessionAllows } from "./OpenCodePermissionEval.ts";

/**
 * An OpenCode 1.x session keeps the rules it was created with: prompts take
 * none, so a thread lowered to a narrower mode needs a new native session.
 */
export type OpenCodeSessionTier = "approval-required" | "auto-accept-edits" | "full-access";

/**
 * The tier a session's rules grant, for the note's label, read the way
 * OpenCode reads them (last match wins, unmatched calls fall to the agent's
 * allow): Full access runs any command or edits outside the workspace,
 * Auto-accept edits edits without asking.
 */
export function openCodeSessionTier(rules: PermissionRuleset | undefined): OpenCodeSessionTier {
  const allows = (permission: string, input = "*") =>
    openCodeSessionAllows(rules, permission, input);
  if (allows("bash") || (allows("edit") && allows("external_directory", "/outside/path/*")))
    return "full-access";
  if (allows("edit")) return "auto-accept-edits";
  return "approval-required";
}

export interface OpenCodeSessionLowering {
  readonly from: OpenCodeSessionTier;
  readonly to: RuntimeMode;
}

/**
 * Whether a turn must leave the session it would resume: the rules the turn
 * would create grant less than the session's. Rules decide, not the mode's
 * name: OpenCode 1.x has no reviewer for Auto, so Auto asks before every edit
 * and Auto-accept edits to Auto is a lowering. A replacement holds the turn's
 * own rules, so it never replaces itself again.
 */
export function openCodeSessionLowering(input: {
  readonly sessionRules: PermissionRuleset | undefined;
  readonly turnRules: PermissionRuleset;
  readonly runtimeMode: RuntimeMode;
}): OpenCodeSessionLowering | null {
  if (!openCodeRulesWider(input.sessionRules, input.turnRules)) return null;
  const next = openCodeSessionTier(input.turnRules);
  // A Full access turn whose rules ask is named by the rules it gets.
  return {
    from: openCodeSessionTier(input.sessionRules),
    to: input.runtimeMode === "full-access" ? next : input.runtimeMode,
  };
}

export class OpenCodeSessionLoweredError extends Schema.TaggedError<OpenCodeSessionLoweredError>()(
  "OpenCodeSessionLoweredError",
  { from: Schema.String, to: Schema.String },
) {
  override get message(): string {
    return `The OpenCode session holds ${this.from} permissions, wider than this turn's ${this.to}.`;
  }
}

/** Whether an adapter error is a resume refused by `OpenCodeSessionLoweredError`. */
export const isOpenCodeSessionLowered = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "cause" in error &&
  Schema.is(OpenCodeSessionLoweredError)(error.cause);

/** What the new session knows of the thread. */
export type OpenCodeReplacementHistory = "summary" | "none" | "rewind";

const HISTORY_TEXT: Record<OpenCodeReplacementHistory, string> = {
  summary: "It got a summary of this thread, not its full history",
  none: "It starts without this thread's history",
  rewind: "It keeps this thread's history up to the rewind point",
};

export const openCodeLoweredNotice = (
  lowering: OpenCodeSessionLowering,
  tasksStopped: boolean,
  history: OpenCodeReplacementHistory = "summary",
  rulesUnread = false,
): string => {
  const from = teamRulesModeLabel(lowering.from);
  const to = teamRulesModeLabel(lowering.to);
  const change = rulesUnread
    ? `OpenCode could not read the old session's permissions, so it started a new session with ${to} permissions`
    : `${
        from === to
          ? `Permissions were narrowed within ${to}`
          : `Permissions were lowered from ${from} to ${to}`
      }, so OpenCode started a new session`;
  return `${change}. ${HISTORY_TEXT[history]}${
    tasksStopped
      ? ", and the old session and its background tasks were stopped."
      : ". The old session and its background tasks could not be stopped and may still be running."
  }`;
};

/** A turn that starts on a session: the fields its note needs. */
interface OpenCodeNoticeTurn {
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly rootNodeId: OrchestrationV2ProviderTurn["nodeId"];
  readonly providerThreadId: OrchestrationV2ProviderTurn["providerThreadId"];
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly startedAt: DateTime.Utc;
}

/**
 * The lowering check for one runtime session. A lowering is remembered per
 * provider thread row until the next turn takes it; the note shows only when
 * that turn runs on a different native session, so once and only after the
 * replacement exists.
 */
export function makeOpenCodeSessionLowering<Turn extends OpenCodeNoticeTurn, AbortError>(options: {
  readonly driver: ProviderDriverKind;
  readonly rulesFor: (policy: ProviderAdapterV2RuntimePolicy) => PermissionRuleset;
  /** Aborts the session and every session below it. */
  readonly abortSessionTree: (rootId: string) => Effect.Effect<void, AbortError>;
  /** Whether a session.get failure means OpenCode no longer has the session. */
  readonly isNotFound: (cause: unknown) => boolean;
  readonly turnItemId: (input: {
    readonly driver: ProviderDriverKind;
    readonly nativeItemId: string;
  }) => TurnItemId;
  readonly itemOrdinal: (turn: Turn, nativeItemId: string) => number;
}) {
  interface Pending {
    readonly oldSessionId: string;
    readonly lowering: OpenCodeSessionLowering;
    readonly tasksStopped: boolean;
    readonly history: OpenCodeReplacementHistory;
    readonly rulesUnread: boolean;
  }
  const pending = new Map<string, Pending>();
  // Rules this adapter wrote, for a server that omits them on session.get:
  // without them its own replacement would read as wider and loop.
  const written = new Map<string, PermissionRuleset>();
  type Session = { readonly id: string; readonly permission?: PermissionRuleset };
  /**
   * Stops a lowered session and its Task children, which hold the same
   * rules, and remembers the note. Returns the lowering, or null when there
   * is none. A session whose rules could not be read counts as allowing all.
   */
  const windDown = (
    providerThreadId: string,
    session: Session,
    policy: ProviderAdapterV2RuntimePolicy,
    history: OpenCodeReplacementHistory = "summary",
    rulesUnread = false,
  ) =>
    Effect.gen(function* () {
      const lowering = openCodeSessionLowering({
        sessionRules: rulesUnread
          ? undefined
          : session.permission === undefined || session.permission.length === 0
            ? written.get(session.id)
            : session.permission,
        turnRules: options.rulesFor(policy),
        runtimeMode: policy.runtimeMode,
      });
      if (lowering === null) return null;
      const tasksStopped = yield* options.abortSessionTree(session.id).pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("OpenCode could not stop a lowered session", { cause }).pipe(
            Effect.as(false),
          ),
        ),
      );
      pending.set(providerThreadId, {
        oldSessionId: session.id,
        lowering,
        tasksStopped,
        history,
        rulesUnread,
      });
      return lowering;
    });
  /**
   * Reads a session a new one replaces and winds it down. Never fails: a
   * session OpenCode no longer has is left alone, and one it could not read
   * in time is wound down as if it allowed all, so it never keeps running
   * unnoticed.
   */
  const readAndWindDown = <E>(input: {
    readonly providerThreadId: string;
    readonly sessionId: string;
    readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
    readonly getSession: (sessionId: string) => Effect.Effect<Session, E>;
    readonly history: OpenCodeReplacementHistory;
  }) =>
    input.getSession(input.sessionId).pipe(
      Effect.timeout("15 seconds"),
      Effect.matchCauseEffect({
        onSuccess: (session) =>
          windDown(input.providerThreadId, session, input.runtimePolicy, input.history),
        onFailure: (cause) => {
          const error = Cause.findErrorOption(cause);
          if (error._tag === "Some" && options.isNotFound(error.value))
            return Effect.logDebug("OpenCode no longer has the session it replaces");
          return Effect.logWarning("OpenCode could not read the session it replaces", {
            cause,
          }).pipe(
            Effect.andThen(
              windDown(
                input.providerThreadId,
                { id: input.sessionId },
                input.runtimePolicy,
                input.history,
                true,
              ),
            ),
          );
        },
      }),
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("OpenCode could not wind down the session it replaces", { cause }),
      ),
    );
  return {
    /** Records the rules the adapter wrote on a session it made. */
    remember: (sessionId: string, rules: PermissionRuleset) => {
      written.set(sessionId, rules);
    },
    /**
     * Fails a resume whose turn rules are narrower than the session's, after
     * winding the session down. Only a turn passes a policy; snapshot, rewind
     * and fork reads never fail here.
     */
    refuseWiderSession: (input: {
      readonly providerThreadId: string;
      readonly session: Session;
      readonly runtimePolicy: ProviderAdapterV2RuntimePolicy | undefined;
    }) =>
      Effect.gen(function* () {
        if (input.runtimePolicy === undefined) return;
        const lowering = yield* windDown(
          input.providerThreadId,
          input.session,
          input.runtimePolicy,
        );
        if (lowering !== null) return yield* new OpenCodeSessionLoweredError(lowering);
      }),
    /**
     * Winds down the session a fresh one replaces when the turn start skipped
     * the resume (a full session, an uncertain handoff, an idle coordinator).
     * A refused resume already did it. Never fails: the fresh session gets the
     * turn's rules either way.
     */
    windDownReplaced: <E>(input: {
      readonly providerThreadId: string;
      readonly replacedSessionId: string;
      readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
      readonly getSession: (sessionId: string) => Effect.Effect<Session, E>;
    }) =>
      pending.get(input.providerThreadId)?.oldSessionId === input.replacedSessionId
        ? Effect.void
        : readAndWindDown({ ...input, sessionId: input.replacedSessionId, history: "summary" }),
    /**
     * Winds down the session a rewind forks away from: the fork gets the
     * turn's rules, so a wider old session must stop. Never fails.
     */
    windDownRewound: <E>(input: {
      readonly providerThreadId: string;
      readonly sessionId: string;
      readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
      readonly getSession: (sessionId: string) => Effect.Effect<Session, E>;
    }) => readAndWindDown({ ...input, history: "rewind" }),
    /**
     * Runs a resume for `ensureThread` and yields null when it refused a
     * lowered session, so a new one is created. No summary reaches that
     * session, so its note says so.
     */
    resumeOrNull: <A, E, R>(providerThreadId: string, resume: Effect.Effect<A, E, R>) =>
      resume.pipe(
        Effect.catchIf(isOpenCodeSessionLowered, () =>
          Effect.sync(() => {
            const entry = pending.get(providerThreadId);
            if (entry !== undefined) pending.set(providerThreadId, { ...entry, history: "none" });
            return null;
          }),
        ),
      ),
    /** The note's event for the first turn on a replacement session, once. */
    takeNotice: (turn: Turn, sessionId: string): ProviderAdapterV2Event | undefined => {
      const entry = pending.get(turn.providerThreadId);
      if (entry === undefined) return undefined;
      // A turn on the refused session itself means no replacement followed.
      pending.delete(turn.providerThreadId);
      if (entry.oldSessionId === sessionId) return undefined;
      const notice = openCodeLoweredNotice(
        entry.lowering,
        entry.tasksStopped,
        entry.history,
        entry.rulesUnread,
      );
      const nativeItemId = `${turn.providerTurnId}:permissions-lowered`;
      return {
        type: "turn_item.updated",
        driver: options.driver,
        turnItem: {
          id: options.turnItemId({ driver: options.driver, nativeItemId }),
          threadId: turn.threadId,
          runId: turn.runId,
          nodeId: turn.rootNodeId,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.providerTurnId,
          nativeItemRef: { driver: options.driver, nativeId: nativeItemId, strength: "weak" },
          parentItemId: null,
          ordinal: options.itemOrdinal(turn, nativeItemId),
          type: "system_notice",
          status: "completed",
          title: notice,
          message: notice,
          startedAt: turn.startedAt,
          completedAt: turn.startedAt,
          updatedAt: turn.startedAt,
        },
      };
    },
  };
}
