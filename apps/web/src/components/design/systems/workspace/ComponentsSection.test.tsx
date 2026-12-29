// @vitest-environment jsdom
import type { DesignSystem } from "@specweave-studio/contracts";
import { DESIGN_FRAME_CSP, DESIGN_PREVIEW_CSP } from "@specweave-studio/shared/designRender";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { fakeFilesApi } from "./testFakes";
import { TEST_SYSTEM } from "./testSystem";

vi.mock("~/studio/design", () => ({ design: {} }));
vi.mock("~/studio/designSystemImport", () => ({ designSystemImport: {} }));
vi.mock("~/state/query", () => ({ useEnvironmentQuery: () => null }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => async () => null }));

const { ComponentsSectionView } = await import("./ComponentsSection");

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

async function render(system: DesignSystem, firstFrame: string) {
  const { api } = fakeFilesApi([
    { path: "previews/preview.css", text: ".card{color:teal}" },
    { path: "previews/Card.html", text: '<section data-swc-story="Default">Berth 4</section>' },
  ]);
  act(() =>
    root.render(
      <ComponentsSectionView
        system={system}
        canEdit={false}
        onEdit={async () => true}
        api={api}
        onRebuild={null}
      />,
    ),
  );
  await vi.waitFor(async () => {
    await act(async () => undefined);
    expect(frame(firstFrame)).not.toBeNull();
  });
}

const frame = (title: string) => container.querySelector(`iframe[title="${title}"]`);

describe("component preview frames", () => {
  it("give hand-written HTML no sandbox permission at all", async () => {
    await render(TEST_SYSTEM, "Button preview");
    expect(frame("Button preview")?.getAttribute("sandbox")).toBe("");
    expect(frame("Button preview")?.getAttribute("srcdoc")).toContain(DESIGN_FRAME_CSP);
  });

  it("let the page measure a built preview but never let it run scripts", async () => {
    await render(
      {
        ...TEST_SYSTEM,
        components: [
          {
            id: "card",
            name: "Card",
            framework: "react",
            previewFile: "previews/Card.html",
            provenance: TEST_SYSTEM.components[0]!.provenance,
          },
        ],
        previews: {
          stylesheetFile: "previews/preview.css",
          builtAt: "2026-10-21T09:00:00.000Z",
          rendered: 1,
          total: 1,
        },
      },
      "Card preview, light",
    );
    for (const theme of ["light", "dark"]) {
      const built = frame(`Card preview, ${theme}`);
      expect(built?.getAttribute("sandbox")).toBe("allow-same-origin");
      expect(built?.getAttribute("srcdoc")).toContain("Berth 4");
      expect(built?.getAttribute("srcdoc")).toContain(DESIGN_PREVIEW_CSP);
    }
  });
});
