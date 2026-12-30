import { expect, it } from "@effect/vitest";
import type { RelayAgentActivityState } from "@specweave-studio/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { layerSqliteRelayDb, makeSqliteD1 } from "../testing/sqliteD1.ts";
import * as AgentActivityRows from "./AgentActivityRows.ts";

const waiting: RelayAgentActivityState = {
  environmentId: "env" as RelayAgentActivityState["environmentId"],
  threadId: "thread" as RelayAgentActivityState["threadId"],
  projectTitle: "Project",
  threadTitle: "Thread",
  modelTitle: "Model",
  phase: "waiting_for_input",
  headline: "Input",
  updatedAt: "1970-01-01T00:00:00.000Z",
  deepLink: "/",
};
const device = { user_id: "owner", device_id: "phone" };

/** A publish is stored only for a machine with an active link. */
const linkMachine = (
  database: ReturnType<typeof makeSqliteD1>["database"],
  environmentId: string,
) =>
  database
    .prepare(`INSERT INTO relay_environment_links
      (user_id, environment_id, environment_public_key, endpoint_http_base_url,
       endpoint_ws_base_url, endpoint_provider_kind, created_at, updated_at)
      VALUES ('owner', ?, 'key', '', '', 'managed', '', '')`)
    .run(environmentId);

it.effect(
  "reserves an alert across concurrent publishes, retries failed devices and enforces the thread cooldown",
  () => {
    const { database, d1 } = makeSqliteD1();
    linkMachine(database, "env");
    linkMachine(database, "other");
    return Effect.gen(function* () {
      const rows = yield* AgentActivityRows.AgentActivityRows;
      const publish = (state: RelayAgentActivityState) =>
        rows.upsert({ environmentPublicKey: "key", state });
      const send = (state: RelayAgentActivityState) =>
        Effect.gen(function* () {
          const claim = yield* publish(state);
          return claim ? yield* claim(device, Effect.succeed("queued")) : null;
        });
      const results = yield* Effect.all(
        Array.from({ length: 12 }, () => send(waiting)),
        { concurrency: 12 },
      );
      expect(results.filter(Boolean)).toEqual(["queued"]);
      const claim = yield* publish(waiting);
      if (!claim) throw new Error("The original publish must be retryable");
      const second = { ...device, device_id: "tablet" };
      expect(yield* claim(second, Effect.fail("queue unavailable")).pipe(Effect.flip)).toBe(
        "queue unavailable",
      );
      expect(yield* claim(second, Effect.succeed("queued"))).toBe("queued");
      expect(yield* claim(device, Effect.succeed("duplicate"))).toBeNull();

      const at = (seconds: number, phase: RelayAgentActivityState["phase"]) => ({
        ...waiting,
        phase,
        updatedAt: DateTime.formatIso(DateTime.makeUnsafe(seconds * 1000)),
      });
      yield* TestClock.adjust("1 second");
      expect(yield* publish(at(1, "waiting_for_input"))).toBeUndefined();
      yield* publish(at(2, "running"));
      expect(yield* send(at(3, "waiting_for_input"))).toBeNull();
      expect(yield* send({ ...waiting, threadId: "other" as typeof waiting.threadId })).toBe(
        "queued",
      );
      expect(
        yield* send({ ...waiting, environmentId: "other" as typeof waiting.environmentId }),
      ).toBe("queued");

      yield* TestClock.adjust("29 seconds");
      expect(yield* send(at(3, "waiting_for_input"))).toBeNull();
      yield* publish(at(30, "running"));
      expect(yield* send(at(31, "waiting_for_approval"))).toBe("queued");
      expect(yield* publish(at(30, "running"))).toBeUndefined();
      expect(yield* send(at(31, "waiting_for_approval"))).toBeNull();
    }).pipe(
      Effect.provide(AgentActivityRows.layer.pipe(Layer.provide(layerSqliteRelayDb(d1)))),
      Effect.ensuring(Effect.sync(() => database.close())),
    );
  },
);

it.effect("queues no alert for an account whose deletion has started", () => {
  const { database, d1 } = makeSqliteD1();
  linkMachine(database, "env");
  database
    .prepare("INSERT INTO relay_account_deletions (user_id, started_at) VALUES ('owner', '')")
    .run();
  return Effect.gen(function* () {
    const rows = yield* AgentActivityRows.AgentActivityRows;
    const claim = yield* rows.upsert({ environmentPublicKey: "key", state: waiting });
    if (!claim) throw new Error("The machine is still linked, so its publish is stored");
    const queued: Array<string> = [];
    const enqueue = (user_id: string) =>
      claim({ ...device, user_id }, Effect.sync(() => queued.push(user_id)));
    expect(yield* enqueue("owner")).toBeNull();
    yield* enqueue("other-account");
    expect(queued).toEqual(["other-account"]);
  }).pipe(
    Effect.provide(AgentActivityRows.layer.pipe(Layer.provide(layerSqliteRelayDb(d1)))),
    Effect.ensuring(Effect.sync(() => database.close())),
  );
});

it.effect(
  "keeps a waiting row from before deployment silent until its next phase transition",
  () => {
    const { database, d1 } = makeSqliteD1();
    linkMachine(database, waiting.environmentId);
    database
      .prepare(`INSERT INTO relay_agent_activity_rows
    (environment_id, environment_public_key, thread_id, state_json, updated_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`)
      .run(
        waiting.environmentId,
        "key",
        waiting.threadId,
        JSON.stringify(waiting),
        waiting.updatedAt,
        waiting.updatedAt,
      );
    return Effect.gen(function* () {
      const rows = yield* AgentActivityRows.AgentActivityRows;
      const publish = (state: RelayAgentActivityState) =>
        rows.upsert({ state, environmentPublicKey: "key" });
      expect(yield* publish(waiting)).toBeUndefined();
      yield* publish({ ...waiting, phase: "running", updatedAt: "1970-01-01T00:00:01.000Z" });
      expect(yield* publish({ ...waiting, updatedAt: "1970-01-01T00:00:02.000Z" })).toBeTypeOf(
        "function",
      );
    }).pipe(
      Effect.provide(AgentActivityRows.layer.pipe(Layer.provide(layerSqliteRelayDb(d1)))),
      Effect.ensuring(Effect.sync(() => database.close())),
    );
  },
);
