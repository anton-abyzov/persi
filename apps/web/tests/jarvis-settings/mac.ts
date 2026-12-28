// No desktop, microphone, secrets or service. Both builds use the same saved values.
import type { DesktopJarvis2Bridge } from "@specweave-studio/contracts";
import {
  JARVIS2_DEFAULT_CONFIG,
  JARVIS2_MODEL_CATALOG,
  JARVIS2_SECRET_SLOTS,
} from "@specweave-studio/shared/jarvis2/protocol";

export function macFixture(state: string, calls: string[]): DesktopJarvis2Bridge {
  const on = state !== "classic";
  const savedKeys = state === "saved-keys";
  const paid = state === "paid" || savedKeys;
  const ok = (value: unknown) => ({ ok: true as const, value });
  const action = (name: string) => async () => {
    calls.push(name);
    return ok({});
  };
  return {
    getConfig: async () =>
      ok({
        config: {
          ...JARVIS2_DEFAULT_CONFIG,
          version: 3,
          previewEnabled: on,
          ...(paid
            ? {
                modelProvider: "openai-api",
                modelName: JARVIS2_MODEL_CATALOG["openai-api"].defaultModel,
                voiceOutput: "openai-tts",
              }
            : {}),
          ...(savedKeys ? { speechInput: "openai-transcribe" } : {}),
        },
        keys: savedKeys
          ? {
              [JARVIS2_SECRET_SLOTS.openaiApi]: true,
              [JARVIS2_SECRET_SLOTS.openaiTranscribe]: true,
              [JARVIS2_SECRET_SLOTS.openaiTts]: true,
            }
          : {},
        consentValid: state !== "not-agreed",
        recipients: ["OpenAI (ChatGPT Plan)"],
        talkShortcut: { accelerator: "Control+Alt+H", source: "default" },
        timings: { total: { count: 6, p50Ms: 380, p90Ms: 620 } },
      }),
    status: async () =>
      ok({
        enabled: on,
        previewEnabled: on,
        running: state === "running",
        talkShortcut: { state: on ? "active" : "off" },
      }),
    permissions: async () => {
      if (!on) calls.push("permissions while off");
      return ok({
        accessibility: "granted",
        screenRecording: "granted",
        microphone: state === "no-voice" ? "denied" : "granted",
        speechRecognition: "granted",
      });
    },
    capabilities: async () => ok({}),
    saveConfig: action("save"),
    setKey: action("key"),
    start: action("start"),
    stop: action("stop"),
    runTurn: action("run"),
    approveAction: action("approval"),
    onEvent: () => () => {},
  };
}
