import type { EnvironmentProject } from "@specweave-studio/client-runtime/state/shell";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

vi.mock("@tanstack/react-router", () => ({ Link: () => null }));
vi.mock("../../studio/machineNickname", () => ({ useMachineNickname: () => "M4" }));
vi.mock("../../studio/projectWorkspace", () => ({
  projectWorkspace: { environmentRead: () => "environment", environmentPrepare: "prepare" },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: null, error: null, isPending: true, refresh: () => {} }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));

import { ProjectEnvironment } from "./ProjectEnvironment";

const project = {
  id: "project",
  environmentId: "host",
  workspaceRoot: "/scratch/atlas",
} as EnvironmentProject;

it("marks an allowed folder that is inside the project folder", () => {
  const html = renderToStaticMarkup(
    <ProjectEnvironment
      project={project}
      projectKey="atlas"
      kind="code"
      value={{ additionalFolders: ["/scratch/atlas/code", "/scratch/shared"], repositories: [] }}
      revision={1}
      dirty={false}
      disabled={false}
      admissionBlocked={false}
      navigationBlocked={false}
      onChange={() => {}}
      onPrepared={() => {}}
      onDraftChange={() => {}}
      onBusyChange={() => {}}
      useWorktrees={null}
    />,
  );
  const entries = html.split('data-entry-key="folder:').slice(1);
  expect(entries.map((entry) => entry.slice(0, entry.indexOf('"')))).toEqual([
    "/scratch/atlas/code",
    "/scratch/shared",
  ]);
  expect(entries.map((entry) => entry.includes("data-inside-project"))).toEqual([true, false]);
  expect(entries[0]).toContain("Already inside the project folder, so this entry does nothing.");
});
