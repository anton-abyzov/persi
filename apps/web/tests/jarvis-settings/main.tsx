// Settings > Persi Jarvis as a whole page, over an in-memory bridge. Query:
//   ?state=<a key of STATES>&theme=light|dark
// Every save is kept in window.__jarvisSaves, so a check can say that opening the page or Advanced
// saved nothing. Nothing here starts a session, uses a microphone or reaches a service.
import {
  LIVE_AGENT_CONSENT_VERSION,
  LIVE_AGENT_DEFAULT_CONFIG,
  LIVE_AGENT_SHARE_SCREEN,
  type LiveAgentConfig,
  type LiveAgentConfigPatch,
  type LiveAgentPermissionReport,
  type LiveAgentStatus,
} from "@specweave-studio/shared/liveAgent/protocol";
import { createRoot } from "react-dom/client";
import { LiveAgentSettings } from "../../src/components/settings/LiveAgentSettings";
import type { HandsBridge } from "../../src/components/settings/liveAgentBridge";
import { JarvisSettingsSections } from "../../src/components/settings/JarvisSettingsSections";
import { isLocale, setLocalePreference, whenLocaleReady } from "../../src/i18n/locale";
import { macFixture } from "./mac";
import "./fixture.css";

declare global {
  interface Window {
    __jarvis2Calls: string[];
    __jarvisSaves: LiveAgentConfigPatch[];
  }
}
window.__jarvisSaves = [];
window.__jarvis2Calls = [];

const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");

const base: LiveAgentConfig = {
  ...LIVE_AGENT_DEFAULT_CONFIG,
  version: 3,
  enabled: true,
  provider: "codex-plan",
  model: "gpt-6.1-terra",
  decider: "planner",
};
const agreed = {
  recipients: ["OpenAI"],
  version: LIVE_AGENT_CONSENT_VERSION,
  share: LIVE_AGENT_SHARE_SCREEN,
};
const live = {
  speechBackend: "openai-live",
  hasSpeechKey: true,
  consent: { ...agreed, recipients: ["OpenAI", "OpenAI GPT-Live"], audio: ["OpenAI GPT-Live"] },
} as const;
const STATES: Record<
  string,
  {
    config: LiveAgentConfig;
    screen?: "missing";
    microphone?: "denied";
    reason?: "no_model" | "codex_unavailable";
    plan?: { state: string; resetsAtMs?: number };
  }
> = {
  ready: { config: { ...base, consent: agreed } },
  // GPT-Live saved with Speak replies off: this Mac hears and no paid session opens.
  "live-quiet": { config: { ...base, ...live } },
  "live-speaks": { config: { ...base, ...live, speak: true } },
  "not-agreed": { config: base },
  // The service still says ready in both: only the plan check knows.
  signed_out: { config: { ...base, consent: agreed }, plan: { state: "signed_out" } },
  limit_reached: {
    config: { ...base, consent: agreed },
    plan: { state: "limit_reached", resetsAtMs: new Date(2026, 11, 26, 18, 0).getTime() },
  },
  "no-voice": { config: { ...base, consent: agreed }, microphone: "denied" },
  "no-access": { config: { ...base, consent: agreed }, screen: "missing" },
  "needs-setup": { config: { ...base, model: "", consent: agreed }, reason: "no_model" },
  off: { config: { ...LIVE_AGENT_DEFAULT_CONFIG, enabled: false } },
};
const state = params.get("state") ?? "ready";
const picked = STATES[state] ?? STATES.ready!;

let config = picked.config;
const status = (): LiveAgentStatus => ({
  enabled: config.enabled,
  ready: config.enabled && picked.reason === undefined,
  ...(config.enabled
    ? picked.reason
      ? { reason: picked.reason }
      : {}
    : { reason: "disabled" as const }),
  provider: config.provider,
  model: config.model,
  mode: config.mode,
  decider: config.decider,
  recipients: ["OpenAI", ...(config.speechBackend === "openai-live" ? ["OpenAI GPT-Live"] : [])],
  spentUsd: 0,
  capUsd: config.capUsd,
  session: null,
});
const report = (): LiveAgentPermissionReport => ({
  permissions: {
    microphone: picked.microphone ?? "granted",
    speech: "granted",
    screen: picked.screen ?? "granted",
    accessibility: "granted",
    inputMonitoring: "granted",
  },
  required: ["screen", "accessibility"],
  ready: picked.screen === undefined,
  modes: ["act"],
});
const planModel = (
  id: string,
  label: string,
  result: string,
  faster: boolean,
  ultrafast: boolean,
) => ({ id, label, result, note: "Works with screen pictures.", faster, ultrafast });
const plan = {
  state: "ready",
  sentence: "Your ChatGPT plan is ready.",
  next: "",
  action: "none",
  model: "gpt-6.1-terra",
  effort: null,
  version: "0.177.3",
  resetsAtMs: null,
  checkedAtMs: 1,
  tier: "faster",
  models: [
    planModel("gpt-6.1-terra", "GPT-6.1 Terra", "tested", true, false),
    planModel("gpt-6.2-sol", "GPT-6.2 Sol", "recommended", true, true),
    planModel("gpt-6.3-astra", "GPT-6.3 Astra", "tested", false, false),
  ],
  ...picked.plan,
};
const bridge: HandsBridge = {
  getConfig: async () => ({ ok: true, value: config }),
  saveConfig: async (patch) => {
    window.__jarvisSaves.push(patch);
    const {
      apiKey: _a,
      speechApiKey: _s,
      decisionsApiKey: _d,
      expectedVersion: _e,
      ...rest
    } = patch;
    config = { ...config, ...(rest as Partial<LiveAgentConfig>), version: config.version + 1 };
    return { ok: true, value: config };
  },
  status: async () => ({ ok: true, value: status() }),
  permissions: async () => ({ ok: true, value: report() }),
  permissionAction: async () => ({ ok: true, value: report() }),
  shareableApps: async () => ({ ok: true, value: [] }),
  start: async () => ({ ok: true, value: { state: "started" } }),
  planStatus: async () => ({ ok: true, value: plan }),
  planChoose: async () => ({ ok: true, value: plan }),
  planVoiceCheck: async () => ({
    ok: true,
    value: { state: "needed", version: null, checkedAtMs: null },
  }),
};
Object.assign(window, { desktopBridge: { liveAgent: bridge } });

const language = params.get("lang");
if (isLocale(language)) {
  setLocalePreference(language);
  await whenLocaleReady();
}
const renderClassic = (alongsideJarvis2: boolean) => (
  <LiveAgentSettings onThisMac platform="macos" alongsideJarvis2={alongsideJarvis2} />
);
createRoot(document.getElementById("root")!).render(
  <main className="mx-auto max-w-3xl p-6" data-state={state}>
    {params.has("both") ? (
      <div className="flex min-w-0 flex-col gap-8">
        <JarvisSettingsSections
          onThisMac
          bridgeOverride={macFixture(state, window.__jarvis2Calls)}
          clientPlatformOverride="darwin"
          renderClassic={renderClassic}
        />
      </div>
    ) : (
      renderClassic(false)
    )}
  </main>,
);
