// @effect-diagnostics nodeBuiltinImport:off - disposable real Git fixtures only.
/**
 * "Keep checkouts up to date" (2002 AC-07, AC-08) over real temporary repositories: the
 * real Sync service, its scan and its running-threads query on an in-memory database.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "@effect/vitest";
import {
  type Project,
  ProjectId,
  type ProjectSyncRepositoryFacts,
  type ServerSettings,
} from "@specweave-studio/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import {
  cleanUp,
  commit,
  git,
  isolateGit,
  recordedGit,
  restoreGit,
  snapshot,
  twoMachines,
  write,
} from "../handoff/extrasTestKit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as Settings from "../serverSettings.ts";
import * as ProjectKeepUp from "./ProjectKeepUp.ts";
import * as ProjectSync from "./ProjectSync.ts";

vi.mock("./folderTransfer/git.ts", async (importOriginal) => {
  const kit = await import("../handoff/extrasTestKit.ts");
  return kit.recordingGit(await importOriginal<typeof import("./folderTransfer/git.ts")>());
});

beforeAll(isolateGit);
afterAll(restoreGit);
afterEach(cleanUp);

const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const project = (id: ProjectId, workspaceRoot: string | null, kind?: string) =>
  ({
    id,
    title: "App",
    workspaceRoot,
    workspaceSettings: kind === undefined ? {} : { kind },
  }) as unknown as Project;

const projectsLayer = (projects: ReadonlyArray<Project>, onRead: () => void) =>
  Layer.mock(ProjectService.ProjectService)({
    snapshot: Effect.sync(() => {
      onRead();
      return { projects, updatedAt: "2026-12-23T00:00:00.000Z" };
    }),
  });

const ON = { keepCheckoutsCurrent: true };

/** One machine's Sync service over the given projects and settings, as the server runs it. */
const layerFor = (
  projects: ReadonlyArray<Project>,
  settings: Parameters<typeof Settings.layerTest>[0] = ON,
  onRead: () => void = () => {},
) =>
  ProjectSync.layer.pipe(
    Layer.provideMerge(projectsLayer(projects, onRead)),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(Settings.layerTest(settings)),
  );

/**
 * The checkout the job keeps up (`b`, on `main`, which is origin's default branch) and a
 * publisher (`a`) that pushes to origin.
 */
function checkouts() {
  const f = twoMachines();
  // What origin's default branch reads as here is set by the test, never by a fetch.
  git(f.b, "config", "remote.origin.followRemoteHEAD", "never");
  git(f.b, "remote", "set-head", "origin", "main");
  return f;
}
type Checkouts = ReturnType<typeof checkouts>;

/** A commit pushed to origin's `main` by the publisher. */
const publish = (f: Checkouts, name: string, text: string) => {
  const tip = commit(f.a, name, text);
  git(f.a, "push", "-q", "origin", "HEAD:main");
  return tip;
};

const createdAt = "2026-12-23T00:00:00.000Z";
/** A thread with a run going, working in its project's folder. */
const runningThread = (input: {
  readonly id: string;
  readonly title: string;
  readonly projectId: string;
  readonly workspaceRoot: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT OR IGNORE INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at
      ) VALUES (${input.projectId}, 'App', ${input.workspaceRoot}, '[]', ${createdAt}, ${createdAt})
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        ${input.id}, ${input.projectId}, ${input.title}, 'codex', 'full-access', 'default',
        ${createdAt}, ${createdAt}, ${JSON.stringify({ worktreePath: null })}
      )
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      ) VALUES (${`run-${input.id}`}, ${input.id}, 1, 'codex', 'running', ${createdAt}, '{}')
    `;
  });

const read = (folder: string, name: string) =>
  NodeFS.readFileSync(NodePath.join(folder, name), "utf8");

describe("which fetched checkouts the job may move", () => {
  const facts = (change: Partial<ProjectSyncRepositoryFacts> = {}): ProjectSyncRepositoryFacts => ({
    path: ".",
    branch: "main",
    head: "a".repeat(40),
    upstream: "origin/main",
    ahead: 0,
    behind: 2,
    uncommitted: 0,
    inUseBy: null,
    remote: "https://example.invalid/app.git",
    fetch: "ok",
    fetchError: null,
    ...change,
  });

  it("moves a clean checkout of origin's default branch that is only behind", () => {
    expect(ProjectKeepUp.keepUpRefusal(facts(), "origin/main")).toBeNull();
    expect(
      ProjectKeepUp.keepUpPaths(
        [facts(), facts({ path: "repositories/lib", behind: 0 })],
        new Map([
          [".", "origin/main"],
          ["repositories/lib", "origin/main"],
        ]),
      ),
    ).toEqual(["."]);
  });

  it("keeps every other checkout as it is, and says why", () => {
    const cases: ReadonlyArray<[Partial<ProjectSyncRepositoryFacts>, string | null, string]> = [
      [{ uncommitted: 1 }, "origin/main", "uncommitted"],
      [{ stateUnread: true }, "origin/main", "uncommitted"],
      [{ inUseBy: "Fix the library" }, "origin/main", "in-use"],
      [{ ahead: 1 }, "origin/main", "diverged"],
      [{ ahead: 1, behind: 0 }, "origin/main", "not-pushed"],
      [{ behind: 0 }, "origin/main", "up-to-date"],
      [{ branch: null, upstream: null }, "origin/main", "detached"],
      [{ fetch: "failed", fetchError: "no route" }, "origin/main", "fetch-failed"],
      [{ upstream: null }, "origin/main", "no-upstream"],
      [{ upstreamGone: true }, "origin/main", "no-upstream"],
      [{}, null, "default-branch-unknown"],
      [{}, "origin/trunk", "not-default-branch"],
      [{ branch: "feature", upstream: "origin/feature" }, "origin/main", "not-default-branch"],
      // On the default branch's name, following another branch of origin.
      [{ upstream: "origin/release" }, "origin/main", "not-default-branch"],
    ];
    for (const [change, originDefault, refusal] of cases)
      expect(ProjectKeepUp.keepUpRefusal(facts(change), originDefault)).toBe(refusal);
    // A checkout whose default branch was never read is not moved.
    expect(ProjectKeepUp.keepUpPaths([facts()], new Map())).toEqual([]);
  });
});

describe("the keep-up job over real repositories (2002 AC-07)", () => {
  it.effect("moves a clean checkout of the default branch to origin's commit", () => {
    const f = checkouts();
    const tip = publish(f, "app.ts", "export const a = 2;\n");
    return Effect.gen(function* () {
      const job = yield* ProjectKeepUp.make;
      expect(yield* job.round).toBe(true);
      expect(git(f.b, "rev-parse", "HEAD")).toBe(tip);
      expect(git(f.b, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
      expect(read(f.b, "app.ts")).toBe("export const a = 2;\n");
      expect(git(f.b, "status", "--porcelain=v1", "--untracked-files=all")).toBe("");
    }).pipe(Effect.provide(layerFor([project(projectA, f.b)])));
  });

  /**
   * Each case shapes the checkout and origin, and names the ref the round must have
   * fetched and the commit it must point at, or null when origin brought nothing.
   */
  const keptCases: ReadonlyArray<{
    readonly name: string;
    readonly shape: (f: Checkouts) => { readonly ref: string; readonly tip: string } | null;
  }> = [
    {
      name: "a changed tracked file",
      shape: (f) => {
        write(f.b, "app.ts", "export const a = 'mine';\n");
        return { ref: "origin/main", tip: publish(f, "lib.ts", "export const lib = 1;\n") };
      },
    },
    {
      name: "an untracked file",
      shape: (f) => {
        write(f.b, "notes.txt", "mine\n");
        return { ref: "origin/main", tip: publish(f, "lib.ts", "export const lib = 1;\n") };
      },
    },
    {
      name: "a commit of its own and nothing to bring",
      shape: (f) => {
        commit(f.b, "mine.ts", "export const mine = 1;\n");
        return null;
      },
    },
    {
      name: "a commit of its own while behind (diverged)",
      shape: (f) => {
        commit(f.b, "mine.ts", "export const mine = 1;\n");
        return { ref: "origin/main", tip: publish(f, "lib.ts", "export const lib = 1;\n") };
      },
    },
    {
      name: "a branch other than origin's default that is behind its upstream",
      shape: (f) => {
        git(f.a, "checkout", "-q", "-b", "feature");
        commit(f.a, "feature.ts", "export const feature = 1;\n");
        git(f.a, "push", "-q", "-u", "origin", "feature");
        git(f.b, "fetch", "-q", "origin");
        git(f.b, "checkout", "-q", "-b", "feature", "--track", "origin/feature");
        const tip = commit(f.a, "feature.ts", "export const feature = 2;\n");
        git(f.a, "push", "-q", "origin", "feature");
        return { ref: "origin/feature", tip };
      },
    },
    {
      name: "a detached HEAD",
      shape: (f) => {
        git(f.b, "checkout", "-q", "--detach");
        return { ref: "origin/main", tip: publish(f, "app.ts", "export const a = 2;\n") };
      },
    },
    {
      name: "no known default branch of origin",
      shape: (f) => {
        git(f.b, "remote", "set-head", "origin", "-d");
        return { ref: "origin/main", tip: publish(f, "app.ts", "export const a = 2;\n") };
      },
    },
  ];

  for (const kept of keptCases)
    it.effect(`fetches and leaves alone a checkout with ${kept.name}`, () => {
      const f = checkouts();
      const fetched = kept.shape(f);
      const before = snapshot(f.b);
      return Effect.gen(function* () {
        const job = yield* ProjectKeepUp.make;
        expect(yield* job.round).toBe(true);
        expect(snapshot(f.b)).toEqual(before);
        if (fetched !== null) expect(git(f.b, "rev-parse", fetched.ref)).toBe(fetched.tip);
      }).pipe(Effect.provide(layerFor([project(projectA, f.b)])));
    });

  it.effect("fetches and leaves alone a checkout a running thread works in", () => {
    const f = checkouts();
    const tip = publish(f, "app.ts", "export const a = 2;\n");
    const before = snapshot(f.b);
    return Effect.gen(function* () {
      yield* runningThread({
        id: "t1",
        title: "Coordinator",
        projectId: projectA,
        workspaceRoot: f.b,
      });
      const job = yield* ProjectKeepUp.make;
      expect(yield* job.round).toBe(true);
      expect(snapshot(f.b)).toEqual(before);
      expect(git(f.b, "rev-parse", "origin/main")).toBe(tip);
    }).pipe(Effect.provide(layerFor([project(projectA, f.b)])));
  });
});

describe("the setting and the rounds (2002 AC-08, AC-09)", () => {
  it.effect("runs no Git at all while the setting is off", () => {
    const f = checkouts();
    const tip = publish(f, "app.ts", "export const a = 2;\n");
    const known = git(f.b, "rev-parse", "origin/main");
    const before = snapshot(f.b);
    return Effect.gen(function* () {
      const job = yield* ProjectKeepUp.make;
      const commands = recordedGit().length;
      expect(yield* job.round).toBe(true);
      expect(recordedGit().length).toBe(commands);
      expect(snapshot(f.b)).toEqual(before);
      // Not fetched either: origin's branch reads as it did before the publish.
      expect(git(f.b, "rev-parse", "origin/main")).toBe(known);
      expect(known).not.toBe(tip);
    }).pipe(Effect.provide(layerFor([project(projectA, f.b)], { keepCheckoutsCurrent: false })));
  });

  it.effect("moves nothing when the setting is turned off while the round fetches", () => {
    const f = checkouts();
    const tip = publish(f, "app.ts", "export const a = 2;\n");
    const before = snapshot(f.b);
    let reads = 0;
    let onRead = () => {};
    return Effect.gen(function* () {
      const settings = yield* Settings.ServerSettingsService;
      const job = yield* ProjectKeepUp.make;
      // The second read of the projects is Sync's own, at the start of its fetch.
      onRead = () => {
        reads += 1;
        if (reads === 2) Effect.runFork(settings.updateSettings({ keepCheckoutsCurrent: false }));
      };
      expect(yield* job.round).toBe(true);
      expect((yield* settings.getSettings).keepCheckoutsCurrent).toBe(false);
      // Fetched, and left where it was.
      expect(git(f.b, "rev-parse", "origin/main")).toBe(tip);
      expect(snapshot(f.b)).toEqual(before);
    }).pipe(Effect.provide(layerFor([project(projectA, f.b)], ON, () => onRead())));
  });

  it.effect("follows the project's own setting over the machine's", () => {
    const on = checkouts();
    const off = checkouts();
    const onTip = publish(on, "app.ts", "export const a = 2;\n");
    publish(off, "app.ts", "export const a = 2;\n");
    const offKnown = git(off.b, "rev-parse", "origin/main");
    const offBefore = snapshot(off.b);
    return Effect.gen(function* () {
      const job = yield* ProjectKeepUp.make;
      expect(yield* job.round).toBe(true);
      expect(git(on.b, "rev-parse", "HEAD")).toBe(onTip);
      expect(snapshot(off.b)).toEqual(offBefore);
      expect(git(off.b, "rev-parse", "origin/main")).toBe(offKnown);
    }).pipe(
      Effect.provide(
        layerFor([project(projectB, off.b), project(projectA, on.b)], {
          keepCheckoutsCurrent: true,
          projectSettingsOverrides: {
            [projectB]: { keepCheckoutsCurrent: false },
          } as ServerSettings["projectSettingsOverrides"],
        }),
      ),
    );
  });

  it.effect(
    "skips a missing folder, no folder, a failing fetch and a personal project, and moves the next one",
    () => {
      const good = checkouts();
      const tip = publish(good, "app.ts", "export const a = 2;\n");
      const broken = checkouts();
      publish(broken, "app.ts", "export const a = 2;\n");
      git(broken.b, "remote", "set-url", "origin", NodePath.join(broken.base, "gone.git"));
      const brokenBefore = snapshot(broken.b);
      const personal = checkouts();
      publish(personal, "app.ts", "export const a = 2;\n");
      const personalKnown = git(personal.b, "rev-parse", "origin/main");
      const personalBefore = snapshot(personal.b);
      return Effect.gen(function* () {
        const job = yield* ProjectKeepUp.make;
        expect(yield* job.round).toBe(true);
        expect(snapshot(broken.b)).toEqual(brokenBefore);
        expect(snapshot(personal.b)).toEqual(personalBefore);
        expect(git(personal.b, "rev-parse", "origin/main")).toBe(personalKnown);
        expect(git(good.b, "rev-parse", "HEAD")).toBe(tip);
        expect(read(good.b, "app.ts")).toBe("export const a = 2;\n");
      }).pipe(
        Effect.provide(
          layerFor([
            project(ProjectId.make("missing"), NodePath.join(good.base, "gone")),
            project(ProjectId.make("no-folder"), null),
            project(ProjectId.make("broken"), broken.b),
            project(ProjectId.make("personal"), personal.b, "personal"),
            project(projectA, good.b),
          ]),
        ),
      );
    },
  );

  it.effect("never runs two rounds at once", () => {
    const f = checkouts();
    const tip = publish(f, "app.ts", "export const a = 2;\n");
    return Effect.gen(function* () {
      const job = yield* ProjectKeepUp.make;
      const ran = yield* Effect.all([job.round, job.round], { concurrency: "unbounded" });
      expect(ran.toSorted()).toEqual([false, true]);
      expect(git(f.b, "rev-parse", "HEAD")).toBe(tip);
      // The guard is let go when the round ends.
      expect(yield* job.round).toBe(true);
    }).pipe(Effect.provide(layerFor([project(projectA, f.b)])));
  });

  it.effect("runs its first round two minutes after start, then one every fifteen minutes", () => {
    let rounds = 0;
    /** Lets every fiber that can run do so: a round that was due has run by then. */
    const settle = Effect.forEach(Array.from({ length: 200 }), () => Effect.yieldNow, {
      discard: true,
    });
    const before = (duration: Duration.Duration) =>
      TestClock.adjust(Duration.millis(Duration.toMillis(duration) - 1_000));
    return Effect.gen(function* () {
      const job = yield* ProjectKeepUp.make;
      yield* job.start();
      yield* settle;
      expect(rounds).toBe(0);
      yield* before(ProjectKeepUp.KEEP_UP_FIRST_ROUND);
      yield* settle;
      expect(rounds).toBe(0);
      yield* TestClock.adjust("1 second");
      yield* settle;
      expect(rounds).toBe(1);
      yield* before(ProjectKeepUp.KEEP_UP_EVERY);
      yield* settle;
      expect(rounds).toBe(1);
      yield* TestClock.adjust("1 second");
      yield* settle;
      expect(rounds).toBe(2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerFor([], ON, () => {
          rounds += 1;
        }),
      ),
    );
  });
});
