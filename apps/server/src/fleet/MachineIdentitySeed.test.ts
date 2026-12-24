// @effect-diagnostics nodeBuiltinImport:off -- Real files in a temporary folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as FleetTargets from "./FleetTargets.ts";
import * as MachineDefaultName from "./MachineDefaultName.ts";
import {
  applyMachineIdentitySeed,
  MACHINE_IDENTITY_SEED_FILE,
  MACHINE_IDENTITY_SEEDED_FILE,
} from "./MachineIdentitySeed.ts";

type Nicknames = Record<string, { name: string; updatedAt: string }>;

const dirs: Array<string> = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const services = Layer.mergeAll(
  ServerSettings.layerTest(),
  NodeServices.layer,
  Layer.mock(ServerEnvironment.ServerEnvironment)({
    getDescriptor: Effect.succeed({
      environmentId: EnvironmentId.make("env-new"),
      label: "Sam's MacBook M5MAX",
    } as never),
  }),
  Layer.succeed(FleetTargets.FleetTargets, {
    load: Effect.succeed({ machines: [] } as never),
    fetch: (() => Effect.die("not used")) as never,
  }),
);

const seeded = { name: "Studio Mac", updatedAt: "2026-12-01T10:00:00.000Z", color: "teal" };

/** Starts the new account's server twice over one state folder with a seed in it. */
const start = (before?: Nicknames) => {
  const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "machine-seed-"));
  dirs.push(stateDir);
  NodeFS.writeFileSync(
    NodePath.join(stateDir, MACHINE_IDENTITY_SEED_FILE),
    JSON.stringify({ version: 1, entry: seeded }),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      if (before) yield* settings.updateSettings({ machineNicknames: before });
      const first = yield* applyMachineIdentitySeed(stateDir);
      const second = yield* applyMachineIdentitySeed(stateDir);
      const named = yield* MachineDefaultName.nameThisMachine;
      const own = (yield* settings.getSettings).machineNicknames["env-new"];
      return { first, second, named, own, stateDir };
    }).pipe(Effect.provide(services)),
  );
};

describe("a new account's copy of this computer's name", () => {
  it("applies once over no name or one the machine gave itself", async () => {
    for (const before of [
      undefined,
      { "env-new": { name: "M5", updatedAt: "1970-01-01T00:00:00.000Z" } },
    ]) {
      const { first, second, named, own, stateDir } = await start(before);
      expect([first, second, named]).toEqual([true, false, false]);
      expect(own).toMatchObject({ name: "Studio Mac", color: "teal" });
      expect(NodeFS.existsSync(NodePath.join(stateDir, MACHINE_IDENTITY_SEED_FILE))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(stateDir, MACHINE_IDENTITY_SEEDED_FILE))).toBe(true);
    }
  });

  it("never overwrites a name a person set in the new account", async () => {
    const mine = { name: "Work Mac", updatedAt: "2026-12-20T09:00:00.000Z" };
    const { first, own, stateDir } = await start({ "env-new": mine });
    expect(first).toBe(false);
    expect(own).toEqual(mine);
    expect(NodeFS.existsSync(NodePath.join(stateDir, MACHINE_IDENTITY_SEED_FILE))).toBe(false);
  });
});
