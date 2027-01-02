import type {
  RelayEnvironmentLinkProofPayload,
  RelayEnvironmentLinkRequest,
} from "@specweave-studio/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as AccountDeletion from "../account/AccountDeletion.ts";
import * as RelayDb from "../db.ts";
import {
  relayAccountDeletions,
  relayAgentActivityRows,
  relayEnvironmentCredentials,
  relayEnvironmentLinks,
} from "../persistence/schema.ts";
import { layerSqliteRelayDb } from "../testing/sqliteD1.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";

// EnvironmentLinks on a real SQLite D1: what the stored rows look like after
// a machine links under one account and then under another.

const now = "2026-11-25T00:00:00.000Z";

const request: RelayEnvironmentLinkRequest = {
  proof: "unused",
  notificationsEnabled: true,
  liveActivitiesEnabled: true,
  managedTunnelsEnabled: true,
};

const proof = (environmentPublicKey: string) =>
  ({
    iss: "studio-env:env-1",
    aud: "https://relay.example.test",
    sub: "env-1",
    jti: "jti",
    iat: 0,
    exp: 60,
    challenge: "challenge",
    environmentId: "env-1" as RelayEnvironmentLinkProofPayload["environmentId"],
    descriptor: {
      environmentId: "env-1" as RelayEnvironmentLinkProofPayload["environmentId"],
      label: "Desk machine",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0-test",
      capabilities: { repositoryIdentity: true },
    },
    environmentPublicKey,
    endpoint: {
      httpBaseUrl: "https://env.example.test/",
      wsBaseUrl: "wss://env.example.test/",
      providerKind: "cloudflare_tunnel",
    },
    origin: { localHttpHost: "127.0.0.1", localHttpPort: 8319 },
    scopes: ["agent_activity_notifications", "managed_tunnels"],
  }) satisfies RelayEnvironmentLinkProofPayload;

const link = (userId: string, environmentPublicKey: string) =>
  Effect.gen(function* () {
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const verified = proof(environmentPublicKey);
    yield* links.upsert({ userId, request, proof: verified, endpoint: verified.endpoint });
  });

const rows = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const all = yield* db
    .select({
      userId: relayEnvironmentLinks.userId,
      environmentPublicKey: relayEnvironmentLinks.environmentPublicKey,
      revokedAt: relayEnvironmentLinks.revokedAt,
      holdWebhooksWhileOffline: relayEnvironmentLinks.holdWebhooksWhileOffline,
    })
    .from(relayEnvironmentLinks)
    .where(eq(relayEnvironmentLinks.environmentId, "env-1"));
  return Object.fromEntries(all.map((row) => [row.userId, row]));
});

/** Stores a link row as is: linking would end every other account's link to its key. */
const insertLink = (userId: string, environmentPublicKey: string) =>
  Effect.gen(function* () {
    const db = yield* RelayDb.RelayDb;
    yield* db.insert(relayEnvironmentLinks).values({
      userId,
      environmentId: "env-1",
      environmentPublicKey,
      endpointHttpBaseUrl: "https://env.example.test",
      endpointWsBaseUrl: "wss://env.example.test",
      endpointProviderKind: "cloudflare_tunnel",
      createdAt: now,
      updatedAt: now,
    });
  });

const insertActivity = (environmentPublicKey: string) =>
  Effect.gen(function* () {
    const db = yield* RelayDb.RelayDb;
    yield* db.insert(relayAgentActivityRows).values({
      environmentId: "env-1",
      environmentPublicKey,
      threadId: `thread-of-${environmentPublicKey}`,
      stateJson: { threadTitle: "Thread" } as never,
      updatedAt: now,
      createdAt: now,
    });
  });

const storedThreads = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const kept = yield* db
    .select({ threadId: relayAgentActivityRows.threadId })
    .from(relayAgentActivityRows);
  return kept.map((row) => row.threadId).toSorted();
});

const insertCredential = (environmentPublicKey: string) =>
  Effect.gen(function* () {
    const db = yield* RelayDb.RelayDb;
    yield* db.insert(relayEnvironmentCredentials).values({
      credentialId: `credential-of-${environmentPublicKey}`,
      environmentId: "env-1",
      environmentPublicKey,
      credentialHash: `hash-of-${environmentPublicKey}`,
      createdAt: now,
      updatedAt: now,
    });
  });

const activeCredentials = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const all = yield* db.select().from(relayEnvironmentCredentials);
  return all.filter((row) => row.revokedAt === null).map((row) => row.credentialId);
});

/** A fresh database per test; a shared layer would carry rows between tests. */
const makeLayer = () => EnvironmentLinks.layer.pipe(Layer.provideMerge(layerSqliteRelayDb()));

describe("EnvironmentLinks on SQLite D1", () => {
  it.effect("revokes the previous account's link when the machine links under another", () =>
    Effect.gen(function* () {
      yield* link("user-a", "key-1");
      yield* link("user-b", "key-1");
      const stored = yield* rows;
      expect(stored["user-a"]?.revokedAt).not.toBeNull();
      expect(stored["user-b"]?.revokedAt).toBeNull();
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("still lists a moved account's environment for its account deletion", () =>
    Effect.gen(function* () {
      yield* link("user-a", "key-1");
      yield* link("user-b", "key-1");
      const records = yield* AccountDeletion.AccountRecords;
      expect(yield* records.listEnvironmentIds({ userId: "user-a" })).toEqual(["env-1"]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(EnvironmentLinks.layer, AccountDeletion.layerAccountRecords).pipe(
          Layer.provideMerge(layerSqliteRelayDb()),
        ),
      ),
    ),
  );

  it.effect("keeps another account's link that a different key proved", () =>
    Effect.gen(function* () {
      yield* link("user-a", "key-1");
      yield* link("user-b", "key-2");
      const stored = yield* rows;
      expect(stored["user-a"]?.revokedAt).toBeNull();
      expect(stored["user-b"]?.revokedAt).toBeNull();
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("keeps the link active when the same account links again", () =>
    Effect.gen(function* () {
      yield* link("user-a", "key-1");
      yield* link("user-a", "key-1");
      const stored = yield* rows;
      expect(stored["user-a"]?.revokedAt).toBeNull();
    }).pipe(Effect.provide(makeLayer())),
  );

  // The linker reads the stored key before it writes. Two links racing past
  // that read must not let the second key overwrite an active link, so the
  // write itself checks the key.
  it.effect("refuses to move an active link to another key in the write itself", () =>
    Effect.gen(function* () {
      yield* link("user-a", "key-1");
      yield* link("user-b", "key-2");
      const exit = yield* Effect.exit(link("user-a", "key-2"));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(JSON.stringify(exit)).toContain("EnvironmentLinkKeyConflict");
      const stored = yield* rows;
      expect(stored["user-a"]).toMatchObject({ environmentPublicKey: "key-1", revokedAt: null });
      // A refused write ends nothing: the other account's key-2 link stays.
      expect(stored["user-b"]?.revokedAt).toBeNull();
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("relinks a revoked link under a new key", () =>
    Effect.gen(function* () {
      yield* link("user-a", "key-1");
      const links = yield* EnvironmentLinks.EnvironmentLinks;
      yield* links.revokeForUser({ userId: "user-a", environmentId: "env-1" });
      yield* link("user-a", "key-2");
      const stored = yield* rows;
      expect(stored["user-a"]).toMatchObject({ environmentPublicKey: "key-2", revokedAt: null });
    }).pipe(Effect.provide(makeLayer())),
  );

  // An environment id is public: another account linking it with its own key
  // must not switch the opt-in on for this one.
  it.effect("carries the webhook-hold opt-in over only from links with the same key", () =>
    Effect.gen(function* () {
      yield* link("user-a", "key-1");
      const links = yield* EnvironmentLinks.EnvironmentLinks;
      yield* links.setHoldWebhooksWhileOffline({
        environmentId: "env-1",
        environmentPublicKey: "key-1",
        holdWebhooksWhileOffline: true,
      });
      yield* link("user-b", "key-2");
      yield* link("user-c", "key-1");
      const stored = yield* rows;
      expect(stored["user-b"]?.holdWebhooksWhileOffline).toBe(false);
      expect(stored["user-c"]?.holdWebhooksWhileOffline).toBe(true);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("refuses a link once the account's deletion has started", () =>
    Effect.gen(function* () {
      const db = yield* RelayDb.RelayDb;
      yield* db.insert(relayAccountDeletions).values({ userId: "user-a", startedAt: now });
      expect(Exit.isFailure(yield* Effect.exit(link("user-a", "key-1")))).toBe(true);
      yield* link("user-b", "key-1");
      expect(Object.keys(yield* rows)).toEqual(["user-b"]);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("ends no other account's link when it refuses an account being deleted", () =>
    Effect.gen(function* () {
      const db = yield* RelayDb.RelayDb;
      yield* insertLink("user-a", "key-1");
      yield* insertLink("user-b", "key-1");
      yield* insertActivity("key-1");
      yield* db.insert(relayAccountDeletions).values({ userId: "user-a", startedAt: now });
      const exit = yield* Effect.exit(link("user-a", "key-1"));
      expect(JSON.stringify(exit)).toContain("EnvironmentLinkKeyConflict");
      const stored = yield* rows;
      expect(stored["user-a"]?.revokedAt).toBeNull();
      expect(stored["user-b"]?.revokedAt).toBeNull();
      expect(yield* storedThreads).toEqual(["thread-of-key-1"]);

      // An account that stays still takes the machine over.
      yield* link("user-c", "key-1");
      expect((yield* rows)["user-b"]?.revokedAt).not.toBeNull();
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("deletes the previous account's titles when the machine moves to another", () =>
    Effect.gen(function* () {
      yield* link("user-a", "key-1");
      yield* link("user-c", "key-2");
      yield* insertActivity("key-1");
      yield* insertActivity("key-2");
      yield* link("user-b", "key-1");
      expect(yield* storedThreads).toEqual(["thread-of-key-2"]);

      // A refresh by the same account keeps what the machine published since.
      yield* insertActivity("key-1");
      yield* link("user-b", "key-1");
      expect(yield* storedThreads).toEqual(["thread-of-key-1", "thread-of-key-2"]);
    }).pipe(Effect.provide(makeLayer())),
  );

  // The unlink reads the key first. By the time it writes, another request can
  // have ended that link and the account can have relinked under a new key.
  const staleUnlink = Effect.gen(function* () {
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const unlink = links.revokeForUser({
      userId: "user-a",
      environmentId: "env-1",
      environmentPublicKey: "key-1",
    });
    yield* link("user-a", "key-1");
    yield* unlink;
    yield* link("user-a", "key-2");
    yield* insertActivity("key-2");
    yield* insertCredential("key-2");
    return unlink;
  });

  it.effect("cleans up the key an unlink revoked, not only the key it was called with", () =>
    Effect.gen(function* () {
      const unlink = yield* staleUnlink;
      yield* insertActivity("key-3");
      yield* insertCredential("key-3");
      expect(yield* unlink).toBe(true);
      expect((yield* rows)["user-a"]?.revokedAt).not.toBeNull();
      expect(yield* storedThreads).toEqual(["thread-of-key-3"]);
      expect(yield* activeCredentials).toEqual(["credential-of-key-3"]);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("keeps what another account's active link still uses after a stale unlink", () =>
    Effect.gen(function* () {
      const unlink = yield* staleUnlink;
      yield* insertLink("user-b", "key-2");
      expect(yield* unlink).toBe(true);
      expect(yield* storedThreads).toEqual(["thread-of-key-2"]);
      expect(yield* activeCredentials).toEqual(["credential-of-key-2"]);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("deletes a machine's thread activity when its last active link goes", () =>
    Effect.gen(function* () {
      const db = yield* RelayDb.RelayDb;
      // Inserted directly: linking a machine ends every other account's link to its key.
      yield* db.insert(relayEnvironmentLinks).values(
        [
          ["user-a", "key-1"],
          ["user-b", "key-1"],
          ["user-c", "key-2"],
        ].map(([userId, environmentPublicKey]) => ({
          userId: userId!,
          environmentId: "env-1",
          environmentPublicKey: environmentPublicKey!,
          endpointHttpBaseUrl: "https://env.example.test",
          endpointWsBaseUrl: "wss://env.example.test",
          endpointProviderKind: "cloudflare_tunnel",
          createdAt: now,
          updatedAt: now,
        })),
      );
      yield* db.insert(relayAgentActivityRows).values(
        ["key-1", "key-2"].map((environmentPublicKey) => ({
          environmentId: "env-1",
          environmentPublicKey,
          threadId: `thread-of-${environmentPublicKey}`,
          stateJson: { threadTitle: "Thread" } as never,
          updatedAt: now,
          createdAt: now,
        })),
      );
      const links = yield* EnvironmentLinks.EnvironmentLinks;
      const unlink = (userId: string) =>
        Effect.gen(function* () {
          yield* links.revokeForUser({
            userId,
            environmentId: "env-1",
            environmentPublicKey: "key-1",
          });
          const kept = yield* db
            .select({ threadId: relayAgentActivityRows.threadId })
            .from(relayAgentActivityRows);
          return kept.map((row) => row.threadId).toSorted();
        });
      // user-b can still read it through its own link.
      expect(yield* unlink("user-a")).toEqual(["thread-of-key-1", "thread-of-key-2"]);
      expect(yield* unlink("user-b")).toEqual(["thread-of-key-2"]);
    }).pipe(Effect.provide(makeLayer())),
  );
});
