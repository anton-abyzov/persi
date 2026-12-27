import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { RepositoryIdentity } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../../config.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import {
  placeInRepository,
  projectFolderIsTracked,
  withRealFolder,
} from "./addToMachineTracked.ts";

const layer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "studio-tracked-folder-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(NodeServices.layer),
);

it.live("tells a folder its repository tracks from one that only sits inside it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "tracked-" }));
    const run = (args: ReadonlyArray<string>) =>
      git.execute({ operation: "test.git", cwd: root, args });
    for (const folder of ["tracked", "untracked", "ignored"]) {
      yield* fs.makeDirectory(path.join(root, folder));
      yield* fs.writeFileString(path.join(root, folder, "file.txt"), "text");
    }
    yield* fs.writeFileString(path.join(root, ".gitignore"), "ignored/\n");
    yield* run(["init"]);
    yield* run(["add", ".gitignore", "tracked"]);
    const trackingOf = (workspaceRoot: string, rootPath = root) =>
      projectFolderIsTracked({
        workspaceRoot,
        repositoryIdentity: { rootPath } as RepositoryIdentity,
      });
    expect(yield* trackingOf(path.join(root, "tracked"))).toBe("tracked");
    expect(yield* trackingOf(path.join(root, "untracked"))).toBe("untracked");
    expect(yield* trackingOf(path.join(root, "ignored"))).toBe("untracked");
    expect(yield* trackingOf(root)).toBe("tracked");
    // A project folder that is a link into the checkout sits where the link leads.
    const link = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "linked-" }), "web");
    yield* fs.symlink(path.join(root, "tracked"), link);
    const repositoryIdentity = { rootPath: root } as RepositoryIdentity;
    const place = (workspaceRoot: string) =>
      withRealFolder({ workspaceRoot, repositoryIdentity }).pipe(Effect.map(placeInRepository));
    expect(yield* place(link)).toBe("tracked");
    expect(yield* place(path.dirname(link))).toBeNull();
    // Git cannot be asked in a folder that is gone.
    expect(yield* trackingOf(path.join(root, "gone"))).toBe("unknown");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
