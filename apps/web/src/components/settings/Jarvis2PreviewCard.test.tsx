// @vitest-environment jsdom
import type { DesktopJarvis2Bridge, DesktopJarvis2Event } from "@specweave-studio/contracts";
import {
  JARVIS2_DEFAULT_CONFIG,
  JARVIS2_SECRET_SLOTS,
  resolveJarvis2Enabled,
} from "@specweave-studio/shared/jarvis2/protocol";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Jarvis2PreviewCard } from "./Jarvis2PreviewCard";

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: "/settings/jarvis", hash: "", search: {} }),
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function makeMockBridge(
  previewEnabled: boolean,
  options?: {
    readonly consentValid?: boolean;
    readonly recipients?: readonly string[];
    readonly running?: boolean;
    readonly runTurn?: () => Promise<{ readonly ok: true; readonly value: unknown }>;
    readonly start?: (options?: {
      readonly listen?: boolean;
    }) => Promise<
      | { readonly ok: true; readonly value: unknown }
      | { readonly ok: false; readonly error: string }
    >;
    readonly permissionsValue?: {
      readonly accessibility: string;
      readonly screenRecording: string;
      readonly microphone: string;
      readonly speechRecognition: string;
    };
  },
) {
  let listener: ((event: DesktopJarvis2Event) => void) | null = null;
  const saveConfig = vi.fn(async () => ({ ok: true as const, value: {} }));
  const approveAction = vi.fn(async () => ({ ok: true as const, value: {} }));
  const openPermissionSettings = vi.fn(async () => ({ ok: true as const, value: {} }));
  const permissions = vi.fn(async () => ({
    ok: true as const,
    value: options?.permissionsValue ?? {
      accessibility: "granted",
      screenRecording: "granted",
      microphone: "not_determined",
      speechRecognition: "not_determined",
    },
  }));
  const start = vi.fn(options?.start ?? (async () => ({ ok: true as const, value: {} })));
  const stop = vi.fn(async () => ({ ok: true as const, value: {} }));
  const runTurn = vi.fn(options?.runTurn ?? (async () => ({ ok: true as const, value: {} })));
  const bridge: DesktopJarvis2Bridge = {
    status: vi.fn(async () => ({
      ok: true as const,
      value: {
        enabled: previewEnabled,
        previewEnabled,
        running: options?.running ?? false,
        listening: false,
        speaking: false,
        lockOwner: options?.running ? "jarvis2" : "none",
      },
    })),
    getConfig: vi.fn(async () => ({
      ok: true as const,
      value: {
        config: { ...JARVIS2_DEFAULT_CONFIG, previewEnabled },
        keys: {
          [JARVIS2_SECRET_SLOTS.openaiApi]: false,
          [JARVIS2_SECRET_SLOTS.openrouter]: false,
          [JARVIS2_SECRET_SLOTS.anthropicApi]: false,
          [JARVIS2_SECRET_SLOTS.openaiTranscribe]: false,
          [JARVIS2_SECRET_SLOTS.openaiTts]: false,
          [JARVIS2_SECRET_SLOTS.elevenlabsTts]: false,
        },
        consentValid: options?.consentValid ?? true,
        recipients: options?.recipients ?? ["OpenAI (ChatGPT Plan)"],
      },
    })),
    saveConfig,
    setKey: vi.fn(async () => ({ ok: true as const, value: {} })),
    capabilities: vi.fn(async () => ({ ok: true as const, value: {} })),
    permissions,
    openPermissionSettings,
    start,
    stop,
    runTurn,
    approveAction,
    onEvent: (cb) => {
      listener = cb;
      return () => {
        listener = null;
      };
    },
  };
  return {
    bridge,
    saveConfig,
    approveAction,
    permissions,
    openPermissionSettings,
    start,
    stop,
    runTurn,
    emit: (ev: DesktopJarvis2Event) => listener?.(ev),
  };
}

describe("Jarvis2PreviewCard", () => {
  it.each([
    [1, false, undefined, true],
    [3, false, "1", false],
    [3, true, undefined, true],
    [3, true, "0", false],
  ] as const)(
    "preserves legacy v%i enabled=%s under override %s",
    async (version, previewEnabled, flag, expected) => {
      // Before enabledChoice, a saved config only had version and previewEnabled.
      const stored = {
        ...JARVIS2_DEFAULT_CONFIG,
        version,
        previewEnabled,
        speedMode: "ultra-fast" as const,
        textParser: "planner-direct" as const,
        speechInput: "parakeet-local" as const,
        voiceOutput: "local-neural-tts" as const,
      };
      const { enabled } = resolveJarvis2Enabled({
        stored,
        env: { JARVIS_2_ENABLED: flag },
        nodePlatform: "darwin",
      });
      expect(enabled).toBe(expected);
      const { bridge, saveConfig, permissions, start } = makeMockBridge(enabled);
      const saved = {
        ...bridge,
        getConfig: async () => ({
          ok: true as const,
          value: { config: { ...stored, previewEnabled: enabled }, keys: {} },
        }),
      };
      await act(async () => root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={saved} />));
      const toggle = container.querySelector<HTMLButtonElement>(
        '[aria-label="Use classic Persi Jarvis"]',
      )!;
      expect(toggle.getAttribute("aria-checked")).toBe(String(!expected));
      const advanced = container.querySelector<HTMLDetailsElement>("#jarvis2-advanced");
      expect(permissions).toHaveBeenCalledTimes(expected ? 1 : 0);
      if (expected) {
        expect(advanced?.open).toBe(false);
        await act(async () => advanced!.querySelector("summary")!.click());
        expect(advanced?.open).toBe(true);
        expect(advanced!.querySelector("select")?.value).toBe(stored.textParser);
        expect(Array.from(container.querySelectorAll("select"), (el) => el.value)).toEqual([
          stored.modelProvider,
          stored.speedMode,
          stored.speechInput,
          stored.voiceOutput,
          stored.textParser,
        ]);
      } else {
        expect(advanced).toBeNull();
      }
      expect(start).not.toHaveBeenCalled();
      expect(saveConfig).not.toHaveBeenCalled();
      await act(async () => toggle.click());
      expect(saveConfig.mock.calls).toEqual([[{ previewEnabled: !expected }]]);
    },
  );

  it("renders classic in use without probing permissions, and switches back to the new Persi Jarvis via saveConfig", async () => {
    const { bridge, saveConfig, permissions } = makeMockBridge(false);
    await act(async () => {
      root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={bridge} />);
    });

    expect(container.textContent).toContain("Persi Jarvis (new)");
    expect(container.textContent).toContain("Off");
    expect(container.textContent).toContain("Classic is selected.");
    expect(
      container.querySelector('select[aria-label="Persi Jarvis planner model provider"]'),
    ).toBeNull();
    // While Jarvis 2 is off: zero native helper probes.
    expect(permissions).not.toHaveBeenCalled();

    const toggle = container.querySelector<HTMLButtonElement>(
      '[aria-label="Use classic Persi Jarvis"]',
    );
    expect(toggle).not.toBeNull();
    expect(toggle!.getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      toggle!.click();
    });
    expect(saveConfig).toHaveBeenCalledWith({ previewEnabled: true });
  });

  it("turns on classic Persi Jarvis with one click when the new Persi Jarvis is the default", async () => {
    const { bridge, saveConfig } = makeMockBridge(true, { consentValid: false });
    await act(async () => {
      root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={bridge} />);
    });

    expect(container.textContent).toContain("Switch versions without losing your settings.");
    // Default-on never consents for the user.
    expect(container.querySelector('[aria-label="Persi Jarvis recipient consent"]')).not.toBeNull();
    expect(saveConfig).not.toHaveBeenCalled();
    const toggle = container.querySelector<HTMLButtonElement>(
      '[aria-label="Use classic Persi Jarvis"]',
    );
    expect(toggle!.getAttribute("aria-checked")).toBe("false");
    await act(async () => {
      toggle!.click();
    });
    expect(saveConfig).toHaveBeenCalledWith({ previewEnabled: false });
    expect(saveConfig).toHaveBeenCalledTimes(1);
  });

  it("shows replaceable selectors, read-only permissions, and physical-click approval bar when enabled", async () => {
    const { bridge, approveAction, permissions, emit } = makeMockBridge(true);
    await act(async () => {
      root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={bridge} />);
    });

    expect(permissions).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Accessibility: granted");
    expect(container.textContent).toContain("Screen: granted");
    expect(container.textContent).toContain("Mic: Not requested");
    expect(container.textContent).toContain("Blocked (ToS)");

    await act(async () => {
      emit({
        kind: "approval_needed",
        detail: "Irreversible action requires physical click.",
        atMs: 1234,
        approval: {
          id: "j2-approve-1",
          actionKind: "delete_file",
          summary: "delete_file - Finder - Delete",
          reason: "Irreversible action requires physical click.",
        },
      });
    });

    expect(container.textContent).toContain("Physical Click Required");
    expect(container.textContent).toContain("floating Persi Jarvis panel");
    const approveBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Approve (Physical Click)"),
    );
    // In-window approve button is intentionally omitted because clicking Persi steals focus.
    expect(approveBtn).toBeUndefined();
    const cancelBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Cancel Action"),
    );
    expect(cancelBtn).toBeDefined();
    await act(async () => {
      cancelBtn!.click();
    });
    expect(approveAction).toHaveBeenCalledWith("j2-approve-1", false);
  });

  it("shows explicit recipient consent banner when consentValid is false and saves approval on click", async () => {
    const { bridge, saveConfig } = makeMockBridge(true, {
      consentValid: false,
      recipients: ["OpenAI (ChatGPT Plan)", "ElevenLabs API"],
    });
    await act(async () => {
      root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={bridge} />);
    });

    expect(container.textContent).toContain("Approve Screen & Audio Data Recipients");
    expect(container.textContent).toContain("OpenAI (ChatGPT Plan), ElevenLabs API");
    const consentBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Approve Screen & Audio Recipients"),
    );
    expect(consentBtn).toBeDefined();
    await act(async () => {
      consentBtn!.click();
    });
    expect(saveConfig).toHaveBeenCalledWith({ agreeRecipients: true });
  });

  it("keeps Stop Jarvis 2 visible and clickable while a command turn is in flight", async () => {
    let finishTurn: ((val: { readonly ok: true; readonly value: unknown }) => void) | null = null;
    const { bridge, stop } = makeMockBridge(true, {
      running: false,
      runTurn: () =>
        new Promise((resolve) => {
          finishTurn = resolve;
        }),
    });
    await act(async () => {
      root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={bridge} />);
    });

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Persi Jarvis command input"]',
    );
    expect(input).not.toBeNull();
    const nativeInputSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    await act(async () => {
      nativeInputSetter?.call(input, "Click Add Cube");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const runBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Run",
    );
    expect(runBtn).toBeDefined();

    // Start the turn without awaiting completion.
    act(() => {
      runBtn!.click();
    });

    const stopBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Stop Persi Jarvis"),
    );
    expect(stopBtn).toBeDefined();
    expect(stopBtn!.disabled).toBe(false);

    await act(async () => {
      stopBtn!.click();
    });
    expect(stop).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishTurn?.({ ok: true, value: {} });
    });
  });

  it("shows System Settings recovery buttons when Microphone or Speech is denied and routes via openPermissionSettings", async () => {
    const { bridge, openPermissionSettings, start, permissions } = makeMockBridge(true, {
      permissionsValue: {
        accessibility: "granted",
        screenRecording: "granted",
        microphone: "denied",
        speechRecognition: "denied",
      },
    });
    await act(async () => {
      root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={bridge} />);
    });

    expect(container.textContent).toContain("Open Microphone Settings");
    expect(container.textContent).toContain("Open Speech Settings");
    expect(container.textContent).toContain("You can still type.");

    const micBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Open Microphone Settings"),
    );
    const speechBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Open Speech Settings"),
    );
    expect(micBtn).toBeDefined();
    expect(speechBtn).toBeDefined();

    await act(async () => {
      micBtn!.click();
      speechBtn!.click();
    });
    expect(openPermissionSettings).toHaveBeenCalledWith("microphone");
    expect(openPermissionSettings).toHaveBeenCalledWith("speech-recognition");

    const startMicBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Start with Mic"),
    );
    expect(startMicBtn).toBeDefined();
    const permCallsBeforeStart = permissions.mock.calls.length;
    await act(async () => {
      startMicBtn!.click();
    });
    expect(start).toHaveBeenCalledWith({ listen: true });
    expect(permissions.mock.calls.length).toBeGreaterThan(permCallsBeforeStart);
  });

  it("shows macOS policy note without System Settings buttons when voice permission is restricted", async () => {
    const { bridge } = makeMockBridge(true, {
      permissionsValue: {
        accessibility: "granted",
        screenRecording: "granted",
        microphone: "restricted",
        speechRecognition: "not_determined",
      },
    });
    await act(async () => {
      root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={bridge} />);
    });

    expect(container.textContent).toContain("restricted by macOS policy");
    expect(container.textContent).not.toContain("Open Microphone Settings");
    expect(container.textContent).not.toContain("Open Speech Settings");
  });

  it("does not show a red error alert when user cancels Start with Mic mid-prompt and still refreshes permissions", async () => {
    const { bridge, permissions } = makeMockBridge(true, {
      start: async () => ({ ok: false, error: "cancelled_during_startup" }),
    });
    await act(async () => {
      root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={bridge} />);
    });

    const permCallsBefore = permissions.mock.calls.length;
    const startMicBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Start with Mic"),
    );
    expect(startMicBtn).toBeDefined();

    await act(async () => {
      startMicBtn!.click();
    });
    expect(container.textContent).not.toContain("Could not start Persi Jarvis");
    expect(container.textContent).not.toContain("cancelled_during_startup");
    expect(permissions.mock.calls.length).toBeGreaterThan(permCallsBefore);
  });

  it("says the spend cap covers planner calls only and cloud voice output is billed separately", async () => {
    const { bridge: baseBridge } = makeMockBridge(true);
    const bridge: DesktopJarvis2Bridge = {
      ...baseBridge,
      getConfig: vi.fn(async () => ({
        ok: true as const,
        value: {
          config: {
            ...JARVIS2_DEFAULT_CONFIG,
            previewEnabled: true,
            modelProvider: "openai-api" as const,
            voiceOutput: "openai-tts" as const,
          },
          keys: {},
          consentValid: true,
          recipients: ["OpenAI API"],
        },
      })) as DesktopJarvis2Bridge["getConfig"],
    };
    await act(async () => {
      root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={bridge} />);
    });

    const text = container.textContent ?? "";
    expect(text).toContain("Monthly spend cap");
    expect(text).toContain("This cap covers per-token planner calls only.");
    expect(text).toContain(
      "Cloud voice is off by default. OpenAI TTS and ElevenLabs bill separately per character",
    );
    expect(text).toContain("outside the monthly planner cap.");
    // The old copy read as if every per-token call were capped.
    expect(text).not.toContain(
      "Per-token planner calls are off until you set a cap above $0. Persi refuses",
    );
  });

  it("ignores Enter in the command input while Start with Mic is pending and surfaces helper crash errors", async () => {
    let resolveStart: ((val: { readonly ok: false; readonly error: string }) => void) | null = null;
    const runTurn = vi.fn(async () => ({ ok: true as const, value: {} }));
    const { bridge } = makeMockBridge(true, {
      start: () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
      runTurn,
    });
    await act(async () => {
      root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={bridge} />);
    });

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Persi Jarvis command input"]',
    );
    expect(input).not.toBeNull();
    const nativeInputSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    await act(async () => {
      nativeInputSetter?.call(input, "Open Notes");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const startMicBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Start with Mic"),
    );
    expect(startMicBtn).toBeDefined();

    // Begin Start with Mic without resolving (simulates open macOS prompt).
    act(() => {
      startMicBtn!.click();
    });
    expect(input!.readOnly).toBe(true);
    expect(input!.disabled).toBe(false);

    await act(async () => {
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(runTurn).toHaveBeenCalledTimes(0);

    // Helper crash mid-prompt must surface a visible error alert.
    await act(async () => {
      resolveStart?.({ ok: false, error: "helper_exited_during_startup" });
    });
    expect(container.textContent).toContain(
      "Could not start Persi Jarvis: helper_exited_during_startup",
    );
  });

  describe("settings rollback and key management", () => {
    const setValue = (input: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const saveNextTo = (input: HTMLElement) => {
      let el: HTMLElement | null = input.parentElement;
      while (el && !el.querySelector("button")) el = el.parentElement;
      return el!.querySelector("button")!;
    };
    const button = (label: string) =>
      Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label);

    function apiBridge(keySaved: boolean) {
      const base = makeMockBridge(true);
      const setKey = vi.fn(async (_slot: unknown, _key: unknown) => ({
        ok: true as const,
        value: {},
      }));
      let provider: string = "openai-api";
      const saveConfig = vi.fn(async (patch: Readonly<Record<string, unknown>>) => {
        if (typeof patch.modelProvider === "string") provider = patch.modelProvider;
        return { ok: true as const, value: {} };
      });
      const bridge: DesktopJarvis2Bridge = {
        ...base.bridge,
        saveConfig,
        setKey,
        getConfig: vi.fn(async () => ({
          ok: true as const,
          value: {
            config: { ...JARVIS2_DEFAULT_CONFIG, previewEnabled: true, modelProvider: provider },
            keys: { [JARVIS2_SECRET_SLOTS.openaiApi]: keySaved },
            consentValid: true,
            recipients: [],
          },
        })) as DesktopJarvis2Bridge["getConfig"],
      };
      return { ...base, bridge, setKey, saveConfig };
    }

    it("removes a saved key and clears a typed key when the provider changes", async () => {
      const m = apiBridge(true);
      await act(async () => {
        root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={m.bridge} />);
      });
      await act(async () => {
        button("Remove")!.click();
      });
      expect(m.setKey).toHaveBeenCalledWith(JARVIS2_SECRET_SLOTS.openaiApi, null);

      const keyInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="Persi Jarvis provider API key"]',
      )!;
      await act(async () => {
        setValue(keyInput, "sk-typed-for-openai");
      });
      const select = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Persi Jarvis planner model provider"]',
      )!;
      await act(async () => {
        select.value = "openrouter";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const after = container.querySelector<HTMLInputElement>(
        'input[aria-label="Persi Jarvis provider API key"]',
      );
      expect(after).not.toBeNull();
      expect(after!.value).toBe("");
      expect(m.setKey).toHaveBeenCalledTimes(1);
    });

    it("keeps the spend cap and shortcut drafts when the save fails and rejects a negative cap", async () => {
      const m = apiBridge(false);
      const failing = vi.fn(async () => ({ ok: false as const, error: "disk_full" }));
      const bridge = { ...m.bridge, saveConfig: failing };
      await act(async () => {
        root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={bridge} />);
      });
      const cap = container.querySelector<HTMLInputElement>(
        'input[aria-label="Persi Jarvis monthly spend cap in US dollars"]',
      )!;
      await act(async () => {
        setValue(cap, "-5");
      });
      const capSave = saveNextTo(cap);
      await act(async () => {
        capSave.click();
      });
      expect(failing).not.toHaveBeenCalled();
      expect(container.textContent).toContain("Enter a spend cap of $0 or more.");

      await act(async () => {
        setValue(cap, "25");
      });
      await act(async () => {
        capSave.click();
      });
      expect(failing).toHaveBeenCalledWith({ monthlySpendCapUsd: 25 });
      expect(cap.value).toBe("25");
      expect(container.textContent).toContain("Could not save Persi Jarvis setting: disk_full");

      const shortcut = container.querySelector<HTMLInputElement>(
        'input[aria-label="Persi Jarvis talk shortcut"]',
      )!;
      await act(async () => {
        setValue(shortcut, "Control+Alt+J");
      });
      await act(async () => {
        saveNextTo(shortcut).click();
      });
      expect(shortcut.value).toBe("Control+Alt+J");
    });

    it("shows a thrown save as an error instead of an unhandled rejection", async () => {
      const m = makeMockBridge(false);
      const bridge = {
        ...m.bridge,
        saveConfig: vi.fn(async () => {
          throw new Error("ipc gone");
        }),
      };
      await act(async () => {
        root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={bridge} />);
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[aria-label="Use classic Persi Jarvis"]')!
          .click();
      });
      expect(container.textContent).toContain("Could not save Persi Jarvis setting.");
    });

    it("puts the approval card back when the cancel does not go through", async () => {
      const m = makeMockBridge(true);
      const bridge = {
        ...m.bridge,
        approveAction: vi.fn(async () => ({ ok: false as const, error: "helper_gone" })),
      };
      await act(async () => {
        root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={bridge} />);
      });
      await act(async () => {
        m.emit({
          kind: "approval_needed",
          detail: "x",
          atMs: 1,
          approval: {
            id: "a1",
            actionKind: "delete_file",
            summary: "Delete",
            reason: "Irreversible.",
          },
        });
      });
      await act(async () => {
        button("Cancel Action")!.click();
      });
      expect(bridge.approveAction).toHaveBeenCalledWith("a1", false);
      expect(container.textContent).toContain("Physical Click Required");
      expect(container.textContent).toContain("Could not cancel the action.");
    });

    it("adds key entry and removal for the selected cloud voice output slot", async () => {
      const base = makeMockBridge(true);
      const setKey = vi.fn(async (_slot: unknown, _key: unknown) => ({
        ok: true as const,
        value: {},
      }));
      let ttsSaved = false;
      const bridge: DesktopJarvis2Bridge = {
        ...base.bridge,
        setKey: vi.fn(async (slot, key) => {
          if (slot === JARVIS2_SECRET_SLOTS.elevenlabsTts) ttsSaved = key !== null;
          return setKey(slot, key);
        }) as DesktopJarvis2Bridge["setKey"],
        getConfig: vi.fn(async () => ({
          ok: true as const,
          value: {
            config: {
              ...JARVIS2_DEFAULT_CONFIG,
              previewEnabled: true,
              voiceOutput: "elevenlabs-tts",
            },
            keys: { [JARVIS2_SECRET_SLOTS.elevenlabsTts]: ttsSaved },
            consentValid: true,
            recipients: [],
          },
        })) as DesktopJarvis2Bridge["getConfig"],
      };
      await act(async () => {
        root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={bridge} />);
      });
      const ttsInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="Persi Jarvis output voice API key"]',
      )!;
      expect(ttsInput).not.toBeNull();
      expect(container.textContent).toContain("Only used for ElevenLabs API.");
      await act(async () => {
        setValue(ttsInput, "  el-key  ");
      });
      await act(async () => {
        saveNextTo(ttsInput).click();
      });
      expect(setKey).toHaveBeenCalledWith(JARVIS2_SECRET_SLOTS.elevenlabsTts, "el-key");
      expect(
        container.querySelector<HTMLInputElement>(
          'input[aria-label="Persi Jarvis output voice API key"]',
        )!.value,
      ).toBe("");
      const row = container.querySelector(
        `[data-jarvis2-key-slot="${JARVIS2_SECRET_SLOTS.elevenlabsTts}"]`,
      )!;
      const remove = Array.from(row.querySelectorAll("button")).find(
        (b) => b.textContent === "Remove",
      )!;
      await act(async () => {
        remove.click();
      });
      expect(setKey).toHaveBeenLastCalledWith(JARVIS2_SECRET_SLOTS.elevenlabsTts, null);
    });
  });

  it("shows an error with Retry, not Classic Persi Jarvis, when the settings cannot be read", async () => {
    const base = makeMockBridge(true);
    let fail = true;
    const getConfig = vi.fn(async () => {
      if (fail) return { ok: false as const, error: "server_unreachable" };
      return base.bridge.getConfig();
    });
    const bridge: DesktopJarvis2Bridge = {
      ...base.bridge,
      getConfig: getConfig as DesktopJarvis2Bridge["getConfig"],
    };
    await act(async () => {
      root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={bridge} />);
    });
    expect(container.textContent).toContain("Could Not Load Persi Jarvis Settings");
    expect(container.textContent).not.toContain("Classic is selected");
    expect(container.querySelector('[aria-label="Use classic Persi Jarvis"]')).toBeNull();
    expect(base.permissions).not.toHaveBeenCalled();
    fail = false;
    const retry = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Retry",
    )!;
    await act(async () => {
      retry.click();
    });
    expect(container.textContent).toContain("Switch versions without losing your settings.");
  });

  it("keeps a refused command and shows it as a refusal, with plain words for new error codes", async () => {
    let next: { readonly ok: true; readonly value: unknown } = {
      ok: true,
      value: {
        status: "planner_error",
        replyText: "Persi Jarvis did not call OpenAI API: it has no reviewed price.",
      },
    };
    const { bridge } = makeMockBridge(true, { runTurn: async () => next });
    await act(async () => {
      root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={bridge} />);
    });
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Persi Jarvis command input"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        input,
        "Delete it",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const run = () =>
      Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Run")!;
    await act(async () => {
      run().click();
    });
    expect(input.value).toBe("Delete it");
    expect(container.querySelector("[data-jarvis2-refusal]")?.textContent).toContain(
      "no reviewed price",
    );

    next = { ok: true, value: { status: "completed_instant", replyText: "Done." } };
    await act(async () => {
      run().click();
    });
    expect(input.value).toBe("");
    expect(container.querySelector("[data-jarvis2-refusal]")).toBeNull();
  });
});
