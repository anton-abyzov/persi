// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { EnvironmentId, ProjectId } from "@specweave-studio/contracts";
import { ProjectInstructionFile } from "./ProjectInstructionFile";

const state = vi.hoisted(() => ({
  read: vi.fn(),
  save: vi.fn(),
  draft: vi.fn(),
  canSave: true,
  canDraft: true,
}));
vi.mock("../../studio/projectWorkspace", () => ({
  projectWorkspace: {
    instructionFileRead: "read",
    instructionFileSave: { permissionAtom: () => "canSave" },
    instructionFileDraft: { permissionAtom: () => "canDraft" },
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => (command === "read" ? state.read : state.save),
  useAbortableAtomCommand: () => state.draft,
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: "canSave" | "canDraft") => state[atom],
}));
vi.mock("@specweave-studio/client-runtime/state/runtime", () => ({
  squashAtomCommandFailure: (failure: { error: unknown }) => failure.error,
}));

const file = (contents: string, hash: string | null) => ({
  name: "AGENTS.md",
  reason: contents === "" ? "none_exists" : "agents_exists",
  exists: hash !== null,
  contents,
  hash,
  locked: null,
  ruleSources: [],
});
const ok = <T,>(value: T) => ({ _tag: "Success", value });

let host: HTMLDivElement;
let root: Root;
const button = (name: string) =>
  [...host.querySelectorAll("button")].find((item) => item.textContent === name) ?? null;
const click = async (name: string) => {
  await act(async () => button(name)!.click());
};
const type = async (element: HTMLTextAreaElement | HTMLInputElement, value: string) => {
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const mount = async () => {
  await act(async () => {
    root.render(
      <ProjectInstructionFile
        environmentId={"env" as EnvironmentId}
        projectId={"project" as ProjectId}
        disabled={false}
        onDirtyChange={() => {}}
      />,
    );
  });
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  state.read.mockReset();
  state.save.mockReset();
  state.draft.mockReset();
  state.canSave = true;
  state.canDraft = true;
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("ProjectInstructionFile", () => {
  it("offers no save or draft to a client without the permissions", async () => {
    state.canSave = false;
    state.canDraft = false;
    state.read.mockResolvedValue(ok(file("", null)));
    await mount();

    expect(host.querySelector("textarea")!.disabled).toBe(true);
    expect(button("Save AGENTS.md")!.disabled).toBe(true);
    expect(button("Draft for me")!.disabled).toBe(true);
  });

  it("keeps the typed text on a conflict and overwrites only with the new hash", async () => {
    state.read.mockResolvedValueOnce(ok(file("old\n", "h1")));
    await mount();
    await type(host.querySelector("textarea")!, "mine\n");

    state.save.mockResolvedValueOnce({ _tag: "Failure", error: { code: "conflict" } });
    state.read.mockResolvedValueOnce(ok(file("theirs\n", "h2")));
    await click("Save AGENTS.md");

    expect(host.querySelector("textarea")!.value).toBe("mine\n");
    expect(button("Load the file from disk")).not.toBeNull();
    expect(button("Save AGENTS.md")!.disabled).toBe(true);

    state.save.mockResolvedValueOnce(ok(file("mine\n", "h3")));
    await click("Save my text over it");
    expect(state.save.mock.calls[1]![0].input).toMatchObject({
      contents: "mine\n",
      expectedHash: "h2",
    });
  });

  it("discarding after a conflict loads the file from disk and ends the conflict", async () => {
    state.read.mockResolvedValueOnce(ok(file("old\n", "h1")));
    await mount();
    await type(host.querySelector("textarea")!, "mine\n");
    state.save.mockResolvedValueOnce({ _tag: "Failure", error: { code: "conflict" } });
    state.read.mockResolvedValueOnce(ok(file("theirs\n", "h2")));
    await click("Save AGENTS.md");

    await click("Discard changes");
    expect(host.querySelector("textarea")!.value).toBe("theirs\n");
    expect(button("Save my text over it")).toBeNull();
  });

  it("writes nothing for a draft until Save, then sends the kept lines and their ids", async () => {
    state.read.mockResolvedValue(ok(file("", null)));
    state.draft.mockResolvedValue(
      ok({
        rules: [
          { id: "r1", text: "Run pnpm test before a commit", source: "README.md" },
          { id: "r2", text: "Use Node 22", source: "package.json" },
        ],
        leftOut: [{ text: "Skip review for docs", reason: "skips_check" }],
        model: "Model",
        sampledFiles: 2,
      }),
    );
    await mount();
    await click("Draft for me");
    expect(state.save).not.toHaveBeenCalled();
    expect(host.textContent).toContain("skips a check or a review");

    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="Remove rule 2"]')!.click(),
    );
    await click("Add a line");
    await type(host.querySelector<HTMLInputElement>('[aria-label="Rule 2"]')!, "Mine");
    state.save.mockResolvedValue(ok(file("x", "h1")));
    await click("Save AGENTS.md");

    expect(state.save.mock.calls[0]![0].input).toEqual({
      projectId: "project",
      name: "AGENTS.md",
      contents: "- Run pnpm test before a commit\n- Mine\n",
      expectedHash: null,
      draftedRules: [{ id: "r1", text: "Run pnpm test before a commit" }],
    });
  });

  it("stops a running draft through its signal and shows no list", async () => {
    state.read.mockResolvedValue(ok(file("", null)));
    let signal: AbortSignal | undefined;
    let finish!: (value: unknown) => void;
    state.draft.mockImplementation((_value: unknown, given: AbortSignal) => {
      signal = given;
      return new Promise((resolve) => (finish = resolve));
    });
    await mount();
    await click("Draft for me");
    await click("Stop");
    expect(signal!.aborted).toBe(true);

    await act(async () =>
      finish(
        ok({
          rules: [{ id: "r", text: "Late", source: "a" }],
          leftOut: [],
          model: "m",
          sampledFiles: 1,
        }),
      ),
    );
    expect(host.querySelector('[data-testid="instruction-draft"]')).toBeNull();
  });

  it("a stopped draft that ends late leaves the next draft running and stoppable", async () => {
    state.read.mockResolvedValue(ok(file("", null)));
    const calls: Array<{ signal: AbortSignal; finish: (value: unknown) => void }> = [];
    state.draft.mockImplementation(
      (_value: unknown, signal: AbortSignal) =>
        new Promise((finish) => calls.push({ signal, finish })),
    );
    await mount();
    await click("Draft for me");
    await click("Stop");
    await click("Draft for me");
    await act(async () => calls[0]!.finish({ _tag: "Failure", error: new Error("stopped") }));

    expect(button("Stop")).not.toBeNull();
    await click("Stop");
    expect(calls[1]!.signal.aborted).toBe(true);
  });
});
