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
 * Whether a turn must leave the session it would resume. Both checks must
 * hold: the turn's mode ranks below the session's tier (Auto-accept edits to
 * Auto is a raise although Auto's rules allow no edit), and the rules the turn
 * would create grant less (so a replacement never replaces itself again).
 */
export function openCodeSessionLowering(input: {
  readonly sessionRules: PermissionRuleset | undefined;
  readonly turnRules: PermissionRuleset;
  readonly runtimeMode: RuntimeMode;
}): OpenCodeSessionLowering | null {
  const held = openCodeSessionTier(input.sessionRules);
  if (held === undefined || MODE_RANK[input.runtimeMode] >= MODE_RANK[held]) return null;
  const next = openCodeSessionTier(input.turnRules) ?? "approval-required";
  if (MODE_RANK[next] >= MODE_RANK[held]) return null;
  return { from: held, to: input.runtimeMode };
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

export const openCodeLoweredNotice = (lowering: OpenCodeSessionLowering): string =>
  `Permissions were lowered from ${teamRulesModeLabel(lowering.from)} to ${teamRulesModeLabel(lowering.to)}, so OpenCode started a new session. It got a summary of this thread, not its full history, and any background tasks of the old session were stopped.`;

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
 * The lowering check for one runtime session. A refused resume is remembered
 * per provider thread row until the first turn on a different native session
 * takes it, so the note shows once and only after the replacement exists.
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
  return {
    /**
     * Fails a resume whose turn mode is below the session's rules, after
     * stopping the session's Task children, which hold the same rules. Only
     * a turn passes a policy; snapshot, rewind and fork reads never fail here.
     */
    refuseWiderSession: (input: {
      readonly providerThreadId: string;
      readonly session: { readonly id: string; readonly permission?: PermissionRuleset };
      readonly runtimePolicy: ProviderAdapterV2RuntimePolicy | undefined;
    }) =>
      Effect.gen(function* () {
        if (input.runtimePolicy === undefined) return;
        const lowering = openCodeSessionLowering({
          sessionRules: input.session.permission,
          turnRules: options.rulesFor(input.runtimePolicy),
          runtimeMode: input.runtimePolicy.runtimeMode,
        });
        if (lowering === null) return;
        yield* options
          .abortDescendants(input.session.id)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("OpenCode could not stop a lowered session's tasks", { cause }),
            ),
          );
        pending.set(input.providerThreadId, {
          oldSessionId: input.session.id,
          notice: openCodeLoweredNotice(lowering),
        });
        return yield* new OpenCodeSessionLoweredError(lowering);
      }),
    /** The note's event for the first turn on a replacement session, once. */
    takeNotice: (turn: Turn, sessionId: string): ProviderAdapterV2Event | undefined => {
      const entry = pending.get(turn.providerThreadId);
      if (entry === undefined || entry.oldSessionId === sessionId) return undefined;
      pending.delete(turn.providerThreadId);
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
