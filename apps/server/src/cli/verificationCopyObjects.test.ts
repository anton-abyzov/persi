// @effect-diagnostics nodeBuiltinImport:off - real repositories in a temp folder, linked by hand.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest";

import {
  dropRedundantPacks,
  shareSourceObjects,
  sourceObjectDirs,
} from "./verificationCopyObjects.ts";

let root: string;
let source: string;
let copy: string;

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();

const packNames = (repo: string) =>
  NodeFS.readdirSync(NodePath.join(repo, ".git", "objects", "pack")).toSorted();

beforeEach(() => {
  root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copy-objects-")));
  source = NodePath.join(root, "source");
  copy = NodePath.join(root, "copy");
  NodeFS.mkdirSync(source);
  git(source, "init", "--quiet", "--initial-branch=main");
  NodeFS.writeFileSync(NodePath.join(source, "a.txt"), "a\n");
  git(source, "add", "-A");
  git(source, "commit", "--quiet", "-m", "first");
  git(source, "repack", "-a", "-d", "--quiet");
  // A pack being received: Git's temporary name, never linked.
  NodeFS.writeFileSync(NodePath.join(source, ".git", "objects", "pack", "tmp_pack_abc"), "x");
  NodeFS.mkdirSync(copy);
  git(copy, "init", "--quiet", "--initial-branch=main");
});

afterEach(() => {
  NodeFS.rmSync(root, { recursive: true, force: true });
});

describe("shareSourceObjects", () => {
  it("links the pack before its index and never a temporary file", () => {
    const order: Array<string> = [];
    const result = shareSourceObjects(
      sourceObjectDirs(source),
      NodePath.join(copy, ".git", "objects"),
      {
        link: (from, to) => {
          // Git must never find an index whose pack is missing.
          if (to.endsWith(".idx")) assert.isTrue(NodeFS.existsSync(to.replace(/\.idx$/, ".pack")));
          order.push(NodePath.extname(to));
          NodeFS.linkSync(from, to);
        },
      },
    );
    assert.strictEqual(result.packs, 1);
    assert.strictEqual(order.at(-1), ".idx");
    assert.notInclude(packNames(copy), "tmp_pack_abc");
    const head = git(source, "rev-parse", "HEAD");
    assert.strictEqual(git(copy, "cat-file", "-t", head), "commit");
  });

  it("takes its own links back when a pack vanishes midway, and leaves no index alone", () => {
    const result = shareSourceObjects(
      sourceObjectDirs(source),
      NodePath.join(copy, ".git", "objects"),
      {
        link: (from, to) => {
          if (to.endsWith(".idx"))
            throw Object.assign(new Error("gone"), { code: "ENOENT" }) as Error;
          NodeFS.linkSync(from, to);
        },
      },
    );
    assert.strictEqual(result.packs, 0);
    assert.deepStrictEqual(
      packNames(copy).filter((name) => name.startsWith("pack-")),
      [],
    );
  });
});

describe("dropRedundantPacks", () => {
  const copyObjects = () => NodePath.join(copy, ".git", "objects");
  const packs = () => packNames(copy).filter((name) => name.endsWith(".pack"));
  /** The copy fetches the source's main into a pack of its own, as a fetch of many objects does. */
  const fetchOwnPack = () => {
    git(copy, "-c", "fetch.unpackLimit=1", "fetch", "--quiet", source, "main:refs/heads/fetched");
    const own = packs();
    assert.lengthOf(own, 1);
    assert.strictEqual(
      NodeFS.statSync(NodePath.join(copy, ".git", "objects", "pack", own[0]!)).nlink,
      1,
    );
    return own[0]!;
  };
  /** A new commit in the source, then a full repack there into one new pack. */
  const repackSource = () => {
    NodeFS.writeFileSync(NodePath.join(source, "b.txt"), "b\n");
    git(source, "add", "-A");
    git(source, "commit", "--quiet", "-m", "second");
    git(source, "repack", "-a", "-d", "--quiet");
  };

  it("drops a pack only the copy holds once a linked pack covers every object in it", () => {
    const own = fetchOwnPack();
    repackSource();
    assert.strictEqual(shareSourceObjects(sourceObjectDirs(source), copyObjects()).packs, 1);
    const dropped = dropRedundantPacks(copyObjects());
    assert.deepStrictEqual(
      dropped.map((file) => NodePath.basename(file)),
      [own],
    );
    assert.notInclude(packNames(copy), own.replace(/\.pack$/, ".idx"));
    // The linked pack stays, and the copy reads every object without the source.
    NodeFS.rmSync(source, { recursive: true, force: true });
    git(copy, "fsck", "--full", "--no-dangling", "--no-progress");
  });

  it("keeps a pack holding an object no other pack has", () => {
    git(copy, "-c", "fetch.unpackLimit=1", "fetch", "--quiet", source, "main:refs/heads/fetched");
    git(copy, "checkout", "--quiet", "fetched");
    NodeFS.writeFileSync(NodePath.join(copy, "mine.txt"), "mine\n");
    git(copy, "add", "-A");
    git(copy, "commit", "--quiet", "-m", "made in the copy");
    git(copy, "repack", "-a", "-d", "--quiet");
    const own = packs();
    repackSource();
    shareSourceObjects(sourceObjectDirs(source), copyObjects());
    assert.deepStrictEqual(dropRedundantPacks(copyObjects()), []);
    for (const name of own) assert.include(packs(), name);
  });

  it("keeps every pack when an index cannot be read or a pack is marked to keep", () => {
    const own = fetchOwnPack();
    repackSource();
    shareSourceObjects(sourceObjectDirs(source), copyObjects());
    const keepFile = NodePath.join(copyObjects(), "pack", own.replace(/\.pack$/, ".keep"));
    NodeFS.writeFileSync(keepFile, "");
    assert.deepStrictEqual(dropRedundantPacks(copyObjects()), []);
    NodeFS.rmSync(keepFile);

    const bad = NodePath.join(copyObjects(), "pack", `pack-${"0".repeat(40)}`);
    NodeFS.writeFileSync(`${bad}.pack`, "not a pack");
    NodeFS.writeFileSync(`${bad}.idx`, "not an index");
    assert.deepStrictEqual(dropRedundantPacks(copyObjects()), []);
    assert.include(packs(), own);
  });
});
