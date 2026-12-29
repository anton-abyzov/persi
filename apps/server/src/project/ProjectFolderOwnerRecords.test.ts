import * as NodePath from "@effect/platform-node/NodePath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { insideManagedRoot } from "./ProjectFolderOwnerRecords.ts";

describe("insideManagedRoot", () => {
  it.effect("never counts a worktrees directory itself, in any case on Windows", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const roots = ["C:\\worktrees"];
      expect(insideManagedRoot(path, roots, "c:\\worktrees", "win32")).toBe(false);
      expect(insideManagedRoot(path, roots, "c:\\Worktrees\\repo\\fix-x", "win32")).toBe(true);
      expect(insideManagedRoot(path, roots, "C:\\other\\fix-x", "win32")).toBe(false);
    }).pipe(Effect.provide(NodePath.layerWin32)),
  );

  it.effect("keeps case on other systems", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      expect(insideManagedRoot(path, ["/w"], "/w", "linux")).toBe(false);
      expect(insideManagedRoot(path, ["/w"], "/w/repo/fix-x", "linux")).toBe(true);
      expect(insideManagedRoot(path, ["/w"], "/W/repo/fix-x", "linux")).toBe(false);
    }).pipe(Effect.provide(NodePath.layerPosix)),
  );
});
