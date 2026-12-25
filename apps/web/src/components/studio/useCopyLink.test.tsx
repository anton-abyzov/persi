// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const linkCopy = vi.hoisted(() => vi.fn());
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../studio/projectLink", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../studio/projectLink")>()),
  linkCopyAsWorkers: linkCopy,
}));

import { otherProjectOf } from "../../studio/sendToMachine";
import { ProjectMoveDialog } from "./ProjectMoveOptions";
import { useCopyLink } from "./useCopyLink";

/** As a machine registers it: an identity of its own, with the members it lists. */
const project = (environmentId: string, id: string, members: string[] = [id]) => ({
  environmentId,
  id,
  workspaceRoot: `/work/${id}`,
  workspaceSettings: {
    logicalProject: {
      id: `logical:${id}`,
      members: members.map((projectId) => ({ environmentId, projectId })),
    },
    coordinatorBinding: { state: "active", epoch: 0 },
  },
});
const source = project("studio-host", "source");

function Done({ copyProjectId }: { readonly copyProjectId: string }) {
  useCopyLink({
    project: source as never,
    sourceLabel: "studio-host",
    targetLabel: "M1",
    machine: "m1" as never,
    stage: "done",
    mode: "copy-only",
    copyProjectId: copyProjectId as never,
    latestPending: { current: null },
    remember: vi.fn(),
  });
  return null;
}

let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  linkCopy.mockReset().mockResolvedValue({ status: "linked" });
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
});

it.each([
  { how: "links a copy that was added there on its own", members: ["copy"], links: 1 },
  { how: "leaves a copy shared with another project alone", members: ["copy", "third"], links: 0 },
])("$how", async ({ members, links }) => {
  const copy = project("m1", "copy", members);
  const other = otherProjectOf({
    source: source as never,
    copy: copy as never,
    projects: [source, copy] as never,
  });
  await act(async () =>
    root.render(
      <ProjectMoveDialog.Provider
        value={{ send: { otherProject: other && { main: null } } } as never}
      >
        <Done copyProjectId="copy" />
      </ProjectMoveDialog.Provider>,
    ),
  );
  expect(linkCopy).toHaveBeenCalledTimes(links);
});
