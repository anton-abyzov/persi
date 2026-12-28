// @effect-diagnostics nodeBuiltinImport:off -- Writes and checks fixture files in a temporary state folder.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import { HostProcessEnvironment, HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import { JARVIS2_CONFIG_FILE, JARVIS2_DEFAULT_CONFIG } from "@specweave-studio/shared/jarvis2/protocol";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as Jarvis2ConfigStoreLayer from "./Jarvis2ConfigStore.ts";

const memorySecrets = Layer.succeed(ServerSecretStore.ServerSecretStore, {
  get: () => Effect.succeed(Option.none()),
  set: () => Effect.void,
  create: () => Effect.void,
  getOrCreateRandom: (_name, bytes) => Effect.succeed(new Uint8Array(bytes)),
  remove: () => Effect.void,
});

const storeLayer = () =>
  Layer.mergeAll(
    Jarvis2ConfigStoreLayer.layer.pipe(Layer.provide(memorySecrets)),
    memorySecrets,
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "jarvis2-default-" })),
    Layer.provideMerge(NodeServices.layer),
  );

// Classic Persi Jarvis files the migration must never write, move or delete.
const CLASSIC_FILES = [
  "live-agent.json",
  "live-agent-plan-voice.json",
  "live-agent-plan-choice.json",
  "live-agent-spend.json",
  "live-agent-voice-check.json",
  NodePath.join("live-agent-voice", "fixture.json"),
] as const;

function writeClassicFixtures(stateDir: string) {
  NodeFS.mkdirSync(NodePath.join(stateDir, "live-agent-voice"), { recursive: true });
  const pastSeconds = 1_600_000_000;
  for (const name of CLASSIC_FILES) {
    const file = NodePath.join(stateDir, name);
    NodeFS.writeFileSync(file, `{"fixture":"${name}","enabled":true}\n`);
    NodeFS.utimesSync(file, pastSeconds, pastSeconds);
  }
}

function classicSnapshot(stateDir: string) {
  return CLASSIC_FILES.map((name) => {
    const file = NodePath.join(stateDir, name);
    return { name, bytes: NodeFS.readFileSync(file, "utf8"), mtimeMs: NodeFS.statSync(file).mtimeMs };
  });
}

const onPlatform =
  (platform: NodeJS.Platform, env: NodeJS.ProcessEnv = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HostProcessPlatform, platform),
      Effect.provideService(HostProcessEnvironment, env),
    );

describe("Jarvis 2 config store default on for macOS", () => {
  effectIt.effect(
    "turns on by default on a Mac, rolls back to classic and back, and never writes classic files",
    () =>
      Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        writeClassicFixtures(stateDir);
        const before = classicSnapshot(stateDir);
        const store = yield* Jarvis2ConfigStoreLayer.Jarvis2ConfigStore;
        const configFile = NodePath.join(stateDir, JARVIS2_CONFIG_FILE);

        const fresh = yield* store.read;
        expect(fresh.config.previewEnabled).toBe(true);
        expect(fresh.enabledSource).toBe("platform_default");
        expect(fresh.consentValid).toBe(false);
        // Reading migrates in memory only.
        expect(NodeFS.existsSync(configFile)).toBe(false);

        const classic = yield* store.patch({ previewEnabled: false });
        expect(classic.ok && classic.snapshot.config.previewEnabled).toBe(false);
        expect(classic.ok && classic.snapshot.enabledSource).toBe("explicit_choice");
        expect(JSON.parse(NodeFS.readFileSync(configFile, "utf8"))).toMatchObject({
          previewEnabled: false,
          enabledChoice: "off",
        });
        expect((yield* store.read).config.previewEnabled).toBe(false);

        // Another setting keeps the explicit off.
        yield* store.patch({ speedMode: "ultra-fast" });
        expect((yield* store.read).config.previewEnabled).toBe(false);

        const back = yield* store.patch({ previewEnabled: true });
        expect(back.ok && back.snapshot.config.previewEnabled).toBe(true);
        const reread = yield* store.read;
        expect(reread.config.previewEnabled).toBe(true);
        expect(reread.config.speedMode).toBe("ultra-fast");
        expect(reread.consentValid).toBe(false);

        expect(classicSnapshot(stateDir)).toEqual(before);
      }).pipe(onPlatform("darwin"), Effect.provide(storeLayer())),
  );

  effectIt.effect("keeps Jarvis 2 off on Windows and Linux and when hard-disabled", () =>
    Effect.gen(function* () {
      const store = yield* Jarvis2ConfigStoreLayer.Jarvis2ConfigStore;
      expect((yield* onPlatform("win32")(store.read)).config.previewEnabled).toBe(false);
      expect((yield* onPlatform("linux")(store.read)).config.previewEnabled).toBe(false);
      const hardOff = yield* onPlatform("darwin", { JARVIS_2_ENABLED: "0" })(store.read);
      expect(hardOff.config.previewEnabled).toBe(false);
      expect(hardOff.enabledSource).toBe("env_hard_off");
    }).pipe(Effect.provide(storeLayer())),
  );

  effectIt.effect(
    "an unrelated patch never stores the resolved default or changes the stored switch",
    () =>
      Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        writeClassicFixtures(stateDir);
        const before = classicSnapshot(stateDir);
        const store = yield* Jarvis2ConfigStoreLayer.Jarvis2ConfigStore;
        const configFile = NodePath.join(stateDir, JARVIS2_CONFIG_FILE);
        const stored = () => JSON.parse(NodeFS.readFileSync(configFile, "utf8")) as Record<string, unknown>;

        // No file: the Mac default is on, but a cap patch must not save previewEnabled=true.
        expect((yield* store.read).config.previewEnabled).toBe(true);
        const capped = yield* store.patch({ monthlySpendCapUsd: 3 });
        expect(capped.ok && capped.snapshot.config.previewEnabled).toBe(true);
        expect(capped.ok && capped.snapshot.enabledSource).toBe("platform_default");
        expect(stored()).toMatchObject({ previewEnabled: false, monthlySpendCapUsd: 3 });
        expect(stored()).not.toHaveProperty("enabledChoice");
        expect(stored()).not.toHaveProperty("enabledChoiceAtMs");

        // More unrelated patches: still the platform default, stored switch untouched.
        yield* store.patch({ talkShortcut: "Control+Alt+J" });
        yield* store.patch({ agreeRecipients: true });
        const reread = yield* store.read;
        expect(reread.config.previewEnabled).toBe(true);
        expect(reread.enabledSource).toBe("platform_default");
        expect(stored()).toMatchObject({ previewEnabled: false, monthlySpendCapUsd: 3 });
        expect(stored()).not.toHaveProperty("enabledChoice");
        // The same file on Linux still reads as off: the default was never stored as on.
        expect((yield* onPlatform("linux")(store.read)).config.previewEnabled).toBe(false);

        // An explicit off survives unrelated patches exactly.
        yield* store.patch({ previewEnabled: false });
        const offFile = stored();
        yield* store.patch({ monthlySpendCapUsd: 4 });
        yield* store.patch({ speedMode: "ultra-fast" });
        expect(stored()).toMatchObject({
          previewEnabled: false,
          enabledChoice: "off",
          enabledChoiceAtMs: offFile.enabledChoiceAtMs,
        });
        expect((yield* store.read).config.previewEnabled).toBe(false);

        expect(classicSnapshot(stateDir)).toEqual(before);
      }).pipe(onPlatform("darwin"), Effect.provide(storeLayer())),
  );

  effectIt.effect("an unrelated patch keeps a legacy saved off as it was", () =>
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const store = yield* Jarvis2ConfigStoreLayer.Jarvis2ConfigStore;
      const configFile = NodePath.join(stateDir, JARVIS2_CONFIG_FILE);
      NodeFS.mkdirSync(stateDir, { recursive: true });
      NodeFS.writeFileSync(configFile, `${JSON.stringify({ ...JARVIS2_DEFAULT_CONFIG, version: 3 })}\n`);
      yield* store.patch({ speedMode: "ultra-fast" });
      const saved = JSON.parse(NodeFS.readFileSync(configFile, "utf8")) as Record<string, unknown>;
      expect(saved).toMatchObject({ previewEnabled: false, version: 4 });
      expect(saved).not.toHaveProperty("enabledChoice");
      expect(saved).not.toHaveProperty("enabledDefault");
      const read = yield* store.read;
      expect(read.config.previewEnabled).toBe(false);
      expect(read.enabledSource).toBe("legacy_saved");
    }).pipe(onPlatform("darwin"), Effect.provide(storeLayer())),
  );

  effectIt.effect("respects a legacy saved off, migrates a written default, and survives corruption", () =>
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      writeClassicFixtures(stateDir);
      const before = classicSnapshot(stateDir);
      const store = yield* Jarvis2ConfigStoreLayer.Jarvis2ConfigStore;
      const configFile = NodePath.join(stateDir, JARVIS2_CONFIG_FILE);
      const writeLegacy = (contents: string) => {
        NodeFS.writeFileSync(configFile, contents);
        return NodeFS.readFileSync(configFile, "utf8");
      };

      const savedOff = writeLegacy(`${JSON.stringify({ ...JARVIS2_DEFAULT_CONFIG, version: 3 })}\n`);
      const off = yield* store.read;
      expect(off.config.previewEnabled).toBe(false);
      expect(off.enabledSource).toBe("legacy_saved");
      expect(NodeFS.readFileSync(configFile, "utf8")).toBe(savedOff);

      writeLegacy(`${JSON.stringify({ ...JARVIS2_DEFAULT_CONFIG, version: 2, previewEnabled: true })}\n`);
      expect((yield* store.read).config.previewEnabled).toBe(true);

      const writtenDefault = writeLegacy(`${JSON.stringify(JARVIS2_DEFAULT_CONFIG)}\n`);
      const migrated = yield* store.read;
      expect(migrated.config.previewEnabled).toBe(true);
      expect(migrated.enabledSource).toBe("platform_default");
      expect(NodeFS.readFileSync(configFile, "utf8")).toBe(writtenDefault);

      // A damaged file never turns Jarvis 2 back on.
      writeLegacy("{not json");
      const corrupt = yield* store.read;
      expect(corrupt.config.previewEnabled).toBe(false);
      expect(corrupt.enabledSource).toBe("unreadable_saved");
      expect(NodeFS.readFileSync(configFile, "utf8")).toBe("{not json");

      expect(classicSnapshot(stateDir)).toEqual(before);
    }).pipe(onPlatform("darwin"), Effect.provide(storeLayer())),
  );

  effectIt.effect(
    "an unreadable file keeps an explicit choice, stays off otherwise, and an unrelated save keeps it off",
    () =>
      Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const store = yield* Jarvis2ConfigStoreLayer.Jarvis2ConfigStore;
        const configFile = NodePath.join(stateDir, JARVIS2_CONFIG_FILE);
        NodeFS.mkdirSync(stateDir, { recursive: true });

        // Explicit off with a value this build cannot decode: still off.
        NodeFS.writeFileSync(
          configFile,
          JSON.stringify({ ...JARVIS2_DEFAULT_CONFIG, version: 5, enabledChoice: "off", speedMode: "warp" }),
        );
        expect((yield* store.read).config.previewEnabled).toBe(false);
        // An unrelated save replaces the file but never turns the preview on.
        const saved = yield* store.patch({ speedMode: "ultra-fast" });
        expect(saved.ok && saved.snapshot.config.previewEnabled).toBe(false);
        expect(JSON.parse(NodeFS.readFileSync(configFile, "utf8"))).toMatchObject({ enabledChoice: "off" });
        expect((yield* store.read).config.previewEnabled).toBe(false);

        // Explicit on survives an undecodable value.
        NodeFS.writeFileSync(
          configFile,
          JSON.stringify({ ...JARVIS2_DEFAULT_CONFIG, version: 5, enabledChoice: "on", speedMode: "warp" }),
        );
        const on = yield* store.read;
        expect(on.config.previewEnabled).toBe(true);
        expect(on.enabledSource).toBe("unreadable_saved");
        // Consent never carries over from a file that cannot be read.
        expect(on.config.consent).toBeNull();
      }).pipe(onPlatform("darwin"), Effect.provide(storeLayer())),
  );

  effectIt.effect("the rollback to classic succeeds even when a stored value fails validation", () =>
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const store = yield* Jarvis2ConfigStoreLayer.Jarvis2ConfigStore;
      const configFile = NodePath.join(stateDir, JARVIS2_CONFIG_FILE);
      NodeFS.mkdirSync(stateDir, { recursive: true });
      NodeFS.writeFileSync(
        configFile,
        `${JSON.stringify({
          ...JARVIS2_DEFAULT_CONFIG,
          version: 4,
          previewEnabled: true,
          enabledChoice: "on",
          modelProvider: "local-openai-compatible",
          baseUrl: "https://remote.example.com/v1",
          monthlySpendCapUsd: 1e9,
        })}\n`,
      );
      // Another save is refused on the bad values...
      const other = yield* store.patch({ speedMode: "ultra-fast" });
      expect(other.ok).toBe(false);
      // ...but turning off always works, and writes atomically with no temp file left behind.
      const off = yield* store.patch({ previewEnabled: false });
      expect(off.ok && off.snapshot.config.previewEnabled).toBe(false);
      expect(JSON.parse(NodeFS.readFileSync(configFile, "utf8"))).toMatchObject({
        previewEnabled: false,
        enabledChoice: "off",
      });
      expect((yield* store.read).config.previewEnabled).toBe(false);
      expect(NodeFS.readdirSync(stateDir).filter((name) => name.startsWith(JARVIS2_CONFIG_FILE))).toEqual([
        JARVIS2_CONFIG_FILE,
      ]);
    }).pipe(onPlatform("darwin"), Effect.provide(storeLayer())),
  );

  effectIt.effect("a hand-written spend cap outside $0..max reads back as the $0 default cap", () =>
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const store = yield* Jarvis2ConfigStoreLayer.Jarvis2ConfigStore;
      const configFile = NodePath.join(stateDir, JARVIS2_CONFIG_FILE);
      NodeFS.mkdirSync(stateDir, { recursive: true });
      const write = (cap: string) =>
        NodeFS.writeFileSync(
          configFile,
          JSON.stringify({ ...JARVIS2_DEFAULT_CONFIG, version: 4, enabledChoice: "on" }).replace(
            /"monthlySpendCapUsd":[^,}]+/,
            `"monthlySpendCapUsd":${cap}`,
          ),
        );
      for (const cap of ["1e9", "-5", "1e999", "1000.01"]) {
        write(cap);
        const snapshot = yield* store.read;
        expect(snapshot.config.monthlySpendCapUsd).toBe(0);
        expect(snapshot.config.previewEnabled).toBe(true);
      }
      // A patch on top saves the sanitized cap instead of refusing every save.
      write("1e9");
      const saved = yield* store.patch({ speedMode: "ultra-fast" });
      expect(saved.ok && saved.snapshot.config.monthlySpendCapUsd).toBe(0);
      write("25");
      expect((yield* store.read).config.monthlySpendCapUsd).toBe(25);
    }).pipe(onPlatform("darwin"), Effect.provide(storeLayer())),
  );

  effectIt.effect("JARVIS_2_ENABLED=1 never overrides an explicit off", () =>
    Effect.gen(function* () {
      const store = yield* Jarvis2ConfigStoreLayer.Jarvis2ConfigStore;
      const envOn = onPlatform("linux", { JARVIS_2_ENABLED: "1" });
      expect((yield* envOn(store.read)).config.previewEnabled).toBe(true);
      const off = yield* envOn(store.patch({ previewEnabled: false }));
      expect(off.ok && off.snapshot.config.previewEnabled).toBe(false);
      const reread = yield* envOn(store.read);
      expect(reread.config.previewEnabled).toBe(false);
      expect(reread.enabledSource).toBe("explicit_choice");
    }).pipe(Effect.provide(storeLayer())),
  );
});
