// @vitest-environment jsdom
import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ProjectId } from "@specweave-studio/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  check: null as { otherAccounts?: { using: number; unknown: number } } | null,
  later: null as { otherAccounts?: { using: number; unknown: number } } | null,
  file: { status: "missing", file: null } as { status: string; file: object | null },
  save: vi.fn(),
  reads: 0,
}));
vi.mock("../../hooks/useSettings", () => ({
  useEnvironmentSettings: () => state.settings,
  useProjectOverrideWriteMode: () => "per-key",
}));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/server", () => ({ serverEnvironment: { updateSettings: "update" } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.save }));
vi.mock("../../hooks/useStudioProjectFileScripts", () => ({
  useStudioProjectFileState: () => state.file,
}));
vi.mock("../../studio/useProjectFolderHealth", () => ({
  RECHECK_AFTER_MS: 120_000,
  readProjectFolderCheck: async () => {
    state.reads += 1;
    return state.later;
  },
  useProjectFolderCheck: () => state.check,
  useProjectFolderCheckCommand: () => null,
}));

const { SharedFolderNotice } = await import("./SharedFolderNotice");

const environmentId = EnvironmentId.make("env-m4");
const projectId = ProjectId.make("project-atlas");
const project = { environmentId, id: projectId, workspaceRoot: "/work/atlas" };

describe("SharedFolderNotice", () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    state.settings = DEFAULT_SERVER_SETTINGS;
    state.check = { otherAccounts: { using: 1, unknown: 0 } };
    state.file = { status: "missing", file: null };
    state.save.mockReset();
    state.save.mockResolvedValue({ _tag: "Success" });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });
  const render = () => act(async () => root.render(<SharedFolderNotice project={project} />));
  const notice = () => container.querySelector("[data-testid='shared-folder-notice']");
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === label)!;

  it("saves either answer as the project's own Use worktrees choice", async () => {
    await render();
    await act(async () => button("Use worktrees for this project").click());
    await act(async () => button("Keep sharing the folder").click());
    expect(
      state.save.mock.calls.map(([{ input }]) => input.patch.projectSettingsOverrideChanges),
    ).toEqual([
      { [projectId]: { set: { defaultThreadEnvMode: "worktree" } } },
      { [projectId]: { set: { defaultThreadEnvMode: "local" } } },
    ]);
  });

  it("stays away once the project has a choice, with one account, or when only unknown", async () => {
    state.settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: { [projectId]: { defaultThreadEnvMode: "local" } },
    };
    await render();
    expect(notice()).toBeNull();
    state.settings = DEFAULT_SERVER_SETTINGS;
    // The checkout's specweave-studio.json already sets the mode.
    state.file = { status: "valid", file: { defaultThreadEnvMode: "worktree" } };
    await render();
    expect(notice()).toBeNull();
    state.file = { status: "missing", file: null };
    state.check = { otherAccounts: { using: 0, unknown: 2 } };
    await render();
    expect(notice()).toBeNull();
    state.check = {};
    await render();
    expect(notice()).toBeNull();
  });

  it("appears on an open page once an account not known yet says it uses the folder", async () => {
    vi.useFakeTimers();
    try {
      state.check = { otherAccounts: { using: 0, unknown: 1 } };
      state.later = { otherAccounts: { using: 1, unknown: 0 } };
      await render();
      expect(notice()).toBeNull();
      await act(async () => vi.advanceTimersByTime(121_000));
      expect(notice()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops looking again after ten checks when an account never says", async () => {
    vi.useFakeTimers();
    try {
      state.check = { otherAccounts: { using: 0, unknown: 1 } };
      state.later = { otherAccounts: { using: 0, unknown: 1 } };
      state.reads = 0;
      await render();
      for (let step = 0; step < 15; step += 1) {
        await act(async () => vi.advanceTimersByTime(121_000));
      }
      expect(state.reads).toBe(10);
      expect(notice()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says so when the choice could not be saved", async () => {
    state.save.mockResolvedValue({ _tag: "Failure" });
    await render();
    await act(async () => button("Keep sharing the folder").click());
    expect(container.querySelector("[role='alert']")?.textContent).toBe(
      "Could not save your choice. Try again.",
    );
  });
});
