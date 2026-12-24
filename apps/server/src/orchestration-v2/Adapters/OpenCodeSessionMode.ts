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
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ProviderAdapterV2Event, ProviderAdapterV2RuntimePolicy } from "../ProviderAdapter.ts";

/**
 * An OpenCode 1.x session keeps the rules it was created with: prompts take
 * none, so a thread lowered to a narrower mode needs a new native session.
 */
export type OpenCodeSessionTier = "approval-required" | "auto-accept-edits" | "full-access";

const MODE_RANK: Record<RuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

/**
 * The tier a session's rules grant, read from the shapes
 * `openCodePermissionRules` writes: Full access is a `* * allow` rule and
 * Auto-accept edits an `edit * allow` rule; every other mode writes neither.
 * Presence decides, not order, so this holds however OpenCode resolves
 * overlapping rules. A session without rules has no known tier.
 */
export function openCodeSessionTier(
  rules: PermissionRuleset | undefined,
): OpenCodeSessionTier | undefined {
  if (rules === undefined || rules.length === 0) return undefined;
  const allows = (permission: string) =>
    rules.some(
      (rule) => rule.permission === permission && rule.pattern === "*" && rule.action === "allow",
    );
  if (allows("*")) return "full-access";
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
  const held = openCodeSessionTier(input.sessionRules);
  if (held === undefined) return null;
  const next = openCodeSessionTier(input.turnRules) ?? "approval-required";
  if (MODE_RANK[next] >= MODE_RANK[held]) return null;
  // A Full access turn whose rules ask is named by the rules it gets.
  return { from: held, to: input.runtimeMode === "full-access" ? next : input.runtimeMode };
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

export const openCodeLoweredNotice = (
  lowering: OpenCodeSessionLowering,
  tasksStopped: boolean,
): string =>
  `Permissions were lowered from ${teamRulesModeLabel(lowering.from)} to ${teamRulesModeLabel(lowering.to)}, so OpenCode started a new session. It got a summary of this thread, not its full history${
    tasksStopped
      ? ", and any background tasks of the old session were stopped."
      : ". The old session's background tasks could not be stopped and may still be running."
  }`;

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
  readonly abortDescendants: (rootId: string) => Effect.Effect<void, AbortError>;
  readonly turnItemId: (input: {
    readonly driver: ProviderDriverKind;
    readonly nativeItemId: string;
  }) => TurnItemId;
  readonly itemOrdinal: (turn: Turn, nativeItemId: string) => number;
}) {
  const pending = new Map<string, { readonly oldSessionId: string; readonly notice: string }>();
  type Session = { readonly id: string; readonly permission?: PermissionRuleset };
  /**
   * Stops a lowered session's Task children, which hold the same rules, and
   * remembers the note. Returns the lowering, or null when there is none.
   */
  const windDown = (
    providerThreadId: string,
    session: Session,
    policy: ProviderAdapterV2RuntimePolicy,
  ) =>
    Effect.gen(function* () {
      const lowering = openCodeSessionLowering({
        sessionRules: session.permission,
        turnRules: options.rulesFor(policy),
        runtimeMode: policy.runtimeMode,
      });
      if (lowering === null) return null;
      const tasksStopped = yield* options.abortDescendants(session.id).pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("OpenCode could not stop a lowered session's tasks", { cause }).pipe(
            Effect.as(false),
          ),
        ),
      );
      pending.set(providerThreadId, {
        oldSessionId: session.id,
        notice: openCodeLoweredNotice(lowering, tasksStopped),
      });
      return lowering;
    });
  return {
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
        : input.getSession(input.replacedSessionId).pipe(
            Effect.timeout("15 seconds"),
            Effect.flatMap((session) =>
              windDown(input.providerThreadId, session, input.runtimePolicy),
            ),
            Effect.asVoid,
            Effect.catchCause((cause) =>
              Effect.logWarning("OpenCode could not read the session it replaces", { cause }),
            ),
          ),
    /** The note's event for the first turn on a replacement session, once. */
    takeNotice: (turn: Turn, sessionId: string): ProviderAdapterV2Event | undefined => {
      const entry = pending.get(turn.providerThreadId);
      if (entry === undefined) return undefined;
      // A turn on the refused session itself means no replacement followed.
      pending.delete(turn.providerThreadId);
      if (entry.oldSessionId === sessionId) return undefined;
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
          title: entry.notice,
          message: entry.notice,
          startedAt: turn.startedAt,
          completedAt: turn.startedAt,
          updatedAt: turn.startedAt,
        },
      };
    },
  };
}

/** Lets `ensureThread` go on to create a session when the resume refused a lowered one. */
export const nullWhenLowered = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  self.pipe(Effect.catchIf(isOpenCodeSessionLowered, () => Effect.succeed(null)));
