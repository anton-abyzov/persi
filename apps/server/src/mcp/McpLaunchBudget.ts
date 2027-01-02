import { OrchestratorMcpFailure, ThreadId } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

/** MCP tools that start or trigger new threads or delegated runs. */
export const MCP_LAUNCH_BUDGET_TOOLS: ReadonlySet<string> = new Set([
  "studio_thread_launch",
  "studio_thread_fork",
  "create_threads",
  "delegate_task",
  "run_scheduled_task_now",
]);

export const DEFAULT_MAX_CONCURRENT_LAUNCHES = 4;
export const DEFAULT_MAX_LAUNCHES_PER_WINDOW = 20;
export const DEFAULT_LAUNCH_WINDOW_MS = 60_000;
export const DEFAULT_TRACKED_THREAD_TTL_MS = 5 * 60_000;

const TERMINAL_LAUNCH_STATUSES = new Set([
  "completed",
  "failed",
  "canceled",
  "cancelled",
  "interrupted",
  "errored",
]);

export interface McpLaunchBudgetOptions {
  readonly maxConcurrent?: number | undefined;
  readonly maxPerWindow?: number | undefined;
  readonly windowMs?: number | undefined;
  readonly trackedThreadTtlMs?: number | undefined;
}

export type McpLaunchBudgetAcquisition =
  | {
      readonly allowed: true;
      readonly release: (
        releaseNowMs?: number,
        options?: { readonly refundRate?: boolean },
      ) => void;
    }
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
  /** Launched thread IDs still running after an async launch RPC returned -> registeredAtMs. */
  activeThreads: Map<string, number>;
}

function nowOrDefault(nowMs?: number): number {
  if (nowMs !== undefined) return nowMs;
  // @effect-diagnostics-next-line globalDate:off -- Effect callers pass Effect.clockWith; fallback is for synchronous direct callers.
  return Date.now();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extracts launched thread IDs that remain active after an async launch RPC
 * returns. Terminal synchronous results (e.g. a waited delegate_task that
 * already completed) are not pinned.
 */
export function extractLaunchedThreadIds(result: unknown): ReadonlyArray<string> {
  if (!isRecord(result)) return [];
  const status = typeof result.status === "string" ? result.status.trim().toLowerCase() : undefined;
  if (status !== undefined && TERMINAL_LAUNCH_STATUSES.has(status)) {
    return [];
  }
  const found = new Set<string>();
  const addIfNonEmpty = (value: unknown) => {
    if (typeof value === "string" && value.trim().length > 0) {
      found.add(value.trim());
    }
  };
  addIfNonEmpty(result.threadId);
  addIfNonEmpty(result.childThreadId);
  addIfNonEmpty(result.targetThreadId);
  for (const key of ["threads", "tasks"] as const) {
    const list = result[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!isRecord(entry)) continue;
      const entryStatus =
        typeof entry.status === "string" ? entry.status.trim().toLowerCase() : undefined;
      if (entryStatus !== undefined && TERMINAL_LAUNCH_STATUSES.has(entryStatus)) continue;
      addIfNonEmpty(entry.threadId);
      addIfNonEmpty(entry.childThreadId);
      addIfNonEmpty(entry.targetThreadId);
    }
  }
  return [...found];
}

/**
 * Atomic synchronous per-token launch budget tracker.
 *
 * Checking and reserving slots happen in a single synchronous turn with no
 * async yield in between, so concurrent parallel launch bursts from the same
 * MCP token cannot race past either the concurrency cap or the sliding window.
 * Async launches also pin their returned thread IDs until those threads finish
 * (or expire after `trackedThreadTtlMs`), preventing sequential async bursts
 * from exceeding `maxConcurrent`.
 */
export class McpLaunchBudgetTracker {
  readonly #buckets = new Map<string, TokenBucket>();
  readonly maxConcurrent: number;
  readonly maxPerWindow: number;
  readonly windowMs: number;
  readonly trackedThreadTtlMs: number;

  constructor(options: McpLaunchBudgetOptions = {}) {
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_LAUNCHES);
    this.maxPerWindow = Math.max(1, options.maxPerWindow ?? DEFAULT_MAX_LAUNCHES_PER_WINDOW);
    this.windowMs = Math.max(1_000, options.windowMs ?? DEFAULT_LAUNCH_WINDOW_MS);
    this.trackedThreadTtlMs = Math.max(
      1_000,
      options.trackedThreadTtlMs ?? Math.max(this.windowMs, DEFAULT_TRACKED_THREAD_TTL_MS),
    );
  }

  #pruneBucket(bucket: TokenBucket, nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    if (bucket.timestamps.length > 0) {
      bucket.timestamps = bucket.timestamps.filter((ts) => ts > cutoff);
    }
    const threadCutoff = nowMs - this.trackedThreadTtlMs;
    for (const [threadId, startedAt] of bucket.activeThreads) {
      if (startedAt <= threadCutoff) {
        bucket.activeThreads.delete(threadId);
      }
    }
  }

  #maybeDeleteBucket(tokenKey: string, bucket: TokenBucket): void {
    if (bucket.active === 0 && bucket.timestamps.length === 0 && bucket.activeThreads.size === 0) {
      this.#buckets.delete(tokenKey);
    }
  }

  trackedThreadIds(tokenKey: string, nowMs?: number): ReadonlyArray<string> {
    const bucket = this.#buckets.get(tokenKey);
    if (bucket === undefined) return [];
    this.#pruneBucket(bucket, nowOrDefault(nowMs));
    this.#maybeDeleteBucket(tokenKey, bucket);
    return [...bucket.activeThreads.keys()];
  }

  releaseTrackedThreads(
    tokenKey: string,
    inactiveThreadIds: ReadonlyArray<string>,
    nowMs?: number,
  ): void {
    if (inactiveThreadIds.length === 0) return;
    const bucket = this.#buckets.get(tokenKey);
    if (bucket === undefined) return;
    for (const threadId of inactiveThreadIds) {
      bucket.activeThreads.delete(threadId);
    }
    this.#pruneBucket(bucket, nowOrDefault(nowMs));
    this.#maybeDeleteBucket(tokenKey, bucket);
  }

  recordLaunchedThreads(tokenKey: string, threadIds: ReadonlyArray<string>, nowMs?: number): void {
    if (threadIds.length === 0) return;
    const resolvedNowMs = nowOrDefault(nowMs);
    const bucket: TokenBucket = this.#buckets.get(tokenKey) ?? {
      active: 0,
      timestamps: [],
      activeThreads: new Map(),
    };
    this.#pruneBucket(bucket, resolvedNowMs);
    for (const threadId of threadIds) {
      bucket.activeThreads.set(threadId, resolvedNowMs);
    }
    this.#buckets.set(tokenKey, bucket);
  }

  tryAcquire(tokenKey: string, count: number, nowMs?: number): McpLaunchBudgetAcquisition {
    const resolvedNowMs = nowOrDefault(nowMs);
    const slots = Math.max(1, Math.floor(count));
    const bucket: TokenBucket = this.#buckets.get(tokenKey) ?? {
      active: 0,
      timestamps: [],
      activeThreads: new Map(),
    };
    this.#pruneBucket(bucket, resolvedNowMs);

    const activeTotal = bucket.active + bucket.activeThreads.size;
    if (activeTotal + slots > this.maxConcurrent) {
      this.#maybeDeleteBucket(tokenKey, bucket);
      return {
        allowed: false,
        reason: "concurrency",
        limit: this.maxConcurrent,
        active: activeTotal,
        recentCount: bucket.timestamps.length,
        retryAfterMs: 1_000,
      };
    }

    if (bucket.timestamps.length + slots > this.maxPerWindow) {
      const oldestRelevant = bucket.timestamps[0] ?? resolvedNowMs;
      const retryAfterMs = Math.max(1_000, oldestRelevant + this.windowMs - resolvedNowMs);
      return {
        allowed: false,
        reason: "rate",
        limit: this.maxPerWindow,
        active: activeTotal,
        recentCount: bucket.timestamps.length,
        retryAfterMs,
      };
    }

    bucket.active += slots;
    for (let index = 0; index < slots; index += 1) {
      bucket.timestamps.push(resolvedNowMs);
    }
    this.#buckets.set(tokenKey, bucket);

    let released = false;
    const release = (
      releaseNowMs: number = resolvedNowMs,
      options?: { readonly refundRate?: boolean },
    ) => {
      if (released) return;
      released = true;
      const current = this.#buckets.get(tokenKey);
      if (current === undefined) return;
      current.active = Math.max(0, current.active - slots);
      if (options?.refundRate === true) {
        let remaining = slots;
        for (let idx = current.timestamps.length - 1; idx >= 0 && remaining > 0; idx -= 1) {
          if (current.timestamps[idx] === resolvedNowMs) {
            current.timestamps.splice(idx, 1);
            remaining -= 1;
          }
        }
      }
      this.#pruneBucket(current, releaseNowMs);
      this.#maybeDeleteBucket(tokenKey, current);
    };

    return { allowed: true, release };
  }

  snapshot(
    tokenKey: string,
    nowMs?: number,
  ): { readonly active: number; readonly recentCount: number } {
    const resolvedNowMs = nowOrDefault(nowMs);
    const bucket = this.#buckets.get(tokenKey);
    if (bucket === undefined) return { active: 0, recentCount: 0 };
    this.#pruneBucket(bucket, resolvedNowMs);
    return {
      active: bucket.active + bucket.activeThreads.size,
      recentCount: bucket.timestamps.length,
    };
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
  services?: {
    readonly threads?: Option.Option<ThreadManagement.ThreadManagementService["Service"]>;
  },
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
              const threadsOpt = services?.threads;
              if (threadsOpt !== undefined && Option.isSome(threadsOpt)) {
                const checkNowMs = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
                const tracked = tracker.trackedThreadIds(tokenKey, checkNowMs);
                if (tracked.length > 0) {
                  const finished: Array<string> = [];
                  for (const threadId of tracked) {
                    const shell = yield* threadsOpt.value
                      .getThreadShell(ThreadId.make(threadId))
                      .pipe(Effect.catchCause(() => Effect.succeed(null)));
                    if (shell === null || shell.deletedAt !== null || shell.activeRunId === null) {
                      finished.push(threadId);
                    }
                  }
                  if (finished.length > 0) {
                    tracker.releaseTrackedThreads(tokenKey, finished, checkNowMs);
                  }
                }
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
                () =>
                  handler(...args).pipe(
                    Effect.tap((result) =>
                      Effect.clockWith((clock) => clock.currentTimeMillis).pipe(
                        Effect.tap((doneNowMs) =>
                          Effect.sync(() => {
                            const launched = extractLaunchedThreadIds(result);
                            if (launched.length > 0) {
                              tracker.recordLaunchedThreads(tokenKey, launched, doneNowMs);
                            }
                          }),
                        ),
                      ),
                    ),
                  ),
                (release, exit) =>
                  Effect.clockWith((clock) => clock.currentTimeMillis).pipe(
                    Effect.tap((releaseNowMs) =>
                      Effect.sync(() =>
                        release(releaseNowMs, { refundRate: Exit.isFailure(exit) }),
                      ),
                    ),
                    Effect.asVoid,
                  ),
              );
            }),
    ]),
  ) as H;
}
