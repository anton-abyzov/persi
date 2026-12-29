import { EnvironmentId, ProjectId, ThreadId } from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  ASSISTANT_TOPIC_STAYS,
  filterMoveTargets,
  HANDOFF_CONTINUED,
  movedAwayBanner,
  moveTargetSecondaryLabel,
  resolveMoveTargetIconProject,
  threadMoveBanner,
  threadMoveBlockedReason,
  threadMoveKeepsThread,
  threadMoveStartsByDefault,
  threadMoveTargetLabels,
  threadMoveTargets,
} from "./threadMove.logic";
import { buildThreadActionMenuItems, type ThreadActionMenuState } from "./threadActionMenu.logic";

const here = EnvironmentId.make("env-m4");
const elsewhere = EnvironmentId.make("env-m3");
const specweave = ProjectId.make("project-specweave");
const easychamp = ProjectId.make("project-easychamp");

const thread = (overrides: Partial<Parameters<typeof threadMoveBlockedReason>[0]> = {}) => ({
  environmentId: here,
  id: ThreadId.make("thread-audit"),
  projectId: specweave,
  movedTo: null,
  runtime: null,
  ...overrides,
});

const runtime = (status: "running" | "queued" | "interrupted" | "cancelled") =>
  ({
    status,
    activeRunId: null,
    providerInstanceId: "codex",
    providerName: null,
    lastError: null,
    updatedAt: "2026-10-19T22:00:00.000Z",
  }) as never;

describe("threadMoveBlockedReason", () => {
  it("lets an ordinary thread or delegated task move", () => {
    expect(threadMoveBlockedReason(thread(), { id: specweave })).toBeNull();
  });

  it("keeps a coordinator with its project, by convention or by setting", () => {
    expect(
      threadMoveBlockedReason(thread({ id: ThreadId.make(`project-coordinator:${specweave}`) }), {
        id: specweave,
      }),
    ).toMatch(/coordinator stays/);
    expect(
      threadMoveBlockedReason(thread({ id: ThreadId.make("custom-coordinator") }), {
        id: specweave,
        workspaceSettings: { coordinatorThreadId: "custom-coordinator" },
      }),
    ).toMatch(/coordinator stays/);
  });

  it("does not move a thread twice", () => {
    expect(
      threadMoveBlockedReason(
        thread({
          movedTo: {
            threadId: ThreadId.make("thread-new"),
            projectId: easychamp,
            title: "Audit",
            movedAt: "2026-10-19T22:30:00.000Z",
          },
        }),
        { id: specweave },
      ),
    ).toBe('Already moved to "Audit".');
  });

  it("keeps a Persi topic in Persi", () => {
    expect(
      threadMoveBlockedReason(thread(), { id: specweave, workspaceSettings: { kind: "personal" } }),
    ).toBe(ASSISTANT_TOPIC_STAYS);
  });
});

describe("threadMoveTargets", () => {
  it("offers only other unarchived projects on the same machine", () => {
    const projects = [
      { environmentId: here, id: specweave, workspaceRoot: "/repos/specweave" },
      { environmentId: here, id: easychamp, workspaceRoot: "/repos/easychamp" },
      {
        environmentId: here,
        id: ProjectId.make("project-old"),
        workspaceRoot: "/repos/old",
        workspaceSettings: { archived: true },
      },
      { environmentId: here, id: ProjectId.make("project-scratch"), workspaceRoot: "/scratch" },
      { environmentId: elsewhere, id: ProjectId.make("project-m3"), workspaceRoot: "/repos/m3" },
    ];
    expect(
      threadMoveTargets(thread(), projects, () => "/scratch").map((project) => project.id),
    ).toEqual([easychamp]);
  });

  it("never offers Persi, and moves none of Persi's topics", () => {
    const aide = ProjectId.make("project-aide");
    const projects = [
      { environmentId: here, id: specweave, workspaceRoot: "/repos/specweave" },
      { environmentId: here, id: easychamp, workspaceRoot: "/repos/easychamp" },
      {
        environmentId: here,
        id: aide,
        workspaceRoot: "/assistants/aide",
        workspaceSettings: { kind: "personal" },
      },
    ];
    expect(
      threadMoveTargets(thread(), projects, () => "/scratch").map((project) => project.id),
    ).toEqual([easychamp]);
    expect(threadMoveTargets(thread({ projectId: aide }), projects, () => "/scratch")).toEqual([]);
  });
});

describe("threadMoveStartsByDefault", () => {
  it("restarts work that was running and leaves stopped work waiting", () => {
    expect(threadMoveStartsByDefault(thread({ runtime: runtime("running") }))).toBe(true);
    expect(threadMoveStartsByDefault(thread({ runtime: runtime("queued") }))).toBe(true);
    expect(threadMoveStartsByDefault(thread({ runtime: runtime("interrupted") }))).toBe(false);
    expect(threadMoveStartsByDefault(thread({ runtime: runtime("cancelled") }))).toBe(false);
    expect(threadMoveStartsByDefault(thread())).toBe(false);
  });
});

describe("threadMoveKeepsThread", () => {
  it("keeps a chat as it is, except one that would carry another project's work", () => {
    const left = {
      leftProject: {
        projectId: specweave,
        pinnedFolder: null,
        additionalFolders: [],
        repositoryIds: [],
      },
    };
    expect(threadMoveKeepsThread({ leftProject: null }, true, easychamp)).toBe(true);
    expect(threadMoveKeepsThread(left, true, specweave)).toBe(true);
    expect(threadMoveKeepsThread(left, true, easychamp)).toBe(false);
    expect(threadMoveKeepsThread({ leftProject: null }, false, easychamp)).toBe(false);
  });
});

describe("move in the thread menu", () => {
  const state: ThreadActionMenuState = {
    canOperate: true,
    branch: null,
    projectFilter: null,
    isPinned: false,
    isSettled: false,
    autoSettleEnabled: true,
    isSnoozed: false,
    canSnoozeNow: true,
    isRegeneratingTitle: false,
    isRunning: true,
    canOpenProjectWindow: false,
    moveToProjectBlockedReason: null,
    supports: {
      settlement: true,
      autoSettleOptOut: true,
      snooze: true,
      pinning: true,
      titleRegeneration: true,
      projectMove: true,
    },
    snoozePresets: [],
  };
  const move = (overrides: Partial<ThreadActionMenuState>) =>
    buildThreadActionMenuItems({ ...state, ...overrides }).find(
      (item) => item.id === "move-to-project",
    );

  it("stays available while the thread runs, since the move stops it", () => {
    expect(move({})).toMatchObject({ label: "Move to another project…", disabled: false });
  });

  it("is disabled for a thread that cannot move and hidden on older servers", () => {
    expect(move({ moveToProjectBlockedReason: "coordinator" })?.disabled).toBe(true);
    expect(move({ supports: { ...state.supports, projectMove: false } })).toBeUndefined();
    expect(move({ moveToProjectBlockedReason: undefined })).toBeUndefined();
  });

  it("needs permission to change threads", () => {
    expect(move({ canOperate: false })?.disabled).toBe(true);
  });
});

describe("threadMoveBanner", () => {
  const minis = EnvironmentId.make("env-minis");
  const sourceId = ThreadId.make("thread-audit");
  const remoteId = ThreadId.make("thread-on-minis");
  const titles = (projectId: string) => (projectId === easychamp ? "EasyChamp" : undefined);
  const link = {
    threadId: remoteId,
    projectId: specweave,
    title: "Audit the release",
    movedAt: "2026-10-20T14:00:00.000Z",
  };
  const on = (overrides: Partial<Parameters<typeof threadMoveBanner>[0]>) =>
    threadMoveBanner({ environmentId: here, id: sourceId, ...overrides }, titles);

  it("is null for a thread that never moved", () => {
    expect(on({})).toBeNull();
    expect(on({ movedTo: null, movedFrom: null, execution: null })).toBeNull();
  });

  it("keeps a project move's wording: archived source, fresh target", () => {
    expect(on({ movedTo: { ...link, projectId: easychamp } })).toEqual({
      id: `thread-moved-to:${sourceId}`,
      title: "Moved to EasyChamp",
      description:
        "This thread was stopped and archived. Its work restarted there as a new thread; this one takes no new messages.",
      actionLabel: "Open new thread",
      target: { environmentId: here, threadId: remoteId },
      targetArchived: false,
    });
    expect(on({ movedFrom: { ...link, kind: "project", projectId: easychamp } })).toMatchObject({
      title: "Moved here from EasyChamp",
      actionLabel: "Find original",
      targetArchived: true,
    });
  });

  it("names the machine a handed-off source continues on, with the limit note", () => {
    expect(
      on({
        movedTo: {
          ...link,
          kind: "handoff",
          environmentId: minis,
          machineLabel: "Minis",
          note: "Hit 95% of Claude on M4 · continued on Minis with Claude Opus 5.5",
        },
      }),
    ).toEqual({
      id: `thread-moved-to:${sourceId}`,
      title: "Moved to Minis",
      description:
        "Hit 95% of Claude on M4 · continued on Minis with Claude Opus 5.5. You can read it here. New messages go to Minis.",
      actionLabel: "Open on Minis",
      // The continuation lives on Minis, so the link opens it there.
      target: { environmentId: minis, threadId: remoteId },
      targetArchived: false,
    });
  });

  it("names the machine by the nickname the caller resolves, not the recorded label", () => {
    const banner = threadMoveBanner(
      {
        environmentId: here,
        id: sourceId,
        movedTo: {
          ...link,
          kind: "handoff",
          environmentId: minis,
          machineLabel: "Anton's MacBook Pro M1Max (190)",
        },
      },
      titles,
      (environmentId) => (environmentId === minis ? "m1" : "another machine"),
    );
    expect(banner?.title).toBe("Moved to m1");
    expect(banner?.actionLabel).toBe("Open on m1");
  });

  it("never calls a handoff archived, with or without a note", () => {
    const banner = on({
      movedTo: { ...link, kind: "handoff", environmentId: minis, machineLabel: "Minis" },
    });
    expect(banner?.title).toBe("Moved to Minis");
    expect(banner?.description).toBe("You can read it here. New messages go to Minis.");
    expect(banner?.description).not.toMatch(/archived/);
    // A handoff to another model on this machine has no machine to name.
    expect(on({ movedTo: { ...link, kind: "handoff" } })).toMatchObject({
      title: "Continued in a new thread",
      description: "You can read it here. New messages go to the new thread.",
      target: { environmentId: here, threadId: remoteId },
    });
  });

  it("a source whose work moved away leads with the move, not its limit", () => {
    expect(movedAwayBanner(null)).toBe(false);
    const handedOff = on({ movedTo: { ...link, kind: "handoff", machineLabel: "Minis" } });
    expect(movedAwayBanner(handedOff?.id)).toBe(true);
    expect(movedAwayBanner(on({ movedTo: { ...link, projectId: easychamp } })?.id)).toBe(true);
    const arrived = on({ movedFrom: { ...link, kind: "handoff", machineLabel: "M4" } });
    expect(movedAwayBanner(arrived?.id)).toBe(false);
    expect(movedAwayBanner(`${HANDOFF_CONTINUED}thread-1`)).toBe(true);
  });

  it("tells a continuation where it came from and links back there", () => {
    const fromM4 = EnvironmentId.make("env-m4-source");
    const execution = {
      ownerMachineId: fromM4,
      ownerMachineLabel: "M4",
      executionMachineId: here,
      executionMachineLabel: "Minis",
      epoch: 2,
      sourceRoot: {
        environmentId: fromM4,
        machineLabel: "M4",
        projectId: specweave,
        threadId: ThreadId.make("thread-on-m4"),
        workspaceRoot: "/Users/anton/app",
        branch: "feat/limit",
      },
      history: [],
    };
    expect(on({ execution })).toEqual({
      id: `thread-moved-from:${sourceId}`,
      title: "Continued here from M4",
      description: "Its conversation and file changes came from M4's last sync.",
      actionLabel: "Open original",
      target: { environmentId: fromM4, threadId: ThreadId.make("thread-on-m4") },
      targetArchived: false,
    });
    // A target link, when there is one, wins and carries its note.
    expect(
      on({
        execution,
        movedFrom: {
          ...link,
          kind: "handoff",
          environmentId: fromM4,
          machineLabel: "M4",
          note: "Hit 95% of Claude on M4 · continued on Minis with Claude Opus 5.5",
        },
      }),
    ).toMatchObject({
      title: "Continued here from M4",
      description:
        "Hit 95% of Claude on M4 · continued on Minis with Claude Opus 5.5. Its conversation and file changes came from M4's last sync.",
      target: { environmentId: fromM4, threadId: remoteId },
    });
    // The source, once it moves on again, shows where it went instead.
    expect(
      on({
        execution,
        movedTo: { ...link, kind: "handoff", environmentId: minis, machineLabel: "Minis" },
      })?.title,
    ).toBe("Moved to Minis");
  });

  it("ignores an execution record that came from nowhere else", () => {
    expect(
      on({
        execution: {
          ownerMachineId: here,
          executionMachineId: here,
          epoch: 1,
          sourceRoot: null,
          history: [],
        },
      }),
    ).toBeNull();
  });
});

describe("threadMoveTargetLabels", () => {
  const m1 = EnvironmentId.make("env-m1");
  const logicalProject = {
    title: "specweave",
    members: [
      { environmentId: here, projectId: specweave },
      { environmentId: elsewhere, projectId: ProjectId.make("specweave-m3") },
    ],
  };
  const sharedHere = {
    environmentId: here,
    id: specweave,
    title: "specweave",
    workspaceRoot: "/Users/a/repos/specweave",
    workspaceSettings: { logicalProject },
  };
  const localOnly = (id: string, root: string, environmentId = here) => ({
    environmentId,
    id: ProjectId.make(id),
    title: "specweave",
    workspaceRoot: root,
    workspaceSettings: {
      logicalProject: { members: [{ environmentId, projectId: ProjectId.make(id) }] },
    },
  });

  it("says which of two same-named projects is shared", () => {
    const own = localOnly("specweave-own", "/Users/a/scratch/specweave-copy");
    const labels = threadMoveTargetLabels([sharedHere, own], [sharedHere, own]);
    expect(labels.get(specweave)).toEqual({ title: "specweave", hint: "shared · specweave" });
    expect(labels.get(own.id)).toEqual({
      title: "specweave",
      hint: "this machine only · specweave-copy",
    });
  });

  it("marks a machine's own copy when the shared one is elsewhere", () => {
    const own = localOnly("specweave-m1", "/Users/b/specweave", m1);
    const labels = threadMoveTargetLabels([own], [sharedHere, own]);
    expect(labels.get(own.id)).toEqual({ title: "specweave", hint: "this machine only" });
  });
});

describe("filterMoveTargets", () => {
  const northstar = ProjectId.make("project-northstar");
  const logicalShared = {
    id: "logical-specweave",
    title: "SpecWeave",
    members: [
      { environmentId: here, projectId: specweave },
      { environmentId: elsewhere, projectId: ProjectId.make("specweave-m3") },
    ],
  };
  const targets = [
    {
      environmentId: here,
      id: specweave,
      title: "specweave-umb",
      workspaceRoot: "/Users/a/Projects/specweave-umb",
      workspaceSettings: { logicalProject: logicalShared },
    },
    {
      environmentId: here,
      id: easychamp,
      title: "SpecWeave",
      workspaceRoot: "/Users/a/Projects/specweave-copy",
      workspaceSettings: {
        logicalProject: { members: [{ environmentId: here, projectId: easychamp }] },
      },
    },
    {
      environmentId: here,
      id: northstar,
      title: "Northstar Docs",
      workspaceRoot: "/Users/a/Projects/northstar-site",
      workspaceSettings: null,
    },
  ];
  const labels = threadMoveTargetLabels(targets, targets);

  it("returns all targets in order for empty or whitespace queries", () => {
    expect(filterMoveTargets(targets, labels, "").map((t) => t.id)).toEqual([
      specweave,
      easychamp,
      northstar,
    ]);
    expect(filterMoveTargets(targets, labels, "   ").map((t) => t.id)).toEqual([
      specweave,
      easychamp,
      northstar,
    ]);
  });

  it("matches display title, disambiguation hint, folder basename, and multi-word tokens", () => {
    expect(filterMoveTargets(targets, labels, "NORTH").map((t) => t.id)).toEqual([northstar]);
    expect(filterMoveTargets(targets, labels, "northstar-site").map((t) => t.id)).toEqual([
      northstar,
    ]);
    expect(filterMoveTargets(targets, labels, "specweave shared").map((t) => t.id)).toEqual([
      specweave,
    ]);
    expect(filterMoveTargets(targets, labels, "this machine copy").map((t) => t.id)).toEqual([
      easychamp,
    ]);
    expect(filterMoveTargets(targets, labels, "nonexistent")).toEqual([]);
  });
});

describe("moveTargetSecondaryLabel", () => {
  it("prefers the disambiguation hint when present, otherwise shows differing folder basename", () => {
    const project = {
      environmentId: here,
      id: specweave,
      title: "SpecWeave",
      workspaceRoot: "/Users/a/Projects/specweave-umb",
    };
    expect(moveTargetSecondaryLabel(project, { title: "SpecWeave", hint: "shared" })).toBe(
      "shared",
    );
    expect(moveTargetSecondaryLabel(project, { title: "SpecWeave", hint: null })).toBe(
      "specweave-umb",
    );
    expect(
      moveTargetSecondaryLabel(
        { ...project, workspaceRoot: "/Users/a/Projects/specweave" },
        { title: "SpecWeave", hint: null },
      ),
    ).toBeNull();
    expect(
      moveTargetSecondaryLabel(
        { ...project, workspaceRoot: null },
        { title: "SpecWeave", hint: null },
      ),
    ).toBeNull();
  });
});

describe("resolveMoveTargetIconProject", () => {
  const remoteId = ProjectId.make("specweave-m3");
  const unrelatedId = ProjectId.make("other-project");

  it("borrows a saved icon from linked sibling checkouts without reading unrelated projects", () => {
    const localWithoutIcon = {
      environmentId: here,
      id: specweave,
      title: "SpecWeave",
      workspaceRoot: "/Users/a/Projects/specweave-umb",
      faviconPath: null,
      projectIcon: null,
      workspaceSettings: {
        logicalProject: {
          id: "logical-specweave",
          title: "SpecWeave",
          members: [
            { environmentId: here, projectId: specweave },
            { environmentId: elsewhere, projectId: remoteId },
          ],
        },
      },
    };
    const siblingWithIcon = {
      environmentId: elsewhere,
      id: remoteId,
      title: "SpecWeave",
      workspaceRoot: "/Users/b/Projects/specweave-umb",
      faviconPath: null,
      projectIcon: { kind: "lucide" as const, name: "layers", color: "amber" as const },
      workspaceSettings: localWithoutIcon.workspaceSettings,
    };
    const unrelatedWithIcon = {
      environmentId: here,
      id: unrelatedId,
      title: "Other",
      workspaceRoot: "/Users/a/Projects/other",
      faviconPath: null,
      projectIcon: { kind: "emoji" as const, emoji: "🚀" },
      workspaceSettings: null,
    };

    const resolved = resolveMoveTargetIconProject(localWithoutIcon, [
      unrelatedWithIcon,
      localWithoutIcon,
      siblingWithIcon,
    ]);
    expect(resolved.projectIcon).toEqual({ kind: "lucide", name: "layers", color: "amber" });
    expect(resolved.title).toBe("SpecWeave");

    // Unlinked project stays without a borrowed icon.
    const unlinked = { ...localWithoutIcon, workspaceSettings: null };
    expect(
      resolveMoveTargetIconProject(unlinked, [unrelatedWithIcon, unlinked, siblingWithIcon])
        .projectIcon,
    ).toBeNull();
  });
});
