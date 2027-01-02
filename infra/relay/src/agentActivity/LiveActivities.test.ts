import type {
  RelayAgentActivityAggregateState,
  RelayLiveActivityRegistrationRequest,
} from "@specweave-studio/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as RelayDb from "../db.ts";
import { relayAccountDeletions, relayLiveActivities } from "../persistence/schema.ts";
import { layerSqliteRelayDb, makeSqliteD1 } from "../testing/sqliteD1.ts";
import * as LiveActivities from "./LiveActivities.ts";

const aggregate: RelayAgentActivityAggregateState = {
  title: "Persi",
  subtitle: "Agent work in progress",
  activeCount: 1,
  updatedAt: "2026-05-25T00:00:00.000Z",
  activities: [
    {
      environmentId:
        "env" as RelayAgentActivityAggregateState["activities"][number]["environmentId"],
      threadId: "thread" as RelayAgentActivityAggregateState["activities"][number]["threadId"],
      projectTitle: "Project",
      threadTitle: "Thread",
      modelTitle: "gpt-5.4",
      phase: "running",
      status: "Working",
      updatedAt: "2026-05-25T00:00:00.000Z",
      deepLink: "/threads/env/thread",
    },
  ],
};

const registration: RelayLiveActivityRegistrationRequest = {
  deviceId: "device-1" as RelayLiveActivityRegistrationRequest["deviceId"],
  activityPushToken:
    "activity-push-token" as RelayLiveActivityRegistrationRequest["activityPushToken"],
};

const layerSqlite = () => LiveActivities.layer.pipe(Layer.provideMerge(layerSqliteRelayDb()));

/** The stored rows by account. */
const stored = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const rows = yield* db.select().from(relayLiveActivities);
  return Object.fromEntries(rows.map((row) => [row.userId, row]));
});

describe("LiveActivities", () => {
  it.effect("moves a Live Activity push token to the account that registers it last", () =>
    Effect.gen(function* () {
      const liveActivities = yield* LiveActivities.LiveActivities;
      yield* liveActivities.register({ userId: "user-1", registration });
      yield* liveActivities.register({ userId: "user-2", registration });

      const rows = yield* stored;
      expect(rows["user-1"]).toMatchObject({
        activityPushToken: null,
        remoteStartQueuedAt: null,
        remoteStartedAt: null,
        endedAt: expect.any(String),
      });
      expect(rows["user-2"]).toMatchObject({
        deviceId: "device-1",
        activityPushToken: "activity-push-token",
        remoteStartQueuedAt: null,
        remoteStartedAt: expect.any(String),
        endedAt: null,
        lastAggregateJson: null,
        lastLiveActivityDeliveryAt: null,
      });
    }).pipe(Effect.provide(layerSqlite())),
  );

  it.effect("leaves a Live Activity push token alone when a deleted account registers late", () =>
    Effect.gen(function* () {
      const liveActivities = yield* LiveActivities.LiveActivities;
      const db = yield* RelayDb.RelayDb;
      yield* db
        .insert(relayAccountDeletions)
        .values({ userId: "user-1", startedAt: "2026-11-25T00:00:00.000Z" });
      yield* liveActivities.register({ userId: "user-2", registration });
      yield* liveActivities.register({ userId: "user-1", registration });

      const rows = yield* stored;
      expect(Object.keys(rows)).toEqual(["user-2"]);
      expect(rows["user-2"]).toMatchObject({
        activityPushToken: "activity-push-token",
        remoteStartedAt: expect.any(String),
        endedAt: null,
      });
    }).pipe(Effect.provide(layerSqlite())),
  );

  it.effect("leaves a Live Activity push token where it is when the new registration fails", () => {
    const { database, d1 } = makeSqliteD1();
    return Effect.gen(function* () {
      const liveActivities = yield* LiveActivities.LiveActivities;
      yield* liveActivities.register({ userId: "user-2", registration });
      database.exec(`create trigger refuse_user_1 before insert on relay_live_activities
        when new.user_id = 'user-1' begin select raise(abort, 'refused'); end`);
      const error = yield* Effect.flip(liveActivities.register({ userId: "user-1", registration }));
      expect(error._tag).toBe("LiveActivityRegistrationPersistenceError");
      const kept = yield* stored;
      expect(Object.keys(kept)).toEqual(["user-2"]);
      expect(kept["user-2"]).toMatchObject({
        activityPushToken: "activity-push-token",
        remoteStartedAt: expect.any(String),
        endedAt: null,
      });

      // The retry that succeeds moves it.
      database.exec("drop trigger refuse_user_1");
      yield* liveActivities.register({ userId: "user-1", registration });
      const moved = yield* stored;
      expect(moved["user-1"]).toMatchObject({ activityPushToken: "activity-push-token" });
      expect(moved["user-2"]).toMatchObject({ activityPushToken: null });
    }).pipe(Effect.provide(LiveActivities.layer.pipe(Layer.provideMerge(layerSqliteRelayDb(d1)))));
  });

  it.effect("preserves ended state when a delayed update delivery is marked", () =>
    Effect.gen(function* () {
      const liveActivities = yield* LiveActivities.LiveActivities;
      const mark = (kind: "live_activity_update" | "live_activity_end", deliveredAt: string) =>
        liveActivities.markDelivery({
          userId: "user-2",
          deviceId: "device-1",
          kind,
          aggregate,
          deliveredAt,
        });
      yield* mark("live_activity_end", "2026-05-25T00:00:05.000Z");
      yield* mark("live_activity_update", "2026-05-25T00:00:10.000Z");

      expect((yield* stored)["user-2"]).toMatchObject({
        endedAt: "2026-05-25T00:00:05.000Z",
        lastAggregateJson: aggregate,
        lastLiveActivityDeliveryAt: "2026-05-25T00:00:10.000Z",
      });
    }).pipe(Effect.provide(layerSqlite())),
  );

  it.effect("retires the previous activity token when a start or end is delivered", () =>
    Effect.gen(function* () {
      const liveActivities = yield* LiveActivities.LiveActivities;
      const deliveredAt = "2026-05-25T00:00:10.000Z";
      /** The row after a delivery to a device whose activity token is registered. */
      const markRegistered = (
        kind: "live_activity_start" | "live_activity_update" | "live_activity_end",
      ) =>
        Effect.gen(function* () {
          yield* liveActivities.register({ userId: "user-2", registration });
          yield* liveActivities.markDelivery({
            userId: "user-2",
            deviceId: "device-1",
            kind,
            aggregate,
            deliveredAt,
          });
          return (yield* stored)["user-2"];
        });

      // A start begins a new activity generation and an end retires the
      // current one; both must drop the stored update token so later
      // deliveries can't route to the dead activity. Plain updates keep it.
      expect(yield* markRegistered("live_activity_start")).toMatchObject({
        activityPushToken: null,
        remoteStartedAt: deliveredAt,
        endedAt: null,
      });
      expect(yield* markRegistered("live_activity_update")).toMatchObject({
        activityPushToken: "activity-push-token",
      });
      expect(yield* markRegistered("live_activity_end")).toMatchObject({
        activityPushToken: null,
        endedAt: deliveredAt,
      });
    }).pipe(Effect.provide(layerSqlite())),
  );
});
