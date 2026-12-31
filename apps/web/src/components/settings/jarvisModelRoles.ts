import {
  LIVE_AGENT_PLAN_DEFAULT_MODEL,
  planModelStepMs,
  planModelTest,
} from "@specweave-studio/shared/liveAgent/planStatus";
import {
  LIVE_AGENT_CLOUD_SPEECH,
  LIVE_AGENT_CLOUD_SPEECH_USD_PER_MINUTE,
  LIVE_AGENT_LIVE_USD_PER_MINUTE,
  LIVE_AGENT_LIVE_VOICE,
  LIVE_AGENT_PLAN_VOICE,
  LIVE_AGENT_RECOMMENDED_MODEL,
  LIVE_AGENT_VISION_MODELS,
  STEP_TIME_PHRASE,
  speechBackendOf,
  stepSeconds,
  type LiveAgentConfig,
  type LiveAgentPlatform,
  type LiveAgentProvider,
  type LiveAgentSpeechBackend,
} from "@specweave-studio/shared/liveAgent/protocol";
import { friendlyModel } from "./liveAgentDeciderText";
import { hasSpeechKey } from "./jarvisSpeech";

type Tx = (phrase: string, values?: Record<string, string>) => string;

/** The three jobs of Persi Jarvis, in the order Settings shows them. */
export const JARVIS_JOBS = ["plans", "hears", "speaks"] as const;
export type JarvisJob = (typeof JARVIS_JOBS)[number];

/** Who pays for a job as it is set now. */
export type JarvisPayer =
  | "chatgpt-plan"
  | "openai-key"
  | "anthropic-key"
  | "own-server"
  | "this-mac"
  | "nobody";

/**
 * A mark is read inside its job. `recommended` is given only to the planning model Persi
 * recommends. `default` is the choice a new setup starts with; it is never called recommended.
 */
export type JarvisMark = "recommended" | "default" | null;

export interface JarvisJobRow {
  readonly job: JarvisJob;
  readonly label: string;
  readonly role: string;
  /** The model or engine in use, in plain words. */
  readonly value: string;
  readonly payer: JarvisPayer;
  readonly mark: JarvisMark;
  /** One short sentence on why, from what Persi has verified. */
  readonly why: string;
}

const JOB_TEXT: Readonly<Record<JarvisJob, { readonly label: string; readonly role: string }>> = {
  plans: { label: "Plans and acts", role: "Looks at your screen and picks each step" },
  hears: { label: "Hears you", role: "Turns your speech into text" },
  speaks: { label: "Speaks", role: "Reads replies aloud" },
};

const PLANNER_PAYER: Readonly<Record<LiveAgentProvider, JarvisPayer>> = {
  "codex-plan": "chatgpt-plan",
  openai: "openai-key",
  anthropic: "anthropic-key",
  "openai-compatible": "own-server",
};

/**
 * How Persi Jarvis hears you, one entry per speech backend. A new way to hear you is one more
 * entry here (and one more id in `LIVE_AGENT_SPEECH_BACKENDS`).
 */
const HEARS: {
  readonly [backend in LiveAgentSpeechBackend]: {
    readonly value: string;
    readonly payer: JarvisPayer;
    readonly mark: JarvisMark;
    readonly why: string;
  };
} = {
  apple: {
    value: "Apple speech on this Mac",
    payer: "this-mac",
    mark: "default",
    why: "Free, and your audio never leaves this Mac.",
  },
  "openai-realtime": {
    value: "OpenAI transcription (GPT-Live Transcribe)",
    payer: "openai-key",
    mark: null,
    why: "Paid with your OpenAI API key, {price} a minute. A ChatGPT plan does not cover it.",
  },
  "openai-live": {
    value: "OpenAI GPT-Live voice",
    payer: "openai-key",
    mark: null,
    why: "Paid with your OpenAI API key, {price} a minute while open. A ChatGPT plan does not cover it.",
  },
  "chatgpt-voice": {
    value: "ChatGPT voice, on your ChatGPT plan",
    payer: "chatgpt-plan",
    mark: null,
    why: "Uses your ChatGPT plan's voice allowance, not an API key.",
  },
  "parakeet-v3": {
    value: "Local speech model on this Mac",
    payer: "this-mac",
    mark: null,
    why: "Free, and your audio never leaves this Mac.",
  },
};

/**
 * What changes on Windows (design 10): the local speech model is the on-device default there, and
 * spoken replies use the Windows voice. Every other backend reads as on the Mac.
 */
const HEARS_ON_WINDOWS: Partial<Record<LiveAgentSpeechBackend, (typeof HEARS)["apple"]>> = {
  "parakeet-v3": {
    value: "Local speech model on this PC",
    payer: "this-mac",
    mark: "default",
    why: "Free, and your audio never leaves this PC.",
  },
};

/**
 * The three jobs as they are set in this config. `planner` is the planning model's text as
 * Settings shows it ("GPT-6.1 Terra on your ChatGPT plan"). `cloud` and `local` are the same
 * flags `speechBackendOf` takes in Settings, so the hearing row names what really runs: OpenAI
 * speech without a usable key, and GPT-Live with Speak replies off, run on this Mac. `platform` is
 * the helper's: on Windows the on-device choice is the local speech model and replies use the
 * Windows voice.
 */
export function jarvisModelRoles(
  config: Pick<
    LiveAgentConfig,
    | "provider"
    | "model"
    | "hasKey"
    | "hasSpeechKey"
    | "speechKeyFrom"
    | "hasDecisionsKey"
    | "hasEarlierOpenAIKey"
    | "speechBackend"
    | "speak"
  >,
  options: {
    readonly planner?: string;
    readonly cloud?: boolean;
    readonly local?: boolean;
    readonly live?: boolean;
    readonly plan?: boolean;
    readonly platform?: LiveAgentPlatform;
  },
  tx: Tx,
): readonly JarvisJobRow[] {
  const platform = options.platform ?? "macos";
  const onWindows = platform === "windows";
  const onPlan = config.provider === "codex-plan";
  const recommendedId = onPlan ? LIVE_AGENT_PLAN_DEFAULT_MODEL : LIVE_AGENT_RECOMMENDED_MODEL;
  const recommendedModel = config.model === recommendedId;
  // Marked only on the routes Persi tested it on; on a server of your own it is not the preset.
  const recommended = recommendedModel && (onPlan || config.provider === "openai");
  const planRecommendedNote = tx(planModelTest(LIVE_AGENT_PLAN_DEFAULT_MODEL).note);
  const planRecommendedStepMs = planModelStepMs(LIVE_AGENT_PLAN_DEFAULT_MODEL);
  const apiRecommendedStepMs =
    LIVE_AGENT_VISION_MODELS.find((m) => m.value === LIVE_AGENT_RECOMMENDED_MODEL)?.stepMs ?? null;
  const stepMs = onPlan ? planRecommendedStepMs : apiRecommendedStepMs;
  const stepNote =
    stepMs === null ? "" : ` ${tx(STEP_TIME_PHRASE, { seconds: stepSeconds(stepMs) })}`;
  const plansWhy = onPlan
    ? recommended
      ? `${tx("This job must see your screen and act.")} ${planRecommendedNote}${stepNote}`
      : `${tx("This job must see your screen and act. {model} is recommended for it.", {
          model: friendlyModel(LIVE_AGENT_PLAN_DEFAULT_MODEL),
        })} ${planRecommendedNote}${stepNote}`
    : recommended
      ? `${tx("This job must see your screen and act.")}${stepNote}`
      : recommendedModel
        ? tx("This job must see your screen and act.")
        : `${tx("This job must see your screen and act. {model} is recommended for it.", {
            model: friendlyModel(LIVE_AGENT_RECOMMENDED_MODEL),
          })}${stepNote}`;
  const chosen = speechBackendOf(
    config,
    options.cloud ?? LIVE_AGENT_CLOUD_SPEECH,
    options.local,
    options.live ?? LIVE_AGENT_LIVE_VOICE,
    options.plan ?? LIVE_AGENT_PLAN_VOICE,
    platform,
  );
  // OpenAI speech without a usable key hears on the machine itself: Apple speech on a Mac, the
  // local speech model on a PC. So does GPT-Live while Speak replies is off: no session opens.
  const backend: LiveAgentSpeechBackend =
    (chosen === "openai-live" && !config.speak) ||
    ((chosen === "openai-realtime" || chosen === "openai-live") && !hasSpeechKey(config))
      ? onWindows
        ? "parakeet-v3"
        : "apple"
      : chosen;
  const hears = (onWindows ? HEARS_ON_WINDOWS[backend] : undefined) ?? HEARS[backend];
  const job = (id: JarvisJob) => ({
    job: id,
    label: tx(JOB_TEXT[id].label),
    role: tx(JOB_TEXT[id].role),
  });
  return [
    {
      ...job("plans"),
      value: options.planner ?? (config.model ? friendlyModel(config.model) : tx("Not chosen yet")),
      payer: PLANNER_PAYER[config.provider],
      mark: recommended ? "recommended" : null,
      why: plansWhy,
    },
    {
      ...job("hears"),
      value: tx(hears.value),
      payer: hears.payer,
      mark: hears.mark,
      why: tx(hears.why, {
        price:
          backend === "openai-live"
            ? `$${LIVE_AGENT_LIVE_USD_PER_MINUTE.toFixed(2)}`
            : `$${LIVE_AGENT_CLOUD_SPEECH_USD_PER_MINUTE.toFixed(3)}`,
      }),
    },
    config.speak
      ? backend === "openai-live"
        ? {
            ...job("speaks"),
            value: tx("OpenAI GPT-Live voice"),
            payer: "openai-key",
            mark: null,
            why: tx("Included in your GPT-Live voice session, with your Mac voice as backup."),
          }
        : onWindows
          ? {
              ...job("speaks"),
              value: tx("The Windows voice"),
              payer: "this-mac",
              mark: null,
              why: tx("Free, and it runs on this PC."),
            }
          : {
              ...job("speaks"),
              value: tx("Your Mac voice"),
              payer: "this-mac",
              mark: null,
              why: tx("Free, and it runs on this Mac."),
            }
      : {
          ...job("speaks"),
          value: tx("Off"),
          payer: "nobody",
          mark: "default",
          why: tx("Replies stay as text."),
        },
  ];
}
