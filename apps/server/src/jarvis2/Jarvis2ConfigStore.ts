/**
 * Isolated Jarvis 2 configuration and secret-slot store.
 *
 * - Reads and writes only `<stateDir>/jarvis2-config.json` and `jarvis2-*` slots in
 *   `ServerSecretStore`. Never mutates or shares legacy `liveAgent` config or secrets; the one
 *   thing it reads from Persi Jarvis is the switch and talk shortcut in `live-agent.json`, so
 *   Jarvis 2 keeps the shortcut the user already chose. That file is never written.
 * - Never falls back to environment variables (`OPENAI_API_KEY`, etc.) or other providers' keys.
 * - Read snapshots expose only boolean `hasKey` presence per slot, never secret values.
 * - Reports storage write/remove failures explicitly instead of claiming success.
 */
import {
  JARVIS2_CONFIG_FILE,
  JARVIS2_DEFAULT_CONFIG,
  JARVIS2_PERSI_JARVIS_CONFIG_FILE,
  JARVIS2_SECRET_SLOTS,
  Jarvis2ConfigSchema,
  applyJarvis2ConfigPatch,
  jarvis2ConsentValid,
  jarvis2RecipientsOf,
  parsePersiJarvisShortcut,
  resolveJarvis2TalkShortcut,
  type Jarvis2Config,
  type Jarvis2ConfigPatch,
  type Jarvis2PatchResult,
  type Jarvis2SecretSlot,
  type Jarvis2TalkShortcutPreference,
} from "@specweave-studio/shared/jarvis2/protocol";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";

export type Jarvis2KeyPresence = Readonly<Record<Jarvis2SecretSlot, boolean>>;

export interface Jarvis2ConfigSnapshot {
  readonly config: Jarvis2Config;
  readonly consentValid: boolean;
  readonly recipients: readonly string[];
  readonly keys: Jarvis2KeyPresence;
  readonly talkShortcut: Jarvis2TalkShortcutPreference;
}

const ConfigJson = Schema.fromJsonString(Jarvis2ConfigSchema);
const decodeConfigJson = Schema.decodeUnknownEffect(ConfigJson);
const encodeConfigJson = Schema.encodeEffect(ConfigJson);

const ALL_SLOTS: readonly Jarvis2SecretSlot[] = Object.values(JARVIS2_SECRET_SLOTS);

export class Jarvis2ConfigStore extends Context.Service<
  Jarvis2ConfigStore,
  {
    readonly read: Effect.Effect<Jarvis2ConfigSnapshot>;
    readonly patch: (
      patch: Jarvis2ConfigPatch,
    ) => Effect.Effect<
      | { readonly ok: true; readonly snapshot: Jarvis2ConfigSnapshot; readonly warnings: readonly string[] }
      | Exclude<Jarvis2PatchResult, { readonly ok: true }>
    >;
    readonly setKey: (slot: Jarvis2SecretSlot, rawKey: string | null) => Effect.Effect<boolean>;
    readonly getKey: (slot: Jarvis2SecretSlot) => Effect.Effect<string | null>;
    readonly hasKey: (slot: Jarvis2SecretSlot) => Effect.Effect<boolean>;
  }
>()("specweave-studio/jarvis2/Jarvis2ConfigStore") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const lock = yield* Semaphore.make(1);

  const filePath = path.join(serverConfig.stateDir, JARVIS2_CONFIG_FILE);
  const persiJarvisFilePath = path.join(serverConfig.stateDir, JARVIS2_PERSI_JARVIS_CONFIG_FILE);

  // Read only: Persi Jarvis owns this file and Jarvis 2 never writes it.
  const readPersiJarvisShortcut = fs.readFileString(persiJarvisFilePath).pipe(
    Effect.map((text) => parsePersiJarvisShortcut(text)),
    Effect.orElseSucceed(() => null),
  );

  const loadConfig = Effect.gen(function* () {
    const raw = yield* fs.readFileString(filePath).pipe(Effect.option);
    if (Option.isNone(raw)) return JARVIS2_DEFAULT_CONFIG;
    const decoded = yield* decodeConfigJson(raw.value).pipe(Effect.option);
    return Option.isSome(decoded) ? decoded.value : JARVIS2_DEFAULT_CONFIG;
  });

  const saveConfig = (config: Jarvis2Config): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const encoded = yield* encodeConfigJson(config);
      yield* fs.makeDirectory(serverConfig.stateDir, { recursive: true });
      yield* fs.writeFileString(filePath, `${encoded}\n`);
      return true;
    }).pipe(Effect.orElseSucceed(() => false));

  const checkSlot = (slot: Jarvis2SecretSlot) =>
    secrets.get(slot).pipe(
      Effect.map((found) => Option.isSome(found) && found.value.byteLength > 0),
      Effect.orElseSucceed(() => false),
    );

  const readKeys = Effect.gen(function* () {
    const entries = yield* Effect.forEach(ALL_SLOTS, (slot) =>
      checkSlot(slot).pipe(Effect.map((present) => [slot, present] as const)),
    );
    return Object.fromEntries(entries) as Jarvis2KeyPresence;
  });

  const makeSnapshot = (config: Jarvis2Config) =>
    Effect.gen(function* () {
      const keys = yield* readKeys;
      const persiJarvis = yield* readPersiJarvisShortcut;
      return {
        config,
        consentValid: jarvis2ConsentValid(config),
        recipients: jarvis2RecipientsOf(config),
        keys,
        talkShortcut: resolveJarvis2TalkShortcut(config, persiJarvis),
      } satisfies Jarvis2ConfigSnapshot;
    });

  const read = lock.withPermits(1)(
    Effect.gen(function* () {
      const config = yield* loadConfig;
      return yield* makeSnapshot(config);
    }),
  );

  const patch = (input: Jarvis2ConfigPatch) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* loadConfig;
        const nowMs = yield* Clock.currentTimeMillis;
        const applied = applyJarvis2ConfigPatch(current, input, nowMs);
        if (!applied.ok) return applied;
        const saved = yield* saveConfig(applied.config);
        if (!saved) {
          return {
            ok: false as const,
            code: "storage_write_failed" as const,
            message: "Could not write Jarvis 2 configuration file.",
          };
        }
        const snapshot = yield* makeSnapshot(applied.config);
        return { ok: true as const, snapshot, warnings: applied.warnings };
      }),
    );

  const setKey = (slot: Jarvis2SecretSlot, rawKey: string | null) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const trimmed = rawKey?.trim() ?? "";
        if (trimmed.length === 0) {
          return yield* secrets.remove(slot).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
        }
        const bytes = new TextEncoder().encode(trimmed);
        return yield* secrets.set(slot, bytes).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      }),
    );

  const getKey = (slot: Jarvis2SecretSlot) =>
    lock.withPermits(1)(
      secrets.get(slot).pipe(
        Effect.map((found) =>
          Option.isSome(found) && found.value.byteLength > 0
            ? new TextDecoder().decode(found.value).trim()
            : null,
        ),
        Effect.orElseSucceed(() => null),
      ),
    );

  const hasKey = (slot: Jarvis2SecretSlot) => lock.withPermits(1)(checkSlot(slot));

  return Jarvis2ConfigStore.of({ read, patch, setKey, getKey, hasKey });
});

export const layer = Layer.effect(Jarvis2ConfigStore, make);
