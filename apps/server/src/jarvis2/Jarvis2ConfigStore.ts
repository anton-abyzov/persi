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
 * - `config.previewEnabled` in snapshots is the effective state from `resolveJarvis2Enabled`
 *   (default on for macOS, off elsewhere, explicit choice and `JARVIS_2_ENABLED=0` respected).
 *   The migration is read-only: reading never writes any file; only a patch writes
 *   `jarvis2-config.json`.
 */
import {
  JARVIS2_CONFIG_FILE,
  JARVIS2_DEFAULT_CONFIG,
  JARVIS2_DEFAULT_MONTHLY_SPEND_CAP_USD,
  JARVIS2_MAX_MONTHLY_SPEND_CAP_USD,
  JARVIS2_PERSI_JARVIS_CONFIG_FILE,
  JARVIS2_SECRET_SLOTS,
  Jarvis2ConfigSchema,
  applyJarvis2ConfigPatch,
  jarvis2ConsentValid,
  jarvis2RecipientsOf,
  resolveJarvis2Enabled,
  parsePersiJarvisShortcut,
  resolveJarvis2TalkShortcut,
  type Jarvis2Config,
  type Jarvis2ConfigPatch,
  type Jarvis2EnabledSource,
  type Jarvis2PatchResult,
  type Jarvis2SecretSlot,
  type Jarvis2TalkShortcutPreference,
} from "@specweave-studio/shared/jarvis2/protocol";
import { HostProcessEnvironment, HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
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
import { writeFileStringAtomically } from "../atomicWrite.ts";
import * as ServerConfig from "../config.ts";

export type Jarvis2KeyPresence = Readonly<Record<Jarvis2SecretSlot, boolean>>;

export interface Jarvis2ConfigSnapshot {
  readonly config: Jarvis2Config;
  readonly consentValid: boolean;
  readonly recipients: readonly string[];
  readonly keys: Jarvis2KeyPresence;
  readonly enabledSource: Jarvis2EnabledSource;
  readonly talkShortcut: Jarvis2TalkShortcutPreference;
}

const ConfigJson = Schema.fromJsonString(Jarvis2ConfigSchema);
const decodeConfigJson = Schema.decodeUnknownEffect(ConfigJson);
const encodeConfigJson = Schema.encodeEffect(ConfigJson);

/** The on/off choice an unreadable file still shows: "on" only when it says so explicitly. */
function salvageChoice(raw: string | null): "on" | "off" {
  if (raw === null) return "off";
  try {
    const value = JSON.parse(raw) as { readonly enabledChoice?: unknown } | null;
    return value !== null && typeof value === "object" && value.enabledChoice === "on" ? "on" : "off";
  } catch {
    return "off";
  }
}

/**
 * A hand-edited or damaged cap outside $0..max (negative, NaN, `1e9`, `1e999`) fails closed: it
 * reads back as the default $0 cap, which sends no per-token planner calls.
 */
export function sanitizeStoredSpendCap(config: Jarvis2Config): Jarvis2Config {
  const cap = config.monthlySpendCapUsd;
  if (Number.isFinite(cap) && cap >= 0 && cap <= JARVIS2_MAX_MONTHLY_SPEND_CAP_USD) return config;
  return { ...config, monthlySpendCapUsd: JARVIS2_DEFAULT_MONTHLY_SPEND_CAP_USD };
}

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

  /**
   * The saved file: `null` when there is none; `unreadable` when it exists but cannot be decoded
   * (a damaged file or a value this build does not know). An unreadable file never turns Jarvis 2
   * on: it keeps an explicit "on" it still shows, and is off otherwise.
   */
  const loadStoredFile = Effect.gen(function* () {
    const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => true));
    if (!exists) return { kind: "missing" as const };
    const raw = yield* fs.readFileString(filePath).pipe(Effect.option);
    if (Option.isNone(raw)) return { kind: "unreadable" as const, choice: salvageChoice(null) };
    const decoded = yield* decodeConfigJson(raw.value).pipe(Effect.option);
    if (Option.isSome(decoded)) return { kind: "ok" as const, config: sanitizeStoredSpendCap(decoded.value) };
    return { kind: "unreadable" as const, choice: salvageChoice(raw.value) };
  });

  /** Safe stand-in for an unreadable file: the defaults with the switch the user last chose, or off. */
  const unreadableBase = (choice: "on" | "off"): Jarvis2Config => ({
    ...JARVIS2_DEFAULT_CONFIG,
    previewEnabled: choice === "on",
    enabledChoice: choice,
  });

  const loadStoredConfig = loadStoredFile.pipe(
    Effect.map((file) =>
      file.kind === "ok" ? file.config : file.kind === "unreadable" ? unreadableBase(file.choice) : null,
    ),
  );

  // Effective view only; never written back on read.
  const loadConfig = Effect.gen(function* () {
    const file = yield* loadStoredFile;
    const env = yield* HostProcessEnvironment;
    const nodePlatform = yield* HostProcessPlatform;
    if (file.kind === "unreadable") {
      const base = unreadableBase(file.choice);
      const hardOff = resolveJarvis2Enabled({ stored: base, env, nodePlatform }).source === "env_hard_off";
      return {
        config: { ...base, previewEnabled: !hardOff && file.choice === "on" } satisfies Jarvis2Config,
        enabledSource: hardOff ? ("env_hard_off" as const) : ("unreadable_saved" as const),
      };
    }
    const stored = file.kind === "ok" ? file.config : null;
    const resolved = resolveJarvis2Enabled({ stored, env, nodePlatform });
    const base = stored ?? JARVIS2_DEFAULT_CONFIG;
    return {
      config: { ...base, previewEnabled: resolved.enabled } satisfies Jarvis2Config,
      enabledSource: resolved.source,
    };
  });

  // Atomic (temporary file and rename), so a crash or a full disk never leaves half a file.
  const saveConfig = (config: Jarvis2Config): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const encoded = yield* encodeConfigJson(config);
      yield* writeFileStringAtomically({ filePath, contents: `${encoded}\n` });
      return true;
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.orElseSucceed(() => false),
    );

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

  const makeSnapshot = (config: Jarvis2Config, enabledSource: Jarvis2EnabledSource) =>
    Effect.gen(function* () {
      const keys = yield* readKeys;
      const persiJarvis = yield* readPersiJarvisShortcut;
      return {
        config,
        consentValid: jarvis2ConsentValid(config),
        recipients: jarvis2RecipientsOf(config),
        keys,
        enabledSource,
        talkShortcut: resolveJarvis2TalkShortcut(config, persiJarvis),
      } satisfies Jarvis2ConfigSnapshot;
    });

  const read = lock.withPermits(1)(
    Effect.gen(function* () {
      const loaded = yield* loadConfig;
      return yield* makeSnapshot(loaded.config, loaded.enabledSource);
    }),
  );

  const patch = (input: Jarvis2ConfigPatch) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        // Patch the stored file (or the defaults), never the effective view: the resolved platform
        // default must not become a saved `previewEnabled` when an unrelated setting is saved.
        const stored = yield* loadStoredConfig;
        const env = yield* HostProcessEnvironment;
        const nodePlatform = yield* HostProcessPlatform;
        const base = stored ?? JARVIS2_DEFAULT_CONFIG;
        // Still on the platform default: mark it, so the bumped version does not read back as an
        // older saved file. An unreadable file carries an explicit choice, so it never qualifies.
        const followsDefault =
          resolveJarvis2Enabled({ stored, env: {}, nodePlatform }).source === "platform_default";
        const nowMs = yield* Clock.currentTimeMillis;
        const applied = applyJarvis2ConfigPatch(
          followsDefault ? { ...base, enabledDefault: "platform" } : base,
          input,
          nowMs,
        );
        if (!applied.ok) return applied;
        const saved = yield* saveConfig(applied.config);
        if (!saved) {
          return {
            ok: false as const,
            code: "storage_write_failed" as const,
            message: "Could not write Persi Jarvis configuration file.",
          };
        }
        const resolved = resolveJarvis2Enabled({ stored: applied.config, env, nodePlatform });
        const snapshot = yield* makeSnapshot(
          { ...applied.config, previewEnabled: resolved.enabled },
          resolved.source,
        );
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
