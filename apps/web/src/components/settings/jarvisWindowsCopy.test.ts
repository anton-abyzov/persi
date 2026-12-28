import {
  LIVE_AGENT_DEFAULT_CONFIG,
  LIVE_AGENT_STATUS_REASONS,
  type LiveAgentConfig,
} from "@specweave-studio/shared/liveAgent/protocol";
import type { LiveAgentPlanStatus } from "@specweave-studio/shared/liveAgent/planStatus";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { hearingCheckCopy } from "./AskPersiHearingCheck";
import { planText } from "./AskPersiPlan";
import { setupSummary } from "./askPersiSummary";
import { jarvisModelRoles } from "./jarvisModelRoles";
import { statusReasonText } from "./LiveAgentSettings";
import { liveVoiceFallback, planVoiceFallback, speechKeySource } from "./jarvisSpeech";
import { liveAgentErrorText, liveAgentSettingsOpenHere, platformTx } from "./liveAgentBridge";

// The English translator: it only fills `{name}` slots, as the app's does for English.
const tx = (text: string, values?: Readonly<Record<string, string | number>>): string =>
  text.replace(/\{(\w+)\}/g, (all, name: string) => String(values?.[name] ?? all));

const config: LiveAgentConfig = {
  ...LIVE_AGENT_DEFAULT_CONFIG,
  version: 3,
  enabled: true,
  provider: "openai",
  model: "gpt-test",
  hasKey: true,
  speak: true,
  prices: { inputPerM: 1, outputPerM: 2 },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("liveAgentErrorText on Windows", () => {
  const codes = [
    "unavailable",
    "unauthorized",
    "rules_hold",
    "locked",
    "remote_control",
    "remote_view",
    "codex_unavailable",
    "shortcut_taken",
    "something_new",
  ];

  it("keeps every macOS sentence as it was, with or without the platform", () => {
    for (const code of codes)
      expect(liveAgentErrorText(code, tx, "macos")).toBe(liveAgentErrorText(code, tx));
    expect(liveAgentErrorText("unauthorized", tx)).toBe(
      "Only the Persi app on this Mac can change Persi Jarvis.",
    );
    expect(liveAgentErrorText("locked", tx)).toBe("Unlock this Mac, then start again.");
  });

  it("says PC wherever the Mac sentence says Mac, and nothing else changes", () => {
    for (const code of codes) {
      const mac = liveAgentErrorText(code, tx);
      const pc = liveAgentErrorText(code, tx, "windows");
      expect(pc).toBe(mac.replace(/\bMac\b/g, "PC"));
      expect(pc).not.toMatch(/\bMac\b/);
    }
    expect(liveAgentErrorText("remote_view", tx, "windows")).toBe(
      "Close every view of this PC's screen first.",
    );
  });

  it("has its own PC sentence for a helper that is not ready, with no em dash", () => {
    const text = liveAgentErrorText("not_windows_ready", tx, "windows");
    expect(text).toBe("Persi Jarvis isn’t ready on this PC yet. Update Persi, then try again.");
    expect(text).not.toContain("—");
    expect(text).not.toContain("Studio");
    // Never the generic fallback.
    expect(text).not.toBe(liveAgentErrorText("something_new", tx, "windows"));
  });

  it("leaves the switched-off refusal word for word", () => {
    expect(liveAgentErrorText("not_macos", tx, "windows")).toBe(
      "Persi Jarvis works only on a Mac.",
    );
  });
});

describe("platformTx", () => {
  it("is the translator itself on macOS", () => {
    expect(platformTx(tx, "macos")).toBe(tx);
  });

  it("rewrites the sentence on Windows and never a filled-in name", () => {
    const pc = platformTx(tx, "windows");
    expect(pc("Your server on this Mac.")).toBe("Your server on this PC.");
    expect(pc("{app} runs on this Mac.", { app: "Mac Mail Helper" })).toBe(
      "Mac Mail Helper runs on this PC.",
    );
    expect(pc("{count} steps on this Mac.", { count: 3 })).toBe("3 steps on this PC.");
  });
});

describe("liveAgentSettingsOpenHere", () => {
  const client = (platform: string) =>
    vi.stubGlobal("window", { desktopBridge: { getClientPlatform: () => platform } });

  it("opens on macOS whatever the Windows switch says", () => {
    client("darwin");
    expect(liveAgentSettingsOpenHere(false)).toBe(true);
    expect(liveAgentSettingsOpenHere(true)).toBe(true);
  });

  it("opens on a PC only with the switch", () => {
    client("win32");
    expect(liveAgentSettingsOpenHere(false)).toBe(false);
    expect(liveAgentSettingsOpenHere()).toBe(false);
    expect(liveAgentSettingsOpenHere(true)).toBe(true);
  });
});

describe("jarvisModelRoles on Windows", () => {
  const roles = (saved: Partial<LiveAgentConfig>, platform?: "windows") =>
    jarvisModelRoles(
      { ...config, ...saved },
      { cloud: true, live: true, plan: true, ...(platform ? { platform } : {}) },
      tx,
    );

  it("hears with the local speech model by default and speaks with the Windows voice", () => {
    const [, hears, speaks] = roles({ speechBackend: "apple" }, "windows");
    expect(hears).toMatchObject({
      value: "Local speech model on this PC",
      mark: "default",
      why: "Free, and your audio never leaves this PC.",
    });
    expect(speaks).toMatchObject({
      value: "The Windows voice",
      why: "Free, and it runs on this PC.",
    });
  });

  it("never names GPT-Live or ChatGPT voice on a PC, even when the build offers them", () => {
    for (const speechBackend of ["openai-live", "chatgpt-voice"] as const) {
      const [, hears, speaks] = roles({ speechBackend }, "windows");
      expect(hears!.value).toBe("Local speech model on this PC");
      expect(speaks!.value).toBe("The Windows voice");
    }
  });

  it("names OpenAI transcription when chosen with a key, and the local model without one", () => {
    const [, paid] = roles({ speechBackend: "openai-realtime" }, "windows");
    expect(paid!.value).toBe("OpenAI transcription (GPT-Live Transcribe)");
    const [, unpaid] = roles(
      { speechBackend: "openai-realtime", provider: "anthropic", hasKey: true },
      "windows",
    );
    expect(unpaid!.value).toBe("Local speech model on this PC");
  });

  it("keeps the Mac rows when no platform is given", () => {
    const [, hears, speaks] = roles({ speechBackend: "apple" });
    expect(hears!.value).toBe("Apple speech on this Mac");
    expect(speaks!.value).toBe("Your Mac voice");
    const [, live] = roles({ speechBackend: "openai-live", hasSpeechKey: true });
    expect(live!.value).toBe("OpenAI GPT-Live voice");
  });
});

describe("setupSummary on Windows", () => {
  const summary = (
    saved: Partial<LiveAgentConfig>,
    platform?: "windows",
    localSpeechReady?: boolean,
  ) =>
    setupSummary(
      {
        ...(localSpeechReady === undefined ? {} : { localSpeechReady }),
        config: { ...config, ...saved },
        model: "GPT Test",
        jev: null,
        cap: "$2.00",
        hearAllowed: true,
        live: true,
        plan: true,
        ...(platform ? { platform } : {}),
      },
      tx,
    );

  it("names no GPT-Live or ChatGPT voice as an audio recipient on a PC", () => {
    for (const speechBackend of ["openai-live", "chatgpt-voice"] as const) {
      const mac = summary({ speechBackend });
      expect(mac.destinations.length).toBeGreaterThan(1);
      const pc = summary({ speechBackend }, "windows");
      expect(pc.destinations).toEqual(["OpenAI"]);
      expect(pc.leaves).not.toContain("GPT-Live");
      expect(pc.leaves).not.toContain("ChatGPT voice");
    }
  });

  it("keeps OpenAI transcription as the one audio recipient on a PC", () => {
    const pc = summary({ speechBackend: "openai-realtime", provider: "anthropic" }, "windows");
    expect(pc.destinations).toEqual(["Anthropic", "OpenAI"]);
    expect(pc.leaves).toContain("OpenAI receives microphone audio");
  });

  it("never promises the local speech model before it is downloaded", () => {
    const openai = { speechBackend: "openai-realtime" as const, hasSpeechKey: true };
    expect(summary(openai, "windows", true).voice).toContain(
      "GPT-Live Transcribe, with the local speech model on this PC as backup.",
    );
    const missing = summary(openai, "windows", false).voice;
    expect(missing).toContain(
      "GPT-Live Transcribe. The local speech model is not downloaded, so this PC has no backup.",
    );
    expect(missing).not.toContain("as backup");
    expect(summary(openai, "windows").voice).toContain("as backup once it is downloaded.");
    expect(summary({ speechBackend: "apple" }, "windows", false).voice).toContain(
      "Download the local speech model to talk. Until then, type your request.",
    );
    expect(summary({ speechBackend: "apple" }, "windows").voice).toContain(
      "Speech to text with the local speech model on this PC, once it is downloaded.",
    );
    // The flag is Windows only: a Mac summary reads the same with it.
    expect(summary({ speechBackend: "apple" }, undefined, false).voice).toBe(
      summary({ speechBackend: "apple" }).voice,
    );
  });

  it("says the local speech model, the Windows voice and PC, never Mac", () => {
    const pc = summary({ speechBackend: "apple" }, "windows", true);
    expect(pc.voice).toBe(
      "Speech to text with the local speech model on this PC. Replies spoken with the Windows voice.",
    );
    const local = summary(
      { provider: "openai-compatible", baseUrl: "http://127.0.0.1:11434/v1", hasKey: false },
      "windows",
    );
    for (const line of [local.model, local.leaves, local.cost, local.voice])
      expect(line).not.toMatch(/\bMac\b/);
    expect(summary({ speechBackend: "apple" }).voice).toBe(
      "Speech to text on this Mac. Replies spoken with your Mac voice.",
    );
  });
});

describe("speech copy on Windows", () => {
  it("names the local model on this PC until a key pays for speech", () => {
    const noKey = { ...config, provider: "anthropic" as const };
    expect(speechKeySource(noKey, tx)).toBe(
      "Add an OpenAI API key for speech. Until then, speech recognition runs on this Mac.",
    );
    expect(speechKeySource(noKey, tx, "windows")).toBe(
      "Add an OpenAI API key for speech. Until then, the local speech model runs on this PC.",
    );
  });

  it("says PC in the voice fallbacks", () => {
    expect(liveVoiceFallback(tx, "windows")).toContain("the voice on this PC");
    expect(planVoiceFallback(tx, "windows")).toContain("the voice on this PC");
    expect(liveVoiceFallback(tx)).toContain("the voice on this Mac");
  });
});

describe("hearingCheckCopy on Windows", () => {
  const copy = (
    phase: Parameters<typeof hearingCheckCopy>[0]["phase"],
    extra: Partial<Parameters<typeof hearingCheckCopy>[0]> = {},
  ) =>
    hearingCheckCopy(
      {
        phase,
        page: "welcome",
        playing: false,
        needsAccess: false,
        keys: "Ctrl + Alt + H",
        enabled: false,
        phrase: "Can you hear me?",
        platform: "windows",
        ...extra,
      },
      tx,
    );

  it("points at Windows Settings and the local model, never System Settings or Dictation", () => {
    for (const phase of [
      "preparing",
      "silence",
      "noPermission",
      "noRecognizer",
      "noMicrophone",
      "startTimeout",
      "unavailable",
      "heard",
    ] as const) {
      const { title, hint } = copy(phase, { speechBackupOnly: true });
      for (const line of [title, hint]) {
        expect(line).not.toMatch(/\bMac\b|System Settings|Dictation|Speech Recognition/);
        expect(line).not.toContain("—");
      }
    }
    expect(copy("noPermission").hint).toBe(
      "Turn on microphone access in Windows Settings > Privacy & security > Microphone, then try again.",
    );
    expect(copy("noMicrophone").hint).toContain("Windows Settings > System > Sound > Input");
    expect(copy("noRecognizer").title).toBe("Speech recognition isn’t ready on this PC");
    expect(copy("heard").hint).toContain("Your words stayed on this PC");
    expect(copy(null, { needsAccess: true }).hint).toBe(
      "Allow voice on this PC to try it, or continue without it.",
    );
  });

  it("keeps the macOS copy without the platform", () => {
    const mac = hearingCheckCopy(
      {
        phase: "noPermission",
        page: "welcome",
        playing: false,
        needsAccess: false,
        keys: "",
        enabled: false,
        phrase: "Can you hear me?",
      },
      tx,
    );
    expect(mac.hint).toBe(
      "Allow Microphone and Speech Recognition in System Settings > Privacy & Security, then try again.",
    );
  });
});

describe("planText on Windows", () => {
  const status = (state: LiveAgentPlanStatus["state"]) =>
    ({ state, model: "gpt-test", models: [] }) as unknown as LiveAgentPlanStatus;

  it("signs in from PowerShell and says PC", () => {
    expect(planText(status("signed_out"), tx, "windows")).toMatchObject({
      sentence: "Codex is installed on this PC but not signed in.",
      next: "Run {command} in PowerShell and choose Sign in with ChatGPT. Then check again.",
      command: "codex login",
    });
    expect(planText(status("codex_missing"), tx, "windows").sentence).toBe(
      "Codex is not installed on this PC.",
    );
    expect(planText(status("signed_out"), tx).next).toBe(
      "Run {command} in Terminal and choose Sign in with ChatGPT. Then check again.",
    );
  });
});

describe("statusReasonText on Windows", () => {
  it("keeps every macOS line and says PC on a PC, with the Windows version for an old system", () => {
    for (const reason of LIVE_AGENT_STATUS_REASONS) {
      for (const provider of ["openai", "anthropic", "codex-plan"] as const) {
        const mac = statusReasonText(reason, "planner", tx, provider);
        expect(statusReasonText(reason, "planner", tx, provider, "macos")).toBe(mac);
        const pc = statusReasonText(reason, "planner", tx, provider, "windows");
        expect(pc).not.toMatch(/\bMac\b|macOS/);
        if (reason !== "unsupported_os") expect(pc).toBe(mac.replace(/\bMac\b/g, "PC"));
      }
    }
    expect(statusReasonText("unsupported_os", "planner", tx, undefined, "windows")).toBe(
      "Persi Jarvis needs Windows 10 version 2004 or later.",
    );
    expect(statusReasonText("rules_hold", "planner", tx, undefined, "windows")).toBe(
      "Your team's rules hold Persi Jarvis on this PC.",
    );
  });
});
