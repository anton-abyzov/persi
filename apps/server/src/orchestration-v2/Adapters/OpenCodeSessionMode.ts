import type { PermissionRuleset } from "@opencode-ai/sdk/v2";
import type {
  OrchestrationV2ProviderFailure,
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
import { makeProviderFailure } from "../ProviderFailure.ts";
import {
  openCodeRuleAction,
  openCodeRulesWider,
  openCodeSessionAllows,
} from "./OpenCodePermissionEval.ts";
import { OPENCODE_TASK_DENY, openCodeNamesTasks } from "./OpenCodeTaskRules.ts";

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
  outcome: "stopped" | "failed" | "unchecked" | "foreign" | "bypassed",
) => {
  const label = teamRulesModeLabel(to);
  if (outcome === "bypassed")
    return `OpenCode started a background task that ${label} does not allow here, so the turn was stopped.`;
  if (outcome === "foreign")
    return `OpenCode resumed a background task of another thread that holds wider permissions than ${label}, so the turn was stopped and the task was left as it is.`;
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
  /** A session's messages, for the task outputs a fork copies. */
  readonly listMessages: (
    sessionId: string,
  ) => Effect.Effect<ReadonlyArray<{ readonly parts: ReadonlyArray<unknown> }>, AbortError>;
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
  // Sessions whose history names another thread's Task sessions: every rules
  // write for them denies Task, so no task_id resume reaches those.
  const sticky = new Set<string>();
  // A rewind's fork, by the session it forked: its Task children stay the thread's.
  const rewoundFrom = new Map<string, string>();
  // Task sessions of other threads this runtime saw resumed: theirs, and so
  // are their children.
  const foreign = new Set<string>();
  // Sessions a Task backstop could not stop: stopped again before the next prompt.
  const unstopped = new Set<string>();
  /** A turn's failure while a session wider than its mode could not be stopped. */
  const notStopped = (to: RuntimeMode): OrchestrationV2ProviderFailure =>
    makeProviderFailure({
      message: openCodeWiderTasksNotice(to, "failed"),
      class: "permission_error",
    });
  const withSticky = (id: string, rules: PermissionRuleset) =>
    sticky.has(id) ? [...rules, OPENCODE_TASK_DENY] : rules;
  /** The mode a turn's note names: a Full access turn whose rules ask is named by them. */
  const targetMode = (policy: ProviderAdapterV2RuntimePolicy, turnRules: PermissionRuleset) =>
    policy.runtimeMode === "full-access" ? openCodeSessionTier(turnRules) : policy.runtimeMode;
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
      const found: Array<{
        readonly id: string;
        readonly under: boolean;
        readonly tier: OpenCodeSessionTier;
      }> = [];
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
            if (wider)
              found.push({
                id: child.id,
                under: node.under,
                tier: openCodeSessionTier(rulesOf(child)),
              });
            next.push({ id: child.id, under: node.under || wider });
          }
        }
        level = next;
      }
      return found;
    });
  /**
   * Narrows each session, every one tried, and records what it wrote for a
   * server that omits rules: the turn's rules start with a catch-all, so
   * they are the session's after the append. True when all were narrowed.
   */
  const narrowAll = (ids: ReadonlyArray<string>, turnRules: PermissionRuleset) =>
    Effect.forEach(
      ids,
      (id) => {
        const rules = withSticky(id, turnRules);
        return attempt(
          options
            .narrowSession(id, rules)
            .pipe(Effect.tap(() => Effect.sync(() => written.set(id, rules)))),
        );
      },
      { concurrency: 8 },
    ).pipe(Effect.map((done) => done.every(Boolean)));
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
      const none = { stopped: true, from: "full-access" as OpenCodeSessionTier };
      if (!openCodeRulesWider(undefined, turnRules)) return none;
      const to = targetMode(policy, turnRules);
      // One retry: a transient listing failure would otherwise cost the thread its session.
      const listed = yield* widerBelow(rootId, turnRules).pipe(
        Effect.timeout("15 seconds"),
        Effect.retry({ times: 1 }),
        Effect.result,
      );
      if (listed._tag === "Failure") {
        yield* Effect.logWarning("OpenCode could not list a session's background tasks", {
          cause: listed.failure,
        });
        taskNotices.set(providerThreadId, openCodeWiderTasksNotice(to, "unchecked"));
        return { stopped: false, from: "full-access" as OpenCodeSessionTier };
      }
      const found = listed.success;
      if (found.length === 0) return none;
      const from = found.some((node) => node.tier === "full-access")
        ? "full-access"
        : found.some((node) => node.tier === "auto-accept-edits")
          ? "auto-accept-edits"
          : "approval-required";
      // Every sibling is tried, so one failed stop does not leave the rest running.
      const stops = yield* Effect.forEach(
        found.filter((node) => !node.under),
        (node) => attempt(options.abortSessionTree(node.id)),
        { concurrency: 8 },
      );
      // As above: only a stopped task is narrowed, so a failed stop is retried.
      const stopped =
        stops.every(Boolean) &&
        (yield* narrowAll(
          found.map((node) => node.id),
          turnRules,
        ));
      taskNotices.set(
        providerThreadId,
        openCodeWiderTasksNotice(to, stopped ? "stopped" : "failed"),
      );
      return { stopped, from };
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
        return { lowering, ...(yield* stopWiderTasks(providerThreadId, session.id, policy)) };
      const aborted = yield* attempt(options.abortSessionTree(session.id));
      // Narrowing a session that could not be stopped would hide it from the
      // next check while its running loop keeps the rules it started with, so
      // its rules stay wide and every later check tries the stop again.
      const below = aborted
        ? yield* widerBelow(session.id, turnRules).pipe(
            Effect.timeout("15 seconds"),
            Effect.map((found) => found.map((node) => node.id)),
            Effect.catchCause((cause) =>
              Effect.logWarning("OpenCode could not list a stopped session's background tasks", {
                cause,
              }).pipe(Effect.as(undefined)),
            ),
          )
        : undefined;
      const narrowed = below !== undefined && (yield* narrowAll([session.id, ...below], turnRules));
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
        onSuccess: (session) => {
          // A deny the session holds outlives this runtime: its forks keep it.
          if (openCodeRuleAction(rulesOf(session) ?? [], "task", "general") === "deny")
            sticky.add(session.id);
          return windDown(input.providerThreadId, session, input.runtimePolicy, input.history);
        },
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
  /**
   * Whether a Task child's parent is this thread's: the root, a session
   * the root was rewound from, or a related session (`related`) that is
   * not another thread's.
   */
  const ownsTask = (rootId: string, parentId: string | undefined, related = false) => {
    if (parentId === undefined || foreign.has(parentId)) return false;
    if (related) return true;
    const seen = new Set<string>();
    for (
      let id: string | undefined = rootId;
      id !== undefined && !seen.has(id);
      id = rewoundFrom.get(id)
    ) {
      if (id === parentId) return true;
      seen.add(id);
    }
    return false;
  };
  /**
   * Stops a turn's tree as a backstop. A failed stop is recorded, so the
   * next prompt stops it again first (`recheck`): the resume was already
   * marked loaded, and a warm runtime runs no resume check. Returns the
   * turn's failure when the stop failed.
   */
  const backstop = (
    providerThreadId: string,
    rootId: string,
    policy: ProviderAdapterV2RuntimePolicy,
    outcome: "foreign" | "bypassed",
  ) =>
    Effect.gen(function* () {
      const stopped = yield* attempt(options.abortSessionTree(rootId));
      const to = targetMode(policy, options.rulesFor(policy));
      if (stopped) {
        taskNotices.set(providerThreadId, openCodeWiderTasksNotice(to, outcome));
        return undefined;
      }
      unstopped.add(rootId);
      return notStopped(to);
    });
  /**
   * A Task child of another thread's session, resumed by a task_id the
   * history names: its rules are that thread's, so they are left alone,
   * and its children are not this thread's either. When it holds more than
   * this turn would give it, the turn is stopped, whether or not the turn
   * allows Task: OpenCode 1.17 and later keep a resumed session's stored
   * rules, so a server's config does not hold it within the turn. Returns
   * the turn's failure when the stop failed.
   */
  const foreignTask = (input: {
    readonly providerThreadId: string;
    readonly rootId: string;
    readonly child: Session;
    readonly childRules: PermissionRuleset;
    readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
  }) =>
    Effect.gen(function* () {
      foreign.add(input.child.id);
      if (!openCodeRulesWider(rulesOf(input.child), input.childRules)) return undefined;
      yield* Effect.logWarning("OpenCode resumed a wider Task session of another thread", {
        sessionId: input.child.id,
      });
      return yield* backstop(input.providerThreadId, input.rootId, input.runtimePolicy, "foreign");
    });
  return {
    /** Records the rules the adapter wrote on a session it made. */
    remember: (sessionId: string, rules: PermissionRuleset) => {
      written.set(sessionId, rules);
    },
    /**
     * The rules for a user or import fork. Below Full access, a fork whose
     * history names Task sessions (or could not be read) could resume another
     * thread's wider child by task_id: an imported fork is refused, so the
     * turn starts a fresh session, and a user fork denies Task for good.
     */
    forkRules: (input: {
      readonly forkId: string;
      readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
      readonly imported: boolean;
    }) =>
      Effect.gen(function* () {
        const rules = options.rulesFor(input.runtimePolicy);
        if (!openCodeRulesWider(undefined, rules)) return rules;
        const names = yield* options.listMessages(input.forkId).pipe(
          Effect.timeout("15 seconds"),
          Effect.map(openCodeNamesTasks),
          Effect.catchCause((cause) =>
            Effect.logWarning("OpenCode could not read a fork's history", { cause }).pipe(
              Effect.as(true),
            ),
          ),
        );
        if (!names) return rules;
        if (input.imported)
          return yield* new OpenCodeSessionLoweredError({
            from: "full-access",
            to: targetMode(input.runtimePolicy, rules),
          });
        sticky.add(input.forkId);
        return withSticky(input.forkId, rules);
      }),
    /** The rules for a rewind's fork: its source's Task deny carries over. */
    rewindRules: (input: {
      readonly sourceId: string;
      readonly forkId: string;
      readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
    }) => {
      rewoundFrom.set(input.forkId, input.sourceId);
      if (sticky.has(input.sourceId)) sticky.add(input.forkId);
      return withSticky(input.forkId, options.rulesFor(input.runtimePolicy));
    },
    ownsTask,
    /** Whether a session is another thread's Task session: no grant of this thread answers it. */
    isForeign: (sessionId: string) => foreign.has(sessionId),
    /** Records sessions found below `parentId`: below another thread's Task session, they are its. */
    relate: (sessionIds: ReadonlyArray<string>, parentId: string) => {
      if (foreign.has(parentId)) for (const id of sessionIds) foreign.add(id);
    },
    /**
     * Before a prompt: stops again what a backstop could not, then the
     * root's wider Task children. Returns the turn's failure while that
     * still fails. Nothing is wider than Full access.
     */
    recheck: (
      root: { readonly providerThread: { readonly id: string }; readonly nativeSessionId: string },
      policy: ProviderAdapterV2RuntimePolicy,
    ) =>
      Effect.gen(function* () {
        if (unstopped.size === 0) return undefined;
        const turnRules = options.rulesFor(policy);
        if (!openCodeRulesWider(undefined, turnRules)) {
          unstopped.clear();
          return undefined;
        }
        const ids = [...unstopped];
        const stops = yield* Effect.forEach(ids, (id) => attempt(options.abortSessionTree(id)), {
          concurrency: 8,
        });
        const tasks = stops.every(Boolean)
          ? yield* stopWiderTasks(root.providerThread.id, root.nativeSessionId, policy)
          : { stopped: false };
        if (!tasks.stopped) return notStopped(targetMode(policy, turnRules));
        for (const id of ids) unstopped.delete(id);
        return undefined;
      }),
    /**
     * Writes a Task child's rules when it is this thread's (`ownsTask`) and
     * records them; another thread's child goes to `foreignTask` instead.
     * Returns the turn's failure when a backstop stop failed.
     */
    taskChild: <E>(input: {
      readonly providerThreadId: string;
      readonly rootId: string;
      readonly related: boolean;
      readonly child: Session & { readonly parentID?: string };
      readonly childRules: PermissionRuleset;
      readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
      readonly write: Effect.Effect<unknown, E>;
    }) => {
      if (!ownsTask(input.rootId, input.child.parentID, input.related)) return foreignTask(input);
      const write = input.write.pipe(
        Effect.tap(() => Effect.sync(() => written.set(input.child.id, input.childRules))),
        Effect.as(undefined),
      );
      const turnRules = options.rulesFor(input.runtimePolicy);
      if (openCodeRuleAction(turnRules, "task", "general") !== "deny") return write;
      // The turn denies Task, so only a path that skips OpenCode's Task check
      // (a subtask command, an agent part) starts a child, on its agent's
      // rules: the turn is stopped, and the child narrowed once it stopped.
      return Effect.gen(function* () {
        yield* Effect.logWarning("OpenCode started a Task child its turn denies", {
          sessionId: input.child.id,
        });
        const failed = yield* backstop(
          input.providerThreadId,
          input.rootId,
          input.runtimePolicy,
          "bypassed",
        );
        return failed ?? (yield* write);
      });
    },
    foreignTask,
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
        const result = yield* windDown(input.providerThreadId, input.session, input.runtimePolicy);
        if (result.lowering !== null)
          return yield* new OpenCodeSessionLoweredError(result.lowering);
        if (result.stopped) return;
        // A wider Task child that could not be stopped (or checked) stays
        // reachable by task_id, so the session is not resumed: the turn
        // starts a new one, and the replaced session is checked again.
        const turnRules = options.rulesFor(input.runtimePolicy);
        return yield* new OpenCodeSessionLoweredError({
          from: "from" in result ? result.from : "full-access",
          to: targetMode(input.runtimePolicy, turnRules),
        });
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
