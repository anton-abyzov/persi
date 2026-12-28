import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as NetService from "@specweave-studio/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { describe, expect } from "vite-plus/test";

import { makeCli } from "../binCli.ts";
import {
  crossMachineCliName,
  invokedCliName,
  serverCliName,
  type StudioCliName,
} from "./cliName.ts";

describe("invokedCliName", () => {
  it("takes the name a launcher passes in when it runs bin.mjs", () => {
    for (const env of ["specweave-studio", "specwithcode", "persi"]) {
      expect(invokedCliName({ env, argv1: "/r/releases/abc/bin.mjs" })).toBe(env);
    }
  });

  it("takes the npm command's own name over a variable inherited from a Persi thread", () => {
    const env = "specweave-studio";
    expect(invokedCliName({ env, argv1: "/usr/local/bin/persi" })).toBe("persi");
    expect(invokedCliName({ env, argv1: "/home/a/.npm/_npx/1/node_modules/.bin/persi" })).toBe(
      "persi",
    );
    expect(invokedCliName({ env, argv1: "/usr/lib/node_modules/persi/bin.mjs" })).toBe("persi");
    expect(invokedCliName({ argv1: "C:\\npm\\node_modules\\specwithcode\\bin.mjs" })).toBe(
      "specwithcode",
    );
    expect(invokedCliName({ env, argv1: "/usr/local/bin/specwithcode" })).toBe("specwithcode");
    expect(invokedCliName({ env: "persi", argv1: "/usr/local/bin/specweave-studio" })).toBe(
      "specweave-studio",
    );
    expect(invokedCliName({ argv1: "C:\\npm\\persi.cmd" })).toBe("persi");
  });

  it("does not read the single executable's fixed file name as the typed name", () => {
    const argv1 = "C:\\persi\\versions\\1.3.45\\specweave-studio.exe";
    expect(invokedCliName({ env: "persi", argv1, executable: true })).toBe("persi");
    expect(invokedCliName({ argv1, executable: true })).toBe("specweave-studio");
    expect(
      invokedCliName({ env: "specweave-studio", argv1: "/usr/bin/persi", executable: true }),
    ).toBe("persi");
  });

  it("accepts only the known names", () => {
    // A suffixed fleet launcher (persi-m4) is not one of them.
    expect(invokedCliName({ env: "persi-m4", argv1: "/r/bin.mjs" })).toBeUndefined();
    expect(invokedCliName({ env: "rm -rf", argv1: "/tmp/evil" })).toBeUndefined();
    expect(invokedCliName({})).toBeUndefined();
  });
});

describe("serverCliName", () => {
  const installed = (name: StudioCliName) => () => name;

  it("keeps the name a person started the server with", () => {
    expect(serverCliName("persi", installed("specwithcode"))).toBe("persi");
    expect(serverCliName("specwithcode", installed("persi"))).toBe("specwithcode");
  });

  it("replaces the service launcher's fixed name with a command that is installed", () => {
    expect(serverCliName("specweave-studio", installed("persi"))).toBe("persi");
    expect(serverCliName("specweave-studio", installed("specweave-studio"))).toBe(
      "specweave-studio",
    );
    expect(serverCliName(undefined, installed("specwithcode"))).toBe("specwithcode");
  });
});

const printedVersion = (name: Parameters<typeof makeCli>[0]) =>
  Effect.gen(function* () {
    yield* Command.runWith(makeCli(name), { version: "9.8.7" })(["--version"]);
    const lines = yield* TestConsole.logLines;
    return lines.map(String).join("\n");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NetService.layer, TestConsole.layer)));

describe("crossMachineCliName", () => {
  it("names specwithcode for another machine when persi was typed, and keeps the older names", () => {
    expect(crossMachineCliName("persi")).toBe("specwithcode");
    expect(crossMachineCliName("specwithcode")).toBe("specwithcode");
    expect(crossMachineCliName("specweave-studio")).toBe("specweave-studio");
  });
});

describe("--version", () => {
  it.effect.each([
    { name: "persi", expected: "persi v9.8.7" },
    { name: "specwithcode", expected: "specwithcode v9.8.7" },
    { name: "specweave-studio", expected: "specweave-studio v9.8.7" },
    { name: undefined, expected: "specweave-studio v9.8.7" },
  ] as const)("prints $expected when invoked as $name", ({ name, expected }) =>
    Effect.gen(function* () {
      expect(yield* printedVersion(name === undefined ? undefined : { name })).toBe(expected);
    }),
  );
});

const printedHelp = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* Command.runWith(makeCli({ name: "persi" }), { version: "9.8.7" })(args);
    const lines = yield* TestConsole.logLines;
    return lines.map(String).join("\n");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NetService.layer, TestConsole.layer)));

describe("the persi assistant subcommand", () => {
  it.effect("runs as `persi persi` and still as `persi percy`", () =>
    Effect.gen(function* () {
      const root = yield* printedHelp(["--help"]);
      expect(root).toContain("persi, percy");
      for (const name of ["persi", "percy"]) {
        const help = yield* printedHelp([name, "--help"]);
        expect(help).toContain("persi");
        expect(help).toContain("undo");
      }
    }),
  );
});
