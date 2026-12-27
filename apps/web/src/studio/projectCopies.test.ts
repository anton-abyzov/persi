// @vitest-environment jsdom
import {
  EnvironmentId,
  ProjectId,
  type ProjectCopiesDiscoverResult,
  type ProjectCopyCandidate,
} from "@specweave-studio/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { MachineCopy } from "./addToMachine";
import { machineSyncWords, type MachineSyncStatus } from "./machineRowState";
import {
  cachedUnregisteredCopyForMachine,
  classifyProjectCopiesError,
  clearPendingCopyAdoption,
  compareCopyWithSource,
  deriveDestinationCopyState,
  discoveryLimitNote,
  forgetProjectCopiesDiscovery,
  listPendingCopyAdoptions,
  projectCopiesDiscoveryKey,
  readPendingCopyAdoption,
  readProjectCopiesDiscovery,
  resetProjectCopiesDiscoveryForTest,
  writePendingCopyAdoption,
  writeProjectCopiesDiscovery,
} from "./projectCopies";

const env = (id: string) => EnvironmentId.make(id);
const proj = (id: string) => ProjectId.make(id);
const identity = (text: string, values?: Readonly<Record<string, string>>) =>
  text.replace(/\{(\w+)\}/gu, (_, key: string) => values?.[key] ?? `{${key}}`);

function candidate(overrides: Partial<ProjectCopyCandidate> = {}): ProjectCopyCandidate {
  return {
    canonicalPath: "/srv/code/app",
    registration: "unregistered",
    projectId: null,
    projectTitle: null,
    logicalProjectId: null,
    repositoryKey: "github.com/acme/app",
    projectRelativePath: "",
    confidence: "exact",
    isLinkedWorktree: false,
    checkedAt: "2026-12-27T17:00:00.000Z",
    revision: "rev-1",
    repositories: [
      {
        path: ".",
        branch: "main",
        head: "abc1234",
        clean: true,
        uncommitted: 0,
      },
    ],
    scanLimited: false,
    inspectionHandle: "handle-1",
    ...overrides,
  };
}

function discoverResult(
  overrides: Partial<ProjectCopiesDiscoverResult> = {},
): ProjectCopiesDiscoverResult {
  return {
    candidates: [],
    suggestedPath: { path: "/srv/code/app", status: "missing" },
    checkedRoots: ["/srv/code"],
    complete: true,
    limitedBy: null,
    entriesChecked: 12,
    readMs: 14,
    checkedAt: "2026-12-27T17:00:00.000Z",
    identitySupported: true,
    ...overrides,
  };
}

const registeredCopy = (id: string, logicalProjectId?: string): MachineCopy =>
  ({
    id: proj(id),
    environmentId: env("mini"),
    title: "App",
    workspaceRoot: `/srv/code/${id}`,
    workspaceSettings: logicalProjectId
      ? { logicalProject: { id: logicalProjectId, title: "App", members: [] } }
      : null,
  }) as unknown as MachineCopy;

afterEach(() => {
  resetProjectCopiesDiscoveryForTest();
  localStorage.clear();
});

describe("deriveDestinationCopyState", () => {
  it("never collapses offline, checking, denied, needs-update or failed states into none", () => {
    expect(
      deriveDestinationCopyState({
        connected: false,
        destName: "Mini",
        discoverySupported: true,
        discoveryState: "idle",
        discoveryError: null,
        discoveryResult: null,
        registeredCopies: { kind: "none" },
        sourceLogicalProjectId: null,
      }),
    ).toMatchObject({ kind: "unavailable", reason: "offline" });

    expect(
      deriveDestinationCopyState({
        connected: true,
        destName: "Mini",
        discoverySupported: true,
        discoveryState: "checking",
        discoveryError: null,
        discoveryResult: null,
        registeredCopies: { kind: "none" },
        sourceLogicalProjectId: null,
      }),
    ).toEqual({ kind: "checking" });

    for (const kind of ["denied", "needs-update", "failed"] as const) {
      expect(
        deriveDestinationCopyState({
          connected: true,
          destName: "Mini",
          discoverySupported: true,
          discoveryState: "error",
          discoveryError: { kind, message: `err-${kind}` },
          discoveryResult: null,
          registeredCopies: { kind: "none" },
          sourceLogicalProjectId: null,
        }),
      ).toEqual({ kind: "unavailable", reason: kind, message: `err-${kind}` });
    }
  });

  it("returns linked before registered-unlinked before unregistered", () => {
    const linked = registeredCopy("p-linked", "lp-1");
    expect(
      deriveDestinationCopyState({
        connected: true,
        destName: "Mini",
        discoverySupported: true,
        discoveryState: "ready",
        discoveryError: null,
        discoveryResult: discoverResult({
          candidates: [candidate({ registration: "unregistered" })],
        }),
        registeredCopies: { kind: "linked", copy: linked },
        sourceLogicalProjectId: "lp-1",
      }).kind,
    ).toBe("linked");

    const unlinked = registeredCopy("p-unlinked");
    expect(
      deriveDestinationCopyState({
        connected: true,
        destName: "Mini",
        discoverySupported: true,
        discoveryState: "ready",
        discoveryError: null,
        discoveryResult: discoverResult(),
        registeredCopies: { kind: "same-repository", copy: unlinked },
        sourceLogicalProjectId: "lp-1",
      }).kind,
    ).toBe("registered-unlinked");
  });

  it("requires explicit selection for multiple candidates or a linked worktree", () => {
    const singleExact = deriveDestinationCopyState({
      connected: true,
      destName: "Mini",
      discoverySupported: true,
      discoveryState: "ready",
      discoveryError: null,
      discoveryResult: discoverResult({ candidates: [candidate()] }),
      registeredCopies: { kind: "none" },
      sourceLogicalProjectId: null,
    });
    expect(singleExact.kind).toBe("unregistered");

    const worktree = deriveDestinationCopyState({
      connected: true,
      destName: "Mini",
      discoverySupported: true,
      discoveryState: "ready",
      discoveryError: null,
      discoveryResult: discoverResult({
        candidates: [candidate({ isLinkedWorktree: true, confidence: "manual" })],
      }),
      registeredCopies: { kind: "none" },
      sourceLogicalProjectId: null,
    });
    expect(worktree.kind).toBe("several");

    const multiple = deriveDestinationCopyState({
      connected: true,
      destName: "Mini",
      discoverySupported: true,
      discoveryState: "ready",
      discoveryError: null,
      discoveryResult: discoverResult({
        candidates: [
          candidate({ canonicalPath: "/srv/code/app-1" }),
          candidate({ canonicalPath: "/srv/code/app-2" }),
        ],
      }),
      registeredCopies: { kind: "none" },
      sourceLogicalProjectId: null,
    });
    expect(multiple.kind).toBe("several");
  });

  it("surfaces occupied-unrelated suggested paths distinctly from none", () => {
    const occupied = deriveDestinationCopyState({
      connected: true,
      destName: "Mini",
      discoverySupported: true,
      discoveryState: "ready",
      discoveryError: null,
      discoveryResult: discoverResult({
        suggestedPath: {
          path: "/srv/code/app",
          status: "occupied-unrelated",
          occupiedRepositoryKey: "github.com/other/repo",
        },
      }),
      registeredCopies: { kind: "none" },
      sourceLogicalProjectId: null,
    });
    expect(occupied.kind).toBe("occupied");
  });
});

describe("compareCopyWithSource", () => {
  const sourceClean: MachineSyncStatus = {
    repositories: [{ path: ".", branch: "main", head: "abc1234", clean: true, uncommitted: 0 }],
    scanLimited: false,
  };

  it("pairs equal commits with 'Local files and secrets not checked' (AC-05)", () => {
    const summary = compareCopyWithSource({
      sourceStatus: sourceClean,
      candidate: candidate(),
      sourceName: "M4",
      destName: "Mini",
    });
    expect(machineSyncWords(summary.fact, identity)).toBe("Same as M4");
    expect(summary.localFilesNote.text).toBe("Local files and secrets not checked");
  });

  it("never claims everything matches when scanLimited is true or a repo is unread", () => {
    const partial = compareCopyWithSource({
      sourceStatus: sourceClean,
      candidate: candidate({ scanLimited: true }),
      sourceName: "M4",
      destName: "Mini",
    });
    expect(partial.fact.tone).toBe("limited");
    expect(machineSyncWords(partial.fact, identity)).toBe("Only the project folder was checked");

    const unread = compareCopyWithSource({
      sourceStatus: sourceClean,
      candidate: candidate({
        repositories: [{ path: ".", branch: null, head: null, clean: true, unread: true }],
      }),
      sourceName: "M4",
      destName: "Mini",
    });
    expect(unread.fact.tone).toBe("unknown");
    expect(machineSyncWords(unread.fact, identity)).toContain("Could not compare");
  });

  it("reports uncommitted files and branch/commit differences using 1435 wording", () => {
    const dirty = compareCopyWithSource({
      sourceStatus: sourceClean,
      candidate: candidate({
        repositories: [
          { path: ".", branch: "main", head: "abc1234", clean: false, uncommitted: 3 },
        ],
      }),
      sourceName: "M4",
      destName: "Mini",
    });
    expect(dirty.fact.tone).toBe("differs");
    expect(machineSyncWords(dirty.fact, identity)).toBe("3 uncommitted files");
  });
});

describe("discovery cache and durable pending adoption receipts", () => {
  it("stores, reads and invalidates cached discovery entries without scanning", () => {
    const key = projectCopiesDiscoveryKey(env("m4"), proj("app"), env("mini"));
    const found = candidate();
    writeProjectCopiesDiscovery(key, {
      result: discoverResult({ candidates: [found] }),
      checkedAt: 1000,
    });
    expect(readProjectCopiesDiscovery(key)?.result.candidates).toHaveLength(1);
    expect(
      cachedUnregisteredCopyForMachine({ environmentId: env("m4"), id: proj("app") }, env("mini")),
    ).toEqual(found);

    forgetProjectCopiesDiscovery({ environmentId: env("mini") });
    expect(readProjectCopiesDiscovery(key)).toBeUndefined();
  });

  it("persists and clears durable pending adoption receipts by operationId", () => {
    const entry = {
      version: 1 as const,
      operationId: "00000000-0000-4000-8000-000000000042",
      source: { environmentId: env("m4"), projectId: proj("app") },
      destination: {
        environmentId: env("mini"),
        projectId: proj("adopted-1"),
        canonicalPath: "/srv/code/app",
      },
      createdAt: "2026-12-27T17:00:00.000Z",
    };
    writePendingCopyAdoption(entry);
    expect(readPendingCopyAdoption(entry.operationId)).toEqual(entry);
    expect(listPendingCopyAdoptions()).toEqual([entry]);
    clearPendingCopyAdoption(entry.operationId);
    expect(readPendingCopyAdoption(entry.operationId)).toBeNull();
    expect(listPendingCopyAdoptions()).toEqual([]);
  });

  it("classifies RPC errors and formats limit notes", () => {
    expect(
      classifyProjectCopiesError(
        { _tag: "EnvironmentAuthorizationError", message: "Denied" },
        "Mini",
      ),
    ).toMatchObject({ kind: "denied" });
    expect(
      classifyProjectCopiesError(
        { _tag: "EnvironmentRpcUnavailableError", message: "Offline" },
        "Mini",
      ),
    ).toMatchObject({ kind: "offline" });
    expect(
      classifyProjectCopiesError(new Error("Unknown request tag: projectCopies.discover"), "Mini"),
    ).toMatchObject({ kind: "needs-update" });
    expect(discoveryLimitNote("entries")?.text).toContain("entry limit");
    expect(discoveryLimitNote(null)).toBeNull();
  });
});
