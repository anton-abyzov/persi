import { OrchestratorMcpFailure } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "./McpInvocationContext.ts";

/** MCP tools that start new threads or delegated runs. */
export const MCP_LAUNCH_BUDGET_TOOLS: ReadonlySet<string> = new Set([
  "studio_thread_launch",
  "create_threads",
  "delegate_task",
]);

export const DEFAULT_MAX_CONCURRENT_LAUNCHES = 4;
export const DEFAULT_MAX_LAUNCHES_PER_WINDOW = 20;
export const DEFAULT_LAUNCH_WINDOW_MS = 60_000;

export interface McpLaunchBudgetOptions {
  readonly maxConcurrent?: number | undefined;
  readonly maxPerWindow?: number | undefined;
  readonly windowMs?: number | undefined;
}

export type McpLaunchBudgetAcquisition =
  | { readonly allowed: true; readonly release: (releaseNowMs?: number) => void }
  | {
      readonly allowed: false;
      readonly reason: "concurrency" | "rate";
      readonly limit: number;
      readonly active: number;
      readonly recentCount: number;
      readonly retryAfterMs: number;
    };

interface TokenBucket {
  active: number;
  timestamps: Array<number>;
}

/**
 * Atomic synchronous per-token launch budget tracker.
 *
 * Checking and reserving slots happen in a single synchronous turn with no
 * async yield in between, so concurrent parallel launch bursts from the same
 * MCP token cannot race past either the concurrency cap or the sliding window.
 */
export class McpLaunchBudgetTracker {
  readonly #buckets = new Map<string, TokenBucket>();
  readonly maxConcurrent: number;
  readonly maxPerWindow: number;
  readonly windowMs: number;

  constructor(options: McpLaunchBudgetOptions = {}) {
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_LAUNCHES);
    this.maxPerWindow = Math.max(1, options.maxPerWindow ?? DEFAULT_MAX_LAUNCHES_PER_WINDOW);
    this.windowMs = Math.max(1_000, options.windowMs ?? DEFAULT_LAUNCH_WINDOW_MS);
  }

  // @effect-diagnostics-next-line globalDate:off -- Effect callers pass Effect.clockWith; default is for synchronous direct callers.
  tryAcquire(
    tokenKey: string,
    count: number,
    nowMs: number = Date.now(),
  ): McpLaunchBudgetAcquisition {
    const slots = Math.max(1, Math.floor(count));
    const cutoff = nowMs - this.windowMs;
    const existing = this.#buckets.get(tokenKey);
    const bucket: TokenBucket = existing ?? { active: 0, timestamps: [] };
    if (bucket.timestamps.length > 0) {
      bucket.timestamps = bucket.timestamps.filter((ts) => ts > cutoff);
    }

    if (bucket.active + slots > this.maxConcurrent) {
      if (bucket.active === 0 && bucket.timestamps.length === 0) {
        this.#buckets.delete(tokenKey);
      }
      return {
        allowed: false,
        reason: "concurrency",
        limit: this.maxConcurrent,
        active: bucket.active,
        recentCount: bucket.timestamps.length,
        retryAfterMs: 1_000,
      };
    }

    if (bucket.timestamps.length + slots > this.maxPerWindow) {
      const oldestRelevant = bucket.timestamps[0] ?? nowMs;
      const retryAfterMs = Math.max(1_000, oldestRelevant + this.windowMs - nowMs);
      return {
        allowed: false,
        reason: "rate",
        limit: this.maxPerWindow,
        active: bucket.active,
        recentCount: bucket.timestamps.length,
        retryAfterMs,
      };
    }

    bucket.active += slots;
    for (let index = 0; index < slots; index += 1) {
      bucket.timestamps.push(nowMs);
    }
    this.#buckets.set(tokenKey, bucket);

    let released = false;
    const release = (releaseNowMs: number = nowMs) => {
      if (released) return;
      released = true;
      const current = this.#buckets.get(tokenKey);
      if (current === undefined) return;
      current.active = Math.max(0, current.active - slots);
      const releaseCutoff = releaseNowMs - this.windowMs;
      if (current.timestamps.length > 0) {
        current.timestamps = current.timestamps.filter((ts) => ts > releaseCutoff);
      }
      if (current.active === 0 && current.timestamps.length === 0) {
        this.#buckets.delete(tokenKey);
      }
    };

    return { allowed: true, release };
  }

  // @effect-diagnostics-next-line globalDate:off -- Effect callers pass Effect.clockWith; default is for synchronous inspection.
  snapshot(
    tokenKey: string,
    nowMs: number = Date.now(),
  ): { readonly active: number; readonly recentCount: number } {
    const bucket = this.#buckets.get(tokenKey);
    if (bucket === undefined) return { active: 0, recentCount: 0 };
    const cutoff = nowMs - this.windowMs;
    const recentCount = bucket.timestamps.filter((ts) => ts > cutoff).length;
    return { active: bucket.active, recentCount };
  }

  clear(): void {
    this.#buckets.clear();
  }
}

/** Shared server-wide launch budget tracker for authenticated external MCP tokens. */
export const defaultMcpLaunchBudgetTracker = new McpLaunchBudgetTracker();

export function requestedLaunchSlots(toolName: string, params: unknown): number {
  if (toolName === "create_threads" && typeof params === "object" && params !== null) {
    const threads = Reflect.get(params, "threads");
    if (Array.isArray(threads)) {
      return Math.max(1, threads.length);
    }
  }
  return 1;
}

export function launchBudgetTokenKey(
  scope: McpInvocationContext.McpInvocationScope | undefined,
): string | null {
  if (scope?.client === undefined) return null;
  // Fleet coordinator sessions use their own work-grant/delegation controls.
  if (scope.client.principal?.kind === "coordinator") return null;
  return `client:${scope.client.sessionId}`;
}

export function guardLaunchBudgetCallers<H>(
  handlers: H,
  tracker: McpLaunchBudgetTracker = defaultMcpLaunchBudgetTracker,
): H {
  type AnyHandler = (
    ...args: ReadonlyArray<unknown>
  ) => Effect.Effect<unknown, OrchestratorMcpFailure, never>;
  return Object.fromEntries(
    Object.entries(handlers as unknown as Record<string, AnyHandler>).map(([name, handler]) => [
      name,
      !MCP_LAUNCH_BUDGET_TOOLS.has(name)
        ? handler
        : (...args: ReadonlyArray<unknown>) =>
            Effect.gen(function* () {
              const scopeOpt = yield* Effect.serviceOption(
                McpInvocationContext.McpInvocationContext,
              );
              const tokenKey = launchBudgetTokenKey(Option.getOrUndefined(scopeOpt));
              if (tokenKey === null) {
                return yield* handler(...args);
              }
              const slots = requestedLaunchSlots(name, args[0]);
              const nowMs = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
              return yield* Effect.acquireUseRelease(
                Effect.sync(() => tracker.tryAcquire(tokenKey, slots, nowMs)).pipe(
                  Effect.flatMap((result) =>
                    result.allowed
                      ? Effect.succeed(result.release)
                      : Effect.fail(
                          new OrchestratorMcpFailure({
                            code: "delegation_limit",
                            message:
                              result.reason === "concurrency"
                                ? `Persi refused ${name}: this MCP token already has ${result.active} concurrent thread launches in flight (limit ${result.limit}). Wait for an in-flight launch to finish and retry.`
                                : `Persi refused ${name}: this MCP token reached its thread launch budget (${result.recentCount}/${result.limit} in the last ${Math.round(tracker.windowMs / 1_000)}s). Retry in about ${Math.ceil(result.retryAfterMs / 1_000)}s.`,
                          }),
                        ),
                  ),
                ),
                () => handler(...args),
                (release) =>
                  Effect.clockWith((clock) => clock.currentTimeMillis).pipe(
                    Effect.tap((releaseNowMs) => Effect.sync(() => release(releaseNowMs))),
                    Effect.asVoid,
                  ),
              );
            }),
    ]),
  ) as H;
}
