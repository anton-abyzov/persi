// @vitest-environment jsdom
import { EnvironmentId, ProjectId, ThreadId } from "@specweave-studio/contracts";
import type { ScopedThreadRef } from "@specweave-studio/contracts";
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { requestThreadMove, ThreadMoveDialogHost } from "./ThreadMoveDialog";

type MockProject = {
  environmentId: EnvironmentId;
  id: ProjectId;
  title: string;
  workspaceRoot: string | null;
  faviconPath: string | null;
  projectIcon:
    | { kind: "lucide"; name: string; color?: string }
    | { kind: "emoji"; emoji: string }
    | { kind: "monogram"; text: string; color?: string }
    | null;
  workspaceSettings?: {
    logicalProject?: {
      id?: string;
      title?: string;
      members: ReadonlyArray<{ environmentId: EnvironmentId; projectId: ProjectId }>;
    };
  } | null;
};

type CommandResult =
  | { _tag: "Success"; value: unknown }
  | { _tag: "Failure"; cause: { _tag: "Fail"; error: Error } };

const state = vi.hoisted(() => ({
  projects: [] as MockProject[],
  scratchRoot: "/Users/me/.specwithcode/m4/scratch" as string | null,
  thread: null as null | {
    environmentId: EnvironmentId;
    id: ThreadId;
    projectId: ProjectId;
    title: string;
    movedTo: null | { title: string; threadId?: unknown };
    leftProject: null | { projectId: ProjectId; title: string };
    runtime: null | { status: "running" | "queued" | "idle" };
  },
  offline: false,
  supportsListing: true,
  readOpeningCalls: [] as unknown[],
  moveCalls: [] as Array<{ environmentId: string; input: Record<string, unknown> }>,
  readOpeningImpl: async (): Promise<CommandResult> => ({
    _tag: "Success",
    value: { text: "Original opening request", attachmentCount: 0 },
  }),
  moveImpl: async (): Promise<CommandResult> => ({
    _tag: "Success",
    value: { sequence: 42 },
  }),
  waitOutcome: "kept" as "kept" | "restarted" | null,
  waitGate: null as Promise<void> | null,
  waitCalls: [] as Array<Record<string, unknown>>,
  toasts: [] as Array<Record<string, unknown>>,
  navigations: [] as Array<Record<string, unknown>>,
  promptDrafts: [] as Array<{ ref: unknown; text: string }>,
  threadListeners: new Set<() => void>(),
}));

vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({
    navigate: async (args: Record<string, unknown>) => {
      state.navigations.push(args);
    },
  }),
}));

vi.mock("../composerDraftStore", () => ({
  useComposerDraftStore: {
    getState: () => ({
      setPrompt: (ref: unknown, text: string) => {
        state.promptDrafts.push({ ref, text });
      },
    }),
  },
}));

vi.mock("../state/entities", () => ({
  readThreadShell: () => state.thread,
  useThreadShell: () =>
    useSyncExternalStore(
      (listener) => {
        state.threadListeners.add(listener);
        return () => {
          state.threadListeners.delete(listener);
        };
      },
      () => state.thread,
    ),
  useProjects: () => state.projects,
  useServerConfigs: () =>
    new Map([
      [
        envId,
        {
          scratchWorkspaceRoot: state.scratchRoot,
          environment: { capabilities: { threadMoveToChats: state.supportsListing } },
        },
      ],
    ]),
  waitForThreadMoveOutcome: async (input: Record<string, unknown>) => {
    state.waitCalls.push(input);
    if (state.waitGate !== null) await state.waitGate;
    return state.waitOutcome;
  },
}));

vi.mock("../state/environments", () => ({
  useEnvironment: () => ({ label: "m4" }),
}));

vi.mock("../studio/machineNickname", () => ({
  useMachineNicknames: () => (_id: string, label?: string | null) => label ?? "m4",
}));

vi.mock("../studio/unreachableHosts", () => ({
  useHostOffline: () => state.offline,
}));

vi.mock("../state/threads", () => ({
  threadEnvironment: {
    readOpeningRequest: "readOpeningRequest",
    moveToProject: "moveToProject",
  },
}));

const stableReadOpening = async (args: unknown) => {
  state.readOpeningCalls.push(args);
  return await state.readOpeningImpl();
};
const stableMoveToProject = async (args: {
  environmentId: string;
  input: Record<string, unknown>;
}) => {
  state.moveCalls.push(args);
  return await state.moveImpl();
};

vi.mock("../state/use-orchestration-command", () => ({
  useOrchestrationCommand: (command: string) =>
    command === "readOpeningRequest" ? stableReadOpening : stableMoveToProject,
}));

vi.mock("@specweave-studio/client-runtime/state/runtime", () => ({
  isAtomCommandInterrupted: () => false,
  squashAtomCommandFailure: (result: { cause?: { error?: unknown } }) =>
    result.cause?.error ?? new Error("Move failed"),
}));

vi.mock("./ProjectFavicon", () => ({
  ProjectFavicon: ({ project }: { project: MockProject }) => (
    <span
      data-testid={`project-icon-${project.id}`}
      data-icon-kind={project.projectIcon?.kind ?? "derived"}
      data-icon-title={project.title}
    >
      {project.projectIcon?.kind === "emoji"
        ? project.projectIcon.emoji
        : project.projectIcon?.kind === "monogram"
          ? project.projectIcon.text
          : project.projectIcon?.kind === "lucide"
            ? project.projectIcon.name
            : project.title.slice(0, 2).toUpperCase()}
    </span>
  ),
}));

vi.mock("./ui/toast", () => ({
  stackedThreadToast: (toast: Record<string, unknown>) => toast,
  toastManager: {
    add: (toast: Record<string, unknown>) => {
      state.toasts.push(toast);
    },
  },
}));

const envId = EnvironmentId.make("env-m4");
const remoteEnvId = EnvironmentId.make("env-m3");
const scratchId = ProjectId.make("project-scratch");
const specweaveId = ProjectId.make("project-specweave");
const specweaveRemoteId = ProjectId.make("project-specweave-m3");
const easychampId = ProjectId.make("project-easychamp");
const northstarId = ProjectId.make("project-northstar");
const threadRef: ScopedThreadRef = {
  environmentId: envId,
  threadId: ThreadId.make("thread-rea"),
};

let container: HTMLDivElement;
let root: Root;

function buildDefaultProjects(): MockProject[] {
  const sharedLogical = {
    id: "logical-specweave",
    title: "SpecWeave",
    members: [
      { environmentId: envId, projectId: specweaveId },
      { environmentId: remoteEnvId, projectId: specweaveRemoteId },
    ],
  };
  return [
    {
      environmentId: envId,
      id: scratchId,
      title: "Scratch",
      workspaceRoot: "/Users/me/.specwithcode/m4/scratch",
      faviconPath: null,
      projectIcon: null,
      workspaceSettings: null,
    },
    {
      environmentId: envId,
      id: specweaveId,
      title: "specweave-umb",
      workspaceRoot: "/Users/me/Projects/specweave-umb",
      faviconPath: null,
      // No local icon: should borrow shared Lucide icon from linked m3 sibling.
      projectIcon: null,
      workspaceSettings: { logicalProject: sharedLogical },
    },
    {
      environmentId: remoteEnvId,
      id: specweaveRemoteId,
      title: "specweave-umb",
      workspaceRoot: "/Users/m3/Projects/specweave-umb",
      faviconPath: null,
      projectIcon: { kind: "lucide", name: "layers", color: "amber" },
      workspaceSettings: { logicalProject: sharedLogical },
    },
    {
      environmentId: envId,
      id: easychampId,
      title: "EasyChamp",
      workspaceRoot: "/Users/me/Projects/easychamp",
      faviconPath: null,
      projectIcon: { kind: "emoji", emoji: "⚽" },
      workspaceSettings: null,
    },
    {
      environmentId: envId,
      id: northstarId,
      title: "Northstar Docs",
      workspaceRoot: "/Users/me/Projects/northstar-site",
      faviconPath: null,
      // No custom icon at all: should render automatic derived icon.
      projectIcon: null,
      workspaceSettings: null,
    },
  ];
}

function setInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function keyDown(target: HTMLElement, init: KeyboardEventInit & { isComposing?: boolean }) {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  if (init.isComposing) {
    Object.defineProperty(event, "isComposing", { value: true });
  }
  target.dispatchEvent(event);
  return event;
}

const getSearchInput = () => document.querySelector<HTMLInputElement>("input[role='combobox']");
const getOptions = () => [...document.querySelectorAll<HTMLElement>("[role='option']")];
const getButton = (pattern: RegExp) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
    pattern.test(btn.textContent ?? ""),
  );

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.projects = buildDefaultProjects();
  state.scratchRoot = "/Users/me/.specwithcode/m4/scratch";
  state.thread = {
    environmentId: envId,
    id: threadRef.threadId,
    projectId: scratchId,
    title: "REA reverse engineering research",
    movedTo: null,
    leftProject: null,
    runtime: null,
  };
  state.offline = false;
  state.supportsListing = true;
  state.readOpeningCalls = [];
  state.moveCalls = [];
  state.readOpeningImpl = async () => ({
    _tag: "Success",
    value: { text: "Original opening request", attachmentCount: 0 },
  });
  state.moveImpl = async () => ({
    _tag: "Success",
    value: { sequence: 42 },
  });
  state.waitOutcome = "kept";
  state.waitGate = null;
  state.waitCalls = [];
  state.toasts = [];
  state.navigations = [];
  state.promptDrafts = [];

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => {
    root.unmount();
  });
  container.remove();
  document.body.innerHTML = "";
});

describe("ThreadMoveDialog", () => {
  it("renders real project icons including shared sibling icons and automatic derived fallbacks", async () => {
    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });

    const specIcon = document.querySelector(`[data-testid="project-icon-${specweaveId}"]`);
    expect(specIcon?.getAttribute("data-icon-kind")).toBe("lucide");
    expect(specIcon?.textContent).toBe("layers");
    expect(specIcon?.getAttribute("data-icon-title")).toBe("specweave-umb");

    const ecIcon = document.querySelector(`[data-testid="project-icon-${easychampId}"]`);
    expect(ecIcon?.getAttribute("data-icon-kind")).toBe("emoji");
    expect(ecIcon?.textContent).toBe("⚽");

    const nsIcon = document.querySelector(`[data-testid="project-icon-${northstarId}"]`);
    expect(nsIcon?.getAttribute("data-icon-kind")).toBe("derived");
    expect(nsIcon?.textContent).toBe("NO");
  });

  it("skips readOpeningRequest for Chats in-place moves and runs it for project restarts", async () => {
    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });
    expect(state.readOpeningCalls).toHaveLength(0);

    // Close and reopen for a thread currently belonging to EasyChamp (restart move).
    await act(async () => {
      getButton(/^Cancel$/)?.click();
    });
    state.thread = {
      ...state.thread!,
      projectId: easychampId,
    };
    await act(async () => {
      void requestThreadMove(threadRef);
    });
    expect(state.readOpeningCalls).toHaveLength(1);
  });

  it("supports keyboard-only filtering, arrow/home/end navigation, IME guard, zero-match guard, and Enter submit in Chats mode", async () => {
    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });

    const input = getSearchInput()!;
    expect(input).not.toBeNull();
    expect(getOptions()).toHaveLength(3);

    // Navigate with ArrowDown, End, Home, ArrowUp
    await act(async () => {
      keyDown(input, { key: "ArrowDown" });
    });
    expect(input.getAttribute("aria-activedescendant")).toContain(easychampId);

    await act(async () => {
      keyDown(input, { key: "End" });
    });
    expect(input.getAttribute("aria-activedescendant")).toContain(northstarId);

    await act(async () => {
      keyDown(input, { key: "Home" });
    });
    expect(input.getAttribute("aria-activedescendant")).toContain(specweaveId);

    // IME composition Enter must not submit
    await act(async () => {
      keyDown(input, { key: "Enter", isComposing: true });
    });
    expect(state.moveCalls).toHaveLength(0);

    // Zero matches: Enter must not submit; Clear search restores options
    await act(async () => {
      setInputValue(input, "no-such-project");
    });
    expect(getOptions()).toHaveLength(0);
    await act(async () => {
      keyDown(input, { key: "Enter" });
    });
    expect(state.moveCalls).toHaveLength(0);

    await act(async () => {
      getButton(/Clear search/)?.click();
    });
    expect(getOptions()).toHaveLength(3);

    // Filter to Northstar by folder basename and submit with Enter
    await act(async () => {
      setInputValue(input, "northstar-site");
    });
    expect(getOptions()).toHaveLength(1);
    await act(async () => {
      keyDown(input, { key: "Enter" });
    });

    expect(state.moveCalls).toHaveLength(1);
    expect(state.moveCalls[0]?.input).toMatchObject({
      threadId: threadRef.threadId,
      targetProjectId: northstarId,
      keepsThread: true,
    });
    expect(state.waitCalls[0]).toMatchObject({ minSequence: 42 });
    expect(state.toasts).toHaveLength(1);
    expect(state.toasts[0]?.title).toBe("Moved to Northstar Docs");
  });

  it("selects without auto-submitting on Enter in project-to-project restart mode", async () => {
    state.thread = {
      ...state.thread!,
      projectId: easychampId,
    };
    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });

    const input = getSearchInput()!;
    await act(async () => {
      keyDown(input, { key: "ArrowDown" });
    });
    await act(async () => {
      keyDown(input, { key: "Enter" });
    });

    expect(state.moveCalls).toHaveLength(0);
    const selected = getOptions().find((el) => el.getAttribute("aria-selected") === "true");
    expect(selected?.textContent).toContain("Northstar Docs");
  });

  it("closes on Escape and restores focus to a connected opener or fallback when opener unmounts", async () => {
    const opener = document.createElement("button");
    opener.textContent = "Move trigger";
    document.body.append(opener);
    opener.focus();

    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });

    const input = getSearchInput()!;
    await act(async () => {
      keyDown(input, { key: "Escape" });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(getSearchInput()).toBeNull();
    expect(document.activeElement).toBe(opener);

    // Now simulate a transient menu item opener that unmounts before Escape.
    const breadcrumb = document.createElement("nav");
    breadcrumb.setAttribute("aria-label", "Thread breadcrumb");
    const breadcrumbBtn = document.createElement("button");
    breadcrumbBtn.textContent = "Breadcrumb";
    breadcrumb.append(breadcrumbBtn);
    document.body.append(breadcrumb);

    const transientItem = document.createElement("button");
    transientItem.textContent = "Transient Menu Item";
    document.body.append(transientItem);
    transientItem.focus();

    await act(async () => {
      void requestThreadMove(threadRef);
    });
    transientItem.remove();

    const reopenedInput = getSearchInput()!;
    await act(async () => {
      keyDown(reopenedInput, { key: "Escape" });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(breadcrumbBtn);
  });

  it("shows a slow-move status banner after 2.5s, allows closing while moving, and still toasts on completion", async () => {
    vi.useFakeTimers();
    let resolveMove!: (result: CommandResult) => void;
    state.moveImpl = () =>
      new Promise<CommandResult>((resolve) => {
        resolveMove = resolve;
      });

    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });

    await act(async () => {
      getOptions()[0]?.click();
    });
    await act(async () => {
      getButton(/^Move to SpecWeave$/)?.click();
    });

    expect(getButton(/^Moving…$/)?.disabled).toBe(true);
    expect(getButton(/^Cancel$/)?.disabled).toBe(true);
    expect(document.querySelector("[role='status']")).toBeNull();

    // Advance past 2.5s slow notice threshold
    await act(async () => {
      vi.advanceTimersByTime(2_600);
    });

    const status = document.querySelector("[role='status']");
    expect(status?.textContent).toContain("Still moving to SpecWeave");
    const closeBtn = getButton(/^Close$/);
    expect(closeBtn?.disabled).toBe(false);

    // Close dialog while move is still running in the background
    await act(async () => {
      closeBtn?.click();
    });
    expect(getSearchInput()).toBeNull();

    // Server confirms later; toast still fires
    await act(async () => {
      resolveMove({ _tag: "Success", value: { sequence: 99 } });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.toasts).toHaveLength(1);
    expect(state.toasts[0]?.title).toBe("Moved to SpecWeave");
  });

  it("keeps the dialog open on error and retries with the exact same commandId", async () => {
    let attempts = 0;
    state.moveImpl = async () => {
      attempts += 1;
      if (attempts === 1) {
        return {
          _tag: "Failure",
          cause: { _tag: "Fail", error: new Error("Host temporarily busy") },
        };
      }
      return { _tag: "Success", value: { sequence: 55 } };
    };

    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });

    await act(async () => {
      getOptions()[0]?.click();
    });
    await act(async () => {
      getButton(/^Move to SpecWeave$/)?.click();
    });

    const alert = document.querySelector("[role='alert']");
    expect(alert?.textContent).toContain("Host temporarily busy");
    expect(state.moveCalls).toHaveLength(1);
    const firstCommandId = state.moveCalls[0]?.input.commandId;
    expect(typeof firstCommandId).toBe("string");

    // Retry sends the identical commandId
    await act(async () => {
      getButton(/^Retry move to SpecWeave$/)?.click();
    });

    expect(state.moveCalls).toHaveLength(2);
    expect(state.moveCalls[1]?.input.commandId).toBe(firstCommandId);
    expect(getSearchInput()).toBeNull();
    expect(state.toasts).toHaveLength(1);
  });

  it("does not navigate blindly to a missing thread when a restart move wait times out", async () => {
    state.thread = {
      ...state.thread!,
      projectId: easychampId,
    };
    state.waitOutcome = null;

    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });

    await act(async () => {
      getOptions()[0]?.click();
    });
    await act(async () => {
      getButton(/^Move to SpecWeave$/)?.click();
    });

    expect(state.navigations).toHaveLength(0);
    expect(state.toasts).toHaveLength(1);
    expect(state.toasts[0]?.description).toContain("once the host finishes syncing");
  });

  it("ignores resting pointer events after keyboard navigation until the pointer actually moves", async () => {
    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });

    const input = getSearchInput()!;
    const options = getOptions();
    expect(options).toHaveLength(3);

    // Move keyboard highlight to last row (End)
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(input.getAttribute("aria-activedescendant")).toContain(northstarId);

    // First synthetic pointermove at resting coordinates over row 0 must not steal highlight
    await act(async () => {
      options[0]?.dispatchEvent(
        new MouseEvent("pointermove", { clientX: 200, clientY: 120, bubbles: true }),
      );
    });
    expect(input.getAttribute("aria-activedescendant")).toContain(northstarId);

    // Repeated pointermove at the exact same coordinates must also be ignored
    await act(async () => {
      options[1]?.dispatchEvent(
        new MouseEvent("pointermove", { clientX: 200, clientY: 120, bubbles: true }),
      );
    });
    expect(input.getAttribute("aria-activedescendant")).toContain(northstarId);

    // Real pointer movement to new coordinates updates highlight to that row
    await act(async () => {
      options[1]?.dispatchEvent(
        new MouseEvent("pointermove", { clientX: 212, clientY: 148, bubbles: true }),
      );
    });
    expect(input.getAttribute("aria-activedescendant")).toContain(easychampId);
  });

  it("keeps search input focused after a failed keyboard Enter so a second Enter retries with the same commandId", async () => {
    let attempts = 0;
    state.moveImpl = async () => {
      attempts += 1;
      if (attempts === 1) {
        return {
          _tag: "Failure",
          cause: { _tag: "Fail", error: new Error("Temporary network hiccup") },
        };
      }
      return { _tag: "Success", value: { sequence: 61 } };
    };

    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });

    const input = getSearchInput()!;
    input.focus();
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(state.moveCalls).toHaveLength(1);
    expect(document.activeElement).toBe(input);
    expect(input.disabled).toBe(false);

    // Pressing Enter again retries immediately with the exact same commandId
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(state.moveCalls).toHaveLength(2);
    expect(state.moveCalls[1]?.input.commandId).toBe(state.moveCalls[0]?.input.commandId);
    expect(getSearchInput()).toBeNull();
  });

  it("updates open dialog UI and reveals restart fields when another client moves a running chat", async () => {
    state.waitOutcome = "restarted";
    state.thread = {
      ...state.thread!,
      runtime: { status: "running" },
    };
    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });

    expect(document.body.textContent).toContain("keeps its conversation and folder");
    expect(document.querySelector("textarea")).toBeNull();
    expect(state.readOpeningCalls).toHaveLength(0);

    // Another client moves the running chat into EasyChamp while our dialog stays open
    await act(async () => {
      state.thread = {
        ...state.thread!,
        projectId: easychampId,
      };
      for (const listener of state.threadListeners) listener();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain("stops in EasyChamp and starts over");
    expect(document.body.textContent).toContain("Start it there now");
    const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
    expect(textarea).not.toBeNull();
    expect(textarea?.value).toBe("Original opening request");
    expect(state.readOpeningCalls).toHaveLength(1);
    // EasyChamp is no longer a target once the thread lives there
    expect(getOptions().some((el) => el.textContent?.includes("EasyChamp"))).toBe(false);

    await act(async () => {
      getOptions()[0]?.click();
    });
    await act(async () => {
      getButton(/^Move to SpecWeave$/)?.click();
    });

    expect(state.moveCalls).toHaveLength(1);
    expect(state.moveCalls[0]?.input.keepsThread).toBe(false);
    expect(state.moveCalls[0]?.input.start).toMatchObject({ text: "Original opening request" });
    expect(state.navigations).toHaveLength(1);
  });

  it("switches to restart form instead of dead-ending when a running chat moves right before submit", async () => {
    state.waitOutcome = "restarted";
    state.thread = {
      ...state.thread!,
      runtime: { status: "running" },
    };
    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });

    await act(async () => {
      getOptions()[0]?.click();
    });

    // External move lands in shell store right before submit fires (prior to React re-render)
    state.thread = {
      ...state.thread!,
      projectId: easychampId,
    };

    await act(async () => {
      getButton(/^Move to SpecWeave$/)?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Must not dispatch blindly or dead-end with hidden fields; reveals restart UI + alert
    expect(state.moveCalls).toHaveLength(0);
    const alert = document.querySelector("[role='alert']");
    expect(alert?.textContent).toContain("now in EasyChamp");
    expect(alert?.textContent).toContain("review the opening request and confirm");
    expect(document.body.textContent).toContain("stops in EasyChamp and starts over");
    expect(document.body.textContent).toContain("Start it there now");
    const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
    expect(textarea).not.toBeNull();
    expect(textarea?.value).toBe("Original opening request");
    expect(state.readOpeningCalls).toHaveLength(1);

    // Confirming now dispatches the restart cleanly with the fetched opening request
    await act(async () => {
      getButton(/^Move to SpecWeave$/)?.click();
    });
    expect(state.moveCalls).toHaveLength(1);
    expect(state.moveCalls[0]?.input.keepsThread).toBe(false);
    expect(state.moveCalls[0]?.input.start).toMatchObject({ text: "Original opening request" });
    expect(state.navigations).toHaveLength(1);
  });

  it("ignores Escape and navigation keys while IME composition is active", async () => {
    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });

    const input = getSearchInput()!;
    const initialActive = input.getAttribute("aria-activedescendant");
    await act(async () => {
      const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
      Object.defineProperty(esc, "isComposing", { value: true });
      input.dispatchEvent(esc);
      const down = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true });
      Object.defineProperty(down, "isComposing", { value: true });
      input.dispatchEvent(down);
    });

    expect(getSearchInput()).not.toBeNull();
    expect(input.getAttribute("aria-activedescendant")).toBe(initialActive);
  });

  it.each([
    { via: "button" as const, running: false },
    { via: "button" as const, running: true },
    { via: "enter" as const, running: false },
    { via: "enter" as const, running: true },
  ])(
    "retries a landed-but-failed in-place move with the same commandId ($via, running=$running)",
    async ({ via, running }) => {
      let attempts = 0;
      if (running) {
        state.thread = {
          ...state.thread!,
          runtime: { status: "running" },
        };
      }
      state.moveImpl = async () => {
        attempts += 1;
        if (attempts === 1) {
          // Simulate step 1 (project change) committing before step 2 (access mode) fails.
          state.thread = {
            ...state.thread!,
            projectId: specweaveId,
          };
          for (const listener of state.threadListeners) listener();
          return {
            _tag: "Failure",
            cause: {
              _tag: "Fail",
              error: new Error("The chat moved to SpecWeave, but its access mode did not change."),
            },
          };
        }
        return { _tag: "Success", value: { sequence: 55 } };
      };

      await act(async () => {
        root.render(<ThreadMoveDialogHost />);
      });
      await act(async () => {
        void requestThreadMove(threadRef);
      });
      await act(async () => {
        getOptions()[0]?.click();
      });
      await act(async () => {
        getButton(/^Move to SpecWeave$/)?.click();
      });
      await act(async () => {
        await Promise.resolve();
      });

      // Target remains selectable/selected, Retry button stays enabled, and restart form does not hijack retry.
      const retryButton = getButton(/^Retry move to SpecWeave$/);
      expect(retryButton).toBeDefined();
      expect(retryButton?.disabled).toBe(false);
      expect(document.querySelector("textarea")).toBeNull();
      expect(document.querySelector("[role='alert']")?.textContent).toContain(
        "access mode did not change",
      );

      await act(async () => {
        if (via === "enter") {
          getSearchInput()!.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
          );
        } else {
          retryButton?.click();
        }
      });

      expect(state.moveCalls).toHaveLength(2);
      expect(state.moveCalls[1]?.input.commandId).toBe(state.moveCalls[0]?.input.commandId);
      expect(state.moveCalls[1]?.input.keepsThread).toBe(true);
      expect(state.moveCalls[1]?.input.targetProjectId).toBe(specweaveId);
      expect(getSearchInput()).toBeNull();
    },
  );

  it("clears the landed-but-failed retry freeze and switches to restart mode if the user picks another project", async () => {
    state.moveImpl = async () => {
      state.thread = {
        ...state.thread!,
        projectId: specweaveId,
      };
      for (const listener of state.threadListeners) listener();
      return {
        _tag: "Failure",
        cause: {
          _tag: "Fail",
          error: new Error("The chat moved to SpecWeave, but its access mode did not change."),
        },
      };
    };

    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });
    await act(async () => {
      getOptions()[0]?.click();
    });
    await act(async () => {
      getButton(/^Move to SpecWeave$/)?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(getButton(/^Retry move to SpecWeave$/)).toBeDefined();
    const chatsToggleBefore = document.querySelector<HTMLElement>("[role='checkbox']");
    expect(chatsToggleBefore?.getAttribute("aria-disabled")).toBe("true");

    // Choosing a different project (EasyChamp) clears the retry freeze and reveals restart UI from SpecWeave.
    const easyOption = getOptions().find((option) => option.textContent?.includes("EasyChamp"));
    await act(async () => {
      easyOption?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain("stops in specweave-umb and starts over");
    expect(document.querySelector("textarea")).not.toBeNull();
    expect(getButton(/^Move to EasyChamp$/)).toBeDefined();
    expect(getOptions().some((option) => option.textContent?.includes("SpecWeave"))).toBe(false);
    const chatsToggleAfter = Array.from(document.querySelectorAll<HTMLElement>("label"))
      .find((label) => label.textContent?.includes("Also keep it in Chats"))
      ?.querySelector<HTMLElement>("[role='checkbox']");
    expect(chatsToggleAfter?.getAttribute("aria-disabled")).not.toBe("true");
  });

  it("disables 'Also keep it in Chats' during a landed-but-failed retry so toggling cannot lose the retry", async () => {
    let attempts = 0;
    state.supportsListing = true;
    state.moveImpl = async () => {
      attempts += 1;
      if (attempts === 1) {
        state.thread = {
          ...state.thread!,
          projectId: specweaveId,
        };
        for (const listener of state.threadListeners) listener();
        return {
          _tag: "Failure",
          cause: {
            _tag: "Fail",
            error: new Error("The chat moved to SpecWeave, but its access mode did not change."),
          },
        };
      }
      return { _tag: "Success", value: { sequence: 56 } };
    };

    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });
    await act(async () => {
      getOptions()[0]?.click();
    });
    await act(async () => {
      getButton(/^Move to SpecWeave$/)?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const chatsLabel = Array.from(document.querySelectorAll<HTMLLabelElement>("label")).find(
      (label) => label.textContent?.includes("Also keep it in Chats"),
    );
    const chatsCheckbox = chatsLabel?.querySelector<HTMLElement>("[role='checkbox']");
    expect(chatsCheckbox).not.toBeNull();
    expect(chatsCheckbox?.getAttribute("aria-disabled")).toBe("true");
    expect(chatsCheckbox?.hasAttribute("data-disabled")).toBe(true);

    // Clicking the disabled checkbox or its label must not clear failedRetry or drop the retry button.
    await act(async () => {
      chatsCheckbox?.click();
      chatsLabel?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const retryButton = getButton(/^Retry move to SpecWeave$/);
    expect(retryButton).toBeDefined();
    expect(retryButton?.disabled).toBe(false);
    expect(document.querySelector("textarea")).toBeNull();

    await act(async () => {
      retryButton?.click();
    });

    expect(state.moveCalls).toHaveLength(2);
    expect(state.moveCalls[1]?.input.commandId).toBe(state.moveCalls[0]?.input.commandId);
    expect(state.moveCalls[1]?.input.keepsThread).toBe(true);
    expect(state.moveCalls[1]?.input.targetProjectId).toBe(specweaveId);
    expect(getSearchInput()).toBeNull();
  });

  it("retries a landed-but-failed in-place move with the same commandId when the shell syncs after the failure", async () => {
    let attempts = 0;
    state.supportsListing = true;
    state.moveImpl = async () => {
      attempts += 1;
      if (attempts === 1) {
        return {
          _tag: "Failure",
          cause: {
            _tag: "Fail",
            error: new Error("The chat moved to SpecWeave, but its access mode did not change."),
          },
        };
      }
      return { _tag: "Success", value: { sequence: 57 } };
    };

    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });
    await act(async () => {
      getOptions()[0]?.click();
    });
    await act(async () => {
      getButton(/^Move to SpecWeave$/)?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Shell catches up after the failure alert has already rendered.
    await act(async () => {
      state.thread = {
        ...state.thread!,
        projectId: specweaveId,
      };
      for (const listener of state.threadListeners) listener();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const chatsCheckbox = Array.from(document.querySelectorAll<HTMLLabelElement>("label"))
      .find((label) => label.textContent?.includes("Also keep it in Chats"))
      ?.querySelector<HTMLElement>("[role='checkbox']");
    expect(chatsCheckbox?.getAttribute("aria-disabled")).toBe("true");
    const retryButton = getButton(/^Retry move to SpecWeave$/);
    expect(retryButton).toBeDefined();
    expect(retryButton?.disabled).toBe(false);
    expect(document.querySelector("textarea")).toBeNull();

    await act(async () => {
      retryButton?.click();
    });

    expect(state.moveCalls).toHaveLength(2);
    expect(state.moveCalls[1]?.input.commandId).toBe(state.moveCalls[0]?.input.commandId);
    expect(state.moveCalls[1]?.input.keepsThread).toBe(true);
    expect(state.moveCalls[1]?.input.targetProjectId).toBe(specweaveId);
    expect(getSearchInput()).toBeNull();
  });

  it("preserves the original retry commandId when 'Also keep it in Chats' is toggled after failure before shell sync", async () => {
    let attempts = 0;
    state.supportsListing = true;
    state.moveImpl = async () => {
      attempts += 1;
      if (attempts === 1) {
        return {
          _tag: "Failure",
          cause: {
            _tag: "Fail",
            error: new Error("The chat moved to SpecWeave, but its access mode did not change."),
          },
        };
      }
      return { _tag: "Success", value: { sequence: 58 } };
    };

    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });
    await act(async () => {
      getOptions()[0]?.click();
    });
    await act(async () => {
      getButton(/^Move to SpecWeave$/)?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Before the shell syncs, the checkbox is still enabled; toggle it on.
    const findChatsCheckbox = () =>
      Array.from(document.querySelectorAll<HTMLLabelElement>("label"))
        .find((label) => label.textContent?.includes("Also keep it in Chats"))
        ?.querySelector<HTMLElement>("[role='checkbox']");
    const checkboxBeforeSync = findChatsCheckbox();
    expect(checkboxBeforeSync).not.toBeNull();
    expect(checkboxBeforeSync?.getAttribute("aria-disabled")).not.toBe("true");

    await act(async () => {
      checkboxBeforeSync?.click();
    });
    expect(findChatsCheckbox()?.getAttribute("aria-checked")).toBe("true");

    // Now the live shell catches up and confirms the in-place move had already landed on SpecWeave.
    await act(async () => {
      state.thread = {
        ...state.thread!,
        projectId: specweaveId,
      };
      for (const listener of state.threadListeners) listener();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const checkboxAfterSync = findChatsCheckbox();
    expect(checkboxAfterSync?.getAttribute("aria-disabled")).toBe("true");
    expect(checkboxAfterSync?.getAttribute("aria-checked")).toBe("false");
    const retryButton = getButton(/^Retry move to SpecWeave$/);
    expect(retryButton).toBeDefined();
    expect(retryButton?.disabled).toBe(false);
    expect(document.querySelector("textarea")).toBeNull();

    await act(async () => {
      retryButton?.click();
    });

    expect(state.moveCalls).toHaveLength(2);
    expect(state.moveCalls[1]?.input.commandId).toBe(state.moveCalls[0]?.input.commandId);
    expect(state.moveCalls[1]?.input.keepsThread).toBe(true);
    expect(state.moveCalls[1]?.input.targetProjectId).toBe(specweaveId);
    expect(state.moveCalls[1]?.input.listing).toBeUndefined();
    expect(getSearchInput()).toBeNull();
  });

  it("uses a new commandId and updated listing when 'Also keep it in Chats' is toggled after an unlanded failure", async () => {
    let attempts = 0;
    state.supportsListing = true;
    state.moveImpl = async () => {
      attempts += 1;
      if (attempts === 1) {
        return {
          _tag: "Failure",
          cause: {
            _tag: "Fail",
            error: new Error("Host temporarily busy"),
          },
        };
      }
      return { _tag: "Success", value: { sequence: 59 } };
    };

    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });
    await act(async () => {
      getOptions()[0]?.click();
    });
    await act(async () => {
      getButton(/^Move to SpecWeave$/)?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const chatsCheckbox = Array.from(document.querySelectorAll<HTMLLabelElement>("label"))
      .find((label) => label.textContent?.includes("Also keep it in Chats"))
      ?.querySelector<HTMLElement>("[role='checkbox']");
    await act(async () => {
      chatsCheckbox?.click();
    });

    await act(async () => {
      getButton(/^Retry move to SpecWeave$/)?.click();
    });

    expect(state.moveCalls).toHaveLength(2);
    expect(state.moveCalls[1]?.input.commandId).not.toBe(state.moveCalls[0]?.input.commandId);
    expect(state.moveCalls[1]?.input.listing).toBe("chats");
    expect(getSearchInput()).toBeNull();
  });

  const syncThread = async (thread: typeof state.thread) => {
    await act(async () => {
      state.thread = thread;
      for (const listener of state.threadListeners) listener();
    });
  };

  // A restart move to SpecWeave whose first try fails after the server marked the source as moved.
  const failRestartAfterRecording = async () => {
    state.thread = { ...state.thread!, projectId: easychampId };
    state.waitOutcome = "restarted";
    let attempts = 0;
    state.moveImpl = async () => {
      attempts += 1;
      return attempts === 1
        ? {
            _tag: "Failure",
            cause: {
              _tag: "Fail",
              error: new Error("This thread was moved but could not be stopped. Stop it."),
            },
          }
        : { _tag: "Success", value: { sequence: 61 } };
    };
    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });
    await act(async () => {
      getOptions()[0]?.click();
    });
    await act(async () => {
      getButton(/^Move to SpecWeave$/)?.click();
    });
    expect(state.moveCalls).toHaveLength(1);
  };

  it("sends Retry again after a restart move failed once the source was marked as moved", async () => {
    await failRestartAfterRecording();
    const first = state.moveCalls[0]!.input;
    await syncThread({
      ...state.thread!,
      movedTo: { title: "SpecWeave", threadId: first.targetThreadId },
    });

    await act(async () => {
      getButton(/^Retry move to SpecWeave$/)?.click();
    });

    expect(state.moveCalls).toHaveLength(2);
    expect(state.moveCalls[1]?.input).toEqual(first);
    expect(getSearchInput()).toBeNull();
  });

  it.each(["marked as moved", "archived out of the thread list"])(
    "keeps the first ids and listing when Chats is toggled before the source is %s",
    async (synced) => {
      await failRestartAfterRecording();
      const first = state.moveCalls[0]!.input;

      // Toggled before the shell syncs: the retry must still finish the first move.
      const findChatsCheckbox = () =>
        Array.from(document.querySelectorAll<HTMLLabelElement>("label"))
          .find((label) => label.textContent?.includes("Also keep it in Chats"))
          ?.querySelector<HTMLElement>("[role='checkbox']");
      await act(async () => {
        findChatsCheckbox()?.click();
      });
      await syncThread(
        synced === "marked as moved"
          ? { ...state.thread!, movedTo: { title: "SpecWeave", threadId: first.targetThreadId } }
          : null,
      );
      expect(findChatsCheckbox()?.getAttribute("aria-disabled")).toBe("true");
      expect(findChatsCheckbox()?.getAttribute("aria-checked")).toBe("false");

      await act(async () => {
        getButton(/^Retry move to SpecWeave$/)?.click();
      });

      expect(state.moveCalls).toHaveLength(2);
      expect(state.moveCalls[1]?.input).toEqual(first);
      expect(getSearchInput()).toBeNull();
      expect(state.toasts[0]?.title).toBe("Moved to SpecWeave");
      expect(state.navigations).toHaveLength(1);
    },
  );

  it("does not retry a failed restart move when the thread moved somewhere else meanwhile", async () => {
    await failRestartAfterRecording();
    await syncThread({
      ...state.thread!,
      movedTo: { title: "Northstar Docs", threadId: "thread-from-another-client" },
    });

    await act(async () => {
      getButton(/^Retry move to SpecWeave$/)?.click();
    });

    expect(state.moveCalls).toHaveLength(1);
    expect(document.querySelector("[role='alert']")?.textContent).toContain(
      'Already moved to "Northstar Docs"',
    );
  });

  it("shows the slow-move notice and allows closing while the moved thread is still syncing", async () => {
    vi.useFakeTimers();
    state.thread = { ...state.thread!, projectId: easychampId };
    state.waitOutcome = "restarted";
    let releaseWait!: () => void;
    state.waitGate = new Promise<void>((resolve) => {
      releaseWait = resolve;
    });
    await act(async () => {
      root.render(<ThreadMoveDialogHost />);
    });
    await act(async () => {
      void requestThreadMove(threadRef);
    });
    await act(async () => {
      getOptions()[0]?.click();
    });
    await act(async () => {
      getButton(/^Move to SpecWeave$/)?.click();
    });
    expect(state.waitCalls).toHaveLength(1);
    expect(getButton(/^Cancel$/)?.disabled).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(2_600);
    });
    expect(document.querySelector("[role='status']")?.textContent).toContain(
      "Still moving to SpecWeave",
    );
    await act(async () => {
      getButton(/^Close$/)?.click();
    });
    expect(getSearchInput()).toBeNull();

    await act(async () => {
      releaseWait();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(state.toasts).toHaveLength(1);
    expect(state.navigations).toHaveLength(0);
  });
});
