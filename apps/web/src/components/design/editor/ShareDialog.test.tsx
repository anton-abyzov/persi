// @vitest-environment jsdom
import type { DesignOperation } from "@specweave-studio/contracts";
import { newDesignDocument } from "@specweave-studio/shared/designOps";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@tanstack/react-router", () => ({ useRouter: () => ({ navigate: vi.fn() }) }));
vi.mock("~/components/ProjectFavicon", () => ({ ProjectFavicon: () => null }));

import { ShareDialog } from "./ShareDialog";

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
  document.body.innerHTML = "";
});

function render() {
  const onCommit = vi.fn<(operations: DesignOperation[]) => void>();
  act(() =>
    root.render(
      <ShareDialog
        open
        onOpenChange={() => undefined}
        document={newDesignDocument({
          id: "d_share",
          kind: "design",
          title: "Booking",
          now: "2026-10-20T00:00:00.000Z",
          createdBy: { kind: "user" },
        })}
        share={{
          ownerLabel: "Playground",
          thisMachine: "Studio Mac",
          devices: [],
          machines: [],
          link: "https://studio.example/design/d_share",
        }}
        canChangeAccess
        onCommit={onCommit}
        exports={[]}
      />,
    ),
  );
  return onCommit;
}

async function chooseLevel(label: string, level: string) {
  const trigger = document.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    trigger.click();
  });
  const option = await vi.waitFor(() => {
    const found = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((candidate) =>
      candidate.textContent?.startsWith(level),
    );
    if (!found) throw new Error(`No ${level} option yet`);
    return found;
  });
  await act(async () => {
    // The select ignores a mouse click that did not start on the option.
    option.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    option.click();
  });
}

describe("design ShareDialog", () => {
  it("changes only the agents' level when theirs is chosen", async () => {
    const onCommit = render();
    await chooseLevel("Agent threads access", "Can comment");
    expect(onCommit).toHaveBeenCalledExactlyOnceWith([{ op: "set_access", agents: "comment" }]);
  });

  it("changes only the devices' level when theirs is chosen", async () => {
    const onCommit = render();
    await chooseLevel("Devices and linked machines access", "Can view");
    expect(onCommit).toHaveBeenCalledExactlyOnceWith([{ op: "set_access", members: "view" }]);
  });

  it("says there are no public web links", () => {
    render();
    expect(document.querySelector('[data-testid="share-dialog"]')?.textContent).toContain(
      "Public web links aren't available",
    );
  });
});
