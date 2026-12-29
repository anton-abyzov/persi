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
import { folderMissingFromClone } from "./addToMachineClone.ts";

const layer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "studio-clone-folder-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(NodeServices.layer),
);

it.live("asks the remote's default branch, not this checkout, whether a clone holds a folder", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "clone-" }));
    const at = (name: string) => path.join(base, name);
    const run = (cwd: string, ...args: string[]) =>
      git.execute({
        operation: "test.git",
        cwd,
        args: [
          ...["user.name=Fixture", "user.email=fixture@example.invalid", "commit.gpgsign=false"]
            .map((value) => ["-c", value])
            .flat(),
          ...args,
        ],
      });
    const commitFolder = (checkout: string, folder: string) =>
      Effect.gen(function* () {
        yield* fs.makeDirectory(path.join(at(checkout), folder), { recursive: true });
        yield* fs.writeFileString(path.join(at(checkout), folder, "file.txt"), folder);
        yield* run(at(checkout), "add", folder);
        yield* run(at(checkout), "commit", "-q", "-m", folder);
      });
    yield* run(base, "init", "-q", "--bare", "-b", "main", "remote.git");
    yield* run(base, "init", "-q", "-b", "main", "here");
    yield* run(at("here"), "remote", "add", "github", at("remote.git"));
    yield* commitFolder("here", "apps/web");
    yield* run(at("here"), "push", "-q", "github", "main");
    const missing = (place: string) =>
      folderMissingFromClone(
        {
          rootPath: at("here"),
          locator: { source: "git-remote", remoteName: "github", remoteUrl: at("remote.git") },
        } as RepositoryIdentity,
        place,
      );
    expect(yield* missing("apps/web")).toBeUndefined();
    yield* commitFolder("here", "apps/new");
    expect(yield* missing("apps/new")).toContain("Push apps/new to the default branch first.");
    // Merged by someone else and not fetched here yet.
    yield* run(base, "clone", "-q", at("remote.git"), "other");
    yield* commitFolder("other", "apps/merged");
    yield* run(at("other"), "push", "-q", "origin", "main");
    expect(yield* missing("apps/merged")).toBeUndefined();
    yield* fs.remove(at("remote.git"), { recursive: true });
    expect(yield* missing("apps/web")).toContain("could not be checked");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
