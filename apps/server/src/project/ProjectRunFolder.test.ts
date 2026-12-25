// @effect-diagnostics nodeBuiltinImport:off -- it is judged against real folders and links.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { symlinksSupported } from "@specweave-studio/shared/testing/symlinks";
import { afterEach, assert, describe, it } from "@effect/vitest";

import {
  describeMissingProjectFolder,
  inspectProjectFolder,
  resolveRunFolder,
} from "./ProjectRunFolder.ts";
import { managedProjectWorkspace } from "./ProjectRuntimeRoot.ts";

const scratch: string[] = [];
afterEach(() => {
  for (const folder of scratch.splice(0)) NodeFS.rmSync(folder, { recursive: true, force: true });
});

/** A private folder holding the app's data folder and, by name only, a project folder. */
const setup = () => {
  const base = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "run-folder-")),
  );
  scratch.push(base);
  const baseDir = NodePath.join(base, "data");
  const root = NodePath.join(base, "studio-host");
  return {
    base,
    baseDir,
    root,
    appFolder: managedProjectWorkspace(baseDir, "project-1"),
    resolve: (workspaceRoot: string | null = root) =>
      resolveRunFolder(baseDir, { id: "project-1", workspaceRoot }),
  };
};

/** Whether anything, a dangling link included, sits at `path`. */
const present = (path: string) => NodeFS.lstatSync(path, { throwIfNoEntry: false }) !== undefined;

describe("ProjectRunFolder", () => {
  it("runs in the app folder while the project folder is missing, and returns to it", async () => {
    const x = setup();
    assert.deepEqual(await x.resolve(), {
      cwd: x.appFolder,
      missingProjectFolder: {
        path: x.root,
        reason: "deleted",
        firstMissing: x.root,
        runFolder: x.appFolder,
      },
    });
    assert.isTrue(NodeFS.statSync(x.appFolder).isDirectory());
    assert.isFalse(present(x.root));
    NodeFS.mkdirSync(x.root);
    assert.deepEqual(await x.resolve(), { cwd: x.root });
    NodeFS.rmdirSync(x.root);
    assert.equal((await x.resolve()).cwd, x.appFolder);
  });

  it.skipIf(!symlinksSupported)(
    "names where a dangling link points and leaves the link and its target alone",
    async () => {
      const x = setup();
      const drive = NodePath.join(x.base, "drive");
      const target = NodePath.join(drive, "studio-host");
      // Relative, as `ln -s` writes it: the target is resolved against the link's own folder.
      const raw = NodePath.join("drive", "studio-host");
      NodeFS.symlinkSync(raw, x.root);
      const before = NodeFS.lstatSync(x.root);
      const { cwd, missingProjectFolder } = await x.resolve();
      assert.equal(cwd, x.appFolder);
      assert.deepEqual(missingProjectFolder, {
        path: x.root,
        reason: "dangling_link",
        linkTarget: target,
        firstMissing: drive,
        runFolder: x.appFolder,
      });
      assert.include(describeMissingProjectFolder(missingProjectFolder!), target);
      const after = NodeFS.lstatSync(x.root);
      assert.equal(after.ino, before.ino);
      assert.equal(after.mtimeMs, before.mtimeMs);
      assert.equal(NodeFS.readlinkSync(x.root), raw);
      assert.isFalse(present(drive));
      // The drive is back: the link leads to a folder and is used as it is stored.
      NodeFS.mkdirSync(target, { recursive: true });
      assert.deepEqual(await inspectProjectFolder(x.root), { kind: "present" });
      assert.deepEqual(await x.resolve(), { cwd: x.root });
    },
  );

  it("names the highest folder that is not there", async () => {
    const x = setup();
    const mount = NodePath.join(x.base, "drive");
    const root = NodePath.join(mount, "work", "studio-host");
    assert.deepEqual(await inspectProjectFolder(root), {
      kind: "absent",
      path: root,
      reason: "deleted",
      firstMissing: mount,
    });
  });

  it("does not run in a file that took the folder's place, or below one", async () => {
    const x = setup();
    NodeFS.writeFileSync(x.root, "Release notes");
    for (const root of [x.root, NodePath.join(x.root, "docs")]) {
      const resolved = await x.resolve(root);
      assert.equal(resolved.cwd, x.appFolder);
      assert.equal(resolved.missingProjectFolder?.reason, "not_a_folder");
    }
    assert.equal(NodeFS.readFileSync(x.root, "utf8"), "Release notes");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps the path of a folder it cannot read, so the failure names the real cause",
    async () => {
      const x = setup();
      const locked = NodePath.join(x.base, "locked");
      const root = NodePath.join(locked, "studio-host");
      NodeFS.mkdirSync(root, { recursive: true });
      NodeFS.chmodSync(locked, 0o000);
      try {
        assert.deepEqual(await inspectProjectFolder(root), {
          kind: "unreadable",
          path: root,
          code: "EACCES",
        });
        assert.deepEqual(await x.resolve(root), { cwd: root });
        assert.isFalse(present(x.appFolder));
      } finally {
        NodeFS.chmodSync(locked, 0o700);
      }
    },
  );

  it("runs a project with no folder in its app folder, with nothing missing", async () => {
    const x = setup();
    assert.deepEqual(await x.resolve(null), { cwd: x.appFolder });
  });
});
