// @effect-diagnostics nodeBuiltinImport:off -- Reads and stats the Persi Jarvis file in a temp state dir.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import {
  JARVIS2_DEFAULT_TALK_SHORTCUT,
  JARVIS2_PERSI_JARVIS_CONFIG_FILE,
} from "@specweave-studio/shared/jarvis2/protocol";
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
  getOrCreateRandom: (_name: string, bytes: number) => Effect.succeed(new Uint8Array(bytes)),
  remove: () => Effect.void,
} as unknown as ServerSecretStore.ServerSecretStore["Service"]);

const storeLayer = (prefix: string) =>
  Jarvis2ConfigStoreLayer.layer.pipe(
    Layer.provideMerge(memorySecrets),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
    Layer.provideMerge(NodeServices.layer),
  );

describe("Jarvis 2 talk shortcut preference", () => {
  effectIt.effect("uses the default when neither Jarvis 2 nor Persi Jarvis has one", () =>
    Effect.gen(function* () {
      const store = yield* Jarvis2ConfigStoreLayer.Jarvis2ConfigStore;
      const snap = yield* store.read;
      expect(snap.talkShortcut).toEqual({
        accelerator: JARVIS2_DEFAULT_TALK_SHORTCUT,
        source: "default",
        persiJarvis: null,
      });
    }).pipe(Effect.provide(storeLayer("jarvis2-shortcut-default-"))),
  );

  effectIt.effect(
    "keeps Persi Jarvis's chord, lets an explicit Jarvis 2 chord win, and never writes live-agent.json",
    () =>
      Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const legacyFile = NodePath.join(stateDir, JARVIS2_PERSI_JARVIS_CONFIG_FILE);
        const legacyText = JSON.stringify({ enabled: true, shortcut: "Control+Shift+J", model: "x" });
        NodeFS.mkdirSync(stateDir, { recursive: true });
        NodeFS.writeFileSync(legacyFile, legacyText);
        // A fixed past time in seconds, so any write would move the modification time.
        const past = 1_700_000_000;
        NodeFS.utimesSync(legacyFile, past, past);
        const before = NodeFS.statSync(legacyFile);

        const store = yield* Jarvis2ConfigStoreLayer.Jarvis2ConfigStore;
        const kept = yield* store.read;
        expect(kept.talkShortcut).toEqual({
          accelerator: "Control+Shift+J",
          source: "persi-jarvis",
          persiJarvis: { enabled: true, shortcut: "Control+Shift+J" },
        });

        const saved = yield* store.patch({ talkShortcut: "Control+Alt+K" });
        expect(saved.ok).toBe(true);
        if (saved.ok) {
          expect(saved.snapshot.config.talkShortcut).toBe("Control+Alt+K");
          expect(saved.snapshot.talkShortcut.accelerator).toBe("Control+Alt+K");
          expect(saved.snapshot.talkShortcut.source).toBe("jarvis2");
        }

        const invalid = yield* store.patch({ talkShortcut: "H" });
        expect(invalid).toMatchObject({ ok: false, code: "invalid_shortcut" });

        const reset = yield* store.patch({ talkShortcut: null });
        expect(reset.ok).toBe(true);
        if (reset.ok) expect(reset.snapshot.talkShortcut.source).toBe("persi-jarvis");

        // Persi Jarvis's file: same bytes, same mtime.
        expect(NodeFS.readFileSync(legacyFile, "utf8")).toBe(legacyText);
        const after = NodeFS.statSync(legacyFile);
        expect(after.mtimeMs).toBe(before.mtimeMs);
        expect(after.size).toBe(before.size);
        // Jarvis 2 wrote only its own file.
        const j2 = JSON.parse(NodeFS.readFileSync(NodePath.join(stateDir, "jarvis2-config.json"), "utf8"));
        expect(j2.talkShortcut).toBeNull();
      }).pipe(Effect.provide(storeLayer("jarvis2-shortcut-legacy-"))),
  );

  effectIt.effect("falls back to the default when live-agent.json is damaged", () =>
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      NodeFS.mkdirSync(stateDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(stateDir, JARVIS2_PERSI_JARVIS_CONFIG_FILE), "{not json");
      const store = yield* Jarvis2ConfigStoreLayer.Jarvis2ConfigStore;
      const snap = yield* store.read;
      expect(snap.talkShortcut.source).toBe("default");
      expect(snap.talkShortcut.persiJarvis).toBeNull();
    }).pipe(Effect.provide(storeLayer("jarvis2-shortcut-damaged-"))),
  );
});
