// @vitest-environment jsdom
import type { DesktopJarvis2Bridge } from "@specweave-studio/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { Jarvis2TypedRequestDialog } from "./Jarvis2TypedRequestDialog";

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

function makeBridge(runTurn: DesktopJarvis2Bridge["runTurn"]) {
  const stop = vi.fn(async () => ({ ok: true as const, value: {} }));
  const bridge = {
    runTurn: vi.fn(runTurn),
    stop,
    approveAction: vi.fn(async () => ({ ok: true as const, value: {} })),
    onEvent: () => () => {},
  } as unknown as DesktopJarvis2Bridge;
  return { bridge, stop };
}

const typeAndRun = async (text: string) => {
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Request for Persi Jarvis"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const run = Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Run")!;
  act(() => {
    run.click();
  });
  return input;
};

describe("Jarvis2TypedRequestDialog", () => {
  it("stops the active turn when the panel closes while it runs", async () => {
    const { bridge, stop } = makeBridge(() => new Promise(() => {}));
    const onClose = vi.fn();
    await act(async () => {
      root.render(<Jarvis2TypedRequestDialog bridge={bridge} onClose={onClose} />);
    });
    await typeAndRun("Open Calculator");
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("closes without a stop when nothing runs", async () => {
    const { bridge, stop } = makeBridge(async () => ({ ok: true, value: {} }));
    const onClose = vi.fn();
    await act(async () => {
      root.render(<Jarvis2TypedRequestDialog bridge={bridge} onClose={onClose} />);
    });
    const close = Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Close")!;
    await act(async () => {
      close.click();
    });
    expect(onClose).toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  it("keeps the typed request and shows a refusal when the turn is denied", async () => {
    const { bridge } = makeBridge(async () => ({
      ok: true,
      value: { status: "denied_approval", replyText: "" },
    }));
    await act(async () => {
      root.render(<Jarvis2TypedRequestDialog bridge={bridge} onClose={() => {}} />);
    });
    const input = await typeAndRun("Delete the report");
    await act(async () => {});
    expect(input.value).toBe("Delete the report");
    expect(document.querySelector("[data-jarvis2-refusal]")?.textContent).toContain("cancelled");
  });
});
