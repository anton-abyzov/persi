// @vitest-environment jsdom
import { EnvironmentId } from "@specweave-studio/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const server = vi.hoisted(() => ({
  /** Answers by the path asked for; a path with none is still being read. */
  answers: new Map<string, { data: unknown; error: string | null }>(),
}));
vi.mock("../../state/filesystem", () => ({
  filesystemEnvironment: { browse: (query: unknown) => query },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: { input: { partialPath: string } } | null) =>
    (query && server.answers.get(query.input.partialPath)) ?? { data: null, error: null },
}));
vi.mock("../../localApi", () => ({ readLocalApi: () => undefined }));
vi.mock("../studio/NewProjectFolderPicker", () => ({ NewProjectFolderPicker: () => null }));

import { ProjectsFolderChoice } from "./ProjectsFolderChoice";

const answer = (folder: string, because?: string) =>
  server.answers.set(`${folder}/`, {
    data: {
      parentPath: `${folder}/`,
      entries: [],
      ...(because ? { outcome: { kind: "uses", path: folder, because } } : {}),
    },
    error: null,
  });

let root: Root;
let container: HTMLDivElement;
const onStartWithSpecweave = vi.fn();
const environmentId = EnvironmentId.make("host");
const render = (folder: string, specweaveSetUp = true) =>
  act(async () =>
    root.render(
      <ProjectsFolderChoice
        environmentId={environmentId}
        machineLabel="M4"
        projectsFolder={null}
        projects={[]}
        defaultOpen={false}
        disabled={false}
        folder={folder}
        onFolderChange={() => {}}
        onOtherWays={() => {}}
        specweaveSetUp={specweaveSetUp}
        onStartWithSpecweave={onStartWithSpecweave}
      />,
    ),
  );
const box = () => container.querySelector<HTMLElement>('[role="checkbox"]');

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  server.answers.clear();
  onStartWithSpecweave.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("starting an empty folder with SpecWeave", () => {
  it("reports null until the server has checked the folder, then the ticked box", async () => {
    await render("/p/fresh");
    expect(onStartWithSpecweave).toHaveBeenLastCalledWith(null);
    expect(box()).toBeNull();

    answer("/p/fresh", "empty_named_like_project");
    await render("/p/fresh");
    expect(onStartWithSpecweave).toHaveBeenLastCalledWith(true);
    expect(box()?.getAttribute("aria-checked")).toBe("true");
  });

  it("keeps an untick for its own folder only", async () => {
    answer("/p/fresh", "empty_named_like_project");
    answer("/p/other", "empty_named_like_project");
    await render("/p/fresh");
    await act(async () => box()!.click());
    expect(onStartWithSpecweave).toHaveBeenLastCalledWith(false);
    await render("/p/other");
    expect(onStartWithSpecweave).toHaveBeenLastCalledWith(true);
  });

  it.each([
    ["a folder with files", () => answer("/p/full", "named_like_project"), true],
    ["an answer that does not say", () => answer("/p/full"), true],
    [
      "a folder that could not be read",
      () => server.answers.set("/p/full/", { data: null, error: "No access" }),
      true,
    ],
    [
      "a server that cannot set SpecWeave up",
      () => answer("/p/full", "empty_named_like_project"),
      false,
    ],
  ])("offers no box and holds nothing back for %s", async (_case, prepare, specweaveSetUp) => {
    prepare();
    await render("/p/full", specweaveSetUp);
    expect(onStartWithSpecweave).toHaveBeenLastCalledWith(undefined);
    expect(box()).toBeNull();
  });
});
