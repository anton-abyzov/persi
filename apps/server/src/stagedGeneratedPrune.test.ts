// @effect-diagnostics nodeBuiltinImport:off - real folders in a temporary directory, renamed and removed for real.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { idleGeneratedKind, pruneStagedGeneratedFolders } from "./stagedGeneratedPrune.ts";
import type { GeneratedOutputKind } from "./worktreeGeneratedOutput.ts";

const windows = HostProcessPlatform.defaultValue() === "win32";
let tmp: string;
let counter = 0;

const write = (file: string, text = "x\n") => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, text);
};

const exists = (target: string) => {
  try {
    NodeFS.lstatSync(target);
    return true;
  } catch {
    return false;
  }
};

const leftovers = (folder: string) =>
  NodeFS.readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) =>
    NodePath.basename(name).startsWith(".specwithcode-prune-"),
  );

function member(): string {
  counter += 1;
  const path = NodePath.join(tmp, `member-${counter}`);
  NodeFS.mkdirSync(path, { recursive: true });
  write(NodePath.join(path, "package.json"), "{}\n");
  return path;
}

function run(input: {
  readonly realMember: string;
  readonly folders: ReadonlyArray<{
    readonly relative: string;
    readonly media: GeneratedOutputKind;
  }>;
  readonly stillSafe?: Effect.Effect<boolean, string>;
  readonly probeOpenFiles?: () => Promise<ReadonlyArray<string> | null>;
}) {
  const skipped: Array<[string, string]> = [];
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const removed = yield* pruneStagedGeneratedFolders({
      realMember: input.realMember,
      folders: input.folders,
      fs,
      platform: yield* HostProcessPlatform,
      stillSafe: input.stillSafe ?? Effect.succeed(true),
      probeOpenFiles: input.probeOpenFiles ?? (() => Promise.resolve([])),
      onSkip: (relative, why) => skipped.push([relative, why]),
    });
    return { removed, skipped };
  }).pipe(Effect.provide(NodeServices.layer));
}

beforeAll(() => {
  if (windows) return;
  tmp = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "staged-gen-")));
});

afterAll(() => {
  if (tmp !== undefined) NodeFS.rmSync(tmp, { recursive: true, force: true });
});

describe("idleGeneratedKind", () => {
  it("allows build output and tool caches, never build, out, .cache or Xcode projects", () => {
    const table: ReadonlyArray<[string, GeneratedOutputKind | null]> = [
      ["dist/", "checked"],
      ["apps/web/dist/", "checked"],
      ["dist-electron/", "checked"],
      [".astro/", "checked"],
      [".build/", "opaque"],
      [".generated/", "checked"],
      ["DerivedData/", "opaque"],
      ["ios/DerivedData/", "opaque"],
      [".next/", "checked"],
      ["apps/web/.next/", "checked"],
      [".nuxt/", "checked"],
      [".svelte-kit/", "checked"],
      [".turbo/", "checked"],
      [".vite/", "checked"],
      [".parcel-cache/", "checked"],
      [".gradle/", "checked"],
      [".angular/", "checked"],
      [".dart_tool/", "checked"],
      // Kept by name.
      ["build/", null],
      ["apps/web/build/", null],
      ["out/", null],
      [".cache/", null],
      ["Generated/", null],
      ["ios/Generated/", null],
      ["App.xcodeproj/", null],
      ["ios/App.xcodeproj/", null],
      // Not output at all, or not a directory entry.
      ["node_modules/", null],
      ["src/", null],
      ["lib/", null],
      ["plugins/x/lib/", null],
      ["dist", null],
      [".next", null],
      // Protected segments and backslashes.
      ["reports/dist/", null],
      [".specweave/dist/", null],
      [".env/dist/", null],
      [".env.local/.next/", null],
      [".artifacts/.next/", null],
      ["notes\\dist/", null],
      ["a\\b/.next/", null],
    ];
    for (const [entry, expected] of table)
      assert.strictEqual(idleGeneratedKind(entry), expected, entry);
  });
});

describe.skipIf(windows)("pruneStagedGeneratedFolders", () => {
  it.live("removes each listed folder and nothing beside it", () =>
    Effect.gen(function* () {
      const root = member();
      write(NodePath.join(root, "dist", "main.js"));
      write(NodePath.join(root, "apps", "web", ".next", "server", "page.js"));
      write(NodePath.join(root, "apps", "web", "src", "page.tsx"));
      const { removed, skipped } = yield* run({
        realMember: root,
        folders: [
          { relative: "dist", media: "opaque" },
          { relative: "apps/web/.next", media: "checked" },
        ],
      });
      assert.deepStrictEqual(removed, ["dist", "apps/web/.next"]);
      assert.deepStrictEqual(skipped, []);
      assert.isFalse(exists(NodePath.join(root, "dist")));
      assert.isFalse(exists(NodePath.join(root, "apps", "web", ".next")));
      assert.isTrue(exists(NodePath.join(root, "apps", "web", "src", "page.tsx")));
      assert.isTrue(exists(NodePath.join(root, "package.json")));
      assert.deepStrictEqual(leftovers(root), []);
    }),
  );

  it.live("refuses names off the list, paths that leave the member and folders that overlap", () =>
    Effect.gen(function* () {
      const root = member();
      for (const name of ["build", "out", ".cache", "src", "dist", "dist/.next"])
        write(NodePath.join(root, name, "file.txt"));
      const outside = NodePath.join(tmp, `outside-${counter}`, "dist");
      write(NodePath.join(outside, "file.txt"));
      const { removed, skipped } = yield* run({
        realMember: root,
        folders: [
          { relative: "build", media: "checked" },
          { relative: "out", media: "checked" },
          { relative: ".cache", media: "checked" },
          { relative: "src", media: "opaque" },
          { relative: `../outside-${counter}/dist`, media: "opaque" },
          { relative: outside, media: "opaque" },
          { relative: "./dist", media: "opaque" },
          { relative: "dist", media: "opaque" },
          { relative: "dist/.next", media: "checked" },
        ],
      });
      assert.deepStrictEqual(removed, []);
      const reasons = new Map(skipped);
      for (const name of [
        "build",
        "out",
        ".cache",
        "src",
        `../outside-${counter}/dist`,
        outside,
        "./dist",
      ])
        assert.strictEqual(
          reasons.get(name),
          "It is a link, on another volume, outside the worktree, or not on the list.",
          name,
        );
      assert.strictEqual(reasons.get("dist"), "It holds, or lies in, another folder on the list.");
      assert.strictEqual(
        reasons.get("dist/.next"),
        "It holds, or lies in, another folder on the list.",
      );
      for (const name of ["build", "out", ".cache", "src", "dist", "dist/.next"])
        assert.isTrue(exists(NodePath.join(root, name, "file.txt")), name);
      assert.isTrue(exists(NodePath.join(outside, "file.txt")));
    }),
  );

  it.live("never follows a folder that is a link, and keeps a folder holding a link out", () =>
    Effect.gen(function* () {
      const root = member();
      const target = NodePath.join(tmp, `target-${counter}`);
      write(NodePath.join(target, "keep.txt"), "precious\n");
      NodeFS.symlinkSync(target, NodePath.join(root, "dist"));
      write(NodePath.join(root, ".next", "page.js"));
      NodeFS.symlinkSync(target, NodePath.join(root, ".next", "absolute-out"));
      write(NodePath.join(root, ".turbo", "cache.bin"));
      NodeFS.symlinkSync(
        NodePath.join("..", "..", NodePath.basename(target)),
        NodePath.join(root, ".turbo", "relative-out"),
      );
      // A link that stays inside the folder is allowed (SwiftPM `.build/debug`).
      write(NodePath.join(root, ".build", "arm64-apple-macosx", "debug", "app"));
      NodeFS.symlinkSync(
        NodePath.join("arm64-apple-macosx", "debug"),
        NodePath.join(root, ".build", "debug"),
      );
      const { removed, skipped } = yield* run({
        realMember: root,
        folders: [
          { relative: "dist", media: "opaque" },
          { relative: ".next", media: "checked" },
          { relative: ".turbo", media: "checked" },
          { relative: ".build", media: "opaque" },
        ],
      });
      assert.deepStrictEqual(removed, [".build"]);
      const reasons = new Map(skipped);
      assert.strictEqual(
        reasons.get("dist"),
        "It is a link, on another volume, outside the worktree, or not on the list.",
      );
      const linkOut =
        "It holds a repository, a secret, a protected folder or a link out, or its walk ran out.";
      assert.strictEqual(reasons.get(".next"), linkOut);
      assert.strictEqual(reasons.get(".turbo"), linkOut);
      assert.isTrue(NodeFS.lstatSync(NodePath.join(root, "dist")).isSymbolicLink());
      assert.isTrue(exists(NodePath.join(root, ".next", "page.js")));
      assert.isTrue(exists(NodePath.join(root, ".turbo", "cache.bin")));
      assert.strictEqual(
        NodeFS.readFileSync(NodePath.join(target, "keep.txt"), "utf8"),
        "precious\n",
      );
      assert.deepStrictEqual(leftovers(root), []);
    }),
  );

  it.live("keeps a folder with a secret, a repository or a protected folder in it, restored", () =>
    Effect.gen(function* () {
      const root = member();
      write(NodePath.join(root, "dist", ".env.production"), "TOKEN=1\n");
      write(NodePath.join(root, ".next", "cache", "server.key"));
      write(NodePath.join(root, ".turbo", "vendored", ".git", "HEAD"));
      write(NodePath.join(root, ".vite", "reports", "result.json"));
      write(NodePath.join(root, ".gradle", "ok.bin"));
      const { removed, skipped } = yield* run({
        realMember: root,
        folders: [
          { relative: "dist", media: "opaque" },
          { relative: ".next", media: "checked" },
          { relative: ".turbo", media: "checked" },
          { relative: ".vite", media: "checked" },
          { relative: ".gradle", media: "checked" },
        ],
      });
      assert.deepStrictEqual(removed, [".gradle"]);
      assert.deepStrictEqual(
        skipped.map(([relative]) => relative),
        ["dist", ".next", ".turbo", ".vite"],
      );
      assert.isTrue(exists(NodePath.join(root, "dist", ".env.production")));
      assert.isTrue(exists(NodePath.join(root, ".next", "cache", "server.key")));
      assert.isTrue(exists(NodePath.join(root, ".turbo", "vendored", ".git", "HEAD")));
      assert.isTrue(exists(NodePath.join(root, ".vite", "reports", "result.json")));
      assert.deepStrictEqual(leftovers(root), []);
    }),
  );

  it.live("media keeps a checked folder; an opaque one and Next.js compiled media go", () =>
    Effect.gen(function* () {
      const root = member();
      write(NodePath.join(root, ".turbo", "evidence.mp4"));
      write(NodePath.join(root, ".vite", "Run.xcresult", "Info.plist"));
      write(NodePath.join(root, ".next", "static", "media", "logo.png"));
      write(NodePath.join(root, "dist", "hero.png"));
      write(NodePath.join(root, "DerivedData", "shot.png"));
      const { removed, skipped } = yield* run({
        realMember: root,
        folders: [
          { relative: ".turbo", media: "checked" },
          { relative: ".vite", media: "checked" },
          { relative: ".next", media: "checked" },
          { relative: "dist", media: "opaque" },
          { relative: "DerivedData", media: "opaque" },
        ],
      });
      assert.deepStrictEqual(removed, [".next", "dist", "DerivedData"]);
      assert.deepStrictEqual(skipped, [
        [".turbo", "It holds media or test results."],
        [".vite", "It holds media or test results."],
      ]);
      assert.isTrue(exists(NodePath.join(root, ".turbo", "evidence.mp4")));
      assert.isTrue(exists(NodePath.join(root, ".vite", "Run.xcresult", "Info.plist")));
      assert.deepStrictEqual(leftovers(root), []);
    }),
  );

  it.live("stops when holders cannot be verified or a process holds a file", () =>
    Effect.gen(function* () {
      for (const holders of [null, ["/some/file"]] as const) {
        const root = member();
        write(NodePath.join(root, "dist", "main.js"));
        write(NodePath.join(root, ".next", "page.js"));
        const { removed, skipped } = yield* run({
          realMember: root,
          folders: [
            { relative: "dist", media: "opaque" },
            { relative: ".next", media: "checked" },
          ],
          probeOpenFiles: () => Promise.resolve(holders),
        });
        assert.deepStrictEqual(removed, []);
        // The first refusal stops the member: nothing else there can be verified.
        assert.deepStrictEqual(skipped, [
          ["dist", "Open-file holders could not be verified, or a process holds a file in it."],
        ]);
        assert.isTrue(exists(NodePath.join(root, "dist", "main.js")));
        assert.isTrue(exists(NodePath.join(root, ".next", "page.js")));
      }
    }),
  );

  it.live("puts a folder back under its own name when a holder appears after it is set aside", () =>
    Effect.gen(function* () {
      const root = member();
      write(NodePath.join(root, "dist", "main.js"));
      const { removed, skipped } = yield* run({
        realMember: root,
        folders: [{ relative: "dist", media: "opaque" }],
        probeOpenFiles: () => Promise.resolve(leftovers(root).length > 0 ? ["held"] : []),
      });
      assert.deepStrictEqual(removed, []);
      assert.deepStrictEqual(skipped, [
        ["dist", "Open-file holders could not be verified, or a process holds a file in it."],
      ]);
      assert.isTrue(exists(NodePath.join(root, "dist", "main.js")));
      assert.deepStrictEqual(leftovers(root), []);
    }),
  );

  it.live(
    "stops when use changes, before or after the folder is set aside, and when the check fails",
    () =>
      Effect.gen(function* () {
        const cases: ReadonlyArray<[string, (root: string) => Effect.Effect<boolean, string>]> = [
          ["before", () => Effect.succeed(false)],
          ["fails", () => Effect.fail("cannot read")],
          ["after", (root) => Effect.sync(() => leftovers(root).length === 0)],
        ];
        for (const [label, stillSafe] of cases) {
          const root = member();
          write(NodePath.join(root, "dist", "main.js"));
          write(NodePath.join(root, ".next", "page.js"));
          const { removed, skipped } = yield* run({
            realMember: root,
            folders: [
              { relative: "dist", media: "opaque" },
              { relative: ".next", media: "checked" },
            ],
            stillSafe: stillSafe(root),
          });
          assert.deepStrictEqual(removed, [], label);
          assert.deepStrictEqual(
            skipped[0],
            ["dist", "Its use changed right before pruning."],
            label,
          );
          assert.isTrue(exists(NodePath.join(root, "dist", "main.js")), label);
          assert.isTrue(exists(NodePath.join(root, ".next", "page.js")), label);
          assert.deepStrictEqual(leftovers(root), [], label);
        }
      }),
  );

  it.live("does nothing for an empty list or a member that is not a plain folder", () =>
    Effect.gen(function* () {
      const root = member();
      write(NodePath.join(root, "dist", "main.js"));
      assert.deepStrictEqual(yield* run({ realMember: root, folders: [] }), {
        removed: [],
        skipped: [],
      });
      const link = NodePath.join(tmp, `member-link-${counter}`);
      NodeFS.symlinkSync(root, link);
      assert.deepStrictEqual(
        (yield* run({ realMember: link, folders: [{ relative: "dist", media: "opaque" }] }))
          .removed,
        [],
      );
      assert.isTrue(exists(NodePath.join(root, "dist", "main.js")));
    }),
  );
});
