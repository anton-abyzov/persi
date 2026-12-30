import { describe, expect, it } from "@effect/vitest";
import * as Drizzle from "alchemy/Drizzle";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as RelayDb from "../db.ts";
import {
  relayAgentActivityRows,
  relayConnectAccounts,
  relayEnvironmentLinks,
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
      ]);
      yield* db.insert(relayAgentActivityRows).values([
        activity("own-machine", "key-1", "own"),
        activity("own-machine", "key-before-move", "own-old-key"),
        activity("revoked-machine", "key-2", "revoked"),
        activity("shared-machine", "key-3", "shared"),
        activity("other-machine", "key-4", "other"),
        activity("left-machine", "key-5", "left"),
      ]);
      const records = yield* AccountDeletion.AccountRecords;
      expect(yield* records.deleteUserRows({ userId: "user-a" })).toBe(true);
      const kept = yield* db
        .select({ threadId: relayAgentActivityRows.threadId })
        .from(relayAgentActivityRows);
      expect(kept.map((row) => row.threadId).toSorted()).toEqual(["other", "shared"]);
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
});
