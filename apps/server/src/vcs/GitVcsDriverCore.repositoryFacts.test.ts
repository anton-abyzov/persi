import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { TestClock } from "effect/testing";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { canCountGitProcesses, countingGitProcesses } from "./gitProcessCount.testHarness.ts";

const layerTest = GitVcsDriver.layer.pipe(
  Layer.provide(
    ServerConfig.layerTest(process.cwd(), { prefix: "studio-git-vcs-driver-facts-test-" }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const makeTmpDir = (prefix = "git-vcs-driver-facts-test-") =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    // Git reports resolved paths; on macOS the temp folder is behind a symlink.
    return yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped({ prefix }));
  });

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* driver.execute({
      operation: "GitVcsDriver.test.git",
      cwd,
      args,
      timeoutMs: 30_000,
    });
    return result.stdout.trim();
  });

/** A repository with one commit on `main`, pushed to a bare `origin` whose HEAD is `main`. */
const initRepoWithOrigin = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* makeTmpDir();
  const remote = yield* makeTmpDir("git-vcs-driver-facts-remote-");
  yield* git(remote, ["init", "--bare", "--initial-branch=main"]);
  yield* git(cwd, ["init", "--initial-branch=main"]);
  yield* git(cwd, ["config", "user.email", "test@test.com"]);
  yield* git(cwd, ["config", "user.name", "Test"]);
  yield* fileSystem.writeFileString(path.join(cwd, "README.md"), "# test\n");
  yield* git(cwd, ["add", "."]);
  yield* git(cwd, ["commit", "-m", "initial commit"]);
  yield* git(cwd, ["remote", "add", "origin", remote]);
  yield* git(cwd, ["push", "-u", "origin", "main"]);
  yield* git(cwd, ["remote", "set-head", "origin", "main"]);
  return { cwd, remote };
});

it.layer(layerTest)("GitVcsDriver repository facts", (it) => {
  it.effect.skipIf(!canCountGitProcesses)(
    "reads remote names and the default branch once for a repository's worktrees",
    () =>
      Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const { cwd } = yield* initRepoWithOrigin;
        const worktree = `${yield* makeTmpDir("git-vcs-driver-facts-worktree-")}/linked`;
        yield* git(cwd, ["worktree", "add", "-b", "feature/linked", worktree]);

        assert.deepStrictEqual(yield* driver.cachedRemoteNames(cwd), ["origin"]);
        assert.strictEqual(yield* driver.cachedDefaultBranchName(cwd, "origin"), "main");

        const again = yield* countingGitProcesses(
          Effect.all([
            driver.cachedRemoteNames(cwd),
            driver.cachedDefaultBranchName(cwd, "origin"),
            driver.cachedRemoteNames(worktree),
            driver.cachedDefaultBranchName(worktree, "origin"),
          ]),
        );
        assert.deepStrictEqual(again.value, [["origin"], "main", ["origin"], "main"]);
        // The linked worktree's first question finds its repository; nothing asks for the facts.
        assert.deepStrictEqual(
          again.calls.filter((call) => /(^| )remote$|symbolic-ref refs\/remotes\//.test(call)),
          [],
        );
      }),
  );

  it.effect.skipIf(!canCountGitProcesses)(
    "keeps a repository's settings for all its worktrees until a config file changes",
    () =>
      Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const { cwd, remote } = yield* initRepoWithOrigin;
        const worktree = `${yield* makeTmpDir("git-vcs-driver-facts-worktree-")}/linked`;
        yield* git(cwd, ["worktree", "add", "-b", "feature/linked", worktree]);
        // The files have real timestamps, and one from the last seconds is not trusted.
        yield* TestClock.setTime(Date.parse("2100-01-01T00:00:00.000Z"));
        assert.strictEqual(yield* driver.readConfigValue(cwd, "remote.origin.url"), remote);

        const again = yield* countingGitProcesses(
          Effect.all([
            driver.readConfigValue(cwd, "branch.main.merge"),
            driver.readConfigValue(worktree, "remote.origin.url"),
            driver.readConfigValue(worktree, "Branch.main.Remote"),
          ]),
        );
        assert.deepStrictEqual(again, { value: ["refs/heads/main", remote, "origin"], calls: [] });

        // Git refuses a worktree without a readable HEAD, so its repository's settings do not count.
        const gitDir = `${cwd}/.git/worktrees/linked`;
        const fileSystem = yield* FileSystem.FileSystem;
        for (const [file, broken] of [
          [`${gitDir}/HEAD`, ""],
          [`${gitDir}/HEAD`, "broken\n"],
          [`${gitDir}/HEAD`, "ref:\vrefs/heads/main\n"],
          [`${gitDir}/commondir`, "../.. \n"],
          [`${worktree}/.git`, `gitdir: ${gitDir} \n`],
        ] as const) {
          const intact = yield* fileSystem.readFileString(file);
          yield* fileSystem.writeFileString(file, broken);
          assert.strictEqual(yield* driver.readConfigValue(worktree, "remote.origin.url"), null);
          yield* fileSystem.writeFileString(file, intact);
        }
        const elsewhere = `${yield* makeTmpDir()}/HEAD`;
        yield* fileSystem.rename(`${gitDir}/HEAD`, elsewhere);
        yield* fileSystem.symlink(elsewhere, `${gitDir}/HEAD`);
        assert.strictEqual(yield* driver.readConfigValue(worktree, "remote.origin.url"), null);
        yield* fileSystem.remove(`${gitDir}/HEAD`);
        yield* fileSystem.rename(elsewhere, `${gitDir}/HEAD`);

        // Whose folders git trusts is its own call, path by path, so it is asked every time.
        const user = process.geteuid!();
        const asOther = vi.spyOn(process, "geteuid").mockReturnValue(user + 1);
        const foreign = yield* countingGitProcesses(
          driver.readConfigValue(worktree, "remote.origin.url"),
        ).pipe(Effect.ensuring(Effect.sync(() => asOther.mockRestore())));
        assert.strictEqual(foreign.value, remote);
        assert.strictEqual(foreign.calls.length, 1);

        // Changed outside the app, as a turn's own shell commands do.
        yield* git(cwd, ["config", "branch.main.merge", "refs/heads/trunk"]);
        assert.strictEqual(
          yield* driver.readConfigValue(worktree, "branch.main.merge"),
          "refs/heads/trunk",
        );

        yield* git(cwd, ["config", "extensions.worktreeConfig", "true"]);
        yield* git(worktree, ["config", "--worktree", "branch.main.merge", "refs/heads/own"]);
        assert.strictEqual(
          yield* driver.readConfigValue(cwd, "branch.main.merge"),
          "refs/heads/trunk",
        );
        assert.strictEqual(
          yield* driver.readConfigValue(worktree, "branch.main.merge"),
          "refs/heads/own",
        );

        const included = `${yield* makeTmpDir()}/included`;
        yield* git(cwd, ["config", "include.path", included]);
        for (const pushRemote of ["one", "two"]) {
          yield* fileSystem.writeFileString(
            included,
            `[branch "main"]\n\tpushRemote = ${pushRemote}\n`,
          );
          assert.strictEqual(
            yield* driver.readConfigValue(cwd, "branch.main.pushRemote"),
            pushRemote,
          );
        }
      }),
  );

  it.effect("reads again at once when asked for a fresh answer", () =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { cwd, remote } = yield* initRepoWithOrigin;
      assert.deepStrictEqual(yield* driver.cachedRemoteNames(cwd), ["origin"]);
      assert.strictEqual(yield* driver.cachedDefaultBranchName(cwd, "origin"), "main");

      // Changed outside the app, as a turn's own shell commands do.
      yield* git(cwd, ["remote", "add", "outside", `${remote}-outside`]);
      yield* git(cwd, ["branch", "trunk"]);
      yield* git(cwd, ["push", "origin", "trunk"]);
      yield* git(cwd, ["remote", "set-head", "origin", "trunk"]);
      assert.deepStrictEqual(yield* driver.cachedRemoteNames(cwd), ["origin"]);
      assert.strictEqual(yield* driver.cachedDefaultBranchName(cwd, "origin"), "main");

      assert.deepStrictEqual(yield* driver.cachedRemoteNames(cwd, { fresh: true }), [
        "origin",
        "outside",
      ]);
      assert.strictEqual(
        yield* driver.cachedDefaultBranchName(cwd, "origin", { fresh: true }),
        "trunk",
      );
      // The fresh answer is the one kept.
      assert.strictEqual(yield* driver.cachedDefaultBranchName(cwd, "origin"), "trunk");
    }),
  );

  it.effect("sees a remote the app adds at once, and one added outside within 30 seconds", () =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { cwd, remote } = yield* initRepoWithOrigin;
      assert.deepStrictEqual(yield* driver.cachedRemoteNames(cwd), ["origin"]);

      yield* driver.ensureRemote({ cwd, preferredName: "fork", url: `${remote}-fork` });
      // `git remote` lists names in alphabetical order.
      assert.deepStrictEqual(yield* driver.cachedRemoteNames(cwd), ["fork", "origin"]);

      yield* git(cwd, ["remote", "add", "outside", `${remote}-outside`]);
      assert.deepStrictEqual(yield* driver.cachedRemoteNames(cwd), ["fork", "origin"]);
      yield* TestClock.adjust("31 seconds");
      assert.deepStrictEqual(yield* driver.cachedRemoteNames(cwd), ["fork", "origin", "outside"]);
    }),
  );

  it.effect("reads a changed default branch after five minutes, and a missing one as null", () =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { cwd } = yield* initRepoWithOrigin;
      assert.strictEqual(yield* driver.cachedDefaultBranchName(cwd, "origin"), "main");
      assert.strictEqual(yield* driver.cachedDefaultBranchName(cwd, "nowhere"), null);

      yield* git(cwd, ["branch", "trunk"]);
      yield* git(cwd, ["push", "origin", "trunk"]);
      yield* git(cwd, ["remote", "set-head", "origin", "trunk"]);
      assert.strictEqual(yield* driver.cachedDefaultBranchName(cwd, "origin"), "main");
      assert.strictEqual(yield* driver.resolveDefaultBranchName(cwd, "origin"), "trunk");
      yield* TestClock.adjust("301 seconds");
      assert.strictEqual(yield* driver.cachedDefaultBranchName(cwd, "origin"), "trunk");
    }),
  );

  it.effect("answers for a folder that is not a repository the way the direct read does", () =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cwd = yield* makeTmpDir();
      const cached = yield* Effect.exit(driver.cachedRemoteNames(cwd));
      assert.strictEqual(cached._tag, "Failure");
    }),
  );
});
