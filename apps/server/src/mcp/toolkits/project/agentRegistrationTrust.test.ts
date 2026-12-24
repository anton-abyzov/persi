// @effect-diagnostics nodeBuiltinImport:off -- the folders are real git layouts on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, assert, it } from "@effect/vitest";

import { agentRegisteredFolderUntrusted } from "./agentRegistrationTrust.ts";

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
  assert.isTrue(agentRegisteredFolderUntrusted(clone));
  assert.isTrue(agentRegisteredFolderUntrusted(`${clone}/`));
  assert.isTrue(agentRegisteredFolderUntrusted(NodePath.join(clone, "packages", "app")));
  assert.isTrue(agentRegisteredFolderUntrusted(worktree));
  // A repository whose config cannot be read counts as a clone.
  assert.isTrue(agentRegisteredFolderUntrusted(broken));
});

it("leaves a folder with no remote, or no repository, trusted", () => {
  assert.isFalse(agentRegisteredFolderUntrusted(local));
  assert.isFalse(agentRegisteredFolderUntrusted(plain));
  // A folder studio_project_create is to make.
  assert.isFalse(agentRegisteredFolderUntrusted(NodePath.join(plain, "not-yet")));
});

it("judges a link by the folder it points to", () => {
  // A link into a clone's subfolder: its own parents hold no .git, its target's do.
  const links = folder("links");
  const intoClone = NodePath.join(links, "work-link");
  NodeFS.symlinkSync(NodePath.join(clone, "packages", "app"), intoClone);
  assert.isTrue(agentRegisteredFolderUntrusted(intoClone));
  assert.isTrue(agentRegisteredFolderUntrusted(NodePath.join(intoClone, "src")));
  // A link to a plain folder or a repository with no remote stays trusted.
  const toPlain = NodePath.join(links, "plain-link");
  NodeFS.symlinkSync(plain, toPlain);
  assert.isFalse(agentRegisteredFolderUntrusted(toPlain));
  const toLocal = NodePath.join(links, "local-link");
  NodeFS.symlinkSync(local, toLocal);
  assert.isFalse(agentRegisteredFolderUntrusted(toLocal));
});
