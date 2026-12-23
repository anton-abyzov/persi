import * as NodeServices from "@effect/platform-node/NodeServices";
import { accountHome } from "@specweave-studio/shared/accountHomes";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  decodeOwnedUsage,
  encodeOwnedUsage,
  makeAccountUsageFiles,
  makeAccountUsageSplit,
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
