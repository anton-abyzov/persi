// @vitest-environment jsdom
import {
  EnvironmentId,
  ProjectId,
  type ProjectBoardCard,
  type ProjectBoardResult,
} from "@specweave-studio/contracts";
import { act, cloneElement, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { BoardThreadPlacement } from "../../../studio/boardThreadTotals";
import type { ProjectPaneBarProps } from "./ProjectPaneBar";

const runtime = vi.hoisted(() => ({
  reply: null as unknown,
  working: {} as Record<string, unknown>,
}));
vi.mock("./BoardThreads", async (original) => ({
  ...(await original<typeof import("./BoardThreads")>()),
  useBoardThreads: () => runtime.working,
}));
vi.mock("../../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ render, children }: { render: ReactElement; children: ReactNode }) =>
    cloneElement(render, {}, children),
  TooltipPopup: () => null,
}));
vi.mock("../../../studio/projectWorkspace", () => ({
  projectWorkspace: { board: () => ({ kind: "board" }) },
}));
vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: (atom: unknown) => ({
    data: atom === null ? undefined : runtime.reply,
    error: null,
    isPending: false,
    refresh: vi.fn(),
  }),
}));
vi.mock("../../../browser/useOpenLink", () => ({ useOpenLink: () => vi.fn() }));
vi.mock("../../../hooks/useNowMinute", () => ({ useNowMinute: () => "2026-11-14T12:00" }));
vi.mock("./ProjectPaneBar", () => ({ ProjectPaneBar: () => null }));
vi.mock("./LibraryFileViewer", () => ({ LibraryFileViewer: () => null }));

const { BoardPane } = await import("./BoardPane");

const projectId = ProjectId.make("atlas");
const card = (incrementId: string, column: ProjectBoardCard["column"]): ProjectBoardCard => ({
  incrementId,
  title: incrementId,
  status: column === "done" ? "completed" : "active",
  column,
  tasks: { total: 4, done: 1 },
  blocked: false,
  updatedAt: "2026-11-14T09:00:00.000Z",
  pullRequests: [],
  specPath: `/work/atlas/.specweave/increments/${incrementId}/spec.md`,
});
const reply: ProjectBoardResult = {
  projectId,
  cards: [card("0001-open", "active"), card("0002-done", "done")],
  counts: { planned: 0, active: 1, review: 0, done: 1 },
};
const placements: BoardThreadPlacement[] = [
  { group: "Waiting", incrementId: "0001-open" },
  { group: "Waiting", incrementId: null },
  { group: "Stopped", incrementId: "0002-done" },
  { group: "Stopped", incrementId: null },
  { group: "Stopped", incrementId: "0001-open" },
];
const TOTALS = "Threads: 2 waiting · 3 stopped";

let root: Root;
let container: HTMLDivElement;
const onTabChange = vi.fn();
const line = () => container.querySelector<HTMLButtonElement>(".sws-board-thread-summary");
const render = async (working: Record<string, unknown> = {}) => {
  runtime.working = {
    byIncrement: new Map(),
    placements,
    multiMachine: false,
    answered: true,
    readable: true,
    unreadResolved: 0,
    loaders: null,
    ...working,
  };
  await act(async () =>
    root.render(
      <BoardPane
        environmentId={EnvironmentId.make("host")}
        projectId={projectId}
        workspaceRoot="/work/atlas"
        bar={{ onTabChange } as unknown as ProjectPaneBarProps}
        specweave
        setup={null}
        threads={[]}
        onOpenThread={() => undefined}
        onAsk={() => undefined}
      />,
    ),
  );
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.useFakeTimers();
  localStorage.clear();
  onTabChange.mockClear();
  runtime.reply = reply;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("counts Waiting and Stopped threads, says how many no open card shows, and opens Threads", async () => {
  await render();
  expect(line()!.textContent).toBe(`${TOTALS} · 3 of them on no open card`);
  const label = line()!.getAttribute("aria-label");
  expect(label).toContain("2 with no increment, 1 on a finished or unlisted increment");
  expect(label).toContain("Open the Threads tab");
  await act(async () => line()!.click());
  expect(onTabChange).toHaveBeenCalledExactlyOnceWith("threads");
});

it("shows only the totals until the links were really read", async () => {
  await render({ answered: false });
  expect(line()!.textContent).toBe(TOTALS);
  await render({ readable: false });
  expect(line()!.textContent).toBe(TOTALS);
});

it("shows only the totals while a search narrows the cards", async () => {
  await render();
  const search = container.querySelector<HTMLInputElement>("input[type='search']")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "open");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => vi.advanceTimersByTime(1000));
  expect(line()!.textContent).toBe(TOTALS);
});

it("says how many resolved threads were not read, and is absent with nothing to say", async () => {
  await render({ placements: [], unreadResolved: 7 });
  expect(line()!.textContent).toBe("Threads: 0 waiting · 0 stopped · 7 resolved threads not read");
  await render({ placements: [], unreadResolved: 0 });
  expect(line()).toBeNull();
});

it("splits the not-done total into its groups, and drops the parts while a search narrows them", async () => {
  const total = () => container.querySelector("[data-not-done]")!;
  const parts = () => container.querySelector("[data-not-done-parts]");
  const parked: ProjectBoardCard = { ...card("0004-later", "planned"), shelf: "parked" };
  runtime.reply = {
    ...reply,
    cards: [card("0001-open", "active"), card("0003-next", "planned"), parked],
    counts: { planned: 2, active: 1, review: 0, done: 1, parked: 1 },
    notDone: 3,
  } satisfies ProjectBoardResult;
  await render();
  expect(total().parentElement!.textContent).toBe(
    "3 not done: 1\u00a0Active · 1\u00a0Planned · 1\u00a0Parked",
  );

  // A search reply: the counts cover the matches, the total is still the whole project's.
  runtime.reply = {
    ...reply,
    cards: [card("0001-open", "active")],
    counts: { planned: 0, active: 1, review: 0, done: 0 },
    notDone: 3,
  } satisfies ProjectBoardResult;
  await render();
  expect(total().textContent).toBe("3 not done");
  expect(parts()).toBeNull();
});
