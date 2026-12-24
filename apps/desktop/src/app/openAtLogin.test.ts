import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import {
  applyOpenAtLogin,
  LoginItem,
  type LoginItemStatus,
  type LoginItemTarget,
  reconcileOpenAtLogin,
  resolveLoginItemTarget,
} from "./openAtLogin.ts";

vi.mock("electron", () => ({ app: {} }));

const BUNDLE = "/Applications/Persi.app";
const installed = (bundle = BUNDLE): LoginItemTarget => ({ kind: "installed", bundle });

/** macOS as measured on 27.3: an item a person removes reads like one never added. */
const makeMac = (initial: LoginItemStatus = "not-found") => {
  const mac = {
    status: initial,
    sets: [] as boolean[],
    refuses: false,
    removedInSystemSettings: () => {
      mac.status = "not-found";
    },
  };
  const layer = Effect.provideService(LoginItem, {
    status: () => mac.status,
    set: (on: boolean) => {
      mac.sets.push(on);
      if (!mac.refuses) mac.status = on ? "enabled" : "not-registered";
    },
  });
  return { mac, layer };
};

describe("open at sign-in", () => {
  it("only targets an installed app on the default profile", () => {
    const kind = (execPath: string, changes: object = {}) =>
      resolveLoginItemTarget({
        platform: "darwin",
        isPackaged: true,
        execPath: `${execPath}/Contents/MacOS/Persi`,
        homeDirectory: "/Users/me",
        usesDefaultHome: true,
        offscreenTest: false,
        ...changes,
      }).kind;
    assert.equal(kind(BUNDLE), "installed");
    assert.equal(kind("/Users/me/Applications/Persi.app"), "installed");
    assert.equal(kind("/Volumes/Persi/Persi.app"), "not-installed");
    assert.equal(kind("/private/var/folders/x/AppTranslocation/y/d/Persi.app"), "not-installed");
    assert.equal(kind("/Users/me/persi/release/mac-arm64/Persi.app"), "not-installed");
    assert.equal(kind(BUNDLE, { isPackaged: false }), "unsupported");
    assert.equal(kind(BUNDLE, { usesDefaultHome: false }), "unsupported");
    assert.equal(kind(BUNDLE, { offscreenTest: true }), "unsupported");
    assert.equal(kind(BUNDLE, { platform: "win32" }), "unsupported");
  });

  it.effect("registers once, and never again after a removal in System Settings", () => {
    const { mac, layer } = makeMac();
    return Effect.gen(function* () {
      yield* reconcileOpenAtLogin(installed());
      assert.equal(mac.status, "enabled");
      yield* reconcileOpenAtLogin(installed());
      assert.deepEqual(mac.sets, [true]);

      mac.removedInSystemSettings();
      yield* reconcileOpenAtLogin(installed());
      // An update, then a move of the app, still find it off.
      yield* reconcileOpenAtLogin(installed());
      yield* reconcileOpenAtLogin(installed("/Users/me/Applications/Persi.app"));
      assert.deepEqual(mac.sets, [true]);
      assert.equal(yield* applyOpenAtLogin("read", installed()), "off");
    }).pipe(layer, Effect.provide(DesktopAppSettings.layerTest()));
  });

  it.effect("keeps the switch's off through later starts, until it is turned on again", () => {
    const { mac, layer } = makeMac("enabled");
    return Effect.gen(function* () {
      assert.equal(yield* applyOpenAtLogin("off", installed()), "off");
      yield* reconcileOpenAtLogin(installed());
      assert.deepEqual(mac.sets, [false]);
      assert.equal(yield* applyOpenAtLogin("on", installed()), "on");
    }).pipe(layer, Effect.provide(DesktopAppSettings.layerTest()));
  });

  it.effect("never registers over a denial in macOS", () => {
    const { mac, layer } = makeMac("requires-approval");
    return Effect.gen(function* () {
      yield* reconcileOpenAtLogin(installed());
      assert.deepEqual(mac.sets, []);
      assert.equal(yield* applyOpenAtLogin("read", installed()), "needs-approval");
    }).pipe(layer, Effect.provide(DesktopAppSettings.layerTest()));
  });

  it.effect("says so when macOS blocks an item it had confirmed", () => {
    const { mac, layer } = makeMac();
    return Effect.gen(function* () {
      yield* reconcileOpenAtLogin(installed());
      mac.status = "requires-approval";
      yield* reconcileOpenAtLogin(installed());
      assert.equal(yield* applyOpenAtLogin("read", installed()), "needs-approval");
      assert.equal(yield* applyOpenAtLogin("on", installed()), "needs-approval");
      assert.deepEqual(mac.sets, [true]);
    }).pipe(layer, Effect.provide(DesktopAppSettings.layerTest()));
  });

  it.effect("does not take a refused registration for a success or an opt-out", () => {
    const { mac, layer } = makeMac();
    mac.refuses = true;
    return Effect.gen(function* () {
      yield* reconcileOpenAtLogin(installed());
      assert.equal(yield* applyOpenAtLogin("read", installed()), "failed");
      mac.refuses = false;
      yield* reconcileOpenAtLogin(installed());
      assert.equal(yield* applyOpenAtLogin("read", installed()), "on");
    }).pipe(layer, Effect.provide(DesktopAppSettings.layerTest()));
  });

  it.effect("keeps a removal in System Settings when the app moved before its next start", () => {
    const { mac, layer } = makeMac();
    return Effect.gen(function* () {
      yield* reconcileOpenAtLogin(installed());
      mac.removedInSystemSettings();
      yield* reconcileOpenAtLogin(installed("/Users/me/Applications/Persi.app"));
      assert.deepEqual(mac.sets, [true]);
      assert.equal(yield* applyOpenAtLogin("read", installed()), "off");
    }).pipe(layer, Effect.provide(DesktopAppSettings.layerTest()));
  });
});
