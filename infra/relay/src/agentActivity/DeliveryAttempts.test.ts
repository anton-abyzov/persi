import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as RelayDb from "../db.ts";
import { relayAccountDeletions, relayDeliveryAttempts } from "../persistence/schema.ts";
import { layerSqliteRelayDb } from "../testing/sqliteD1.ts";
import * as DeliveryAttempts from "./DeliveryAttempts.ts";

const layerSqlite = () =>
  DeliveryAttempts.layer.pipe(
    Layer.provideMerge(layerSqliteRelayDb()),
    Layer.provide(NodeCryptoLayer.layer),
  );

const job = {
  userId: "user-1",
  environmentId: "env-1",
  threadId: "thread-1",
  deviceId: "device-1",
  kind: "push_notification",
  sourceJobId: "job-1",
  token: "apns-token",
} as const;

const stored = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  return yield* db.select().from(relayDeliveryAttempts);
});

describe("DeliveryAttempts", () => {
  it.effect("records the signed queue source job id for APNs delivery auditability", () =>
    Effect.gen(function* () {
      const attempts = yield* DeliveryAttempts.DeliveryAttempts;
      yield* attempts.record({
        ...job,
        kind: "live_activity_update",
        apnsStatus: 200,
        apnsId: "apns-id",
      });

      const rows = yield* stored;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        userId: "user-1",
        environmentId: "env-1",
        threadId: "thread-1",
        deviceId: "device-1",
        kind: "live_activity_update",
        sourceJobId: "job-1",
        tokenSuffix: "ns-token",
        apnsStatus: 200,
        apnsId: "apns-id",
      });
    }).pipe(Effect.provide(layerSqlite())),
  );

  it.effect("claims signed queue source jobs before APNs delivery", () =>
    Effect.gen(function* () {
      const attempts = yield* DeliveryAttempts.DeliveryAttempts;
      expect(yield* attempts.claimSourceJob(job)).toBe("claimed");

      const rows = yield* stored;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        kind: "push_notification",
        sourceJobId: "job-1",
        tokenSuffix: "ns-token",
        apnsStatus: null,
      });
    }).pipe(Effect.provide(layerSqlite())),
  );

  it.effect("reports completed source jobs when the durable claim already exists", () =>
    Effect.gen(function* () {
      const attempts = yield* DeliveryAttempts.DeliveryAttempts;
      yield* attempts.claimSourceJob(job);
      yield* attempts.completeSourceJob({ sourceJobId: "job-1", apnsStatus: 200 });
      expect(yield* attempts.claimSourceJob(job)).toBe("completed");
      expect(yield* stored).toHaveLength(1);
    }).pipe(Effect.provide(layerSqlite())),
  );

  it.effect("reports in-flight source jobs until the claim lease expires, then reclaims them", () =>
    Effect.gen(function* () {
      const attempts = yield* DeliveryAttempts.DeliveryAttempts;
      yield* attempts.claimSourceJob(job);
      expect(yield* attempts.claimSourceJob(job)).toBe("in_flight");
      const [claimed] = yield* stored;

      yield* TestClock.adjust("11 minutes");
      expect(yield* attempts.claimSourceJob(job)).toBe("claimed");
      const [reclaimed] = yield* stored;
      expect(reclaimed?.id).toBe(claimed?.id);
      expect(reclaimed?.createdAt).not.toBe(claimed?.createdAt);
      // The new claim holds a fresh lease.
      expect(yield* attempts.claimSourceJob(job)).toBe("in_flight");
    }).pipe(Effect.provide(layerSqlite())),
  );

  it.effect("does not reclaim an expired claim once the account's deletion has started", () =>
    Effect.gen(function* () {
      const db = yield* RelayDb.RelayDb;
      const attempts = yield* DeliveryAttempts.DeliveryAttempts;
      const owned = { ...job, userId: "user-deleting" };
      yield* attempts.claimSourceJob(owned);
      const [claimed] = yield* stored;
      yield* db
        .insert(relayAccountDeletions)
        .values({ userId: "user-deleting", startedAt: "2026-11-25T00:00:00.000Z" })
        .pipe(Effect.orDie);

      yield* TestClock.adjust("11 minutes");
      expect(yield* attempts.claimSourceJob(owned)).toBe("completed");
      const [after] = yield* stored;
      expect(after?.createdAt).toBe(claimed?.createdAt);
    }).pipe(Effect.provide(layerSqlite())),
  );

  it.effect("still reclaims an expired claim that carries no account", () =>
    Effect.gen(function* () {
      const db = yield* RelayDb.RelayDb;
      const attempts = yield* DeliveryAttempts.DeliveryAttempts;
      const anonymous = { ...job, userId: null };
      yield* db
        .insert(relayAccountDeletions)
        .values({ userId: "user-other", startedAt: "2026-11-25T00:00:00.000Z" })
        .pipe(Effect.orDie);
      expect(yield* attempts.claimSourceJob(anonymous)).toBe("claimed");
      const before = yield* stored;
      expect(before).toHaveLength(1);
      expect(before[0]?.userId).toBeNull();

      yield* TestClock.adjust("11 minutes");
      expect(yield* attempts.claimSourceJob(anonymous)).toBe("claimed");
      // The same row with a fresh lease: a new insert would have another id.
      const after = yield* stored;
      expect(after).toHaveLength(1);
      expect(after[0]?.id).toBe(before[0]?.id);
      expect(after[0]?.createdAt).not.toBe(before[0]?.createdAt);
      expect(yield* attempts.claimSourceJob(anonymous)).toBe("in_flight");
    }).pipe(Effect.provide(layerSqlite())),
  );

  it.effect("completes a claimed source job with the APNs outcome", () => {
    const updatedValues: Array<Record<string, unknown>> = [];
    const whereClauses: Array<unknown> = [];
    const fakeDb = {
      update: (table: unknown) => {
        expect(table).toBe(relayDeliveryAttempts);
        return {
          set: (values: Record<string, unknown>) => {
            updatedValues.push(values);
            return {
              where: (clause: unknown) => {
                whereClauses.push(clause);
                return Effect.void;
              },
            };
          },
        };
      },
    } as unknown as RelayDb.RelayDb["Service"];

    return Effect.gen(function* () {
      const attempts = yield* DeliveryAttempts.DeliveryAttempts;
      yield* attempts.completeSourceJob({
        sourceJobId: "job-1",
        apnsStatus: 410,
        apnsReason: "Unregistered",
        apnsId: "apns-id",
      });

      expect(whereClauses).toHaveLength(1);
      expect(updatedValues).toEqual([
        {
          createdAt: expect.any(String),
          apnsStatus: 410,
          apnsReason: "Unregistered",
          apnsId: "apns-id",
          transportError: null,
        },
      ]);
    }).pipe(
      Effect.provide(
        DeliveryAttempts.layer.pipe(
          Layer.provide(NodeCryptoLayer.layer),
          Layer.provide(Layer.succeed(RelayDb.RelayDb, fakeDb)),
        ),
      ),
    );
  });

  const pruneWith = (batches: ReadonlyArray<number>) => {
    const deleteCalls: number[] = [];
    const fakeDb = {
      delete: () => ({
        where: () => ({
          returning: () => {
            const size = batches[deleteCalls.length] ?? 0;
            deleteCalls.push(size);
            return Effect.succeed(Array.from({ length: size }, (_, index) => ({ id: `${index}` })));
          },
        }),
      }),
    } as unknown as RelayDb.RelayDb["Service"];
    const run = DeliveryAttempts.DeliveryAttempts.pipe(
      Effect.flatMap((attempts) => attempts.pruneExpired),
      Effect.provide(
        DeliveryAttempts.layer.pipe(
          Layer.provide(NodeCryptoLayer.layer),
          Layer.provide(Layer.succeed(RelayDb.RelayDb, fakeDb)),
        ),
      ),
    );
    return { run, deleteCalls };
  };

  it.effect("stops pruning once a batch comes back short", () => {
    const full = DeliveryAttempts.DELIVERY_ATTEMPT_PRUNE_BATCH_SIZE;
    const { run, deleteCalls } = pruneWith([full, 12]);
    return Effect.gen(function* () {
      expect(yield* run).toBe(full + 12);
      expect(deleteCalls).toEqual([full, 12]);
    });
  });

  it.effect("caps each run at the batch limit while a backlog remains", () => {
    const full = DeliveryAttempts.DELIVERY_ATTEMPT_PRUNE_BATCH_SIZE;
    const { run, deleteCalls } = pruneWith(Array.from({ length: 10 }, () => full));
    return Effect.gen(function* () {
      expect(yield* run).toBe(full * DeliveryAttempts.DELIVERY_ATTEMPT_PRUNE_MAX_BATCHES);
      expect(deleteCalls).toHaveLength(DeliveryAttempts.DELIVERY_ATTEMPT_PRUNE_MAX_BATCHES);
    });
  });

  // Runs the real query on D1-shaped SQLite, so the subquery has to render and run.
  it.effect("prunes only attempts older than the retention period", () =>
    Effect.gen(function* () {
      const db = yield* RelayDb.RelayDb;
      const now = yield* DateTime.now;
      const iso = (days: number) => DateTime.formatIso(DateTime.subtract(now, { days }));
      const row = (id: string, createdAt: string) => ({ id, createdAt, kind: "live_activity" });
      yield* db
        .insert(relayDeliveryAttempts)
        .values([
          row("expired-1", iso(DeliveryAttempts.DELIVERY_ATTEMPT_RETENTION_DAYS + 1)),
          row("expired-2", iso(30)),
          row("recent", iso(1)),
        ]);

      const attempts = yield* DeliveryAttempts.DeliveryAttempts;
      expect(yield* attempts.pruneExpired).toBe(2);
      const remaining = yield* db
        .select({ id: relayDeliveryAttempts.id })
        .from(relayDeliveryAttempts);
      expect(remaining.map((entry) => entry.id)).toEqual(["recent"]);
    }).pipe(Effect.provide(layerSqlite())),
  );
});
