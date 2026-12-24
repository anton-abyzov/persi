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

export class OpenCodeSessionNotStoppedError extends Schema.TaggedError<OpenCodeSessionNotStoppedError>()(
  "OpenCodeSessionNotStoppedError",
  { to: Schema.String },
) {
  override get message(): string {
    return `OpenCode could not stop the old session, which holds wider permissions than ${this.to}. The rewind was not applied; try it again.`;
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

/** The note for a kept session whose Task children held wider rules than the turn's. */
export const openCodeWiderTasksNotice = (
  to: RuntimeMode,
  outcome: "stopped" | "failed" | "unchecked",
) => {
  const label = teamRulesModeLabel(to);
  if (outcome === "unchecked")
    return `OpenCode could not check this session's background tasks, so any started with wider permissions than ${label} may still be running.`;
  return outcome === "stopped"
    ? `Background tasks that held wider permissions than ${label} were stopped and now have ${label} permissions.`
    : `Background tasks that held wider permissions than ${label} could not be stopped and may still be running.`;
};

/** A session as OpenCode returns it: its id and the rules it holds. */
type OpenCodeSession = { readonly id: string; readonly permission?: PermissionRuleset };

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
  /** The sessions directly below a session, with their rules. */
  readonly listChildren: (
    sessionId: string,
  ) => Effect.Effect<ReadonlyArray<OpenCodeSession>, AbortError>;
  /** Appends rules to a session's; OpenCode's last match makes them win. */
  readonly narrowSession: (
    sessionId: string,
    rules: PermissionRuleset,
  ) => Effect.Effect<void, AbortError>;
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
  // Kept sessions whose wider Task children were stopped, by provider thread.
  const taskNotices = new Map<string, string>();
  // Rules this adapter wrote, for a server that omits them on session.get:
  // without them its own replacement would read as wider and loop.
  const written = new Map<string, PermissionRuleset>();
  type Session = OpenCodeSession;
  const rulesOf = (session: Session) =>
    session.permission === undefined || session.permission.length === 0
      ? written.get(session.id)
      : session.permission;
  /** Runs a stop step: true when it finished, false (logged) when it failed or timed out. */
  const attempt = <E>(step: Effect.Effect<unknown, E>) =>
    step.pipe(
      Effect.timeout("15 seconds"),
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("OpenCode could not stop a session with wider permissions", {
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
  /**
   * The sessions below a root whose rules grant more than the turn's, in
   * breadth-first order; `under` marks one below another wider one.
   * OpenCode's task tool resumes any session by its task_id with the rules
   * it holds, so a stopped session must not keep wider ones.
   */
  const widerBelow = (rootId: string, turnRules: PermissionRuleset) =>
    Effect.gen(function* () {
      const visited = new Set([rootId]);
      const found: Array<{ readonly id: string; readonly under: boolean }> = [];
      let level: ReadonlyArray<{ readonly id: string; readonly under: boolean }> = [
        { id: rootId, under: false },
      ];
      while (level.length > 0) {
        const listed = yield* Effect.forEach(
          level,
          (node) =>
            options.listChildren(node.id).pipe(Effect.map((children) => ({ node, children }))),
          { concurrency: 8 },
        );
        const next: Array<{ readonly id: string; readonly under: boolean }> = [];
        for (const { node, children } of listed) {
          for (const child of children) {
            if (visited.has(child.id)) continue;
            visited.add(child.id);
            const wider = openCodeRulesWider(rulesOf(child), turnRules);
            if (wider) found.push({ id: child.id, under: node.under });
            next.push({ id: child.id, under: node.under || wider });
          }
        }
        level = next;
      }
      return found;
    });
  const narrowAll = (ids: ReadonlyArray<string>, turnRules: PermissionRuleset) =>
    Effect.forEach(ids, (id) => options.narrowSession(id, turnRules), { discard: true });
  /**
   * Stops and narrows the Task children of a session that stays (or is left
   * without a lowering) when they hold wider rules than the turn's: a raise
   * keeps the root's rules but gives new children the raised ones. Nothing
   * is wider than rules that allow everything, so those list nothing.
   */
  const stopWiderTasks = (
    providerThreadId: string,
    rootId: string,
    policy: ProviderAdapterV2RuntimePolicy,
  ) =>
    Effect.gen(function* () {
      const turnRules = options.rulesFor(policy);
      if (!openCodeRulesWider(undefined, turnRules)) return true;
      const to =
        policy.runtimeMode === "full-access" ? openCodeSessionTier(turnRules) : policy.runtimeMode;
      const listed = yield* widerBelow(rootId, turnRules).pipe(
        Effect.timeout("15 seconds"),
        Effect.result,
      );
      if (listed._tag === "Failure") {
        yield* Effect.logWarning("OpenCode could not list a session's background tasks", {
          cause: listed.failure,
        });
        taskNotices.set(providerThreadId, openCodeWiderTasksNotice(to, "unchecked"));
        return false;
      }
      const found = listed.success;
      if (found.length === 0) return true;
      const aborted = yield* attempt(
        Effect.forEach(
          found.filter((node) => !node.under),
          (node) => options.abortSessionTree(node.id),
          { discard: true },
        ),
      );
      // As above: only a stopped task is narrowed, so a failed stop is retried.
      const narrowed =
        aborted &&
        (yield* attempt(
          narrowAll(
            found.map((node) => node.id),
            turnRules,
          ),
        ));
      const stopped = aborted && narrowed;
      taskNotices.set(
        providerThreadId,
        openCodeWiderTasksNotice(to, stopped ? "stopped" : "failed"),
      );
      return stopped;
    });
  /**
   * Stops a lowered session and its Task children, which hold the same
   * rules, narrows them all to the turn's rules, and remembers the note.
   * A session whose rules could not be read counts as allowing all. A kept
   * session has its wider Task children stopped instead. Returns the
   * lowering (or null) and whether everything wider was stopped.
   */
  const windDown = (
    providerThreadId: string,
    session: Session,
    policy: ProviderAdapterV2RuntimePolicy,
    history: OpenCodeReplacementHistory = "summary",
    rulesUnread = false,
  ) =>
    Effect.gen(function* () {
      const turnRules = options.rulesFor(policy);
      const lowering = openCodeSessionLowering({
        sessionRules: rulesUnread ? undefined : rulesOf(session),
        turnRules,
        runtimeMode: policy.runtimeMode,
      });
      if (lowering === null)
        return {
          lowering,
          stopped: yield* stopWiderTasks(providerThreadId, session.id, policy),
        };
      const aborted = yield* attempt(options.abortSessionTree(session.id));
      // Narrowing a session that could not be stopped would hide it from the
      // next check while its running loop keeps the rules it started with, so
      // its rules stay wide and every later check tries the stop again.
      const narrowed =
        aborted &&
        (yield* attempt(
          widerBelow(session.id, turnRules).pipe(
            Effect.flatMap((found) =>
              narrowAll([session.id, ...found.map((node) => node.id)], turnRules),
            ),
          ),
        ));
      const tasksStopped = aborted && narrowed;
      pending.set(providerThreadId, {
        oldSessionId: session.id,
        lowering,
        tasksStopped,
        history,
        rulesUnread,
      });
      return { lowering, stopped: tasksStopped };
    });
  /**
   * Reads a session a new one replaces and winds it down. Never fails: a
   * session OpenCode no longer has is left alone, and one it could not read
   * in time is wound down as if it allowed all, so it never keeps running
   * unnoticed. Returns the wind-down, or null when nothing was left to stop.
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
            return Effect.logDebug("OpenCode no longer has the session it replaces").pipe(
              Effect.as(null),
            );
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
      Effect.catchCause((cause) =>
        Effect.logWarning("OpenCode could not wind down the session it replaces", { cause }).pipe(
          Effect.as({ lowering: null, stopped: false }),
        ),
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
        const { lowering } = yield* windDown(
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
        : readAndWindDown({
            ...input,
            sessionId: input.replacedSessionId,
            history: "summary",
          }).pipe(Effect.asVoid),
    /**
     * Winds down the session a rewind forks away from: the fork gets the
     * turn's rules, so a wider old session must stop. Fails, before any
     * fork, when it could not: the rewind then is not applied, the old
     * session stays the thread's and its next turn refuses it again, so
     * neither the session nor the warning is left behind with this runtime.
     */
    windDownRewound: <E>(input: {
      readonly providerThreadId: string;
      readonly sessionId: string;
      readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
      readonly getSession: (sessionId: string) => Effect.Effect<Session, E>;
    }) =>
      readAndWindDown({ ...input, history: "rewind" }).pipe(
        Effect.flatMap((result) => {
          if (result === null || result.stopped) return Effect.void;
          pending.delete(input.providerThreadId);
          taskNotices.delete(input.providerThreadId);
          const turnRules = options.rulesFor(input.runtimePolicy);
          return Effect.fail(
            new OpenCodeSessionNotStoppedError({
              to: teamRulesModeLabel(
                input.runtimePolicy.runtimeMode === "full-access"
                  ? openCodeSessionTier(turnRules)
                  : input.runtimePolicy.runtimeMode,
              ),
            }),
          );
        }),
      ),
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
      const tasks = taskNotices.get(turn.providerThreadId);
      taskNotices.delete(turn.providerThreadId);
      const entry = pending.get(turn.providerThreadId);
      pending.delete(turn.providerThreadId);
      // A turn on the refused session itself means no replacement followed.
      const notice =
        entry !== undefined && entry.oldSessionId !== sessionId
          ? openCodeLoweredNotice(
              entry.lowering,
              entry.tasksStopped,
              entry.history,
              entry.rulesUnread,
            )
          : tasks;
      if (notice === undefined) return undefined;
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
