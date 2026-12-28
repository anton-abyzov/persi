// @vitest-environment jsdom
import type { DesktopJarvis2Bridge, DesktopJarvis2Event } from "@specweave-studio/contracts";
import {
  JARVIS2_DEFAULT_CONFIG,
  JARVIS2_SECRET_SLOTS,
} from "@specweave-studio/shared/jarvis2/protocol";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { JarvisSettingsSections } from "./JarvisSettingsSections";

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

const renderClassic = (alongsideJarvis2: boolean) => (
  <>
    {alongsideJarvis2 ? <h2>Classic Persi Jarvis</h2> : null}
    <section data-testid="classic">Classic settings stub</section>
  </>
);

function headingOrder(): string[] {
  return Array.from(container.querySelectorAll("h2, [data-testid=classic]")).map(
    (node) => node.textContent ?? "",
  );
}

describe("JarvisSettingsSections", () => {
  it("puts Persi Jarvis (new) first on this Mac with classic settings under their own heading", async () => {
    const { bridge, saveConfig } = makeMockBridge(true);
    await act(async () => {
      root.render(
        <JarvisSettingsSections
          onThisMac
          clientPlatformOverride="darwin"
          bridgeOverride={bridge}
          renderClassic={renderClassic}
        />,
      );
    });
    expect(headingOrder()).toEqual([
      "Persi Jarvis (new)",
      "Model and speed",
      "Voice",
      "Classic Persi Jarvis",
      "Classic settings stub",
    ]);
    expect(container.querySelectorAll("[data-testid=classic]")).toHaveLength(1);
    expect(container.querySelector('[aria-label="Use classic Persi Jarvis"]')).not.toBeNull();
    expect(saveConfig).not.toHaveBeenCalled();
  });

  it("shows only the classic settings on Windows, Linux or a remote machine", async () => {
    const { bridge, saveConfig, permissions } = makeMockBridge(true);
    await act(async () => {
      root.render(
        <JarvisSettingsSections
          onThisMac={false}
          clientPlatformOverride="darwin"
          bridgeOverride={bridge}
          renderClassic={renderClassic}
        />,
      );
    });
    expect(headingOrder()).toEqual(["Classic settings stub"]);
    expect(container.textContent).not.toContain("Persi Jarvis (new)");
    expect(container.textContent).not.toContain("Classic Persi Jarvis");
    expect(container.querySelector('[aria-label="Use classic Persi Jarvis"]')).toBeNull();
    expect(bridge.getConfig).not.toHaveBeenCalled();
    expect(permissions).not.toHaveBeenCalled();
    expect(saveConfig).not.toHaveBeenCalled();
  });

  it("shows only the classic settings on a PC opened with the Windows build switch", async () => {
    const { bridge } = makeMockBridge(false);
    await act(async () => {
      root.render(
        <JarvisSettingsSections
          onThisMac
          clientPlatformOverride="win32"
          bridgeOverride={bridge}
          renderClassic={renderClassic}
        />,
      );
    });
    expect(headingOrder()).toEqual(["Classic settings stub"]);
    expect(container.textContent).not.toContain("Persi Jarvis (new)");
    expect(container.querySelector('[role="group"][aria-label="Classic Persi Jarvis"]')).toBeNull();
    expect(bridge.getConfig).not.toHaveBeenCalled();
  });
});
