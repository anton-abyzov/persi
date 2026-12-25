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

const recording = (
  current: Project = project(),
  ownerUntrusted: (folder: string) => boolean = () => false,
) => {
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
      folderOwnerUntrusted: (folder: string) => Effect.succeed(ownerUntrusted(folder)),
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

it.effect("the CLI and other judged callers register a cloned folder untrusted", () =>
  Effect.gen(function* () {
    // `specweave-studio project add`, live (the CLI's credential) or offline.
    const { calls, projects } = recording();
    yield* projectMutationOperation(projects, create(clone), undefined, true);
    assert.isTrue(calls[0]?.untrustedCheckout);
    assert.isFalse("temporarySessionId" in (calls[0] ?? {}));
    // A folder that is no clone is registered undecided, never untrusted.
    yield* projectMutationOperation(projects, create(plain), undefined, true);
    assert.isFalse("untrustedCheckout" in (calls[1] ?? {}));
    assert.isTrue(calls[1]?.checkoutTrustUndecided);
    // The person's own app session registers exactly as before.
    yield* projectMutationOperation(projects, create(plain), undefined, false);
    yield* projectMutationOperation(projects, create(clone));
    assert.isFalse("untrustedCheckout" in (calls[2] ?? {}));
    assert.isFalse("checkoutTrustUndecided" in (calls[2] ?? {}));
    assert.isFalse("untrustedCheckout" in (calls[3] ?? {}));
    assert.isFalse("checkoutTrustUndecided" in (calls[3] ?? {}));
  }),
);

it.effect("a judged caller registers a folder inside an untrusted project untrusted", () =>
  Effect.gen(function* () {
    // A subfolder of an untrusted project, after `git init` in it: no remote.
    const inner = NodePath.join(plain, "inner");
    NodeFS.mkdirSync(NodePath.join(inner, ".git"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(inner, ".git", "config"), "[core]\n\tbare = false\n");
    const { calls, projects } = recording(project(), (folder) => folder === inner);
    yield* projectMutationOperation(projects, create(inner), "temporary-session");
    assert.isTrue(calls[0]?.untrustedCheckout);
    yield* projectMutationOperation(projects, create(inner), undefined, true);
    assert.isTrue(calls[1]?.untrustedCheckout);
    // The person's own session is not judged.
    yield* projectMutationOperation(projects, create(inner));
    assert.isFalse("untrustedCheckout" in (calls[2] ?? {}));
    // Nor can a judged caller move a trusted project there.
    const moved = recording(project(), (folder) => folder === inner);
    const refused = yield* projectMutationOperation(
      moved.projects,
      move(inner),
      "temporary-session",
    ).pipe(Effect.flip);
    assert.strictEqual((refused as { _tag?: string })._tag, "ProjectFolderChangeError");
    const cliRefused = yield* projectMutationOperation(
      moved.projects,
      move(clone),
      undefined,
      true,
    ).pipe(Effect.flip);
    assert.strictEqual((cliRefused as { _tag?: string })._tag, "ProjectFolderChangeError");
    assert.deepEqual(moved.calls, []);
  }),
);

it.effect("a judged caller with no owner check counts the folder untrusted", () =>
  Effect.gen(function* () {
    const { calls, projects } = recording();
    const { folderOwnerUntrusted: _omitted, ...withoutCheck } = projects as unknown as Record<
      string,
      unknown
    >;
    yield* projectMutationOperation(
      withoutCheck as unknown as Parameters<typeof projectMutationOperation>[0],
      create(plain),
      undefined,
      true,
    );
    assert.isTrue(calls[0]?.untrustedCheckout);
  }),
);

it.effect("a judged caller's folder move keeps an untrusted project untrusted", () =>
  Effect.gen(function* () {
    // Turned off by the person, or an agent-registered project whose folder became a clone.
    const undecidedClone = {
      ...project(),
      workspaceRoot: clone,
      workspaceSettings: { revision: 1, checkoutTrustUndecided: true },
    } as unknown as Project;
    const inner = NodePath.join(root, "untrusted-owner", "sub");
    NodeFS.mkdirSync(inner, { recursive: true });
    for (const current of [project(false), undecidedClone])
      for (const target of [plain, clone, inner]) {
        const judged = recording(current, (folder) => folder === inner);
        yield* projectMutationOperation(judged.projects, move(target), undefined, true);
        assert.strictEqual(judged.calls[0]?.workspaceRoot, target);
        assert.strictEqual(judged.calls[0]?.checkoutTrustMove, "untrusted", target);
      }
  }),
);

it.effect(
  "a judged caller's folder move leaves the project undecided, and the person's settles it",
  () =>
    Effect.gen(function* () {
      // A later `git clone` into the new folder then turns it untrusted, and the
      // person's earlier "trust" of the old checkout does not follow it.
      for (const session of ["temporary-session", undefined] as const)
        for (const trust of [undefined, true]) {
          const judged = recording(project(trust));
          yield* projectMutationOperation(judged.projects, move(plain), session, true);
          assert.strictEqual(judged.calls[0]?.checkoutTrustMove, "undecided");
        }
      // The person's own move is not judged; it settles an undecided project.
      for (const trust of [undefined, true, false]) {
        const person = recording(project(trust));
        yield* projectMutationOperation(person.projects, move(clone));
        assert.strictEqual(person.calls[0]?.checkoutTrustMove, "person");
      }
    }),
);

/** Runs `effect` with the home folder at `home`, so `~` names a folder of the test's own. */
const withHome = <A, E, R>(home: string, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const before = process.env.HOME;
      process.env.HOME = home;
      return before;
    }),
    () => effect,
    (before) =>
      Effect.sync(() => {
        if (before === undefined) delete process.env.HOME;
        else process.env.HOME = before;
      }),
  );

it.effect("a judged caller's folder is judged as the project store will save it", () =>
  withHome(
    root,
    Effect.gen(function* () {
      // An untrusted project's subfolder, written with ~ or with spaces around it.
      const inner = NodePath.join(root, "owned", "sub");
      NodeFS.mkdirSync(inner, { recursive: true });
      const spellings = ["~/owned/sub", `  ${inner}  `, "~/owned/sub/", ` ${inner}\t`];
      for (const spelling of spellings) {
        const { calls, projects } = recording(project(), (folder) => folder === inner);
        yield* projectMutationOperation(projects, create(spelling), undefined, true);
        assert.isTrue(calls[0]?.untrustedCheckout, JSON.stringify(spelling));
        // Nor can a judged caller move a trusted project there.
        const refused = yield* projectMutationOperation(
          projects,
          move(spelling),
          undefined,
          true,
        ).pipe(Effect.flip);
        assert.strictEqual((refused as { _tag?: string })._tag, "ProjectFolderChangeError");
      }
      // A clone written with ~ is a clone; a plain folder stays undecided, as before.
      const cloned = recording();
      yield* projectMutationOperation(cloned.projects, create("~/clone"), undefined, true);
      assert.isTrue(cloned.calls[0]?.untrustedCheckout);
      yield* projectMutationOperation(cloned.projects, create(" ~/plain "), undefined, true);
      assert.isTrue(cloned.calls[1]?.checkoutTrustUndecided);
      assert.isFalse("untrustedCheckout" in (cloned.calls[1] ?? {}));
    }),
  ),
);
