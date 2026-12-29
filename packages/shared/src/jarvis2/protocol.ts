/**
 * Jarvis 2 shared contracts: feature flag, platform rollout order (Mac first, Windows next,
 * Linux after), replaceable model / voice-input / text-parser / output-voice registries,
 * honest capability states (never inventing unproven provider or Skydive internals), and
 * isolated configuration schema with zero coupling to legacy `liveAgent`.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const JARVIS2_ENV_FLAG = "JARVIS_2_ENABLED";
export const JARVIS2_CONFIG_FILE = "jarvis2-config.json";
/** Month-by-month estimated per-token spend of Jarvis 2 planner calls. Never `live-agent-spend.json`. */
export const JARVIS2_SPEND_FILE = "jarvis2-spend.json";
/** Content-free per-turn stage timings (ids, kinds, decisions and milliseconds only). */
export const JARVIS2_TIMINGS_FILE = "jarvis2-timings.jsonl";
/**
 * Default monthly cap on estimated per-token planner spend, in USD. 0 sends no per-token planner
 * call: planner spending stays off until the owner sets a cap in Settings > Persi Jarvis. Cloud
 * voice output is not metered; its provider bills the owner's own key separately.
 */
export const JARVIS2_DEFAULT_MONTHLY_SPEND_CAP_USD = 0;
/** Highest cap Settings accepts, in USD. */
export const JARVIS2_MAX_MONTHLY_SPEND_CAP_USD = 1000;
const JARVIS2_CONSENT_VERSION = 1;
export const JARVIS2_ROUTE_PREFIX = "/api/jarvis2";

export const JARVIS2_ROUTES = {
  status: `${JARVIS2_ROUTE_PREFIX}/status`,
  capabilities: `${JARVIS2_ROUTE_PREFIX}/capabilities`,
  config: `${JARVIS2_ROUTE_PREFIX}/config`,
  keys: `${JARVIS2_ROUTE_PREFIX}/keys`,
  instant: `${JARVIS2_ROUTE_PREFIX}/instant`,
  turn: `${JARVIS2_ROUTE_PREFIX}/turn`,
  speak: `${JARVIS2_ROUTE_PREFIX}/speak`,
  timings: `${JARVIS2_ROUTE_PREFIX}/timings`,
} as const;

export const JARVIS2_SECRET_SLOTS = {
  openaiApi: "jarvis2-openai-api",
  openrouter: "jarvis2-openrouter",
  anthropicApi: "jarvis2-anthropic-api",
  openaiTranscribe: "jarvis2-openai-transcribe",
  openaiTts: "jarvis2-openai-tts",
  elevenlabsTts: "jarvis2-elevenlabs-tts",
} as const;

export type Jarvis2SecretSlot = (typeof JARVIS2_SECRET_SLOTS)[keyof typeof JARVIS2_SECRET_SLOTS];

export function isJarvis2Enabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const raw = env[JARVIS2_ENV_FLAG]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function isJarvis2HardDisabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const raw = env[JARVIS2_ENV_FLAG]?.trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "no";
}

export const JARVIS2_PLATFORM_ORDER = ["macos", "windows", "linux"] as const;
export type Jarvis2Platform = (typeof JARVIS2_PLATFORM_ORDER)[number];

export type Jarvis2PlatformRolloutStatus =
  | "implemented_local"
  | "planned_next"
  | "planned_after_windows";

export interface Jarvis2PlatformRollout {
  readonly platform: Jarvis2Platform;
  readonly priorityRank: 1 | 2 | 3;
  readonly status: Jarvis2PlatformRolloutStatus;
  readonly nativeHelperTarget: string;
  readonly summary: string;
}

export const JARVIS2_PLATFORM_MATRIX: Readonly<Record<Jarvis2Platform, Jarvis2PlatformRollout>> = {
  macos: {
    platform: "macos",
    priorityRank: 1,
    status: "implemented_local",
    nativeHelperTarget: "native/jarvis2-control",
    summary: "Mac first: clean-room Swift helper, fast single-shot look, AX tree, layout cache.",
  },
  windows: {
    platform: "windows",
    priorityRank: 2,
    status: "planned_next",
    nativeHelperTarget: "native/jarvis2-control-windows (planned)",
    summary: "Windows next: follows Mac verification behind the shared platform adapter.",
  },
  linux: {
    platform: "linux",
    priorityRank: 3,
    status: "planned_after_windows",
    nativeHelperTarget: "native/jarvis2-control-linux (planned)",
    summary: "Linux after Windows: Wayland/X11 adapter planned behind the shared contract.",
  },
};

function jarvis2PlatformFor(nodePlatform: string): Jarvis2Platform {
  if (nodePlatform === "darwin") return "macos";
  if (nodePlatform === "win32") return "windows";
  return "linux";
}

export function platformRolloutFor(nodePlatform: string): Jarvis2PlatformRollout {
  return JARVIS2_PLATFORM_MATRIX[jarvis2PlatformFor(nodePlatform)];
}

/** Where the effective Jarvis 2 on/off state came from. */
export type Jarvis2EnabledSource =
  | "env_hard_off"
  | "explicit_choice"
  | "legacy_saved"
  | "platform_default"
  /** The saved file exists but cannot be read: off, unless it still shows an explicit "on". */
  | "unreadable_saved";

/**
 * Effective Jarvis 2 on/off state (spec 2069 phase 3: default on for macOS).
 *
 * Order: `JARVIS_2_ENABLED=0` forces off; else the user's explicit choice; else a value saved
 * by an older build; else the platform default (macOS on, Windows and Linux off).
 *
 * Older builds wrote `previewEnabled` without a choice record. The config store never writes on
 * read, and Settings showed only the enable switch while the preview was off, so a saved file
 * with `version > 1` came from a user's patch: a saved `false` there is respected as an explicit
 * off. Only a `version: 1` file (the untouched default written verbatim) counts as a default and
 * follows the new platform default. `JARVIS_2_ENABLED=1` turns it on only in that last case, so a
 * user's explicit off always wins over the env flag.
 */
export function resolveJarvis2Enabled(input: {
  readonly stored: Jarvis2Config | null;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly nodePlatform: string;
}): { readonly enabled: boolean; readonly source: Jarvis2EnabledSource } {
  if (isJarvis2HardDisabled(input.env)) return { enabled: false, source: "env_hard_off" };
  const stored = input.stored;
  if (stored?.enabledChoice !== undefined) {
    return { enabled: stored.enabledChoice === "on", source: "explicit_choice" };
  }
  if (stored !== null && stored.enabledDefault === undefined && (stored.previewEnabled || stored.version > 1)) {
    return { enabled: stored.previewEnabled, source: "legacy_saved" };
  }
  // `JARVIS_2_ENABLED=1` only turns Jarvis 2 on while the user has made no choice: an explicit
  // "off" (rollback to Classic Persi Jarvis) or a saved older value always wins over it.
  return {
    enabled: jarvis2PlatformFor(input.nodePlatform) === "macos" || isJarvis2Enabled(input.env),
    source: "platform_default",
  };
}

export type Jarvis2CapabilityState =
  | "verified"
  | "unverified_unknown"
  | "unsupported"
  | "blocked_tos"
  | "not_installed";

const Jarvis2ModelProviderIdSchema = Schema.Literals([
  "machine-chatgpt-codex",
  "openai-api",
  "openrouter",
  "anthropic-api",
  "claude-code-subscription",
  "local-openai-compatible",
]);
export type Jarvis2ModelProviderId = typeof Jarvis2ModelProviderIdSchema.Type;

const Jarvis2SpeedModeSchema = Schema.Literals(["balanced", "ultra-fast"]);
export type Jarvis2SpeedMode = typeof Jarvis2SpeedModeSchema.Type;

const Jarvis2SpeechInputIdSchema = Schema.Literals([
  "apple-speech",
  "parakeet-local",
  "whisper-local",
  "openai-transcribe",
]);
export type Jarvis2SpeechInputId = typeof Jarvis2SpeechInputIdSchema.Type;

const Jarvis2TextParserIdSchema = Schema.Literals([
  "instant-deterministic",
  "fast-local-text",
  "planner-direct",
]);
export type Jarvis2TextParserId = typeof Jarvis2TextParserIdSchema.Type;

const Jarvis2VoiceOutputIdSchema = Schema.Literals([
  "macos-avspeech",
  "local-neural-tts",
  "elevenlabs-tts",
  "openai-tts",
]);
export type Jarvis2VoiceOutputId = typeof Jarvis2VoiceOutputIdSchema.Type;

const Jarvis2BypassModeSchema = Schema.Literals(["modular", "openai-live-1.2"]);
export type Jarvis2BypassMode = typeof Jarvis2BypassModeSchema.Type;

export interface Jarvis2ModelDescriptor {
  readonly id: Jarvis2ModelProviderId;
  readonly label: string;
  readonly billing: "subscription" | "api_key" | "local_free";
  readonly recipient: string;
  readonly defaultModel: string;
  readonly secretSlot: Jarvis2SecretSlot | null;
  readonly liveVoice: Jarvis2CapabilityState;
  readonly vision: Jarvis2CapabilityState;
  readonly toolCalls: Jarvis2CapabilityState;
  readonly ultraFastMode: Jarvis2CapabilityState;
  readonly status: Jarvis2CapabilityState;
  readonly notes: string;
}

export const JARVIS2_MODEL_CATALOG: Readonly<Record<Jarvis2ModelProviderId, Jarvis2ModelDescriptor>> =
  {
    "machine-chatgpt-codex": {
      id: "machine-chatgpt-codex",
      label: "Machine-connected ChatGPT / Codex plan",
      billing: "subscription",
      recipient: "OpenAI (ChatGPT Plan)",
      defaultModel: "gpt-6.2-sol",
      secretSlot: null,
      liveVoice: "unsupported",
      vision: "verified",
      toolCalls: "verified",
      ultraFastMode: "unverified_unknown",
      status: "verified",
      notes:
        "Uses existing machine subscription without per-token API spend. Skydive's private GPT-6.1 Terra video engine has no third-party API; sustained Codex Ultra Fast throughput on real visual loops is unknown.",
    },
    "openai-api": {
      id: "openai-api",
      label: "OpenAI API",
      billing: "api_key",
      recipient: "OpenAI API",
      defaultModel: "gpt-6.1-terra",
      secretSlot: JARVIS2_SECRET_SLOTS.openaiApi,
      liveVoice: "verified",
      vision: "verified",
      toolCalls: "verified",
      ultraFastMode: "unverified_unknown",
      status: "verified",
      notes:
        "Separate user API key billing. Optional gpt-live-1.2 WebRTC mode delegates tool execution; real Mac visual-loop latency and cost remain unmeasured.",
    },
    openrouter: {
      id: "openrouter",
      label: "OpenRouter",
      billing: "api_key",
      recipient: "OpenRouter",
      defaultModel: "anthropic/claude-sonnet-5.5",
      secretSlot: JARVIS2_SECRET_SLOTS.openrouter,
      liveVoice: "unverified_unknown",
      vision: "verified",
      toolCalls: "verified",
      ultraFastMode: "unverified_unknown",
      status: "verified",
      notes:
        "OpenAI-compatible vision/tool route. Fast-provider routing SLAs, live voice support, and per-model UI coordinate accuracy remain unknown.",
    },
    "anthropic-api": {
      id: "anthropic-api",
      label: "Anthropic API (direct key)",
      billing: "api_key",
      recipient: "Anthropic API",
      defaultModel: "claude-haiku-5-5",
      secretSlot: JARVIS2_SECRET_SLOTS.anthropicApi,
      liveVoice: "unsupported",
      vision: "verified",
      toolCalls: "verified",
      ultraFastMode: "unverified_unknown",
      status: "verified",
      notes:
        "Direct user API key required. No native real-time audio stream; pairs with Slot 1 speech input and Slot 4 output voice.",
    },
    "claude-code-subscription": {
      id: "claude-code-subscription",
      label: "Claude Code consumer subscription",
      billing: "subscription",
      recipient: "Anthropic (Consumer Subscription)",
      defaultModel: "claude-sonnet-5-5",
      secretSlot: null,
      liveVoice: "unsupported",
      vision: "blocked_tos",
      toolCalls: "blocked_tos",
      ultraFastMode: "blocked_tos",
      status: "blocked_tos",
      notes:
        "Blocked by ToS guard: routing third-party desktop screenshot requests through consumer Claude / Claude Code subscription credentials is restricted. Use anthropic-api with a direct API key instead.",
    },
    "local-openai-compatible": {
      id: "local-openai-compatible",
      label: "Free / local VLM (Ollama or MLX localhost)",
      billing: "local_free",
      recipient: "Local Machine",
      defaultModel: "qwen2.5vl:7b",
      secretSlot: null,
      liveVoice: "unsupported",
      vision: "verified",
      toolCalls: "unverified_unknown",
      ultraFastMode: "unverified_unknown",
      status: "unverified_unknown",
      notes:
        "Zero marginal cost on local Apple Silicon. Unfamiliar-UI coordinate accuracy, latency, and RAM contention with local Parakeet/TTS remain unmeasured.",
    },
  };

export interface Jarvis2SpeechInputDescriptor {
  readonly id: Jarvis2SpeechInputId;
  readonly label: string;
  readonly billing: "local_free" | "api_key";
  readonly recipient: string;
  readonly secretSlot: Jarvis2SecretSlot | null;
  readonly requiresLocalWeights: boolean;
  readonly macosBuiltIn: boolean;
  /**
   * The Mac helper can listen with this engine today. Must match the desktop's
   * `isJarvis2WiredSpeechInput`; a catalog test keeps them in sync.
   */
  readonly desktopWired: boolean;
  readonly status: Jarvis2CapabilityState;
  readonly notes: string;
}

export const JARVIS2_SPEECH_INPUT_CATALOG: Readonly<
  Record<Jarvis2SpeechInputId, Jarvis2SpeechInputDescriptor>
> = {
  "apple-speech": {
    id: "apple-speech",
    label: "Apple On-Device Speech (macOS)",
    billing: "local_free",
    recipient: "Local Machine",
    secretSlot: null,
    requiresLocalWeights: false,
    macosBuiltIn: true,
    desktopWired: true,
    status: "verified",
    notes: "Built-in macOS on-device speech recognition; free and zero downloads.",
  },
  "parakeet-local": {
    id: "parakeet-local",
    label: "NVIDIA Parakeet TDT 0.6B v3 (local)",
    billing: "local_free",
    recipient: "Local Machine",
    secretSlot: null,
    requiresLocalWeights: true,
    macosBuiltIn: false,
    desktopWired: true,
    status: "not_installed",
    notes:
      "Runs on this Mac only: audio never leaves it. Uses the Parakeet model Classic Persi Jarvis downloads (Settings > Persi Jarvis) and checks every file against its pinned checksum before listening; Persi Jarvis never downloads it and never switches to Apple Speech by itself.",
  },
  "whisper-local": {
    id: "whisper-local",
    label: "Local Whisper / MLX",
    billing: "local_free",
    recipient: "Local Machine",
    secretSlot: null,
    requiresLocalWeights: true,
    macosBuiltIn: false,
    desktopWired: false,
    status: "unverified_unknown",
    notes:
      "Replaceable local ASR contract. Streaming latency vs. Parakeet in Persi Jarvis is unmeasured and weights are not downloaded automatically.",
  },
  "openai-transcribe": {
    id: "openai-transcribe",
    label: "OpenAI gpt-live-transcribe (API key)",
    billing: "api_key",
    recipient: "OpenAI API (Audio)",
    secretSlot: JARVIS2_SECRET_SLOTS.openaiTranscribe,
    requiresLocalWeights: false,
    macosBuiltIn: false,
    desktopWired: false,
    status: "unsupported",
    notes:
      "Not wired in Persi Jarvis yet: the Mac helper does not stream audio to OpenAI, so Persi refuses to start listening with it. Choose Apple Speech or local Parakeet.",
  },
};

export interface Jarvis2TextParserDescriptor {
  readonly id: Jarvis2TextParserId;
  readonly label: string;
  readonly latencyClass: "zero_ms" | "fast_local" | "planner_bound";
  readonly status: Jarvis2CapabilityState;
  readonly notes: string;
}

export const JARVIS2_TEXT_PARSER_CATALOG: Readonly<
  Record<Jarvis2TextParserId, Jarvis2TextParserDescriptor>
> = {
  "instant-deterministic": {
    id: "instant-deterministic",
    label: "0 ms Instant Mac Commands + Planner Handoff",
    latencyClass: "zero_ms",
    status: "verified",
    notes: "Handles stop words and app launches locally in 0 ms before invoking the vision planner.",
  },
  "fast-local-text": {
    id: "fast-local-text",
    label: "Replaceable Fast Text / Intent Parser",
    latencyClass: "fast_local",
    status: "unverified_unknown",
    notes:
      "Optional Slot 2 lightweight text-normalization and intent-routing stage before Slot 3 planner.",
  },
  "planner-direct": {
    id: "planner-direct",
    label: "Direct to Planner Model",
    latencyClass: "planner_bound",
    status: "verified",
    notes: "Passes transcript directly from Slot 1 voice parser to Slot 3 planner (stop words still guarded).",
  },
};

export interface Jarvis2VoiceOutputDescriptor {
  readonly id: Jarvis2VoiceOutputId;
  readonly label: string;
  readonly billing: "local_free" | "api_key";
  readonly recipient: string;
  readonly secretSlot: Jarvis2SecretSlot | null;
  readonly requiresLocalWeights: boolean;
  readonly status: Jarvis2CapabilityState;
  readonly notes: string;
}

/**
 * Cloud voice output (OpenAI TTS, ElevenLabs) is billed by its provider per character and does
 * not pass the Jarvis 2 spend meter: the monthly cap covers planner calls only.
 */
export const JARVIS2_CLOUD_VOICE_BILLING_NOTE =
  "Cloud voice output (OpenAI TTS or ElevenLabs) is off by default and is not counted toward the monthly spend cap, which covers planner calls only: when you turn it on with your own key, its provider bills you separately per character.";

export const JARVIS2_VOICE_OUTPUT_CATALOG: Readonly<
  Record<Jarvis2VoiceOutputId, Jarvis2VoiceOutputDescriptor>
> = {
  "macos-avspeech": {
    id: "macos-avspeech",
    label: "macOS Built-In Voice (AVSpeechSynthesizer)",
    billing: "local_free",
    recipient: "Local Machine",
    secretSlot: null,
    requiresLocalWeights: false,
    status: "verified",
    notes: "Reversible default on Mac: zero downloads, zero spend, immediate cancellation.",
  },
  "local-neural-tts": {
    id: "local-neural-tts",
    label: "Local Neural TTS (Kokoro / Piper contract)",
    billing: "local_free",
    recipient: "Local Machine",
    secretSlot: null,
    requiresLocalWeights: true,
    status: "unverified_unknown",
    notes: "Replaceable local neural voice contract; RAM footprint and streaming latency unmeasured; no automatic download.",
  },
  "elevenlabs-tts": {
    id: "elevenlabs-tts",
    label: "ElevenLabs Streaming Voice (API key)",
    billing: "api_key",
    recipient: "ElevenLabs API",
    secretSlot: JARVIS2_SECRET_SLOTS.elevenlabsTts,
    requiresLocalWeights: false,
    status: "verified",
    notes: `Cloud voice output using isolated jarvis2-elevenlabs-tts secret slot; never silent fallback. ${JARVIS2_CLOUD_VOICE_BILLING_NOTE}`,
  },
  "openai-tts": {
    id: "openai-tts",
    label: "OpenAI TTS / GPT-Live Voices (API key)",
    billing: "api_key",
    recipient: "OpenAI API (TTS)",
    secretSlot: JARVIS2_SECRET_SLOTS.openaiTts,
    requiresLocalWeights: false,
    status: "verified",
    notes: `Cloud voice output using isolated jarvis2-openai-tts secret slot; never silent fallback. ${JARVIS2_CLOUD_VOICE_BILLING_NOTE}`,
  },
};

const Jarvis2ConsentSchema = Schema.Struct({
  version: Schema.Number,
  recipients: Schema.Array(Schema.String),
  agreedAtMs: Schema.Number,
});
export type Jarvis2Consent = typeof Jarvis2ConsentSchema.Type;

/** The user's explicit Jarvis 2 on/off choice. Absent until they flip the switch. */
const Jarvis2EnabledChoiceSchema = Schema.Literals(["on", "off"]);
export type Jarvis2EnabledChoice = typeof Jarvis2EnabledChoiceSchema.Type;

export const Jarvis2ConfigSchema = Schema.Struct({
  version: Schema.Number,
  previewEnabled: Schema.Boolean,
  modelProvider: Jarvis2ModelProviderIdSchema,
  modelName: Schema.String,
  baseUrl: Schema.NullOr(Schema.String),
  speedMode: Jarvis2SpeedModeSchema,
  speechInput: Jarvis2SpeechInputIdSchema,
  speechModelPath: Schema.NullOr(Schema.String),
  textParser: Jarvis2TextParserIdSchema,
  voiceOutput: Jarvis2VoiceOutputIdSchema,
  voiceName: Schema.NullOr(Schema.String),
  voiceModelPath: Schema.NullOr(Schema.String),
  bypassMode: Jarvis2BypassModeSchema,
  speakReplies: Schema.Boolean,
  halfDuplexEchoSafe: Schema.Boolean,
  allowPaidFallback: Schema.Literal(false),
  consent: Schema.NullOr(Jarvis2ConsentSchema),
  // Additive and optional, so an older build still decodes a file this build wrote.
  //
  // Downgrade: an older build decodes this file, drops the fields it does not know
  // (`enabledChoice`, `enabledChoiceAtMs`, `enabledDefault`, `talkShortcut`, `monthlySpendCapUsd`)
  // and writes the file back without them on its next save. Back on this build, a file without
  // those fields decodes to no explicit on/off choice and a $0 cap, so per-token spending stays
  // off until the owner sets a cap again; the on/off state then follows the saved
  // `previewEnabled` and `version` like any older file.
  enabledChoice: Schema.optional(Jarvis2EnabledChoiceSchema),
  enabledChoiceAtMs: Schema.optional(Schema.Number),
  /**
   * Set while the user has made no on/off choice and the file is not an older saved one: the
   * on/off state keeps following the platform default (on for macOS) after unrelated settings
   * are saved, instead of the saved `previewEnabled`.
   */
  enabledDefault: Schema.optional(Schema.Literal("platform")),
  /** Explicit Jarvis 2 talk shortcut. Absent or null: keep Persi Jarvis's, else the default. */
  talkShortcut: Schema.optional(Schema.NullOr(Schema.String)),
  /** Older config files have no cap: they decode to the default ($0, no per-token calls). */
  monthlySpendCapUsd: Schema.Number.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(JARVIS2_DEFAULT_MONTHLY_SPEND_CAP_USD)),
  ),
});
export type Jarvis2Config = typeof Jarvis2ConfigSchema.Type;

export const Jarvis2ConfigPatchSchema = Schema.Struct({
  previewEnabled: Schema.optional(Schema.Boolean),
  modelProvider: Schema.optional(Jarvis2ModelProviderIdSchema),
  modelName: Schema.optional(Schema.String),
  baseUrl: Schema.optional(Schema.NullOr(Schema.String)),
  speedMode: Schema.optional(Jarvis2SpeedModeSchema),
  speechInput: Schema.optional(Jarvis2SpeechInputIdSchema),
  speechModelPath: Schema.optional(Schema.NullOr(Schema.String)),
  textParser: Schema.optional(Jarvis2TextParserIdSchema),
  voiceOutput: Schema.optional(Jarvis2VoiceOutputIdSchema),
  voiceName: Schema.optional(Schema.NullOr(Schema.String)),
  voiceModelPath: Schema.optional(Schema.NullOr(Schema.String)),
  bypassMode: Schema.optional(Jarvis2BypassModeSchema),
  speakReplies: Schema.optional(Schema.Boolean),
  halfDuplexEchoSafe: Schema.optional(Schema.Boolean),
  agreeRecipients: Schema.optional(Schema.Boolean),
  talkShortcut: Schema.optional(Schema.NullOr(Schema.String)),
  monthlySpendCapUsd: Schema.optional(Schema.Number),
});
export type Jarvis2ConfigPatch = typeof Jarvis2ConfigPatchSchema.Type;

export const JARVIS2_DEFAULT_CONFIG: Jarvis2Config = {
  version: 1,
  previewEnabled: false,
  modelProvider: "machine-chatgpt-codex",
  modelName: JARVIS2_MODEL_CATALOG["machine-chatgpt-codex"].defaultModel,
  baseUrl: null,
  speedMode: "balanced",
  speechInput: "apple-speech",
  speechModelPath: null,
  textParser: "instant-deterministic",
  voiceOutput: "macos-avspeech",
  voiceName: null,
  voiceModelPath: null,
  bypassMode: "modular",
  speakReplies: true,
  halfDuplexEchoSafe: true,
  allowPaidFallback: false,
  consent: null,
  monthlySpendCapUsd: JARVIS2_DEFAULT_MONTHLY_SPEND_CAP_USD,
};

/**
 * Where a `local-openai-compatible` base URL points. Only plain `http(s)` URLs without embedded
 * credentials count: `loopback` (localhost, 127.0.0.0/8, ::1) or `lan` (10/8, 172.16/12,
 * 192.168/16, 169.254/16, fc00::/7, fe80::/10, `*.local`). Anything else is `other` and is treated
 * like a cloud recipient: consent is required and the planner refuses to call it.
 */
export type Jarvis2LocalBaseUrlKind = "loopback" | "lan" | "other";

function ipv4Octets(host: string): readonly number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  return octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255) ? octets : null;
}

export function jarvis2LocalBaseUrlKind(url: string): Jarvis2LocalBaseUrlKind {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return "other";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "other";
  if (parsed.username !== "" || parsed.password !== "") return "other";
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1") return "loopback";
  const v4 = ipv4Octets(host);
  if (v4 !== null) {
    const [a = -1, b = -1] = v4;
    if (a === 127) return "loopback";
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) {
      return "lan";
    }
    return "other";
  }
  if (host.includes(":")) {
    if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) return "lan";
    return "other";
  }
  if (host.endsWith(".local") && host.length > ".local".length) return "lan";
  return "other";
}

/** Recipient named for a local model URL that is neither this Mac nor the local network. */
export function jarvis2CustomEndpointRecipient(url: string): string {
  let host = url.trim();
  try {
    host = new URL(host).host || host;
  } catch {
    // Keep the raw text: the user still sees where it would go.
  }
  return `Custom model server (${host})`;
}

export function jarvis2RecipientsOf(
  config: Pick<
    Jarvis2Config,
    "modelProvider" | "speechInput" | "voiceOutput" | "speakReplies" | "bypassMode"
  > &
    Partial<Pick<Jarvis2Config, "baseUrl">>,
): readonly string[] {
  const seen = new Set<string>();
  const add = (recipient: string) => {
    if (recipient !== "Local Machine") seen.add(recipient);
  };
  add(JARVIS2_MODEL_CATALOG[config.modelProvider].recipient);
  if (
    config.modelProvider === "local-openai-compatible" &&
    typeof config.baseUrl === "string" &&
    jarvis2LocalBaseUrlKind(config.baseUrl) === "other"
  ) {
    add(jarvis2CustomEndpointRecipient(config.baseUrl));
  }
  add(JARVIS2_SPEECH_INPUT_CATALOG[config.speechInput].recipient);
  if (config.speakReplies) {
    add(JARVIS2_VOICE_OUTPUT_CATALOG[config.voiceOutput].recipient);
  }
  if (config.bypassMode === "openai-live-1.2") {
    add("OpenAI API (GPT-Live 1.2)");
  }
  return [...seen].sort();
}

export function jarvis2ConsentValid(config: Jarvis2Config): boolean {
  const needed = jarvis2RecipientsOf(config);
  if (needed.length === 0) return true;
  if (config.consent === null || config.consent.version !== JARVIS2_CONSENT_VERSION) {
    return false;
  }
  const agreed = new Set(config.consent.recipients);
  return needed.every((recipient) => agreed.has(recipient));
}

export type Jarvis2PatchResult =
  | { readonly ok: true; readonly config: Jarvis2Config; readonly warnings: readonly string[] }
  | {
      readonly ok: false;
      readonly code:
        | "blocked_tos"
        | "invalid_base_url"
        | "invalid_bypass"
        | "invalid_shortcut"
        | "invalid_spend_cap"
        | "storage_write_failed";
      readonly message: string;
    };

function isAllowedLocalBaseUrl(url: string): boolean {
  return jarvis2LocalBaseUrlKind(url) !== "other";
}

/**
 * Turns Jarvis 2 off and records the explicit choice, changing nothing else. Always succeeds, so
 * "Use classic Persi Jarvis" works even when a stored value would fail today's validation.
 */
export function applyJarvis2DisablePatch(current: Jarvis2Config, nowMs: number): Jarvis2PatchResult {
  const { enabledDefault: _dropped, ...rest } = current;
  return {
    ok: true,
    config: {
      ...rest,
      version: current.version + 1,
      previewEnabled: false,
      enabledChoice: "off",
      enabledChoiceAtMs: nowMs,
    },
    warnings: [],
  };
}

export function applyJarvis2ConfigPatch(
  current: Jarvis2Config,
  patch: Jarvis2ConfigPatch,
  nowMs: number,
): Jarvis2PatchResult {
  const result = applyJarvis2ConfigPatchChecked(current, patch, nowMs);
  // Turning off never fails on another value: the rollback to classic must always be possible.
  if (!result.ok && patch.previewEnabled === false) {
    const off = applyJarvis2DisablePatch(current, nowMs);
    return off.ok
      ? {
          ...off,
          warnings: [`Persi Jarvis is off. The other changes were not saved: ${result.message}`],
        }
      : off;
  }
  return result;
}

function applyJarvis2ConfigPatchChecked(
  current: Jarvis2Config,
  patch: Jarvis2ConfigPatch,
  nowMs: number,
): Jarvis2PatchResult {
  const nextProvider = patch.modelProvider ?? current.modelProvider;
  if (nextProvider === "claude-code-subscription") {
    return {
      ok: false,
      code: "blocked_tos",
      message: JARVIS2_MODEL_CATALOG["claude-code-subscription"].notes,
    };
  }

  const nextBypass = patch.bypassMode ?? current.bypassMode;
  if (nextBypass === "openai-live-1.2" && nextProvider !== "openai-api") {
    return {
      ok: false,
      code: "invalid_bypass",
      message: "gpt-live-1.2 speech-to-speech bypass requires openai-api (separate API key).",
    };
  }

  const nextBaseUrl = patch.baseUrl !== undefined ? patch.baseUrl : current.baseUrl;
  if (nextProvider === "local-openai-compatible" && nextBaseUrl !== null && !isAllowedLocalBaseUrl(nextBaseUrl)) {
    return {
      ok: false,
      code: "invalid_base_url",
      message: "The local model address must be on this Mac (localhost, 127.0.0.1, [::1]) or your local network (10.x, 172.16-31.x, 192.168.x, .local), with no user name or password in it.",
    };
  }

  const nextTalkShortcut =
    patch.talkShortcut !== undefined
      ? patch.talkShortcut === null
        ? null
        : patch.talkShortcut.trim()
      : current.talkShortcut;
  if (
    patch.talkShortcut !== undefined &&
    nextTalkShortcut !== null &&
    nextTalkShortcut !== undefined &&
    !isJarvis2ShortcutShape(nextTalkShortcut)
  ) {
    return {
      ok: false,
      code: "invalid_shortcut",
      message: "The talk shortcut needs at least one modifier key and one other key, like Control+Alt+H.",
    };
  }
  const nextCap = patch.monthlySpendCapUsd ?? current.monthlySpendCapUsd;
  if (!Number.isFinite(nextCap) || nextCap < 0 || nextCap > JARVIS2_MAX_MONTHLY_SPEND_CAP_USD) {
    return {
      ok: false,
      code: "invalid_spend_cap",
      message: `The monthly spend cap must be between $0 and $${JARVIS2_MAX_MONTHLY_SPEND_CAP_USD}. Use $0 to send no per-token planner calls.`,
    };
  }

  const providerChanged = nextProvider !== current.modelProvider;
  const nextModelName =
    patch.modelName !== undefined
      ? patch.modelName.trim() || JARVIS2_MODEL_CATALOG[nextProvider].defaultModel
      : providerChanged
        ? JARVIS2_MODEL_CATALOG[nextProvider].defaultModel
        : current.modelName;

  const candidate: Jarvis2Config = {
    version: current.version + 1,
    previewEnabled: patch.previewEnabled ?? current.previewEnabled,
    modelProvider: nextProvider,
    modelName: nextModelName,
    baseUrl: nextBaseUrl,
    speedMode: patch.speedMode ?? current.speedMode,
    speechInput: patch.speechInput ?? current.speechInput,
    speechModelPath:
      patch.speechModelPath !== undefined ? patch.speechModelPath : current.speechModelPath,
    textParser: patch.textParser ?? current.textParser,
    voiceOutput: patch.voiceOutput ?? current.voiceOutput,
    voiceName: patch.voiceName !== undefined ? patch.voiceName : current.voiceName,
    voiceModelPath:
      patch.voiceModelPath !== undefined ? patch.voiceModelPath : current.voiceModelPath,
    bypassMode: nextBypass,
    speakReplies: patch.speakReplies ?? current.speakReplies,
    halfDuplexEchoSafe: patch.halfDuplexEchoSafe ?? current.halfDuplexEchoSafe,
    allowPaidFallback: false,
    consent: current.consent,
    ...(patch.previewEnabled !== undefined
      ? {
          enabledChoice: patch.previewEnabled ? ("on" as const) : ("off" as const),
          enabledChoiceAtMs: nowMs,
        }
      : {
          ...(current.enabledChoice !== undefined ? { enabledChoice: current.enabledChoice } : {}),
          ...(current.enabledChoiceAtMs !== undefined
            ? { enabledChoiceAtMs: current.enabledChoiceAtMs }
            : {}),
          ...(current.enabledDefault !== undefined ? { enabledDefault: current.enabledDefault } : {}),
        }),
    ...(nextTalkShortcut !== undefined ? { talkShortcut: nextTalkShortcut } : {}),
    monthlySpendCapUsd: Math.round(nextCap * 100) / 100,
  };

  const prevRecipients = jarvis2RecipientsOf(current).join("|");
  const nextRecipients = jarvis2RecipientsOf(candidate);
  const recipientsChanged = prevRecipients !== nextRecipients.join("|");

  const finalConsent: Jarvis2Consent | null = patch.agreeRecipients
    ? {
        version: JARVIS2_CONSENT_VERSION,
        recipients: [...nextRecipients],
        agreedAtMs: nowMs,
      }
    : recipientsChanged
      ? null
      : current.consent;

  const warnings: string[] = [];
  if (candidate.speedMode === "ultra-fast") {
    const cap = JARVIS2_MODEL_CATALOG[candidate.modelProvider].ultraFastMode;
    if (cap === "unverified_unknown") {
      warnings.push(
        `Ultra-fast capability for ${candidate.modelProvider} is unverified_unknown; Skydive's private GPT-6.1 Terra video engine has no third-party API.`,
      );
    }
  }
  if (candidate.speechInput === "parakeet-local" && candidate.speechModelPath === null) {
    warnings.push(
      "Parakeet uses the model Classic Persi Jarvis downloads (Settings > Persi Jarvis). Persi Jarvis does not download it; when it is missing or fails its checksum, the microphone stays off.",
    );
  }
  if (candidate.voiceOutput === "local-neural-tts" && candidate.voiceModelPath === null) {
    warnings.push(
      "Local neural TTS weights path is not set; local build does not download TTS weights automatically.",
    );
  }

  return {
    ok: true,
    config: { ...candidate, consent: finalConsent },
    warnings,
  };
}

/** Persi Jarvis's default talk shortcut (`LIVE_AGENT_DEFAULT_SHORTCUT`), repeated without importing it. */
export const JARVIS2_DEFAULT_TALK_SHORTCUT = "Control+Alt+H";
/** Persi Jarvis's settings file in the same state folder. Jarvis 2 only ever reads it. */
export const JARVIS2_PERSI_JARVIS_CONFIG_FILE = "live-agent.json";

export type Jarvis2TalkShortcutSource = "jarvis2" | "persi-jarvis" | "default";

export interface Jarvis2PersiJarvisShortcut {
  readonly enabled: boolean;
  /** The saved chord; null when the file has none, which Persi Jarvis reads as its default. */
  readonly shortcut: string | null;
}

export interface Jarvis2TalkShortcutPreference {
  readonly accelerator: string;
  readonly source: Jarvis2TalkShortcutSource;
  /** Persi Jarvis's own switch and chord, read from its file; null when the file is missing or damaged. */
  readonly persiJarvis: Jarvis2PersiJarvisShortcut | null;
}

const SHORTCUT_MODIFIERS = new Set([
  "command",
  "cmd",
  "control",
  "ctrl",
  "commandorcontrol",
  "cmdorctrl",
  "alt",
  "option",
  "shift",
  "super",
  "meta",
]);

/** A chord shape the app could register: one or more modifiers, then exactly one key. */
export function isJarvis2ShortcutShape(accelerator: string): boolean {
  if (accelerator.length === 0 || accelerator.length > 64) return false;
  const parts = accelerator.split("+");
  const key = parts.pop();
  if (key === undefined || key.length === 0 || parts.length === 0) return false;
  if (SHORTCUT_MODIFIERS.has(key.toLowerCase())) return false;
  const seen = new Set<string>();
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (!SHORTCUT_MODIFIERS.has(lower) || seen.has(lower)) return false;
    seen.add(lower);
  }
  return /^[A-Za-z0-9]$|^F([1-9]|1[0-9]|2[0-4])$|^(Space|Tab|Enter|Return|Escape|Esc|Up|Down|Left|Right|Home|End|PageUp|PageDown|Delete|Backspace|Insert|Plus|[-=,./;'`\\[\]])$/i.test(
    key,
  );
}

/**
 * Persi Jarvis's switch and talk shortcut from the text of its settings file, or null when the
 * text is missing or damaged. Only these two fields are read; nothing is ever written back.
 */
export function parsePersiJarvisShortcut(text: string | null): Jarvis2PersiJarvisShortcut | null {
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const fields = parsed as { readonly enabled?: unknown; readonly shortcut?: unknown };
  const shortcut =
    typeof fields.shortcut === "string" && isJarvis2ShortcutShape(fields.shortcut)
      ? fields.shortcut
      : null;
  return { enabled: fields.enabled === true, shortcut };
}

/** The chord Persi Jarvis holds while it is on, or null while it is off. */
export function persiJarvisHeldShortcut(persiJarvis: Jarvis2PersiJarvisShortcut | null): string | null {
  if (persiJarvis === null || !persiJarvis.enabled) return null;
  return persiJarvis.shortcut ?? JARVIS2_DEFAULT_TALK_SHORTCUT;
}

/**
 * The talk shortcut Jarvis 2 asks for: its own explicit setting, else the one the user already
 * has in Persi Jarvis, else the Persi Jarvis default.
 */
export function resolveJarvis2TalkShortcut(
  config: Pick<Jarvis2Config, "talkShortcut">,
  persiJarvis: Jarvis2PersiJarvisShortcut | null,
): Jarvis2TalkShortcutPreference {
  const explicit = config.talkShortcut;
  if (typeof explicit === "string" && isJarvis2ShortcutShape(explicit)) {
    return { accelerator: explicit, source: "jarvis2", persiJarvis };
  }
  if (persiJarvis?.shortcut != null) {
    return { accelerator: persiJarvis.shortcut, source: "persi-jarvis", persiJarvis };
  }
  return { accelerator: JARVIS2_DEFAULT_TALK_SHORTCUT, source: "default", persiJarvis };
}

/** Lines kept in `jarvis2-timings.jsonl`; older lines are trimmed away on write. */
export const JARVIS2_TIMINGS_MAX_LINES = 2000;

/** One action of a turn: its id and kind as the planner named them, the gate's decision, ms. */
export interface Jarvis2ActionTiming {
  readonly id: string;
  readonly kind: string;
  readonly decision: string;
  readonly ok: boolean;
  readonly classifyMs: number;
  readonly executeMs: number;
}

/**
 * One turn's stage durations. Holds no screenshot, transcript, reply, app name, window title,
 * label, typed text or coordinates: only ids, kinds, decisions and milliseconds.
 */
export interface Jarvis2TurnTimingRecord {
  readonly v: 1;
  readonly atMs: number;
  readonly turnId: string;
  readonly status: string;
  readonly captureMs: number;
  readonly plannerMs: number;
  readonly totalMs: number;
  /** First partial transcript to the final one, when the turn came from the microphone. */
  readonly speechMs: number | null;
  readonly actions: readonly Jarvis2ActionTiming[];
}

const TIMING_TOKEN = /^[a-z][a-z0-9_]{0,39}$/;
const TIMING_ID = /^[A-Za-z0-9_-]{1,32}$/;
const MAX_TIMING_ACTIONS = 64;
const MAX_STAGE_MS = 3_600_000;

function stageMs(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return Math.min(MAX_STAGE_MS, Math.max(0, Math.round(raw)));
}

/**
 * Rebuilds a timing record field by field from untrusted input, keeping only the allowlisted
 * fields. Any free-text field that is not a short token or id is replaced, never copied, so no
 * content can reach the timings file. Null when the record is unusable.
 */
export function sanitizeJarvis2TimingRecord(
  raw: unknown,
  nowMs: number,
): Jarvis2TurnTimingRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const totalMs = stageMs(r.totalMs);
  if (totalMs === null) return null;
  const status = typeof r.status === "string" && TIMING_TOKEN.test(r.status) ? r.status : "other";
  const turnId = typeof r.turnId === "string" && TIMING_ID.test(r.turnId) ? r.turnId : "turn";
  const actions: Jarvis2ActionTiming[] = [];
  if (Array.isArray(r.actions)) {
    for (const [index, item] of r.actions.slice(0, MAX_TIMING_ACTIONS).entries()) {
      if (typeof item !== "object" || item === null) continue;
      const a = item as Record<string, unknown>;
      actions.push({
        id: typeof a.id === "string" && TIMING_ID.test(a.id) ? a.id : `a${index + 1}`,
        kind: typeof a.kind === "string" && TIMING_TOKEN.test(a.kind) ? a.kind : "other",
        decision:
          typeof a.decision === "string" && TIMING_TOKEN.test(a.decision) ? a.decision : "other",
        ok: a.ok === true,
        classifyMs: stageMs(a.classifyMs) ?? 0,
        executeMs: stageMs(a.executeMs) ?? 0,
      });
    }
  }
  return {
    v: 1,
    atMs: Math.round(nowMs),
    turnId,
    status,
    captureMs: stageMs(r.captureMs) ?? 0,
    plannerMs: stageMs(r.plannerMs) ?? 0,
    totalMs,
    speechMs: stageMs(r.speechMs),
    actions,
  };
}

export interface Jarvis2StageSummary {
  readonly count: number;
  readonly p50Ms: number;
  readonly p90Ms: number;
}

export type Jarvis2TimingStage =
  | "speech"
  | "capture"
  | "planner"
  | "classify"
  | "action"
  | "total";

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil(p * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))]!;
}

/**
 * p50 and p90 per stage (nearest rank). Capture and planner count only turns that reached them
 * (non-zero); classify and action count every recorded action.
 */
export function summarizeJarvis2Timings(
  records: readonly Jarvis2TurnTimingRecord[],
): Readonly<Record<Jarvis2TimingStage, Jarvis2StageSummary>> {
  const buckets: Record<Jarvis2TimingStage, number[]> = {
    speech: [],
    capture: [],
    planner: [],
    classify: [],
    action: [],
    total: [],
  };
  for (const record of records) {
    buckets.total.push(record.totalMs);
    if (record.captureMs > 0) buckets.capture.push(record.captureMs);
    if (record.plannerMs > 0) buckets.planner.push(record.plannerMs);
    if (record.speechMs !== null) buckets.speech.push(record.speechMs);
    for (const action of record.actions) {
      buckets.classify.push(action.classifyMs);
      buckets.action.push(action.executeMs);
    }
  }
  const out = {} as Record<Jarvis2TimingStage, Jarvis2StageSummary>;
  for (const stage of Object.keys(buckets) as Jarvis2TimingStage[]) {
    const sorted = [...buckets[stage]].sort((a, b) => a - b);
    out[stage] = {
      count: sorted.length,
      p50Ms: percentile(sorted, 0.5),
      p90Ms: percentile(sorted, 0.9),
    };
  }
  return out;
}
