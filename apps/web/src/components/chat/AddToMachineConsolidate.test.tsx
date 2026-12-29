// @vitest-environment jsdom
import type { EnvironmentProject } from "@specweave-studio/client-runtime/state/shell";
import type {
  EnvironmentId,
  FolderCopyOffer,
  FolderCopySourceSummary,
  FolderCopyStatus,
  ProjectId,
} from "@specweave-studio/contracts";
import { Cause } from "effect";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { listPendingConsolidations, type CopyCommands } from "../../studio/addToMachineCopy";
import {
  projectCopiesDiscoveryKey,
  readProjectCopiesDiscovery,
  resetProjectCopiesDiscoveryForTest,
  writeProjectCopiesDiscovery,
} from "../../studio/projectCopiesState";
import { Dialog, DialogPopup } from "../ui/dialog";
import { AddToMachineConsolidate } from "./AddToMachineConsolidate";

const state = vi.hoisted(() => ({
  calls: [] as Array<[string, unknown]>,
  sourceAccess: "granted" as "granted" | "denied" | "unknown",
  linkOutcome: { status: "linked" } as { status: "linked" } | { status: "review"; reason: string },
  lastPreviewStatus: null as FolderCopyStatus | null,
}));

vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  readEnvironmentScopeAccess: () => state.sourceAccess,
}));
vi.mock("../../state/entities", () => ({
  waitForProject: vi.fn(async () => ({})),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (name: string) => async (request: unknown) => {
    state.calls.push([name, request]);
    return { _tag: "Success", value: null };
  },
}));
vi.mock("../../studio/projectLink", () => ({
  projectLink: new Proxy({}, { get: (_target, name) => `link:${String(name)}` }),
  linkCopyAsWorkers: async (_commands: unknown, input: unknown) => {
    state.calls.push(["linkCopyAsWorkers", input]);
    return state.linkOutcome;
  },
  unlinkUndoneCopy: async (_commands: unknown, input: unknown) => {
    state.calls.push(["unlinkUndoneCopy", input]);
  },
}));
vi.mock("../studio/HandoffCopyPreview", () => ({
  CopyPlanPreview: (props: {
    status: FolderCopyStatus;
    machines: { here: string; source: string };
  }) => {
    state.lastPreviewStatus = props.status;
    return (
      <div
        data-copy-plan-preview=""
        data-source-name={props.machines.source}
        data-dest-name={props.machines.here}
      />
    );
  },
  CopyProgress: () => <div data-copy-progress="" />,
  CopyUndoPreview: () => <div data-copy-undo-preview="" />,
}));
vi.mock("../studio/ProjectLinkDialog", () => ({
  ProjectLinkDialog: (props: {
    initialCandidate: { projectId: string };
    onLinked: () => void;
    onOpenChange: (open: boolean) => void;
  }) => (
    <button
      type="button"
      data-project-link-dialog={props.initialCandidate.projectId}
      onClick={() => {
        props.onLinked();
        props.onOpenChange(false);
      }}
    >
      confirm link
    </button>
  ),
}));
vi.mock("../../lib/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/utils")>()),
  randomUUID: () => "00000000-0000-4000-8000-000000000077",
}));

const source = {
  id: "app" as ProjectId,
  environmentId: "m4" as EnvironmentId,
  title: "App",
  workspaceRoot: "/Users/me/Projects/app",
  repositoryIdentity: {
    canonicalKey: "github.com/acme/app",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:acme/app.git",
    },
    rootPath: "/Users/me/Projects/app",
  },
} as unknown as EnvironmentProject;

const offer = {
  operationId: "op-consolidate-1",
  sourceEnvironmentId: "m4" as EnvironmentId,
  sourceProjectId: "app" as ProjectId,
  sourceUrl: "https://m4.example",
  sourceMachine: "M4",
  token: "tok",
  title: "App",
  mode: "copy-only",
} as unknown as FolderCopyOffer;

const summary = {
  secretFiles: [{ path: ".env", size: 42 }],
} as unknown as FolderCopySourceSummary;

function makeStatus(overrides: Partial<FolderCopyStatus> = {}): FolderCopyStatus {
  return {
    operationId: "op-consolidate-1",
    state: "previewed",
    targetFolder: "/Users/me/code/app",
    previewRevision: "rev-preview-1",
    rows: [
      {
        id: "repo:.",
        kind: "repository",
        status: "diverged",
        choices: ["keep-mine", "take-theirs", "keep-both"],
        decision: "take-theirs",
        needsDecision: false,
        conflicts: [],
        moreConflicts: 0,
      },
    ],
    totals: { decisionsNeeded: 0 },
    checks: [],
    error: null,
    projectId: null,
    committed: false,
    ...overrides,
  } as unknown as FolderCopyStatus;
}

function makeCommands(
  handlers: Partial<Record<keyof CopyCommands, (req: unknown) => unknown>> = {},
): CopyCommands {
  const wrap = (name: keyof CopyCommands) => async (request: unknown) => {
    state.calls.push([name, request]);
    try {
      const value = handlers[name] ? await handlers[name]!(request) : null;
      return { _tag: "Success" as const, value };
    } catch (error) {
      return { _tag: "Failure" as const, cause: Cause.fail(error) };
    }
  };
  return {
    offer: wrap("offer"),
    sourceStatus: wrap("sourceStatus"),
    sourceCancel: wrap("sourceCancel"),
    start: wrap("start"),
    status: wrap("status"),
    decide: wrap("decide"),
    approve: wrap("approve"),
    cancel: wrap("cancel"),
    undo: wrap("undo"),
    secrets: wrap("secrets"),
  } as unknown as CopyCommands;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.calls = [];
  state.sourceAccess = "granted";
  state.linkOutcome = { status: "linked" };
  state.lastPreviewStatus = null;
  localStorage.clear();
  resetProjectCopiesDiscoveryForTest();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const button = (label: string) =>
  [...document.body.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === label,
  ) ?? null;
const calls = (name: string) => state.calls.filter(([entry]) => entry === name).map(([, v]) => v);

describe("AddToMachineConsolidate", () => {
  it("strips take-theirs on diverged repositories and names source and destination (AC-06)", async () => {
    const commands = makeCommands();
    await act(async () =>
      root.render(
        <Dialog open>
          <DialogPopup>
            <AddToMachineConsolidate
              source={source}
              sourceName="M4"
              destinationEnvironmentId={"mini" as EnvironmentId}
              destName="Mini"
              offer={offer}
              summary={summary}
              initialStatus={makeStatus({ totals: { decisionsNeeded: 1 } as never })}
              secrets={[".env"]}
              commands={commands}
              onBusyChange={() => {}}
              onApplied={() => {}}
              onLinked={() => {}}
              onUndone={() => {}}
              onCancelled={() => {}}
              onClose={() => {}}
            />
          </DialogPopup>
        </Dialog>,
      ),
    );

    expect(document.body.textContent).toContain("/Users/me/code/app on Mini");
    expect(document.body.textContent).toContain("from M4");
    expect(document.body.textContent).toContain("Secret files to send: .env");
    // Diverged repository never offers take-theirs overwrite.
    expect(state.lastPreviewStatus?.rows[0]?.choices).toEqual(["keep-mine", "keep-both"]);
    expect(state.lastPreviewStatus?.rows[0]?.decision).toBeNull();
    // Cannot apply while explicit conflict decisions remain.
    expect(button("Apply and link")!.disabled).toBe(true);
  });

  it("sends zero secrets when unchecked and sends only selected authorized secrets when checked (AC-07)", async () => {
    const appliedStatus = makeStatus({
      state: "applied",
      committed: true,
      projectId: "dest-proj-1" as ProjectId,
    });
    const commands = makeCommands({
      sourceStatus: () => ({ state: "scanned", summary, secrets: { files: [] } }),
      approve: () => appliedStatus,
      status: () => appliedStatus,
    });

    await act(async () =>
      root.render(
        <Dialog open>
          <DialogPopup>
            <AddToMachineConsolidate
              source={source}
              sourceName="M4"
              destinationEnvironmentId={"mini" as EnvironmentId}
              destName="Mini"
              offer={offer}
              summary={summary}
              initialStatus={makeStatus()}
              secrets={[]}
              commands={commands}
              onBusyChange={() => {}}
              onApplied={() => {}}
              onLinked={() => {}}
              onUndone={() => {}}
              onCancelled={() => {}}
              onClose={() => {}}
            />
          </DialogPopup>
        </Dialog>,
      ),
    );

    expect(document.body.textContent).not.toContain("Secret files to send");
    await act(async () => button("Apply and link")!.click());

    // Unchecked clears any staged secrets with an empty list and approves withoutSecrets: true.
    expect(calls("secrets")).toEqual([
      expect.objectContaining({
        environmentId: "m4",
        input: expect.objectContaining({ operationId: "op-consolidate-1", paths: [] }),
      }),
    ]);
    expect(calls("approve")).toEqual([
      expect.objectContaining({
        environmentId: "mini",
        input: expect.objectContaining({
          operationId: "op-consolidate-1",
          withoutSecrets: true,
          previewRevision: "rev-preview-1",
        }),
      }),
    ]);

    // When explicit secrets are selected with access:write, only those exact files are sent and expected.
    state.calls = [];
    await act(async () =>
      root.render(
        <Dialog open>
          <DialogPopup>
            <AddToMachineConsolidate
              key="with-secrets"
              source={source}
              sourceName="M4"
              destinationEnvironmentId={"mini" as EnvironmentId}
              destName="Mini"
              offer={offer}
              summary={summary}
              initialStatus={makeStatus()}
              secrets={[".env"]}
              commands={commands}
              onBusyChange={() => {}}
              onApplied={() => {}}
              onLinked={() => {}}
              onUndone={() => {}}
              onCancelled={() => {}}
              onClose={() => {}}
            />
          </DialogPopup>
        </Dialog>,
      ),
    );

    await act(async () => button("Apply and link")!.click());
    expect(calls("secrets")).toEqual([
      expect.objectContaining({
        environmentId: "m4",
        input: expect.objectContaining({ operationId: "op-consolidate-1", paths: [".env"] }),
      }),
    ]);
    expect(calls("approve")).toEqual([
      expect.objectContaining({
        environmentId: "mini",
        input: expect.objectContaining({
          operationId: "op-consolidate-1",
          expectedSecrets: [".env"],
          previewRevision: "rev-preview-1",
        }),
      }),
    ]);
  });

  it("returns cleanly to preview on drift refusal without leaving a pending consolidation (AC-09)", async () => {
    const freshPreview = makeStatus({ previewRevision: "rev-preview-2" });
    const commands = makeCommands({
      sourceStatus: () => ({ state: "scanned", summary, secrets: { files: [] } }),
      approve: () => {
        throw Object.assign(new Error("The destination folder changed since preview."), {
          _tag: "FolderCopyError",
          code: "stale_preview",
        });
      },
      status: () => freshPreview,
    });

    await act(async () =>
      root.render(
        <Dialog open>
          <DialogPopup>
            <AddToMachineConsolidate
              source={source}
              sourceName="M4"
              destinationEnvironmentId={"mini" as EnvironmentId}
              destName="Mini"
              offer={offer}
              summary={summary}
              initialStatus={makeStatus()}
              secrets={[]}
              commands={commands}
              onBusyChange={() => {}}
              onApplied={() => {}}
              onLinked={() => {}}
              onUndone={() => {}}
              onCancelled={() => {}}
              onClose={() => {}}
            />
          </DialogPopup>
        </Dialog>,
      ),
    );

    await act(async () => button("Apply and link")!.click());

    expect(document.body.textContent).toContain("The destination folder changed since preview.");
    expect(document.body.querySelector('[data-state="previewed"]')).not.toBeNull();
    expect(listPendingConsolidations()).toEqual([]);
    expect(calls("linkCopyAsWorkers")).toEqual([]);
  });

  it("opens ProjectLinkDialog on context conflicts instead of overwriting context via file copy (AC-07)", async () => {
    state.linkOutcome = { status: "review", reason: "Project notes differ on Mini." };
    const appliedStatus = makeStatus({
      state: "applied",
      committed: true,
      projectId: "dest-proj-2" as ProjectId,
    });
    const onLinked = vi.fn();
    const commands = makeCommands({
      sourceStatus: () => ({ state: "scanned", summary, secrets: { files: [] } }),
      approve: () => appliedStatus,
      status: () => appliedStatus,
    });

    await act(async () =>
      root.render(
        <Dialog open>
          <DialogPopup>
            <AddToMachineConsolidate
              source={source}
              sourceName="M4"
              destinationEnvironmentId={"mini" as EnvironmentId}
              destName="Mini"
              offer={offer}
              summary={summary}
              initialStatus={makeStatus()}
              secrets={[]}
              commands={commands}
              onBusyChange={() => {}}
              onApplied={() => {}}
              onLinked={onLinked}
              onUndone={() => {}}
              onCancelled={() => {}}
              onClose={() => {}}
            />
          </DialogPopup>
        </Dialog>,
      ),
    );

    await act(async () => button("Apply and link")!.click());
    expect(document.body.textContent).toContain("Not linked yet. Project notes differ on Mini.");
    expect(onLinked).not.toHaveBeenCalled();

    await act(async () => button("Link…")!.click());
    const linkBtn = document.body.querySelector<HTMLButtonElement>(
      "[data-project-link-dialog='dest-proj-2']",
    )!;
    expect(linkBtn).not.toBeNull();
    await act(async () => linkBtn.click());
    expect(onLinked).toHaveBeenCalledWith("dest-proj-2");
  });

  it("invalidates cached discovery when undoing a consolidated copy", async () => {
    const key = projectCopiesDiscoveryKey(
      "m4" as EnvironmentId,
      "app" as ProjectId,
      "mini" as EnvironmentId,
    );
    writeProjectCopiesDiscovery(key, {
      result: {
        checkedRoots: ["/Users/me/code"],
        candidates: [],
        suggestedPath: null,
        complete: true,
        limitedBy: null,
        entriesChecked: 1,
        readMs: 5,
        checkedAt: "2026-12-27T12:00:00.000Z",
        identitySupported: true,
      },
      checkedAt: Date.now(),
    });
    const appliedStatus = makeStatus({
      state: "applied",
      committed: true,
      projectId: "dest-proj-3" as ProjectId,
    });
    const undoneStatus = makeStatus({ state: "undone", projectId: "dest-proj-3" as ProjectId });
    const onUndone = vi.fn();
    const commands = makeCommands({
      undo: (req) => {
        const input = (req as { input: { preview: boolean } }).input;
        return input.preview
          ? { undone: false, edited: 0, problems: [], status: appliedStatus }
          : { undone: true, edited: 0, problems: [], status: undoneStatus };
      },
    });

    await act(async () =>
      root.render(
        <Dialog open>
          <DialogPopup>
            <AddToMachineConsolidate
              source={source}
              sourceName="M4"
              destinationEnvironmentId={"mini" as EnvironmentId}
              destName="Mini"
              offer={offer}
              summary={summary}
              initialStatus={appliedStatus}
              secrets={[]}
              commands={commands}
              onBusyChange={() => {}}
              onApplied={() => {}}
              onLinked={() => {}}
              onUndone={onUndone}
              onCancelled={() => {}}
              onClose={() => {}}
            />
          </DialogPopup>
        </Dialog>,
      ),
    );

    await act(async () => button("Undo…")!.click());
    await act(async () => button("Undo the copy")!.click());

    expect(onUndone).toHaveBeenCalledTimes(1);
    expect(readProjectCopiesDiscovery(key)).toBeUndefined();
  });
});
