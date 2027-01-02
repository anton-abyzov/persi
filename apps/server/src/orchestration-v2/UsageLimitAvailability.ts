// @effect-diagnostics nodeBuiltinImport:off -- Hash opaque local profile identity; never persist a home path.
import { createHash } from "node:crypto";
import type {
  OrchestrationV2LimitAvailability,
  ProviderInstanceId,
  ServerProvider,
} from "@specweave-studio/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Instances from "../provider/ProviderInstanceRegistry.ts";
import * as Capacity from "../studio/Capacity.ts";
import {
  freshObservation,
  nativeQuotaDenied,
  nativeSnapshotAuthorized,
} from "../studio/capacitySnapshot.ts";
import * as Projections from "./ProjectionStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import { LIMIT_CHECK_INTERVAL_MS, isLimitRecoveryCandidate } from "./usageLimitRecovery.ts";

type Result = {
  readonly mayResume?: boolean;
  readonly codex: boolean;
  readonly observation: OrchestrationV2LimitAvailability | null;
};
export class UsageLimitAvailability extends Context.Service<
  UsageLimitAvailability,
  {
    readonly bind: (
      id: ProviderInstanceId,
      policyStopMs?: number,
      refreshStale?: boolean,
    ) => Effect.Effect<
      NonNullable<OrchestrationV2LimitAvailability["affinity"]> | null | undefined
    >;
    readonly check: (thread: Projections.ProjectionLimitRecoveryCandidate) => Effect.Effect<Result>;
  }
>()("specweave-studio/orchestration-v2/UsageLimitAvailability") {}

const fingerprint = (key: string) => createHash("sha256").update(key).digest("hex");
const pool = (provider: ServerProvider | undefined) => {
  const id = provider?.usageLimits?.quotaPoolId;
  return id && /^codex:sha256:[a-f0-9]{64}$/.test(id) ? id : undefined;
};

const identityFresh = (provider: ServerProvider | undefined, now: number) =>
  nativeSnapshotAuthorized(provider, now) &&
  freshObservation(provider?.usageLimits?.quotaPoolObservedAt, now) &&
  !!pool(provider);

/** Refresh before admission, never while holding project or settings locks. */
export const refreshStaleIdentity = (
  providers: Providers.ProviderRegistry["Service"],
  id: ProviderInstanceId,
  policy = false,
) =>
  Effect.gen(function* () {
    const provider = (yield* providers.getProviders).find((p) => p.instanceId === id);
    // Without even a cached pool, leave the stop to the timestamp-checked
    // retry. A manual confirmation can choose the current profile.
    if (
      provider?.driver !== "codex" ||
      (policy && !pool(provider)) ||
      identityFresh(provider, yield* Clock.currentTimeMillis)
    )
      return;
    yield* providers
      .refreshInstance(id, { fresh: true })
      .pipe(Effect.timeoutOption("20 seconds"), Effect.ignoreCause);
    return pool(provider);
  });

export const layer = Layer.effect(
  UsageLimitAvailability,
  Effect.gen(function* () {
    const providers = yield* Providers.ProviderRegistry;
    const instances = yield* Instances.ProviderInstanceRegistry;
    const capacity = yield* Capacity.Capacity;
    const projections = yield* Projections.ProjectionStoreV2;
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    // One bounded metadata probe per profile per minute, including repeated manual clicks.
    // Durable retryAt below also preserves automatic backoff across server restarts.
    const lastChecks = new Map<ProviderInstanceId, number>();
    const bind = (id: ProviderInstanceId, policyStopMs?: number, refreshStale = false) =>
      Effect.gen(function* () {
        if (refreshStale) yield* refreshStaleIdentity(providers, id);
        const instance = yield* instances.getInstance(id);
        // Undefined means a provider without native checks. Null means a
        // Codex stop that still requires proof, even after its reset.
        if (instance && instance.driverKind !== "codex") return undefined;
        const current = (yield* providers.getProviders).find((p) => p.instanceId === id);
        const now = yield* Clock.currentTimeMillis;
        const quotaPoolId = pool(current);
        if (
          !instance?.enabled ||
          !quotaPoolId ||
          (policyStopMs !== undefined &&
            (!Number.isFinite(policyStopMs) ||
              Date.parse(current?.usageLimits?.accountChangedAt ?? "") >= policyStopMs)) ||
          !identityFresh(current, now)
        )
          return null;
        return {
          instanceId: id,
          continuationKey: fingerprint(instance.continuationIdentity.continuationKey),
          quotaPoolId,
        };
      });
    return UsageLimitAvailability.of({
      bind,
      check: Effect.fn("UsageLimitAvailability.check")(function* (thread) {
        const instance = yield* instances.getInstance(thread.providerInstanceId);
        if (instance && instance.driverKind !== "codex") return { codex: false, observation: null };
        const now = yield* Clock.currentTimeMillis;
        const previous = thread.limitRecovery?.availability;
        if (
          !isLimitRecoveryCandidate(thread) ||
          !thread.limitRecovery ||
          thread.limitRecovery.runId !== thread.latestRunId
        )
          return { codex: true, observation: null };
        const recovery = thread.limitRecovery;
        const before = (yield* providers.getProviders).find(
          (p) => p.instanceId === thread.providerInstanceId,
        );
        const beforePool = pool(before);
        const key = instance
          ? fingerprint(instance.continuationIdentity.continuationKey)
          : undefined;
        let affinity =
          thread.limitRecovery.armedAffinity ??
          previous?.affinity ??
          (key && beforePool
            ? {
                instanceId: thread.providerInstanceId,
                continuationKey: key,
                quotaPoolId: beforePool,
              }
            : undefined);
        if (
          (!thread.limitRecovery.checkNow && previous && Date.parse(previous.retryAt) > now) ||
          now - (lastChecks.get(thread.providerInstanceId) ?? -Infinity) < 60_000
        )
          return {
            codex: true,
            observation: null,
            mayResume:
              !!thread.limitRecovery.armedAffinity &&
              !!affinity &&
              affinity.continuationKey === key &&
              affinity.quotaPoolId === beforePool &&
              nativeSnapshotAuthorized(before, now) &&
              before?.usageLimits?.ordinaryUsageAllowed === true &&
              freshObservation(before.usageLimits.nativeAllowanceObservedAt, now) &&
              !nativeQuotaDenied(before.usageLimits, now, thread.model),
          };
        lastChecks.set(thread.providerInstanceId, now);
        const observe = (
          status: OrchestrationV2LimitAvailability["status"],
          at: number,
          reason?: string,
        ): Result => ({
          codex: true,
          mayResume: status === "allowed",
          observation: {
            checkedAt: DateTime.formatIso(DateTime.makeUnsafe(at)),
            retryAt: DateTime.formatIso(DateTime.makeUnsafe(at + LIMIT_CHECK_INTERVAL_MS)),
            threadUpdatedAt: DateTime.formatIso(thread.updatedAt),
            status,
            ...(affinity ? { affinity } : {}),
            ...(reason ? { reason } : {}),
          },
        });
        if (!instance?.enabled || !key) return observe("unknown", now, "profile");
        if (
          affinity &&
          (affinity.instanceId !== thread.providerInstanceId ||
            affinity.continuationKey !== key ||
            (beforePool && affinity.quotaPoolId !== beforePool))
        )
          return observe("changed", now);
        const result = yield* Effect.gen(function* () {
          const refreshed = yield* providers.refreshInstance(thread.providerInstanceId, {
            fresh: true,
          });
          const current = refreshed.find((p) => p.instanceId === thread.providerInstanceId);
          const afterInstance = yield* instances.getInstance(thread.providerInstanceId);
          const at = yield* Clock.currentTimeMillis;
          const limits = current?.usageLimits;
          const livePool = pool(current);
          if (
            afterInstance !== instance ||
            (affinity && livePool && livePool !== affinity.quotaPoolId)
          )
            return observe("changed", at);
          if (!livePool) return observe("unknown", at, "missing-pool");
          affinity ??= {
            instanceId: thread.providerInstanceId,
            continuationKey: key,
            quotaPoolId: livePool,
          };
          const observedAt = Date.parse(limits?.nativeAllowanceObservedAt ?? "");
          if (
            !nativeSnapshotAuthorized(current, at) ||
            !limits ||
            limits.unavailable ||
            !freshObservation(limits.quotaPoolObservedAt, at) ||
            !freshObservation(limits.nativeAllowanceObservedAt, at) ||
            observedAt < now ||
            observedAt <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
          )
            return observe("unknown", at, "stale");
          // An observed identity alone is not authority to adopt today's account
          // for a stop stored before binding, or one armed while the read was stale.
          if (recovery.autoResume && !recovery.armedAffinity) {
            const changed = Date.parse(limits.accountChangedAt ?? "");
            if (!thread.latestRunCompletedAt || !Number.isFinite(changed))
              return observe("unknown", at, "unbound");
            if (changed >= DateTime.toEpochMillis(thread.latestRunCompletedAt))
              return observe("changed", at);
          }
          if (nativeQuotaDenied(limits, at, thread.model)) return observe("denied", at);
          if (limits.ordinaryUsageAllowed !== true || limits.spendControlReached === true)
            return observe("unknown", at, "allowance");
          const stored = yield* projections.getThread(thread.id);
          const runtime = yield* policy.resolve({
            thread: stored,
            modelSelection: stored.modelSelection,
          });
          // Reuse native subscription route/auth/profile admission for this actual cwd.
          yield* capacity.assertNativeStart(thread.providerInstanceId, runtime.cwd);
          const finalInstance = yield* instances.getInstance(thread.providerInstanceId);
          const finalSnapshot = (yield* providers.getProviders).find(
            (p) => p.instanceId === thread.providerInstanceId,
          );
          const completedAt = yield* Clock.currentTimeMillis;
          if (finalInstance !== instance || pool(finalSnapshot) !== affinity.quotaPoolId)
            return observe("changed", completedAt);
          if (nativeQuotaDenied(finalSnapshot?.usageLimits, completedAt, thread.model))
            return observe("denied", completedAt);
          if (
            !nativeSnapshotAuthorized(finalSnapshot, completedAt) ||
            finalSnapshot?.usageLimits?.ordinaryUsageAllowed !== true ||
            !freshObservation(finalSnapshot.usageLimits.nativeAllowanceObservedAt, completedAt)
          )
            return observe("unknown", completedAt, "final-read");
          return observe("allowed", observedAt);
        }).pipe(
          Effect.timeoutOption("20 seconds"),
          Effect.catchCause(() => Effect.succeed(Option.none<Result>())),
        );
        return Option.isSome(result)
          ? result.value
          : observe("unknown", yield* Clock.currentTimeMillis, "probe-or-admission");
      }),
    });
  }),
);
