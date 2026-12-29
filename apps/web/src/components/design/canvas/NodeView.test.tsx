// @vitest-environment jsdom
import type { DesignNode } from "@specweave-studio/contracts";
import { DESIGN_FRAME_CSP } from "@specweave-studio/shared/designRender";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { NodeView } from "./NodeView";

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

function frameFor(node: DesignNode) {
  act(() => root.render(<NodeView node={node} kids={undefined} />));
  return container.querySelector("iframe")!;
}

const box = { parentId: null, x: 0, y: 0, width: 200, height: 100 };

describe("NodeView sandboxed frames", () => {
  it("runs agent HTML in an opaque origin, under the frame policy", () => {
    const frame = frameFor({ ...box, id: "n_html", type: "html", html: "<p>tide</p>" });
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("srcdoc")).toContain(DESIGN_FRAME_CSP);
  });

  it("gives a component preview no sandbox permission at all", () => {
    const frame = frameFor({ ...box, id: "n_part", type: "component", componentId: "button" });
    expect(frame.getAttribute("sandbox")).toBe("");
    expect(frame.getAttribute("srcdoc")).toContain(DESIGN_FRAME_CSP);
  });
});
