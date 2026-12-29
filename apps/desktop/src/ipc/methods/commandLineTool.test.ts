import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

const tool = vi.hoisted(() => ({
  state: {
    platform: "darwin",
    unavailable: null,
    commandPath: "/bin/specwithcode",
    binDirectory: "/bin",
    install: "none",
    pointsAt: null,
    version: null,
    appVersion: "1.0.0",
    onPath: "yes",
    shadowedBy: null,
    startupFile: null,
    pathLine: null,
    startupLineAdded: false,
  },
  inspect: vi.fn(async () => tool.state),
  install: vi.fn(),
  remove: vi.fn(),
  addToShellPath: vi.fn(),
}));
vi.mock("../../accounts/accountRole.ts", () => ({ isExtraAccount: true }));
vi.mock("../../cli/commandLineToolHost.ts", () => ({ makeNodeCommandLineToolHost: () => ({}) }));
vi.mock("../../cli/commandLineTool.ts", () => tool);

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { commandLineTool } from "./commandLineTool.ts";

it.effect("leaves the command and the shell profiles to the main account", () =>
  Effect.gen(function* () {
    for (const action of ["install", "remove", "add-to-path"] as const) {
      const result = yield* commandLineTool.handler(action);
      assert.deepEqual(result, { ok: true, reason: null, state: tool.state });
    }
    assert.equal(tool.install.mock.calls.length, 0);
    assert.equal(tool.remove.mock.calls.length, 0);
    assert.equal(tool.addToShellPath.mock.calls.length, 0);
    assert.equal(tool.inspect.mock.calls.length, 3);
  }).pipe(
    Effect.provideService(
      DesktopEnvironment.DesktopEnvironment,
      DesktopEnvironment.DesktopEnvironment.of(
        {} as DesktopEnvironment.DesktopEnvironment["Service"],
      ),
    ),
  ),
);
