import * as NodeServices from "@effect/platform-node/NodeServices";
import { accountHome } from "@specweave-studio/shared/accountHomes";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  decodeOwnedUsage,
  encodeOwnedUsage,
  type OwnedUsage,
  makeAccountUsageFiles,
  makeAccountUsageSplit,
  makeOwnedUsagePublisher,
} from "./accountUsageShare.ts";

const file = (accountId: string, sessions: string[]) => ({
  accountId,
  updatedAtMs: 1,
  sessions,
  hours: [],
});

describe("makeAccountUsageSplit", () => {
  it("changes nothing for the first account with no other account's file", () => {
    expect(
      makeAccountUsageSplit({ accountId: "main", own: new Set(), published: [], names: new Map() }),
    ).toBeNull();
  });

  it("gives each session to the home that owns it, and unowned ones to the first account", () => {
    const published = [file("main", ["a"]), file("acct2", ["b"]), file("acct3", ["c"])];
    const names = new Map([["acct3", "Work"]]);
    const main = makeAccountUsageSplit({
      accountId: "main",
      own: new Set(["a"]),
      published,
      names,
    })!;
    const second = makeAccountUsageSplit({
      accountId: "acct2",
      own: new Set(["b"]),
      published,
      names,
    })!;
    expect(["a", "b", "c", "cli"].map(main.otherOf)).toEqual([null, "acct2", "acct3", null]);
    expect(["a", "b", "c", "cli"].map(second.otherOf)).toEqual(["main", null, "acct3", "main"]);
    expect(second.others.get("acct3")?.name).toBe("Work");
    expect([...second.others.keys()].sort()).toEqual(["acct3", "main"]);
  });

  it("skips another home's transcripts that its recorded hours already count", () => {
    const main = makeAccountUsageSplit({
      accountId: "main",
      own: new Set(["mine"]),
      published: [{ ...file("acct2", ["claude", "deepseek"]), recordedSessions: ["deepseek"] }],
      names: new Map(),
    })!;
    expect(["claude", "deepseek", "mine"].map(main.inOthersHours)).toEqual([false, true, false]);
  });
});

describe("owned usage publisher", () => {
  it.effect("publishes recorded hours on its own tick, and writes only on a change", () =>
    Effect.gen(function* () {
      const written: Omit<OwnedUsage, "accountId">[] = [];
      const hour = {
        hourStartMs: 0,
        accountKey: "copilot:login:ada",
        model: "gpt",
        tokens: 30,
        costUsd: 0.5,
        requests: 3,
      };
      const publisher = makeOwnedUsagePublisher({
        files: {
          othersExist: Effect.succeed(true),
          publish: (owned) => Effect.sync(() => written.push(owned)).pipe(Effect.as(true)),
        },
        last: null,
        hourlyDays: 14,
        hoursEvery: 5,
        readSessions: Effect.succeed({ sessions: ["b", "a"], recordedSessions: ["b"] }),
        readHours: () => Effect.succeed([hour]),
      });
      // Nobody opened Usage > Machines: the tick alone publishes the hours.
      yield* publisher.tick;
      yield* publisher.tick;
      expect(written).toEqual([
        {
          updatedAtMs: expect.any(Number),
          sessions: ["a", "b"],
          recordedSessions: ["b"],
          hours: [hour],
        },
      ]);
    }),
  );

  it.effect("still publishes new sessions when the hours cannot be read, and retries them", () =>
    Effect.gen(function* () {
      const written: Omit<OwnedUsage, "accountId">[] = [];
      let sessions = ["a"];
      let reads = 0;
      const publisher = makeOwnedUsagePublisher({
        files: {
          othersExist: Effect.succeed(true),
          publish: (owned) => Effect.sync(() => written.push(owned)).pipe(Effect.as(true)),
        },
        last: null,
        hourlyDays: 14,
        hoursEvery: 5,
        readSessions: Effect.sync(() => ({ sessions, recordedSessions: [] })),
        readHours: () =>
          Effect.suspend(() => ((reads += 1) === 1 ? Effect.fail("locked") : Effect.succeed([]))),
      });
      yield* publisher.tick;
      sessions = ["a", "b"];
      yield* publisher.tick;
      expect(written.map((owned) => owned.sessions)).toEqual([["a"], ["a", "b"]]);
      // The failed read is tried again on the next tick, not five ticks later.
      expect(reads).toBe(2);
    }),
  );
});

describe("owned usage file", () => {
  it("round-trips and rejects other content", () => {
    const owned = {
      ...file("acct2", ["s1"]),
      hours: [
        { hourStartMs: 0, accountKey: "copilot:x", model: "m", tokens: 1, costUsd: 0, requests: 1 },
      ],
    };
    expect(decodeOwnedUsage(encodeOwnedUsage(owned))).toEqual(owned);
    const recorded = { ...owned, recordedSessions: ["s1"] };
    expect(decodeOwnedUsage(encodeOwnedUsage(recorded))).toEqual(recorded);
    expect(decodeOwnedUsage("{")).toBeNull();
    expect(decodeOwnedUsage(JSON.stringify({ version: 2, accountId: "acct2" }))).toBeNull();
  });

  it.effect("is written by the first account only once another account has a home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "account-usage-" });
      const main = yield* makeAccountUsageFiles(root);
      const second = yield* makeAccountUsageFiles(accountHome(root, "acct2"));
      const owned = path.join(root, "accounts", "usage-owned", "main.json");

      yield* main.publish({ updatedAtMs: 1, sessions: ["a"], hours: [] });
      assert.isFalse(yield* fs.exists(owned));

      yield* fs.makeDirectory(accountHome(root, "acct2"), { recursive: true });
      yield* main.publish({ updatedAtMs: 1, sessions: ["a"], hours: [] });
      yield* second.publish({ updatedAtMs: 1, sessions: ["b"], hours: [] });
      assert.isTrue(yield* fs.exists(owned));

      const split = yield* main.split(Effect.succeed(new Set(["a"])));
      assert.strictEqual(split?.otherOf("b"), "acct2");
      assert.strictEqual(split?.otherOf("cli"), null);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
