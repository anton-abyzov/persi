import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import type {
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
  RelayDeviceRegistrationRequest,
  RelayLiveActivityRegistrationRequest,
} from "@specweave-studio/contracts/relay";
import * as Drizzle from "alchemy/Drizzle";
import { eq } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AgentActivityRows from "../agentActivity/AgentActivityRows.ts";
import * as DeliveryAttempts from "../agentActivity/DeliveryAttempts.ts";
import * as Devices from "../agentActivity/Devices.ts";
import * as LiveActivities from "../agentActivity/LiveActivities.ts";
import * as RelayDb from "../db.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import {
  relayAgentActivityRows,
  relayConnectAccounts,
  relayDeliveryAttempts,
  relayEnvironmentLinks,
  relayLiveActivities,
  relayManagedEndpointAllocations,
  relayMobileDevices,
} from "../persistence/schema.ts";
import { makeSqliteD1 } from "../testing/sqliteD1.ts";
import * as AccountDeletion from "./AccountDeletion.ts";

/** RelayDb built the way the Worker builds it: alchemy's chain proxy over drizzle. */
const layerWorkerRelayDb = () => {
  const { d1 } = makeSqliteD1();
  return Layer.effect(
    RelayDb.RelayDb,
    Drizzle.D1(Effect.succeed(d1) as never) as unknown as Effect.Effect<RelayDb.RelayDatabase>,
  );
};

const now = "2026-11-25T00:00:00.000Z";

describe("account deletion on the Worker's database", () => {
  it.effect("deletes a user's rows through the chain proxy", () =>
    Effect.gen(function* () {
      const db = yield* RelayDb.RelayDb;
      yield* db.insert(relayConnectAccounts).values({
        userId: "user-a",
        founderNumber: 1,
        createdAt: now,
        updatedAt: now,
      } as typeof relayConnectAccounts.$inferInsert);
      const records = yield* AccountDeletion.AccountRecords;
      expect(yield* records.deleteUserRows({ userId: "user-a" })).toBe(true);
      expect(yield* db.select().from(relayConnectAccounts)).toEqual([]);
      expect(yield* db.select().from(relayEnvironmentLinks)).toEqual([]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        AccountDeletion.layerAccountRecords.pipe(Layer.provideMerge(layerWorkerRelayDb())),
      ),
    ),
  );
  it.effect("deletes the thread activity of the user's machines and nobody else's", () =>
    Effect.gen(function* () {
      const db = yield* RelayDb.RelayDb;
      const link = (userId: string, environmentId: string, key: string, revokedAt?: string) =>
        ({
          userId,
          environmentId,
          environmentPublicKey: key,
          endpointHttpBaseUrl: "https://example.test",
          endpointWsBaseUrl: "wss://example.test",
          endpointProviderKind: "manual",
          revokedAt: revokedAt ?? null,
          createdAt: now,
          updatedAt: now,
        }) as typeof relayEnvironmentLinks.$inferInsert;
      const activity = (environmentId: string, key: string, threadId: string) =>
        ({
          environmentId,
          environmentPublicKey: key,
          threadId,
          stateJson: { title: threadId },
          updatedAt: now,
          createdAt: now,
        }) as unknown as typeof relayAgentActivityRows.$inferInsert;
      yield* db.insert(relayEnvironmentLinks).values([
        link("user-a", "own-machine", "key-1"),
        link("user-a", "revoked-machine", "key-2", now),
        link("user-a", "shared-machine", "key-3"),
        link("user-b", "shared-machine", "key-3"),
        link("user-b", "other-machine", "key-4"),
        link("user-a", "left-machine", "key-5"),
        link("user-b", "left-machine", "key-5", now),
        link("user-a", "two-key-machine", "key-6"),
        link("user-b", "two-key-machine", "key-7"),
      ]);
      yield* db.insert(relayAgentActivityRows).values([
        activity("own-machine", "key-1", "own"),
        activity("own-machine", "key-before-move", "own-old-key"),
        activity("revoked-machine", "key-2", "revoked"),
        activity("shared-machine", "key-3", "shared"),
        activity("other-machine", "key-4", "other"),
        activity("left-machine", "key-5", "left"),
        activity("two-key-machine", "key-6", "two-key-own"),
        activity("two-key-machine", "key-7", "two-key-other"),
      ]);
      const records = yield* AccountDeletion.AccountRecords;
      expect(yield* records.deleteUserRows({ userId: "user-a" })).toBe(true);
      const kept = yield* db
        .select({ threadId: relayAgentActivityRows.threadId })
        .from(relayAgentActivityRows);
      expect(kept.map((row) => row.threadId).toSorted()).toEqual(["other", "shared", "two-key-other"]);
      const links = yield* db
        .select({ userId: relayEnvironmentLinks.userId })
        .from(relayEnvironmentLinks);
      expect(new Set(links.map((row) => row.userId))).toEqual(new Set(["user-b"]));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        AccountDeletion.layerAccountRecords.pipe(Layer.provideMerge(layerWorkerRelayDb())),
      ),
    ),
  );

  it.effect("keeps thread activity while the account still holds a managed endpoint", () =>
    Effect.gen(function* () {
      const db = yield* RelayDb.RelayDb;
      yield* db.insert(relayEnvironmentLinks).values({
        userId: "user-a",
        environmentId: "own-machine",
        environmentPublicKey: "key-1",
        endpointHttpBaseUrl: "https://example.test",
        endpointWsBaseUrl: "wss://example.test",
        endpointProviderKind: "manual",
        createdAt: now,
        updatedAt: now,
      } as typeof relayEnvironmentLinks.$inferInsert);
      yield* db.insert(relayManagedEndpointAllocations).values({
        userId: "user-a",
        environmentId: "own-machine",
        hostname: "own.example.test",
        tunnelName: "own",
        createdAt: now,
        updatedAt: now,
      } as typeof relayManagedEndpointAllocations.$inferInsert);
      yield* db.insert(relayAgentActivityRows).values({
        environmentId: "own-machine",
        environmentPublicKey: "key-1",
        threadId: "own",
        stateJson: { title: "own" },
        updatedAt: now,
        createdAt: now,
      } as unknown as typeof relayAgentActivityRows.$inferInsert);
      const records = yield* AccountDeletion.AccountRecords;
      expect(yield* records.deleteUserRows({ userId: "user-a" })).toBe(false);
      expect(yield* db.select().from(relayAgentActivityRows)).toHaveLength(1);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        AccountDeletion.layerAccountRecords.pipe(Layer.provideMerge(layerWorkerRelayDb())),
      ),
    ),
  );

  it.effect("cleans up the key an unlink revoked through the chain proxy", () =>
    Effect.gen(function* () {
      const db = yield* RelayDb.RelayDb;
      const links = yield* EnvironmentLinks.EnvironmentLinks;
      const linkRow = (userId: string, environmentPublicKey: string) => ({
        userId,
        environmentId: "machine",
        environmentPublicKey,
        endpointHttpBaseUrl: "https://example.test",
        endpointWsBaseUrl: "wss://example.test",
        endpointProviderKind: "manual",
        createdAt: now,
        updatedAt: now,
      });
      yield* db
        .insert(relayEnvironmentLinks)
        .values([linkRow("user-a", "key-2"), linkRow("user-b", "key-3")]);
      yield* db.insert(relayAgentActivityRows).values(
        ["key-2", "key-3"].map((environmentPublicKey) => ({
          environmentId: "machine",
          environmentPublicKey,
          threadId: `thread-of-${environmentPublicKey}`,
          stateJson: { threadTitle: "Thread" } as never,
          updatedAt: now,
          createdAt: now,
        })),
      );
      // Called with the key the account used before it relinked.
      expect(
        yield* links.revokeForUser({
          userId: "user-a",
          environmentId: "machine",
          environmentPublicKey: "key-1",
        }),
      ).toBe(true);
      const kept = yield* db
        .select({ threadId: relayAgentActivityRows.threadId })
        .from(relayAgentActivityRows);
      expect(kept).toEqual([{ threadId: "thread-of-key-3" }]);
    }).pipe(
      Effect.scoped,
      Effect.provide(EnvironmentLinks.layer.pipe(Layer.provideMerge(layerWorkerRelayDb()))),
    ),
  );

  // Requests and push jobs that passed their checks before the deletion and
  // reach their write after its delete batch.
  it.effect("stores nothing for a deleted account when a late write lands", () =>
    Effect.gen(function* () {
      const db = yield* RelayDb.RelayDb;
      const records = yield* AccountDeletion.AccountRecords;
      const devices = yield* Devices.Devices;
      const liveActivities = yield* LiveActivities.LiveActivities;
      const attempts = yield* DeliveryAttempts.DeliveryAttempts;
      const aggregate: RelayAgentActivityAggregateState = {
        title: "Project title",
        subtitle: "Agent work in progress",
        activeCount: 0,
        updatedAt: now,
        activities: [],
      };
      // Each write names its own device, so every one of them has to be refused.
      const lateWrites = (userId: string) =>
        Effect.gen(function* () {
          yield* devices.register({
            userId,
            registration: {
              deviceId: "registered" as RelayDeviceRegistrationRequest["deviceId"],
              label: "Phone",
              platform: "ios",
              iosMajorVersion: 18,
              pushToken: `push-${userId}` as RelayDeviceRegistrationRequest["pushToken"],
              preferences: {
                liveActivitiesEnabled: true,
                notificationsEnabled: true,
                notifyOnApproval: true,
                notifyOnInput: true,
                notifyOnCompletion: true,
                notifyOnFailure: true,
              },
            },
          });
          yield* liveActivities.register({
            userId,
            registration: {
              deviceId: "registered" as RelayLiveActivityRegistrationRequest["deviceId"],
              activityPushToken:
                `activity-${userId}` as RelayLiveActivityRegistrationRequest["activityPushToken"],
            },
          });
          yield* liveActivities.markStartQueued({ userId, deviceId: "queued", queuedAt: now });
          yield* liveActivities.markDelivery({
            userId,
            deviceId: "delivered",
            kind: "live_activity_start",
            aggregate,
            deliveredAt: now,
          });
          const attempt = {
            userId,
            environmentId: "own-machine",
            threadId: "own",
            deviceId: "registered",
            kind: "push_notification",
            token: `push-${userId}`,
          };
          yield* attempts.record(attempt);
          return yield* attempts.claimSourceJob({ ...attempt, sourceJobId: `job-${userId}` });
        });
      yield* records.markDeleting({ userId: "user-a" });
      expect(yield* records.deleteUserRows({ userId: "user-a" })).toBe(true);

      // "completed" ends the push job: "in_flight" would retry it to the dead letter queue.
      expect(yield* lateWrites("user-a")).toBe("completed");
      expect(yield* lateWrites("user-b")).toBe("claimed");
      const phones = yield* db
        .select({ userId: relayMobileDevices.userId })
        .from(relayMobileDevices);
      expect(phones).toEqual([{ userId: "user-b" }]);
      const activities = yield* db
        .select({ userId: relayLiveActivities.userId, deviceId: relayLiveActivities.deviceId })
        .from(relayLiveActivities);
      expect(activities.map((row) => `${row.userId}/${row.deviceId}`).toSorted()).toEqual([
        "user-b/delivered",
        "user-b/queued",
        "user-b/registered",
      ]);
      const deliveries = yield* db
        .select({ userId: relayDeliveryAttempts.userId })
        .from(relayDeliveryAttempts);
      expect(deliveries).toEqual([{ userId: "user-b" }, { userId: "user-b" }]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          AccountDeletion.layerAccountRecords,
          Devices.layer,
          LiveActivities.layer,
          DeliveryAttempts.layer.pipe(Layer.provide(NodeCryptoLayer.layer)),
        ).pipe(Layer.provideMerge(layerWorkerRelayDb())),
      ),
    ),
  );

  it.effect("keeps no thread activity published after the machine's link is gone", () =>
    Effect.gen(function* () {
      const db = yield* RelayDb.RelayDb;
      const records = yield* AccountDeletion.AccountRecords;
      const rows = yield* AgentActivityRows.AgentActivityRows;
      const linkFor = (userId: string) =>
        db.insert(relayEnvironmentLinks).values({
          userId,
          environmentId: "own-machine",
          environmentPublicKey: "key-1",
          endpointHttpBaseUrl: "https://example.test",
          endpointWsBaseUrl: "wss://example.test",
          endpointProviderKind: "manual",
          createdAt: now,
          updatedAt: now,
        });
      const state: RelayAgentActivityState = {
        environmentId: "own-machine" as RelayAgentActivityState["environmentId"],
        threadId: "own" as RelayAgentActivityState["threadId"],
        projectTitle: "Project title",
        threadTitle: "Thread title",
        modelTitle: "Model",
        phase: "running",
        headline: "Working",
        updatedAt: now,
        deepLink: "/threads/own-machine/own",
      };
      const publish = rows.upsert({ environmentPublicKey: "key-1", state });
      const stored = Effect.gen(function* () {
        return yield* db
          .select({ threadId: relayAgentActivityRows.threadId })
          .from(relayAgentActivityRows);
      });

      yield* linkFor("user-a");
      yield* publish;
      expect(yield* stored).toEqual([{ threadId: "own" }]);

      yield* records.markDeleting({ userId: "user-a" });
      yield* db
        .update(relayEnvironmentLinks)
        .set({ revokedAt: now })
        .where(eq(relayEnvironmentLinks.userId, "user-a"));
      expect(yield* records.deleteUserRows({ userId: "user-a" })).toBe(true);
      // Authenticated before the unlink, written after it: nothing is stored or alerted.
      expect(yield* publish).toBeUndefined();
      expect(yield* stored).toEqual([]);

      // Another account that links the same machine is not affected.
      yield* linkFor("user-b");
      yield* publish;
      expect(yield* stored).toEqual([{ threadId: "own" }]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(AccountDeletion.layerAccountRecords, AgentActivityRows.layer).pipe(
          Layer.provideMerge(layerWorkerRelayDb()),
        ),
      ),
    ),
  );
});
