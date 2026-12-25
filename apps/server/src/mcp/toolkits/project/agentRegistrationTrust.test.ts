// @effect-diagnostics nodeBuiltinImport:off -- the folders are real git layouts on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, assert, it } from "@effect/vitest";
import { ProjectId } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import {
  agentRegisteredFolderIsClone,
  agentRegisteredFolderUntrusted,
} from "./agentRegistrationTrust.ts";

const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-registration-trust-"));
afterAll(() => NodeFS.rmSync(root, { recursive: true, force: true }));

const folder = (...parts: ReadonlyArray<string>) => {
  const made = NodePath.join(root, ...parts);
  NodeFS.mkdirSync(made, { recursive: true });
  return made;
};
const write = (file: string, text: string) => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, text);
};

// A clone made by `git clone` in a shell: its config names the remote it came from.
const clone = folder("clone");
write(
  NodePath.join(clone, ".git", "config"),
  '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://example.invalid/repo.git\n',
);
folder("clone", "packages", "app");
// A linked worktree of that clone shares its config.
const worktree = folder("worktree");
write(NodePath.join(clone, ".git", "worktrees", "w", "commondir"), "../..\n");
write(
  NodePath.join(worktree, ".git"),
  `gitdir: ${NodePath.join(clone, ".git", "worktrees", "w")}\n`,
);
// A repository made here with git init has no remote.
const local = folder("local");
write(NodePath.join(local, ".git", "config"), "[core]\n\tbare = false\n");
const plain = folder("plain");
// A .git file that points nowhere cannot be read.
const broken = folder("broken");
write(NodePath.join(broken, ".git"), "gitdir: /nowhere/at/all\n");

it("starts a folder an agent registers untrusted when it is a clone from anywhere", () => {
  assert.isTrue(agentRegisteredFolderIsClone(clone));
  assert.isTrue(agentRegisteredFolderIsClone(`${clone}/`));
  assert.isTrue(agentRegisteredFolderIsClone(NodePath.join(clone, "packages", "app")));
  assert.isTrue(agentRegisteredFolderIsClone(worktree));
  // A repository whose config cannot be read counts as a clone.
  assert.isTrue(agentRegisteredFolderIsClone(broken));
});

it("leaves a folder with no remote, or no repository, trusted", () => {
  assert.isFalse(agentRegisteredFolderIsClone(local));
  assert.isFalse(agentRegisteredFolderIsClone(plain));
  // A folder studio_project_create is to make.
  assert.isFalse(agentRegisteredFolderIsClone(NodePath.join(plain, "not-yet")));
});

it("judges a link by the folder it points to", () => {
  // A link into a clone's subfolder: its own parents hold no .git, its target's do.
  const links = folder("links");
  const intoClone = NodePath.join(links, "work-link");
  NodeFS.symlinkSync(NodePath.join(clone, "packages", "app"), intoClone);
  assert.isTrue(agentRegisteredFolderIsClone(intoClone));
  assert.isTrue(agentRegisteredFolderIsClone(NodePath.join(intoClone, "src")));
  // A link to a plain folder or a repository with no remote stays trusted.
  const toPlain = NodePath.join(links, "plain-link");
  NodeFS.symlinkSync(plain, toPlain);
  assert.isFalse(agentRegisteredFolderIsClone(toPlain));
  const toLocal = NodePath.join(links, "local-link");
  NodeFS.symlinkSync(local, toLocal);
  assert.isFalse(agentRegisteredFolderIsClone(toLocal));
});

it("counts a repository made with git init inside a clone as the clone", () => {
  // `git init app` in a clone's subfolder: the closest .git names no remote.
  const inner = folder("clone", "app");
  write(NodePath.join(inner, ".git", "config"), "[core]\n\tbare = false\n");
  assert.isTrue(agentRegisteredFolderIsClone(inner));
  assert.isTrue(agentRegisteredFolderIsClone(NodePath.join(inner, "src")));
  // A repository with no remote inside a plain folder stays trusted.
  const own = folder("plain", "own");
  write(NodePath.join(own, ".git", "config"), "[core]\n\tbare = false\n");
  assert.isFalse(agentRegisteredFolderIsClone(own));
});

// Projects already registered: an untrusted one with no remote of its own
// (a handoff copy, a clone whose remote was removed) and a trusted one.
const untrustedCopy = folder("untrusted-copy");
const trustedHome = folder("trusted-home");
const unsetHome = folder("unset-home");
const row = (id: string, workspaceRoot: string, trustCheckoutSettings?: boolean) =>
  ({
    projectId: ProjectId.make(id),
    workspaceRoot,
    deletedAt: null,
    workspaceSettings: trustCheckoutSettings === undefined ? null : { trustCheckoutSettings },
  }) as unknown as ProjectStore.ProjectRow;
const rows = [
  row("untrusted-copy", untrustedCopy, false),
  row("trusted-home", trustedHome, true),
  row("unset-home", unsetHome),
];
const stores = Layer.mock(ProjectStore.ProjectStoreV2)({
  list: () => Effect.succeed(rows),
  findActiveByWorkspaceRoot: (root) =>
    Effect.succeed(Option.fromUndefinedOr(rows.find((r) => r.workspaceRoot === root))),
});

it.effect("starts a subfolder of an untrusted project untrusted, git init or not", () =>
  Effect.gen(function* () {
    const app = folder("untrusted-copy", "app");
    assert.isTrue(yield* agentRegisteredFolderUntrusted(app));
    write(NodePath.join(app, ".git", "config"), "[core]\n\tbare = false\n");
    assert.isTrue(yield* agentRegisteredFolderUntrusted(app));
    assert.isTrue(yield* agentRegisteredFolderUntrusted(NodePath.join(app, "not-yet")));
    // A trusted or unset project's subfolder, and a folder no project owns, as before.
    assert.isFalse(yield* agentRegisteredFolderUntrusted(folder("trusted-home", "app")));
    assert.isFalse(yield* agentRegisteredFolderUntrusted(folder("unset-home", "app")));
    assert.isFalse(yield* agentRegisteredFolderUntrusted(folder("nobody", "app")));
    // A clone stays untrusted whoever owns its parent.
    assert.isTrue(yield* agentRegisteredFolderUntrusted(clone));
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

it.effect("judges a folder written with ~ or spaces as the folder it names", () =>
  withHome(
    root,
    Effect.gen(function* () {
      folder("untrusted-copy", "named");
      for (const spelling of [
        "~/untrusted-copy/named",
        `  ${NodePath.join(untrustedCopy, "named")}  `,
        "~/untrusted-copy",
      ])
        assert.isTrue(yield* agentRegisteredFolderUntrusted(spelling), spelling);
      // A clone written with ~ is the clone.
      assert.isTrue(agentRegisteredFolderIsClone("~/clone/packages/app"));
      // Trusted and unset projects' subfolders stay trusted however they are written.
      assert.isFalse(yield* agentRegisteredFolderUntrusted("~/trusted-home/app"));
      assert.isFalse(yield* agentRegisteredFolderUntrusted(` ${unsetHome} `));
    }),
  ).pipe(Effect.provide(stores)),
);
