import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  JARVIS2_CLOUD_VOICE_BILLING_NOTE,
  JARVIS2_DEFAULT_CONFIG,
  JARVIS2_VOICE_OUTPUT_CATALOG,
  Jarvis2ConfigSchema,
  applyJarvis2ConfigPatch,
  jarvis2ConsentValid,
  resolveJarvis2Enabled,
  type Jarvis2Config,
} from "./protocol.ts";

// The config shape shipped before the explicit-choice fields, copied so an older build's decode
// of a file this build writes stays tested.
const OldJarvis2ConfigSchema = Schema.Struct({
  version: Schema.Number,
  previewEnabled: Schema.Boolean,
  modelProvider: Schema.String,
  modelName: Schema.String,
  baseUrl: Schema.NullOr(Schema.String),
  speedMode: Schema.String,
  speechInput: Schema.String,
  speechModelPath: Schema.NullOr(Schema.String),
  textParser: Schema.String,
  voiceOutput: Schema.String,
  voiceName: Schema.NullOr(Schema.String),
  voiceModelPath: Schema.NullOr(Schema.String),
  bypassMode: Schema.String,
  speakReplies: Schema.Boolean,
  halfDuplexEchoSafe: Schema.Boolean,
  allowPaidFallback: Schema.Literal(false),
  consent: Schema.NullOr(
    Schema.Struct({
      version: Schema.Number,
      recipients: Schema.Array(Schema.String),
      agreedAtMs: Schema.Number,
    }),
  ),
});

const legacy = (previewEnabled: boolean, version: number): Jarvis2Config => ({
  ...JARVIS2_DEFAULT_CONFIG,
  previewEnabled,
  version,
});

describe("Jarvis 2 default on for macOS", () => {
  const MAC = "darwin";
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly stored: Jarvis2Config | null;
    readonly env: Record<string, string>;
    readonly nodePlatform: string;
    readonly enabled: boolean;
    readonly source: string;
  }> = [
    { name: "missing file on Mac", stored: null, env: {}, nodePlatform: MAC, enabled: true, source: "platform_default" },
    { name: "missing file on Windows", stored: null, env: {}, nodePlatform: "win32", enabled: false, source: "platform_default" },
    { name: "missing file on Linux", stored: null, env: {}, nodePlatform: "linux", enabled: false, source: "platform_default" },
    { name: "env hard off beats explicit on", stored: { ...legacy(true, 3), enabledChoice: "on" }, env: { JARVIS_2_ENABLED: "0" }, nodePlatform: MAC, enabled: false, source: "env_hard_off" },
    { name: "env hard off beats platform default", stored: null, env: { JARVIS_2_ENABLED: "false" }, nodePlatform: MAC, enabled: false, source: "env_hard_off" },
    { name: "explicit off beats env on", stored: { ...legacy(false, 3), enabledChoice: "off" }, env: { JARVIS_2_ENABLED: "1" }, nodePlatform: MAC, enabled: false, source: "explicit_choice" },
    { name: "explicit off beats env on (Linux)", stored: { ...legacy(false, 3), enabledChoice: "off" }, env: { JARVIS_2_ENABLED: "1" }, nodePlatform: "linux", enabled: false, source: "explicit_choice" },
    { name: "legacy saved off beats env on", stored: legacy(false, 3), env: { JARVIS_2_ENABLED: "1" }, nodePlatform: MAC, enabled: false, source: "legacy_saved" },
    { name: "env on fills in with no choice on Linux", stored: null, env: { JARVIS_2_ENABLED: "1" }, nodePlatform: "linux", enabled: true, source: "platform_default" },
    { name: "explicit off on Mac", stored: { ...legacy(true, 4), enabledChoice: "off" }, env: {}, nodePlatform: MAC, enabled: false, source: "explicit_choice" },
    { name: "explicit on on Linux", stored: { ...legacy(false, 4), enabledChoice: "on" }, env: {}, nodePlatform: "linux", enabled: true, source: "explicit_choice" },
    { name: "legacy saved true", stored: legacy(true, 2), env: {}, nodePlatform: MAC, enabled: true, source: "legacy_saved" },
    { name: "legacy saved false after a user patch is respected", stored: legacy(false, 3), env: {}, nodePlatform: MAC, enabled: false, source: "legacy_saved" },
    { name: "legacy written default (version 1) follows the new default", stored: legacy(false, 1), env: {}, nodePlatform: MAC, enabled: true, source: "platform_default" },
    { name: "legacy written default on Windows stays off", stored: legacy(false, 1), env: {}, nodePlatform: "win32", enabled: false, source: "platform_default" },
  ];

  for (const entry of cases) {
    it(`resolves ${entry.name}`, () => {
      expect(
        resolveJarvis2Enabled({ stored: entry.stored, env: entry.env, nodePlatform: entry.nodePlatform }),
      ).toEqual({ enabled: entry.enabled, source: entry.source });
    });
  }

  it("records the explicit choice on a switch patch and keeps it across other patches", () => {
    const off = applyJarvis2ConfigPatch(JARVIS2_DEFAULT_CONFIG, { previewEnabled: false }, 1_000);
    expect(off.ok).toBe(true);
    if (!off.ok) return;
    expect(off.config).toMatchObject({ previewEnabled: false, enabledChoice: "off", enabledChoiceAtMs: 1_000 });

    const other = applyJarvis2ConfigPatch(off.config, { speedMode: "ultra-fast" }, 2_000);
    expect(other.ok).toBe(true);
    if (!other.ok) return;
    expect(other.config).toMatchObject({ enabledChoice: "off", enabledChoiceAtMs: 1_000 });

    const on = applyJarvis2ConfigPatch(other.config, { previewEnabled: true }, 3_000);
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(on.config).toMatchObject({ previewEnabled: true, enabledChoice: "on", enabledChoiceAtMs: 3_000 });
    expect(resolveJarvis2Enabled({ stored: on.config, env: {}, nodePlatform: "darwin" }).enabled).toBe(true);

    const untouched = applyJarvis2ConfigPatch(JARVIS2_DEFAULT_CONFIG, { speedMode: "balanced" }, 4_000);
    expect(untouched.ok && "enabledChoice" in untouched.config).toBe(false);
  });

  it("never auto-consents when Jarvis 2 turns on by default", () => {
    const enabled = { ...JARVIS2_DEFAULT_CONFIG, previewEnabled: true };
    expect(enabled.consent).toBeNull();
    expect(jarvis2ConsentValid(enabled)).toBe(false);
    const on = applyJarvis2ConfigPatch(JARVIS2_DEFAULT_CONFIG, { previewEnabled: true }, 1);
    expect(on.ok && on.config.consent).toBe(null);
  });

  it("keeps cloud voice output off by default and says it is billed outside the planner cap", () => {
    // Cloud voice output is billed per character by its provider and never passes the spend meter,
    // so the default must stay a local, free voice, also after turning Persi Jarvis on.
    expect(JARVIS2_DEFAULT_CONFIG.voiceOutput).toBe("macos-avspeech");
    expect(JARVIS2_VOICE_OUTPUT_CATALOG[JARVIS2_DEFAULT_CONFIG.voiceOutput].billing).toBe("local_free");
    expect(JARVIS2_VOICE_OUTPUT_CATALOG[JARVIS2_DEFAULT_CONFIG.voiceOutput].secretSlot).toBeNull();
    const on = applyJarvis2ConfigPatch(JARVIS2_DEFAULT_CONFIG, { previewEnabled: true }, 1);
    expect(on.ok && on.config.voiceOutput).toBe("macos-avspeech");
    for (const id of ["openai-tts", "elevenlabs-tts"] as const) {
      expect(JARVIS2_VOICE_OUTPUT_CATALOG[id].billing).toBe("api_key");
      expect(JARVIS2_VOICE_OUTPUT_CATALOG[id].notes).toContain(JARVIS2_CLOUD_VOICE_BILLING_NOTE);
    }
    expect(JARVIS2_CLOUD_VOICE_BILLING_NOTE).toMatch(/covers planner calls only/);
    expect(JARVIS2_CLOUD_VOICE_BILLING_NOTE).toMatch(/bills you separately/);
  });

  it("writes a file both the new and the older schema decode", () => {
    const on = applyJarvis2ConfigPatch(JARVIS2_DEFAULT_CONFIG, { previewEnabled: false }, 5_000);
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    const json = Schema.encodeSync(Schema.fromJsonString(Jarvis2ConfigSchema))(on.config);
    expect(JSON.parse(json)).toMatchObject({ enabledChoice: "off", enabledChoiceAtMs: 5_000 });

    const asOld = Schema.decodeUnknownSync(Schema.fromJsonString(OldJarvis2ConfigSchema))(json);
    expect(asOld.previewEnabled).toBe(false);
    expect(asOld.version).toBe(on.config.version);

    const asNew = Schema.decodeUnknownSync(Schema.fromJsonString(Jarvis2ConfigSchema))(json);
    expect(asNew.enabledChoice).toBe("off");

    const oldFile = JSON.stringify(Schema.encodeSync(OldJarvis2ConfigSchema)(asOld));
    const fromOld = Schema.decodeUnknownSync(Schema.fromJsonString(Jarvis2ConfigSchema))(oldFile);
    expect(fromOld.enabledChoice).toBeUndefined();
  });

  it("reads a file an older build rewrote as no choice and a $0 cap (per-token spending off)", () => {
    const capped = applyJarvis2ConfigPatch(
      { ...JARVIS2_DEFAULT_CONFIG, enabledDefault: "platform" },
      { monthlySpendCapUsd: 25, previewEnabled: true },
      7_000,
    );
    expect(capped.ok).toBe(true);
    if (!capped.ok) return;
    const json = Schema.encodeSync(Schema.fromJsonString(Jarvis2ConfigSchema))(capped.config);
    // The older build decodes and saves it back, dropping every field it does not know.
    const asOld = Schema.decodeUnknownSync(Schema.fromJsonString(OldJarvis2ConfigSchema))(json);
    const rewritten = JSON.stringify(Schema.encodeSync(OldJarvis2ConfigSchema)(asOld));
    expect(JSON.parse(rewritten)).not.toHaveProperty("monthlySpendCapUsd");
    const back = Schema.decodeUnknownSync(Schema.fromJsonString(Jarvis2ConfigSchema))(rewritten);
    expect(back.monthlySpendCapUsd).toBe(0);
    expect(back.enabledChoice).toBeUndefined();
    expect(back.enabledChoiceAtMs).toBeUndefined();
    expect(back.enabledDefault).toBeUndefined();
  });

  it("keeps following the platform default after an unrelated patch of a marked file", () => {
    const marked: Jarvis2Config = { ...JARVIS2_DEFAULT_CONFIG, enabledDefault: "platform" };
    const patched = applyJarvis2ConfigPatch(marked, { speedMode: "ultra-fast" }, 1);
    expect(patched.ok).toBe(true);
    if (!patched.ok) return;
    expect(patched.config.version).toBe(2);
    expect(patched.config.previewEnabled).toBe(false);
    expect(patched.config.enabledDefault).toBe("platform");
    expect("enabledChoice" in patched.config).toBe(false);
    expect(resolveJarvis2Enabled({ stored: patched.config, env: {}, nodePlatform: "darwin" })).toEqual({
      enabled: true,
      source: "platform_default",
    });
    // An unmarked older file with the same version stays a saved off.
    const { enabledDefault: _drop, ...unmarked } = patched.config;
    expect(resolveJarvis2Enabled({ stored: unmarked, env: {}, nodePlatform: "darwin" }).source).toBe(
      "legacy_saved",
    );
    // Naming the switch replaces the marker with an explicit choice.
    const off = applyJarvis2ConfigPatch(patched.config, { previewEnabled: false }, 2);
    expect(off.ok && off.config.enabledChoice).toBe("off");
    expect(off.ok && "enabledDefault" in off.config).toBe(false);
  });
});
