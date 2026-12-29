// @effect-diagnostics nodeBuiltinImport:off - builds real folders, links and Git folders in a temp dir.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

/** Listings that give these paths no type, as some network file systems do. */
const typeless = new Set<string>();
/** Names a listing adds that are not on disk. */
const phantoms = new Map<string, ReadonlyArray<string>>();

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const noType = (name: string, parentPath: string) =>
    ({
      name,
      parentPath,
      isDirectory: () => false,
      isFile: () => false,
      isSymbolicLink: () => false,
      isFIFO: () => false,
      isSocket: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
    }) as unknown as import("node:fs").Dirent;
  const readdirSync = ((path: string, options?: unknown) => {
    const listed = actual.readdirSync(path, options as never) as Array<unknown>;
    const typed =
      typeof options === "object" && options !== null && "withFileTypes" in options
        ? (listed as Array<import("node:fs").Dirent>)
        : null;
    if (typed === null) return listed;
    return [
      ...typed.map((entry) =>
        typeless.has(NodePath.join(path, entry.name)) ? noType(entry.name, path) : entry,
      ),
      ...(phantoms.get(path) ?? []).map((name) => noType(name, path)),
    ];
  }) as typeof actual.readdirSync;
  return { ...actual, readdirSync, default: { ...actual, readdirSync } };
});

const { CONTENT_WALK_LIMIT, contentOutsideInstalls } = await import("./rebuildableContent.ts");

const temps: Array<string> = [];
afterEach(() => {
  typeless.clear();
  phantoms.clear();
  for (const dir of temps.splice(0)) {
    NodeFS.chmodSync(dir, 0o755);
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

const isWindows = HostProcessPlatform.defaultValue() === "win32";

const tempDir = () => {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "content-")));
  temps.push(dir);
  return dir;
};

const write = (path: string, text = "x") => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, text);
};

let stamps = 0;
/** The newest change time the file system gives a file written now. */
const stamp = (dir: string): number => {
  const probe = NodePath.join(dir, "probe");
  NodeFS.writeFileSync(probe, String((stamps += 1)));
  const stat = NodeFS.lstatSync(probe, { bigint: true });
  return Number(stat.mtimeMs > stat.ctimeMs ? stat.mtimeMs : stat.ctimeMs);
};

/** Waits until the file system's clock has passed `since`. */
const passTime = (dir: string, since: number) => {
  while (stamp(dir) <= since) {
    // Spins for at most a millisecond or two.
  }
};

/**
 * `<tmp>/folder/repo`: a checkout with a Git folder and tracked files, and a
 * separate folder for time stamps.
 */
function checkoutFolder() {
  const root = tempDir();
  const folder = NodePath.join(root, "folder");
  const repo = NodePath.join(folder, "repo");
  write(NodePath.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  write(NodePath.join(repo, ".git", "refs", "heads", "main"), "a".repeat(40));
  write(NodePath.join(repo, ".git", "logs", "HEAD"), "clone\n");
  write(NodePath.join(repo, ".git", "index"), "index");
  NodeFS.mkdirSync(NodePath.join(repo, ".git", "objects"));
  write(NodePath.join(repo, "README.md"), "readme\n");
  write(NodePath.join(repo, "src", "a.ts"), "export {};\n");
  write(NodePath.join(repo, "node_modules", "pkg", "index.js"));
  const clock = NodePath.join(root, "clock");
  NodeFS.mkdirSync(clock);
  return { folder, repo, clock, verified: new Set([repo]) };
}

describe("contentOutsideInstalls", () => {
  it("passes over a verified checkout's files and counts a .git Git never checked", () => {
    const { folder, verified } = checkoutFolder();
    expect(contentOutsideInstalls(folder, { verified })).toBeNull();
    expect(contentOutsideInstalls(folder, { verified: new Set() })?.example).toBe(
      NodePath.join("repo", ".git"),
    );
    expect(contentOutsideInstalls(folder, "keep")?.example).toBe(NodePath.join("repo", ".git"));
    // A repository nested in a verified checkout that the checks did not ask about.
    write(NodePath.join(folder, "repo", "vendor", "lib", ".git", "HEAD"));
    write(NodePath.join(folder, "repo", "vendor", "lib", "draft.txt"));
    expect(contentOutsideInstalls(folder, { verified })?.example).toMatch(
      /^repo.vendor.lib.(\.git|draft\.txt)$/,
    );
  });

  it("right before a removal keeps a folder that gained a Git folder of its own", () => {
    const root = tempDir();
    const folder = NodePath.join(root, "deps");
    write(NodePath.join(folder, "node_modules", "pkg", "index.js"));
    const since = stamp(root);
    const checks = { verified: new Set<string>(), unchangedSince: since };
    expect(contentOutsideInstalls(folder, checks)).toBeNull();
    // Written after the checks, from another working folder.
    write(NodePath.join(folder, "work", ".git", "HEAD"), "ref: refs/heads/main\n");
    write(NodePath.join(folder, "work", "notes.md"));
    expect(contentOutsideInstalls(folder, checks)).not.toBeNull();
    // Unchanged since the stamp, yet never asked about: its files still count.
    const later = { verified: new Set<string>(), unchangedSince: stamp(root) };
    expect(contentOutsideInstalls(folder, later)?.example).toMatch(/^work.(\.git|notes\.md)$/);
  });

  it("right before a removal keeps a verified checkout that changed after the checks", () => {
    const changes: Record<string, (repo: string) => void> = {
      "a new file": (repo) => write(NodePath.join(repo, "src", "notes.md")),
      "an edit": (repo) => NodeFS.appendFileSync(NodePath.join(repo, "README.md"), "more\n"),
      "a commit": (repo) => {
        write(NodePath.join(repo, ".git", "refs", "heads", "main"), "b".repeat(40));
        NodeFS.appendFileSync(NodePath.join(repo, ".git", "logs", "HEAD"), "commit\n");
      },
      "a stash": (repo) => write(NodePath.join(repo, ".git", "refs", "stash"), "c".repeat(40)),
      "staged work": (repo) => write(NodePath.join(repo, ".git", "index"), "staged"),
      "a new branch": (repo) =>
        write(NodePath.join(repo, ".git", "refs", "heads", "topic", "x"), "d".repeat(40)),
    };
    for (const [what, change] of Object.entries(changes)) {
      const { folder, repo, clock, verified } = checkoutFolder();
      const since = stamp(clock);
      const checks = { verified, unchangedSince: since };
      expect(contentOutsideInstalls(folder, checks), what).toBeNull();
      passTime(clock, since);
      change(repo);
      const found = contentOutsideInstalls(folder, checks);
      expect(found?.text, what).toContain("since its checks");
    }
  });

  it("right before a removal keeps a checkout whose Git folder cannot be read", () => {
    const { folder, repo, clock, verified } = checkoutFolder();
    NodeFS.rmSync(NodePath.join(repo, ".git", "HEAD"));
    const found = contentOutsideInstalls(folder, { verified, unchangedSince: stamp(clock) });
    expect(found?.example).toBeNull();
    expect(found?.text).toContain("cannot read");
  });

  it("right before a removal reads a linked worktree's Git folder", () => {
    const { folder, clock } = checkoutFolder();
    const worktree = NodePath.join(folder, "linked");
    const gitDir = NodePath.join(folder, "repo", ".git", "worktrees", "linked");
    write(NodePath.join(gitDir, "HEAD"), "e".repeat(40));
    write(NodePath.join(worktree, ".git"), "gitdir: ../repo/.git/worktrees/linked\n");
    write(NodePath.join(worktree, "a.ts"));
    const verified = new Set([NodePath.join(folder, "repo"), worktree]);
    const since = stamp(clock);
    expect(contentOutsideInstalls(folder, { verified, unchangedSince: since })).toBeNull();
    passTime(clock, since);
    write(NodePath.join(gitDir, "HEAD"), "f".repeat(40));
    expect(contentOutsideInstalls(folder, { verified, unchangedSince: since })?.text).toContain(
      "since its checks",
    );
  });

  it("looks up an entry the listing gives no type in a checkout", () => {
    const { folder, repo, verified } = checkoutFolder();
    // A plain folder of tracked files is still walked as part of the checkout.
    typeless.add(NodePath.join(repo, "src"));
    expect(contentOutsideInstalls(folder, { verified })).toBeNull();
    // A cache folder Git ignores is entered, and a note there counts.
    write(NodePath.join(repo, ".cache", "notes.md"));
    typeless.add(NodePath.join(repo, ".cache"));
    expect(contentOutsideInstalls(folder, { verified })?.example).toBe(
      NodePath.join("repo", ".cache", "notes.md"),
    );
  });

  it("keeps a folder when an entry the listing gives no type cannot be read", () => {
    const { folder, repo, verified } = checkoutFolder();
    phantoms.set(repo, ["gone"]);
    const found = contentOutsideInstalls(folder, { verified });
    expect(found?.example).toBeNull();
    expect(found?.text).toContain(NodePath.join("repo", "gone"));
  });

  it.skipIf(isWindows)("keeps a checkout holding an entry that is no file, folder or link", () => {
    const { folder, repo, verified } = checkoutFolder();
    NodeChildProcess.execFileSync("mkfifo", [NodePath.join(repo, "pipe")]);
    expect(contentOutsideInstalls(folder, { verified })?.example).toBe(
      NodePath.join("repo", "pipe"),
    );
  });

  it("keeps a folder when the walk passes its entry limit", () => {
    const folder = tempDir();
    for (let index = 0; index <= CONTENT_WALK_LIMIT; index += 1)
      NodeFS.mkdirSync(NodePath.join(folder, String(index)));
    const found = contentOutsideInstalls(folder, { verified: new Set() });
    expect(found?.example).toBeNull();
    expect(found?.text).toContain(`more than ${CONTENT_WALK_LIMIT} entries`);
  });

  // Root reads any folder, so the walk cannot be refused there.
  it.skipIf(isWindows || process.getuid?.() === 0)("keeps a folder it cannot read", () => {
    const folder = tempDir();
    const locked = NodePath.join(folder, "locked");
    write(NodePath.join(locked, "node_modules", "pkg", "index.js"));
    NodeFS.chmodSync(locked, 0o000);
    try {
      const found = contentOutsideInstalls(folder, { verified: new Set() });
      expect(found?.example).toBeNull();
      expect(found?.text).toContain("cannot read locked");
    } finally {
      NodeFS.chmodSync(locked, 0o755);
    }
  });
});
