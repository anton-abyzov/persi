// @effect-diagnostics nodeBuiltinImport:off -- Real files in a temporary folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  MACHINE_IDENTITY_SEED_FILE,
  MACHINE_IDENTITY_SEEDED_FILE,
  machineIdentitySeed,
  writeAccountMachineSeed,
} from "./accountMachineSeed.ts";

const homes: Array<string> = [];
const tempHome = () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-seed-"));
  homes.push(home);
  return home;
};
afterEach(() => {
  for (const home of homes.splice(0)) NodeFS.rmSync(home, { recursive: true, force: true });
});

const settings = (nicknames: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ machineNicknames: nicknames, ...extra });

describe("machineIdentitySeed", () => {
  it("copies the name, color, icon and short name of the source account's own entry", () => {
    const stamp = "2026-12-01T10:00:00.000Z";
    expect(
      machineIdentitySeed(
        settings({
          "env-a": {
            name: "Studio Mac",
            updatedAt: stamp,
            color: "teal",
            icon: "desktop",
            short: "SM",
          },
          "env-other": { name: "Other", updatedAt: stamp },
        }),
        "env-a",
      ),
    ).toEqual({
      name: "Studio Mac",
      updatedAt: stamp,
      color: "teal",
      icon: "desktop",
      short: "SM",
    });
    // Unchosen color and icon: the color it shows and the icon set for the computer.
    const plain = machineIdentitySeed(
      settings(
        { "env-a": { name: "Studio Mac", updatedAt: stamp } },
        { environmentIcon: "laptop" },
      ),
      "env-a",
    );
    expect(plain).toMatchObject({ name: "Studio Mac", icon: "laptop", color: expect.any(String) });
  });

  it("gives nothing without an entry, with an empty name or a broken file", () => {
    expect(machineIdentitySeed(settings({}), "env-a")).toBeNull();
    expect(
      machineIdentitySeed(settings({ "env-a": { name: " ", updatedAt: "x" } }), "env-a"),
    ).toBeNull();
    expect(machineIdentitySeed("{not json", "env-a")).toBeNull();
    expect(machineIdentitySeed(null, "env-a")).toBeNull();
  });
});

describe("writeAccountMachineSeed", () => {
  it("writes the seed once and never after the new account applied one", async () => {
    const source = tempHome();
    const target = NodePath.join(tempHome(), "accounts", "n2", "userdata");
    NodeFS.writeFileSync(NodePath.join(source, "environment-id"), "env-a\n");
    const write = (name: string) => {
      NodeFS.writeFileSync(
        NodePath.join(source, "settings.json"),
        settings({ "env-a": { name, updatedAt: "2026-12-01T10:00:00.000Z" } }),
      );
      return writeAccountMachineSeed({ sourceStateDir: source, targetStateDir: target });
    };
    expect(await write("First")).toBe(true);
    expect(await write("Second")).toBe(false);
    const seed = JSON.parse(
      NodeFS.readFileSync(NodePath.join(target, MACHINE_IDENTITY_SEED_FILE), "utf8"),
    );
    expect(seed.entry.name).toBe("First");
    NodeFS.rmSync(NodePath.join(target, MACHINE_IDENTITY_SEED_FILE));
    NodeFS.writeFileSync(NodePath.join(target, MACHINE_IDENTITY_SEEDED_FILE), "");
    expect(await write("Third")).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(target, MACHINE_IDENTITY_SEED_FILE))).toBe(false);
  });
});
