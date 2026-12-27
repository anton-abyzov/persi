// @vitest-environment jsdom
import type { DesktopJarvis2Bridge, DesktopJarvis2Event } from "@specweave-studio/contracts";
import { JARVIS2_DEFAULT_CONFIG, JARVIS2_SECRET_SLOTS } from "@specweave-studio/shared/jarvis2/protocol";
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

function makeMockBridge(previewEnabled: boolean) {
  let listener: ((event: DesktopJarvis2Event) => void) | null = null;
  const saveConfig = vi.fn(async () => ({ ok: true as const, value: {} }));
  const approveAction = vi.fn(async () => ({ ok: true as const, value: {} }));
  const start = vi.fn(async () => ({ ok: true as const, value: {} }));
  const stop = vi.fn(async () => ({ ok: true as const, value: {} }));
  const bridge: DesktopJarvis2Bridge = {
    status: vi.fn(async () => ({
      ok: true as const,
      value: {
        enabled: previewEnabled,
        previewEnabled,
        running: false,
        listening: false,
        speaking: false,
        lockOwner: "none",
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
        consentValid: true,
      },
    })),
    saveConfig,
    setKey: vi.fn(async () => ({ ok: true as const, value: {} })),
    capabilities: vi.fn(async () => ({ ok: true as const, value: {} })),
    permissions: vi.fn(async () => ({
      ok: true as const,
      value: {
        accessibility: "granted",
        screenRecording: "granted",
        microphone: "not_determined",
        speechRecognition: "not_determined",
      },
    })),
    start,
    stop,
    runTurn: vi.fn(async () => ({ ok: true as const, value: {} })),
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
    emit: (ev: DesktopJarvis2Event) => listener?.(ev),
  };
}

describe("Jarvis2PreviewCard", () => {
  it("renders off by default beside legacy Persi Jarvis and toggles preview via saveConfig", async () => {
    const { bridge, saveConfig } = makeMockBridge(false);
    await act(async () => {
      root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={bridge} />);
    });

    expect(container.textContent).toContain("Jarvis 2 (Mac Preview)");
    expect(container.textContent).toContain("Off");
    expect(container.querySelector('select[aria-label="Jarvis 2 planner model provider"]')).toBeNull();

    const toggle = container.querySelector<HTMLButtonElement>(
      '[aria-label="Enable Jarvis 2 Preview"]',
    );
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle!.click();
    });
    expect(saveConfig).toHaveBeenCalledWith({ previewEnabled: true });
  });

  it("shows replaceable selectors, read-only permissions, and physical-click approval bar when enabled", async () => {
    const { bridge, approveAction, emit } = makeMockBridge(true);
    await act(async () => {
      root.render(<Jarvis2PreviewCard onThisMac bridgeOverride={bridge} />);
    });

    expect(container.textContent).toContain("Accessibility: granted");
    expect(container.textContent).toContain("Screen: granted");
    expect(container.textContent).toContain("Mic: not_determined");
    expect(container.textContent).toContain("Blocked (ToS)");

    await act(async () => {
      emit({
        kind: "approval_needed",
        detail: "Irreversible action requires physical click.",
        atMs: 1234,
        approval: {
          id: "j2-approve-1",
          actionKind: "delete_file",
          summary: "delete_file — Finder — Delete",
          reason: "Irreversible action requires physical click.",
        },
      });
    });

    expect(container.textContent).toContain("Physical Click Required");
    const approveBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Approve (Physical Click)"),
    );
    expect(approveBtn).toBeDefined();
    await act(async () => {
      approveBtn!.click();
    });
    expect(approveAction).toHaveBeenCalledWith("j2-approve-1", true);
  });
});
