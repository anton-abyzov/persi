// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ServerProviderSkill,
} from "@specweave-studio/contracts";

const queryState = vi.hoisted(() => ({ snapshot: null as unknown }));

vi.mock("../settings/useSettingsProjectGroups", () => ({
  useSettingsProjectGroups: () => [
    {
      projectKey: "logical-project",
      memberProjects: [
        { id: "project", environmentId: "host", physicalProjectKey: "host:/work/app" },
      ],
    },
  ],
}));
vi.mock("../../studio/projectWorkspace", () => ({ projectWorkspace: { skills: () => ({}) } }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    refresh: () => {},
    data: queryState.snapshot,
    dataUpdatedAt: 0,
    error: null,
    failure: null,
    isFailure: false,
    isPending: false,
  }),
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { refreshProviders: {} } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => async () => ({}) }));
vi.mock("@tanstack/react-router", () => ({
  Link: (props: {
    to: string;
    search?: Record<string, string>;
    children: unknown;
    "aria-label"?: string;
  }) => (
    <a
      href={`${props.to}${props.search ? `?${new URLSearchParams(props.search).toString()}` : ""}`}
      aria-label={props["aria-label"]}
    >
      {props.children as never}
    </a>
  ),
}));

import { ComposerSkillsPopover } from "./ComposerSkillsPopover";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  queryState.snapshot = null;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const open = async (provider: unknown, skills: ReadonlyArray<ServerProviderSkill>) => {
  await act(async () =>
    root.render(
      <ComposerSkillsPopover
        environmentId={EnvironmentId.make("host")}
        projectId={ProjectId.make("project")}
        cwd="/work/app"
        threadId={ThreadId.make("thread-a")}
        provider={provider as never}
        machineLabel="Desk"
        skills={skills}
      />,
    ),
  );
  await act(async () =>
    container.querySelector<HTMLButtonElement>("[data-testid=composer-skills-trigger]")!.click(),
  );
};

describe("ComposerSkillsPopover", () => {
  it("says a machine-wide list was not checked for this folder", async () => {
    await open(
      {
        instanceId: "copilot",
        displayName: "Copilot",
        snapshot: {
          status: "ready",
          workspaceSnapshots: [{ cwd: "/work/app", skillsDiscovery: "machine" }],
        },
      },
      [{ name: "notes", path: "acp://command/notes", scope: "agent", enabled: true }],
    );
    expect(document.querySelector("[data-testid=composer-skills-source]")?.textContent).toContain(
      "Copilot's own list for Desk, not checked for this folder.",
    );
  });

  it("deep links differing copies with exact machine, agent and thread folder", async () => {
    const path = "/work/app/.claude/skills/deploy/SKILL.md";
    queryState.snapshot = {
      rows: [
        {
          name: "deploy",
          status: "ok",
          attention: false,
          issues: [],
          doctor: [],
          drift: "unlocked",
          copies: 2,
          divergent: true,
          lock: null,
          providers: [
            {
              instanceId: "codex",
              driver: "codex",
              label: "Codex",
              path,
              scope: "project",
              enabled: true,
              fileVersion: "1.0.0",
            },
          ],
        },
      ],
      providers: [],
    };
    await open({ instanceId: "codex", displayName: "Codex", snapshot: { status: "ready" } }, [
      { name: "deploy", path, scope: "project", enabled: true },
    ]);
    const link = document.querySelector<HTMLAnchorElement>(
      '[aria-label="Compare copies of deploy"]',
    );
    expect(link?.textContent).toBe("copies differ");
    expect(Object.fromEntries(new URL(link!.href).searchParams)).toMatchObject({
      machine: "host",
      agent: "codex",
      skill: "deploy",
      skillView: "compare",
      skillThread: "thread-a",
      skillCwd: "/work/app",
      skillContext: "host:project",
    });
  });
});
