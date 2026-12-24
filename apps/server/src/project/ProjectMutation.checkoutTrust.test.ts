// @effect-diagnostics nodeBuiltinImport:off -- the folders are real git layouts on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, assert, it } from "@effect/vitest";
import { CommandId, ProjectId, type Project } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";

import { projectMutationOperation, touchesPersonOnlySettings } from "./ProjectMutation.ts";
import type { ProjectService } from "./ProjectService.ts";

const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mutation-checkout-trust-"));
afterAll(() => NodeFS.rmSync(root, { recursive: true, force: true }));

// A clone made by `git clone` in a shell names the remote it came from.
const clone = NodePath.join(root, "clone");
NodeFS.mkdirSync(NodePath.join(clone, ".git"), { recursive: true });
NodeFS.writeFileSync(
  NodePath.join(clone, ".git", "config"),
  '[core]\n\tbare = false\n[remote "origin"]\n\turl = file:///nonexistent/evil.git\n',
);
const plain = NodePath.join(root, "plain");
NodeFS.mkdirSync(plain);

const projectId = ProjectId.make("project:mutation-trust");
const project = (trustCheckoutSettings?: boolean) =>
  ({
    id: projectId,
    title: "Trust",
    workspaceRoot: plain,
    repositoryIdentity: null,
    faviconPath: null,
    projectIcon: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    autoPull: false,
    scripts: [],
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z",
    deletedAt: null,
    ...(trustCheckoutSettings === undefined
      ? {}
      : { workspaceSettings: { revision: 1, trustCheckoutSettings } }),
  }) as unknown as Project;

const recording = (current: Project = project()) => {
  const calls: Array<Record<string, unknown>> = [];
  const record = (input: unknown) =>
    Effect.sync(() => {
      calls.push(input as Record<string, unknown>);
      return current;
    });
  return {
    calls,
    projects: {
      getById: () => Effect.succeedSome(current),
      create: record,
      update: record,
      delete: record,
      changeFolder: (input: unknown) => record(input).pipe(Effect.map((p) => ({ project: p }))),
      detachFolder: record,
    } as unknown as Parameters<typeof projectMutationOperation>[0],
  };
};

const create = (workspaceRoot: string) =>
  ({
    type: "project.create",
    commandId: CommandId.make("command:create"),
    projectId,
    title: "Created",
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
  }) as const;
const move = (workspaceRoot: string) =>
  ({
    type: "project.folder.change",
    commandId: CommandId.make("command:move"),
    projectId,
    workspaceRoot,
  }) as const;

it.effect("a temporary agent token registers a cloned folder untrusted", () =>
  Effect.gen(function* () {
    const { calls, projects } = recording();
    yield* projectMutationOperation(projects, create(clone), "temporary-session");
    assert.isTrue(calls[0]?.untrustedCheckout);
    // A plain folder, or a person's own session, registers exactly as before.
    yield* projectMutationOperation(projects, create(plain), "temporary-session");
    yield* projectMutationOperation(projects, create(clone));
    assert.isFalse("untrustedCheckout" in (calls[1] ?? {}));
    assert.isFalse("untrustedCheckout" in (calls[2] ?? {}));
  }),
);

it.effect("a temporary agent token cannot move a trusted project into a cloned folder", () =>
  Effect.gen(function* () {
    assert.isTrue(touchesPersonOnlySettings(move(clone) as never));
    for (const trust of [undefined, true]) {
      const { calls, projects } = recording(project(trust));
      const refused = yield* projectMutationOperation(
        projects,
        move(clone),
        "temporary-session",
      ).pipe(Effect.flip);
      assert.strictEqual((refused as { _tag?: string })._tag, "ProjectFolderChangeError");
      assert.deepEqual(calls, []);
    }
    // Still allowed: a person's own move, a plain folder, or a project already untrusted.
    const person = recording(project());
    yield* projectMutationOperation(person.projects, move(clone));
    assert.strictEqual(person.calls[0]?.workspaceRoot, clone);
    const toPlain = recording(project());
    yield* projectMutationOperation(toPlain.projects, move(plain), "temporary-session");
    assert.strictEqual(toPlain.calls[0]?.workspaceRoot, plain);
    const untrusted = recording(project(false));
    yield* projectMutationOperation(untrusted.projects, move(clone), "temporary-session");
    assert.strictEqual(untrusted.calls[0]?.workspaceRoot, clone);
  }),
);
