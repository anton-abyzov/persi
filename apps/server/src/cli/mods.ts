/**
 * `specweave-studio mods` - inspect Studio Mods on this machine and check a
 * mod folder before installing it. Approval happens in Settings > Mods, where
 * the user sees what the mod asks for; the CLI never approves.
 */
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

import * as ServerConfig from "../config.ts";
import {
  inspectModFolder,
  parseModApprovals,
  readModsDirectory,
  toModEntry,
} from "../mods/StudioMods.ts";
import { resolveProjectModsFolder } from "../mods/ProjectMods.ts";
import { expandHomePath, resolveBaseDir } from "../os-jank.ts";
import { baseDirFlag } from "./config.ts";

export class ModInvalidError extends Schema.TaggedError<ModInvalidError>()("ModInvalidError", {
  folder: Schema.String,
  problemCount: Schema.Int,
}) {
  override get message(): string {
    return `${this.folder} is not a loadable mod (${this.problemCount} problem${this.problemCount === 1 ? "" : "s"}).`;
  }
}

const envStudioHome = Config.String("STUDIO_HOME").pipe(Config.option);

const resolveModsPaths = Effect.fn(function* (explicitBaseDir: Option.Option<string>) {
  const envHome = Option.filter(yield* envStudioHome, (value) => value.trim().length > 0);
  const configuredBaseDir = Option.orElse(explicitBaseDir, () => envHome);
  const baseDir = yield* resolveBaseDir(Option.getOrUndefined(configuredBaseDir));
  const derivedPaths = yield* ServerConfig.deriveServerPaths(baseDir, undefined, {
    baseDirIsExplicit: Option.isSome(configuredBaseDir),
  });
  return { modsDir: derivedPaths.modsDir, modApprovalsPath: derivedPaths.modApprovalsPath };
});

const projectFlag = Flag.String("project").pipe(
  Flag.withDescription(
    "A project folder: list the mods it shares in .specweave/mods the way Persi reads them, next to this machine's own.",
  ),
  Flag.optional,
);

/**
 * What a project folder shares, as every machine that has the project reads
 * it. Whether one runs is each machine's own decision, kept under the
 * project's id in the app, so the CLI reports only "needs approval".
 */
const listProjectMods = Effect.fn(function* (modsDir: string, projectFolder: string) {
  const path = yield* Path.Path;
  const workspaceRoot = path.resolve(yield* expandHomePath(projectFolder));
  const folder = resolveProjectModsFolder(workspaceRoot);
  if (folder.kind === "missing") {
    yield* Console.log(`This project shares no mods (no ${folder.path}).\n`);
    return;
  }
  if (folder.kind === "refused") {
    yield* Console.log(`This project's mods are not read: ${folder.reason}\n`);
    return;
  }
  const shared = (yield* readModsDirectory(modsDir, [
    { id: "cli", title: path.basename(workspaceRoot), workspaceRoot },
  ])).filter((mod) => mod.project !== undefined);
  if (shared.length === 0) {
    yield* Console.log(`This project shares no mods (${folder.path} holds no mod folders).\n`);
    return;
  }
  for (const mod of shared) {
    const version = mod.manifest?.version === undefined ? "" : ` ${mod.manifest.version}`;
    const permissions = [...new Set(mod.manifest?.permissions ?? [])];
    yield* Console.log(
      `${mod.name}${version} (project mod): ${mod.problems.length > 0 ? "invalid" : "needs approval on each machine, in Settings > Mods"} (permissions: ${permissions.length === 0 ? "none" : permissions.join(", ")})`,
    );
    if (mod.problems.length === 0) yield* Console.log(`  Content hash: ${mod.sha256}`);
    for (const problem of mod.problems) yield* Console.log(`  - ${problem}`);
  }
  yield* Console.log("");
});

const modsListCommand = Command.make("list", { baseDir: baseDirFlag, project: projectFlag }).pipe(
  Command.withDescription(
    "List local mods and bundled starters on this machine and whether each runs. With --project, list the mods a project folder shares.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* resolveModsPaths(flags.baseDir);
      if (Option.isSome(flags.project)) {
        return yield* listProjectMods(paths.modsDir, flags.project.value);
      }
      const approvalsText = yield* fs.readFileString(paths.modApprovalsPath).pipe(Effect.option);
      const approvals = Option.match(approvalsText, {
        onNone: () => ({}),
        onSome: (text) => parseModApprovals(text) ?? {},
      });
      const mods = (yield* readModsDirectory(paths.modsDir)).map((mod) =>
        toModEntry(mod, approvals),
      );
      if (mods.length === 0) {
        yield* Console.log(`No mods installed (add folders to ${paths.modsDir}).\n`);
        return;
      }
      for (const mod of mods) {
        const version = mod.version === undefined ? "" : ` ${mod.version}`;
        const permissions = mod.permissions.length === 0 ? "none" : mod.permissions.join(", ");
        yield* Console.log(
          `${mod.name}${version}${mod.starter ? " (Persi starter)" : ""}: ${mod.status} (permissions: ${permissions})`,
        );
        for (const problem of mod.problems) yield* Console.log(`  - ${problem}`);
      }
      yield* Console.log("");
    }),
  ),
);

const modsValidateCommand = Command.make("validate", {
  folder: Argument.String("folder").pipe(
    Argument.withDescription("Mod folder holding mod.json and its module."),
  ),
}).pipe(
  Command.withDescription("Check a mod folder the way Persi loads it, without installing it."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const folder = path.resolve(yield* expandHomePath(flags.folder));
      const mod = inspectModFolder(folder, path.basename(folder));
      if (mod.problems.length > 0) {
        for (const problem of mod.problems) yield* Console.error(`- ${problem}`);
        return yield* new ModInvalidError({ folder, problemCount: mod.problems.length });
      }
      const permissions = mod.manifest?.permissions ?? [];
      yield* Console.log(
        [
          `${mod.manifest?.name} ${mod.manifest?.version} is a loadable mod.`,
          `Permissions: ${permissions.length === 0 ? "none" : [...new Set(permissions)].join(", ")}`,
          `Content hash: ${mod.sha256}`,
          "Copy the folder into the mods folder of a Persi home, then approve it in Settings > Mods.",
          "",
        ].join("\n"),
      );
    }),
  ),
);

export const modsCommand = Command.make("mods").pipe(
  Command.withDescription("Inspect Persi Mods and validate a mod folder."),
  Command.withSubcommands([modsListCommand, modsValidateCommand]),
);
