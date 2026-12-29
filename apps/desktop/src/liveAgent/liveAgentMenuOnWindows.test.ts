/**
 * The File menu's Persi Jarvis item on Windows (increment 1954): built by the real menu service on
 * a `win32` environment, with the build switch injected through `DesktopMenuLiveAgentWindows`.
 * The constant itself stays off; the Mac menu has its own tests in DesktopApplicationMenu.test.ts.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import type * as Electron from "electron";

import { LIVE_AGENT_MENU_LABEL } from "@specweave-studio/shared/liveAgent/names";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as DesktopApplicationMenu from "../window/DesktopApplicationMenu.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import { DesktopLiveAgent } from "./liveAgentIpc.ts";

// The helper's exit waits are read when LiveAgentSession loads; their values do not matter here.
vi.mock("../window/LiveControl.ts", () => ({
  openLiveControl: vi.fn(),
  AGENT_RELEASE_WAIT_MS: 1_200,
  AGENT_EXIT_DRAIN_MS: 2_000,
}));

const pc = {
  dirname: "C:\\Program Files\\Persi\\resources\\app.asar\\dist-electron",
  homeDirectory: "C:\\Users\\alice",
  platform: "win32",
  processArch: "x64",
  appVersion: "1.2.3",
  appPath: "C:\\Program Files\\Persi\\resources\\app.asar",
  isPackaged: true,
  resourcesPath: "C:\\Program Files\\Persi\\resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

/** The PC File menu with the switch `windows`; `opened` counts Persi Jarvis opens. */
const pcFileMenu = (windows: boolean) =>
  Effect.gen(function* () {
    const template = yield* Deferred.make<readonly Electron.MenuItemConstructorOptions[]>();
    const actions: string[] = [];
    const opened = { count: 0 };
    yield* Effect.gen(function* () {
      const menu = yield* DesktopApplicationMenu.DesktopApplicationMenu;
      yield* menu.configure;
    }).pipe(
      Effect.provide(
        DesktopApplicationMenu.layer.pipe(
          Layer.provide(
            Layer.succeed(
              DesktopLiveAgent,
              DesktopLiveAgent.of({
                open: async () => {
                  opened.count += 1;
                  return { ok: true as const, value: { state: "started" as const } };
                },
                start: async () => ({ ok: false as const, error: "disabled" as const }),
              }),
            ),
          ),
          Layer.provide(Layer.succeed(DesktopApplicationMenu.DesktopMenuLiveAgentWindows, windows)),
          Layer.provideMerge(
            Layer.succeed(ElectronMenu.ElectronMenu, {
              setApplicationMenu: (items) => Deferred.succeed(template, items).pipe(Effect.asVoid),
              popupTemplate: () => Effect.void,
              showContextMenu: () => Effect.succeedNone,
            } satisfies ElectronMenu.ElectronMenu["Service"]),
          ),
          Layer.provideMerge(
            Layer.succeed(DesktopWindow.DesktopWindow, {
              dispatchMenuAction: (action: string) => Effect.sync(() => void actions.push(action)),
            } as unknown as DesktopWindow.DesktopWindow["Service"]),
          ),
          Layer.provideMerge(
            Layer.succeed(
              DesktopUpdates.DesktopUpdates,
              {} as unknown as DesktopUpdates.DesktopUpdates["Service"],
            ),
          ),
          Layer.provideMerge(
            Layer.succeed(
              ElectronDialog.ElectronDialog,
              {} as unknown as ElectronDialog.ElectronDialog["Service"],
            ),
          ),
          Layer.provideMerge(
            Layer.succeed(
              ElectronApp.ElectronApp,
              {} as unknown as ElectronApp.ElectronApp["Service"],
            ),
          ),
          Layer.provideMerge(
            DesktopEnvironment.layer(pc).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({}))),
            ),
          ),
        ),
      ),
    );
    const file = (yield* Deferred.await(template)).find((item) => item.label === "File");
    if (!file || !Array.isArray(file.submenu)) throw new Error("Missing File menu");
    const items = file.submenu.filter((entry) => entry.label === LIVE_AGENT_MENU_LABEL);
    return { items, actions, opened };
  });

describe("the PC File menu opens Persi Jarvis only with the build switch", () => {
  it.effect("opens Persi Jarvis with the switch on", () =>
    Effect.gen(function* () {
      const { items, actions, opened } = yield* pcFileMenu(true);
      assert.equal(items.length, 1);
      items[0]!.click?.({} as never, undefined, {} as never);
      yield* Effect.promise(() => vi.waitFor(() => assert.equal(opened.count, 1)));
      assert.deepEqual(actions, []);
    }),
  );

  it.effect("asks Persi about the project with the switch off", () =>
    Effect.gen(function* () {
      const { items, actions, opened } = yield* pcFileMenu(false);
      assert.equal(items.length, 1);
      items[0]!.click?.({} as never, undefined, {} as never);
      yield* Effect.promise(() =>
        vi.waitFor(() => assert.deepEqual(actions, ["ask-project-persi"])),
      );
      assert.equal(opened.count, 0);
    }),
  );
});
