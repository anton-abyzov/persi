// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { AsyncResult } from "effect/reactivity";
import { EnvironmentId, ThreadId } from "@specweave-studio/contracts";

import { useWorkspaceMissingRecovery } from "./useWorkspaceMissingRecovery";
import type { WorkspaceMissingRecoveryActions } from "./WorkspaceMissingRecovery";

const commands = vi.hoisted(() => ({
  restore: vi.fn(),
  update: vi.fn(),
  resume: vi.fn(),
  start: vi.fn(),
  relink: vi.fn(),
  detail: null as unknown,
}));
vi.mock("../../state/threads", () => ({
  threadEnvironment: { updateMetadata: "update", startTurn: "start" },
  environmentThreadDetails: { threadAtom: () => "detail" },
}));
vi.mock("../../rpc/atomRegistry", () => ({ appAtomRegistry: { get: () => commands.detail } }));
vi.mock("../../state/entities", () => ({
  useThreadShell: (ref: unknown) => (ref === null ? null : { projectId: "project-1" }),
}));
vi.mock("../studio/AttachFolderEmptyState", () => ({
  useAttachProjectFolder: (project: { id: string } | null) =>
    project === null ? null : commands.relink,
}));
vi.mock("../../state/vcs", () => ({
  vcsEnvironment: { restoreThreadWorkspace: "restore" },
}));
vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: (command: "update" | "start") => commands[command],
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: "restore") => commands[command],
}));

const environmentId = EnvironmentId.make("host");
const threadId = ThreadId.make("thread-1041");
const worktreePath = "/w/specweave-studio/fix-1041-design-create-reuse";

type HookInput = Parameters<typeof useWorkspaceMissingRecovery>[0];
const baseInput: HookInput = {
  environmentId,
  threadId,
  failureItemId: "item:1",
  failureCode: "workspace_missing",
  worktreePath,
  branch: "fix/1041-design-create-reuse",
  projectFolder: "/repos/specweave",
  enabled: true,
  canWriteSourceControl: true,
  resolveThread: null,
  resumeHeldQueue: (id) => commands.resume(id),
};

function renderRecovery(input: Partial<HookInput> = {}) {
  let actions: WorkspaceMissingRecoveryActions | undefined;
  function Probe() {
    actions = useWorkspaceMissingRecovery({ ...baseInput, ...input });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Probe />));
  act(() => root.unmount());
  return actions;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  commands.resume.mockResolvedValue(AsyncResult.success({ sequence: 1 }));
  commands.update.mockResolvedValue(AsyncResult.success({ sequence: 1 }));
  commands.start.mockResolvedValue(AsyncResult.success({ sequence: 1 }));
  commands.detail = null;
});
afterEach(() => vi.clearAllMocks());

it("recreates the folder, then releases the held queue", async () => {
  commands.restore.mockResolvedValue(
    AsyncResult.success({ status: "restored", repository: "/repos/specweave-studio", message: "" }),
  );
  const outcome = await renderRecovery()!.onRecreate!();

  expect(commands.restore).toHaveBeenCalledWith({ environmentId, input: { threadId } });
  expect(commands.resume).toHaveBeenCalledWith(threadId);
  expect(outcome).toEqual({ ok: true, message: "Folder restored. Send your message again." });
});

it("keeps the queue held and says why when its model check refuses", async () => {
  commands.restore.mockResolvedValue(
    AsyncResult.success({ status: "restored", repository: "/repos/specweave-studio", message: "" }),
  );
  commands.resume.mockRejectedValue(new Error("Queued requests use a different model."));
  const outcome = await renderRecovery()!.onRecreate!();

  expect(outcome).toEqual({ ok: false, message: "Queued requests use a different model." });
});

it("shows the server's reason and keeps the queue held when the branch is not found", async () => {
  const message = "Branch x was not found in /repos/x, so the folder can't be recreated.";
  commands.restore.mockResolvedValue(AsyncResult.success({ status: "branch-missing", message }));
  const outcome = await renderRecovery()!.onRecreate!();

  expect(commands.resume).not.toHaveBeenCalled();
  expect(outcome).toEqual({ ok: false, message });
});

it("moves the thread to the project folder only if its folder is unchanged", async () => {
  const outcome = await renderRecovery()!.onUseProjectFolder!();

  expect(commands.update).toHaveBeenCalledWith({
    environmentId,
    input: { threadId, worktreePath: null, expectedWorktreePath: worktreePath },
  });
  expect(commands.resume).toHaveBeenCalledTimes(1);
  expect(outcome.ok).toBe(true);
});

it("offers nothing for other failures and no recreate without source control", () => {
  expect(renderRecovery({ failureCode: "provider_open_failed" })).toBeUndefined();
  expect(renderRecovery({ enabled: false })).toBeUndefined();
  const withoutGit = renderRecovery({ canWriteSourceControl: false })!;
  expect(withoutGit.onRecreate).toBeUndefined();
  expect(withoutGit.onUseProjectFolder).toBeDefined();
  expect(withoutGit.onResolve).toBeUndefined();
});

describe("a thread in the project's own folder", () => {
  const inProjectFolder = { worktreePath: null, branch: null };

  it("sends the failed message again as the person's own, which releases the queue", async () => {
    const attachments = [{ type: "file", id: "notes", name: "notes.txt" }];
    commands.detail = {
      projection: {
        thread: { runtimeMode: "full-access", interactionMode: "default" },
        runs: [
          { id: "run:1", userMessageId: "message:1" },
          { id: "run:2", userMessageId: "message:2" },
        ],
        turnItems: [{ id: "item:1", runId: "run:1" }],
        messages: [
          { id: "message:1", text: "Draft the release notes.", attachments },
          { id: "message:2", text: "Another message.", attachments: [] },
        ],
      },
    };
    const outcome = await renderRecovery(inProjectFolder)!.onTryAgain!();

    expect(commands.start).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        threadId,
        message: {
          messageId: expect.any(String),
          role: "user",
          text: "Draft the release notes.",
          attachments,
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        dispatchMode: "start",
      },
    });
    expect(outcome.ok).toBe(true);
  });

  it("releases the queue when the failed message is not loaded", async () => {
    const outcome = await renderRecovery(inProjectFolder)!.onTryAgain!();
    expect(commands.start).not.toHaveBeenCalled();
    expect(commands.resume).toHaveBeenCalledWith(threadId);
    expect(outcome).toEqual({ ok: true, message: "Queue released. Send your message again." });
  });

  it("offers Try again and Relink there, and neither to a thread in a worktree", () => {
    const here = renderRecovery(inProjectFolder)!;
    here.onRelink!();
    expect(commands.relink).toHaveBeenCalledTimes(1);
    expect(here.onRecreate).toBeUndefined();
    expect(here.onUseProjectFolder).toBeUndefined();
    const inWorktree = renderRecovery()!;
    expect(inWorktree.onTryAgain).toBeUndefined();
    expect(inWorktree.onRelink).toBeUndefined();
  });
});
