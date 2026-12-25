// @effect-diagnostics nodeBuiltinImport:off -- real folders and links on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, assert, it } from "@effect/vitest";
import { ProjectId } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { realPathOrSelf } from "../project/checkoutRemote.ts";
import { PROJECT_WORKSPACES_FOLDER } from "../project/ProjectRuntimeRoot.ts";
import { checkoutUntrustedForCwd } from "./checkoutTrustForCwd.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";

const base = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cwd-trust-paths-")),
);
afterAll(() => NodeFS.rmSync(base, { recursive: true, force: true }));
const dir = (...parts: ReadonlyArray<string>) => {
  const made = NodePath.join(base, ...parts);
  NodeFS.mkdirSync(made, { recursive: true });
  return made;
};
const link = (target: string, name: string) => {
  const made = NodePath.join(base, name);
  NodeFS.symlinkSync(target, made);
  return made;
};

const evil = dir("evil");
dir("evil", "sub");
const good = dir("good");
const evilLink = link(evil, "evil-link");
const goodLink = link(good, "good-link");
// A project registered through a link, judged by the folder it points to.
const stored = dir("stored-target");
const storedLink = link(stored, "stored-link");
const dataDir = dir("data");

const row = (id: string, workspaceRoot: string | null, trustCheckoutSettings?: boolean) =>
  ({
    projectId: ProjectId.make(id),
    workspaceRoot,
    deletedAt: null,
    workspaceSettings: trustCheckoutSettings === undefined ? null : { trustCheckoutSettings },
  }) as unknown as ProjectStore.ProjectRow;
const rows = [
  row("evil", evil, false),
  row("good", good, true),
  row("unset", dir("unset")),
  row("stored", storedLink, false),
  row("managed-untrusted", null, false),
  row("managed-trusted", null, true),
];
const stores = Layer.mergeAll(
  Layer.mock(ProjectStore.ProjectStoreV2)({
    list: () => Effect.succeed(rows),
    findActiveByWorkspaceRoot: (root) =>
      Effect.succeed(Option.fromUndefinedOr(rows.find((r) => r.workspaceRoot === root))),
  }),
  Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getShellSnapshot: () =>
      Effect.succeed({
        schemaVersion: 1,
        snapshotSequence: 0,
        threads: [],
        archivedThreads: [],
      }) as never,
  }),
);

it.effect("judges a folder by its real path as well as by the path as written", () =>
  Effect.gen(function* () {
    const untrusted = (cwd: string) => checkoutUntrustedForCwd(cwd);
    // Other spellings of an untrusted project's folder.
    assert.isTrue(yield* untrusted(evilLink));
    assert.isTrue(yield* untrusted(NodePath.join(evilLink, "sub")));
    assert.isTrue(yield* untrusted(`${base}/./evil`));
    assert.isTrue(yield* untrusted(`${base}/good/../evil`));
    assert.isTrue(yield* untrusted(NodePath.join(evilLink, "not-made-yet")));
    // A project stored as a link owns the folder the link points to.
    assert.isTrue(yield* untrusted(stored));
    assert.isTrue(yield* untrusted(storedLink));
    // Trusted and unset projects stay trusted however they are spelled.
    assert.isFalse(yield* untrusted(good));
    assert.isFalse(yield* untrusted(goodLink));
    assert.isFalse(yield* untrusted(`${base}/./good`));
    assert.isFalse(yield* untrusted(NodePath.join(base, "unset")));
    // A folder no project owns stays trusted, as before.
    assert.isFalse(yield* untrusted(dir("elsewhere")));
  }).pipe(Effect.provide(stores)),
);

it.effect("judges a project with no folder by its managed folder", () =>
  Effect.gen(function* () {
    const managed = (id: string) => NodePath.join(dataDir, PROJECT_WORKSPACES_FOLDER, id);
    assert.isTrue(yield* checkoutUntrustedForCwd(managed("managed-untrusted"), dataDir));
    assert.isTrue(
      yield* checkoutUntrustedForCwd(NodePath.join(managed("managed-untrusted"), "a"), dataDir),
    );
    assert.isFalse(yield* checkoutUntrustedForCwd(managed("managed-trusted"), dataDir));
    // Without a data folder there is no managed folder to match, as before.
    assert.isFalse(yield* checkoutUntrustedForCwd(managed("managed-untrusted")));
  }).pipe(Effect.provide(stores)),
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

it.effect("judges a folder written with ~ or surrounding spaces as the project root it names", () =>
  withHome(
    base,
    Effect.gen(function* () {
      const untrusted = (cwd: string) => checkoutUntrustedForCwd(cwd);
      // The same folder the project store would save for these spellings.
      assert.strictEqual(realPathOrSelf("~/evil"), evil);
      assert.strictEqual(realPathOrSelf(`  ${evil}/sub  `), NodePath.join(evil, "sub"));
      assert.strictEqual(realPathOrSelf("~"), base);
      assert.isTrue(yield* untrusted("~/evil"));
      assert.isTrue(yield* untrusted("~/evil/sub"));
      assert.isTrue(yield* untrusted("~/evil-link/sub/"));
      assert.isTrue(yield* untrusted(`  ${evil}  `));
      assert.isTrue(yield* untrusted(` ${NodePath.join(evil, "sub")}\n`));
      // Trusted and unset projects stay trusted however they are written.
      assert.isFalse(yield* untrusted("~/good"));
      assert.isFalse(yield* untrusted(` ${good} `));
      assert.isFalse(yield* untrusted("~/unset/sub"));
      assert.isFalse(yield* untrusted("~/elsewhere"));
    }),
  ).pipe(Effect.provide(stores)),
);
