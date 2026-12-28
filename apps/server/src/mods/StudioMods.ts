import starterFiles from "./starters.json" with { type: "json" };
import { sha256 as hashSha256 } from "../nodeCrypto.ts";
import * as DateTime from "effect/DateTime";
/**
 * StudioMods - workbench customizations a user drops into `<stateDir>/mods`,
 * and those a team shares in a project's `.specweave/mods` (`ProjectMods`).
 *
 * Each mod is a folder holding `mod.json` and one module file. The server only
 * reads and hashes them; mods run in the clients, inside a sandboxed frame.
 * A mod runs only once the user approves its exact contents: the approval
 * pins the hash of `mod.json` plus the module, so any edit pauses the mod
 * until it is approved again. Approvals live outside the mods folder, so a
 * mod cannot approve itself by writing into its own directory.
 *
 * @module StudioMods
 */

import {
  isSameMod,
  MOD_NAME_PATTERN,
  ModManifest,
  ModsError,
  type ModEntry,
  type ModPermission,
  type ModProjectOrigin,
  type ModsApproveInput,
  type ModsDisableInput,
  type ModsListResult,
  type ModsReadInput,
  type ModsReadResult,
} from "@specweave-studio/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { isSymbolicLink, readThemeFileGuarded } from "../environmentTheme.ts";
import * as ModsWatcher from "./ModsWatcher.ts";
import {
  composeModInventory,
  MAX_PROJECT_MODS,
  modApprovalKey,
  type ModProject,
  ModProjects,
  PROJECT_MODS_PATH,
  projectModsPath,
  type ProjectModsRead,
  resolveProjectModsFolder,
} from "./ProjectMods.ts";

/**
 * Bounds on what a machine can make every client download and run. `MAX_MODS`
 * counts every origin together: the machine's folders, the starters and the
 * mods its projects share.
 */
export const MAX_MODS = 32;
export const MAX_MANIFEST_BYTES = 16 * 1024;
export const MAX_MODULE_BYTES = 256 * 1024;
/** Folders a link made that are remembered until someone decides about them. */
const MAX_UNDECIDED = 64;

const decodeManifestExit = Schema.decodeUnknownExit(Schema.fromJsonString(ModManifest));

const ModApproval = Schema.Struct({
  sha256: Schema.String,
  starter: Schema.optionalKey(Schema.Boolean),
  /** The id of the project that shares the mod; absent for a machine folder or a starter. */
  project: Schema.optionalKey(Schema.String),
  disabled: Schema.optionalKey(Schema.Boolean),
  approvedAt: Schema.optionalKey(Schema.String),
});
const ModApprovals = Schema.Record(Schema.String, ModApproval);
type ModApprovals = typeof ModApprovals.Type;
const decodeApprovals = Schema.decodeUnknownExit(Schema.fromJsonString(ModApprovals));
const encodeApprovals = Schema.encodeSync(Schema.fromJsonString(ModApprovals));

/** Reads `mod-approvals.json`; anything unreadable approves nothing. */
export const parseModApprovals = (text: string): ModApprovals | null => {
  const decoded = decodeApprovals(text);
  return Exit.isSuccess(decoded) ? decoded.value : null;
};

/** A mod folder as read from disk, before any approval is applied. */
export interface InspectedMod {
  readonly name: string;
  readonly starter?: boolean;
  /** Set once the folder is known to be a project's; see `composeModInventory`. */
  readonly project?: ModProjectOrigin;
  readonly manifest: ModManifest | null;
  readonly source: string | null;
  readonly sha256: string | null;
  readonly problems: ReadonlyArray<string>;
}

/** Everything of the shared projects that a mod's listing or its watch depends on. */
const projectsKey = (shared: ReadonlyArray<ModProject>) =>
  shared
    .map((project) => [project.id, project.title, project.workspaceRoot].join("\u0000"))
    .join("\n");

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

/**
 * Checks a mod's two files. The one place that decides whether contents are a
 * loadable mod, shared by the server, `specweave-studio mods validate` and an
 * agent's proposal. `null` means the file could not be read as a mod file.
 */
export const inspectModContents = (
  folderName: string,
  manifestText: string | null,
  readSource: (mainFile: string) => string | null,
): InspectedMod => {
  const problems: string[] = [];
  if (manifestText === null || byteLength(manifestText) > MAX_MANIFEST_BYTES) {
    problems.push(
      `mod.json is missing, not a regular file, or larger than ${MAX_MANIFEST_BYTES} bytes`,
    );
    return { name: folderName, manifest: null, source: null, sha256: null, problems };
  }
  const decoded = decodeManifestExit(manifestText);
  if (Exit.isFailure(decoded)) {
    problems.push(
      "mod.json does not match the manifest format (name, version, main, optional description and permissions)",
    );
    return { name: folderName, manifest: null, source: null, sha256: null, problems };
  }
  const manifest = decoded.value;
  if (manifest.name !== folderName) {
    problems.push(`mod.json names "${manifest.name}" but the folder is "${folderName}"`);
  }
  const mainFile = manifest.main.replace(/^\.\//u, "");
  const read = readSource(mainFile);
  const source = read === null || byteLength(read) > MAX_MODULE_BYTES ? null : read;
  if (source === null) {
    problems.push(
      `${mainFile} is missing, not a regular file, or larger than ${MAX_MODULE_BYTES} bytes`,
    );
  } else if (!/\bregister\b/u.test(source)) {
    problems.push(`${mainFile} does not define register(on)`);
  }
  const sha256 = source === null ? null : hashSha256([manifestText, "\0", source], "hex");
  return { name: folderName, manifest, source, sha256, problems };
};

/** Reads one mod folder and checks it with `inspectModContents`. */
export const inspectModFolder = (folderPath: string, folderName: string): InspectedMod =>
  // A linked folder is never read: the bytes that are checked, hashed and
  // approved are always the bytes inside the mods folder. The two files refuse
  // links themselves (`readThemeFileGuarded`).
  isSymbolicLink(folderPath)
    ? {
        name: folderName,
        manifest: null,
        source: null,
        sha256: null,
        problems: [`${folderName} in the mods folder is a link, not a mod folder`],
      }
    : inspectModFolderContents(folderPath, folderName);

const inspectModFolderContents = (folderPath: string, folderName: string): InspectedMod =>
  inspectModContents(
    folderName,
    readThemeFileGuarded(`${folderPath}/mod.json`, MAX_MANIFEST_BYTES),
    (mainFile) => readThemeFileGuarded(`${folderPath}/${mainFile}`, MAX_MODULE_BYTES),
  );

const dedupePermissions = (permissions: ReadonlyArray<ModPermission> | undefined) => [
  ...new Set(permissions ?? []),
];

/**
 * Applies the user's approvals to what is on disk. A record counts only for
 * the origin it was made for: its key names the project (`modApprovalKey`),
 * and the record itself says starter, project or neither.
 */
export const toModEntry = (mod: InspectedMod, approvals: ModApprovals): ModEntry => {
  const base = {
    name: mod.name,
    ...(mod.starter ? { starter: true } : {}),
    ...(mod.project !== undefined ? { project: mod.project } : {}),
    permissions: dedupePermissions(mod.manifest?.permissions),
    problems: mod.problems,
    ...(mod.manifest?.version !== undefined ? { version: mod.manifest.version } : {}),
    ...(mod.manifest?.description !== undefined ? { description: mod.manifest.description } : {}),
    ...(mod.sha256 !== null ? { sha256: mod.sha256 } : {}),
  };
  if (mod.problems.length > 0 || mod.sha256 === null || mod.source === null) {
    return { ...base, status: "invalid" };
  }
  const approval = Object.hasOwn(approvals, modApprovalKey(mod))
    ? approvals[modApprovalKey(mod)]
    : undefined;
  // Records from before starters always refer to local folders.
  if (
    approval === undefined ||
    Boolean(approval.starter) !== Boolean(mod.starter) ||
    approval.project !== mod.project?.id
  ) {
    return { ...base, status: "pending" };
  }
  if (approval.disabled === true) return { ...base, status: "disabled" };
  if (approval.sha256 !== mod.sha256) return { ...base, status: "changed" };
  return { ...base, status: "approved", source: mod.source };
};

/** A mod as an agent proposed it: the manifest text and the one module. */
export interface ModProposal {
  readonly name: string;
  readonly manifestText: string;
  readonly source: string;
  /**
   * The project to share the mod through: it is written into that project's
   * `.specweave/mods`. Without it the mod is saved in this machine's folder.
   */
  readonly projectId?: string;
  /**
   * The mod waits for approval even when exactly these contents were approved
   * for this name before (a folder removed by hand leaves its record): that
   * record is dropped before anything is written. For files that arrive
   * without the person having asked this machine for them, such as a link's.
   */
  readonly forgetApproval?: boolean;
  /**
   * What the caller saw under this name in the machine's mods folder, and
   * showed the person: `null` for nothing there, or the hash of the folder
   * there (empty text for a folder that is not a loadable mod). Looked at
   * again while writes are held; when the folder is anything else by then,
   * nothing is written and the result says `existingChanged`.
   */
  readonly expectedExisting?: string | null;
  /**
   * Nobody asked this machine for these files (a link brought them). When
   * they are written where no folder was, `discardPending` may take that
   * folder away again, until a person decides about the mod: approves it,
   * turns it off, or has it written again.
   */
  readonly discardable?: boolean;
}

/** What a proposal came to: the folder as written, or why nothing was written. */
export type ModProposalResult =
  | {
      readonly written: false;
      readonly problems: ReadonlyArray<string>;
      /** The folder was not the one `expectedExisting` named. */
      readonly existingChanged?: true;
    }
  | {
      readonly written: true;
      readonly mod: ModEntry & { readonly sha256: string };
      /** The folder that now holds the mod. */
      readonly folder: string;
    };

export class StudioMods extends Context.Service<
  StudioMods,
  {
    /** Every mod this machine offers, with the source of approved mods only. */
    readonly list: Effect.Effect<ModsListResult, ModsError>;
    /** One mod's files for review, whatever its status. */
    readonly read: (input: ModsReadInput) => Effect.Effect<ModsReadResult, ModsError>;
    /** Approves a mod at the exact contents the user saw. */
    readonly approve: (input: ModsApproveInput) => Effect.Effect<ModsListResult, ModsError>;
    readonly disable: (input: ModsDisableInput) => Effect.Effect<ModsListResult, ModsError>;
    /**
     * Writes a checked proposal as `<modsDir>/<name>/`, or as
     * `<project>/.specweave/mods/<name>/` with a `projectId`, replacing what
     * was there. It approves nothing: a new mod is pending, and an approved
     * one whose contents differ becomes changed and stops.
     */
    readonly propose: (input: ModProposal) => Effect.Effect<ModProposalResult, ModsError>;
    /**
     * Removes a machine mod folder nobody decided about: only one a
     * `discardable` proposal made at this hash, that is still a plain folder
     * with exactly those two files, and that no person approved, turned off
     * or had written again since. Says whether it removed anything.
     */
    readonly discardPending: (input: {
      readonly name: string;
      readonly sha256: string;
    }) => Effect.Effect<boolean, ModsError>;
    /**
     * The machine's projects changed (one was added, archived, deleted or
     * moved): follows the folders of the projects there are now, lets go of
     * the others, and has clients list again.
     */
    readonly projectsChanged: Effect.Effect<void>;
    /**
     * Calls `projectsChanged` for each element of this stream, for as long as
     * the service runs. One stream is followed at a time: a call while one is
     * followed does nothing.
     */
    readonly followProjectChanges: <E>(changes: Stream.Stream<unknown, E>) => Effect.Effect<void>;
  }
>()("specweave-studio/mods/StudioMods") {}

// These are inert strings inside the server bundle. Domain separation prevents
// even an identical local copy inheriting approval in either direction.
const decodeStarter = Schema.decodeUnknownSync(Schema.fromJsonString(ModManifest));
const starters: InspectedMod[] = starterFiles.map(({ manifest: text, source }) => {
  const manifest = decodeStarter(text);
  return {
    name: manifest.name,
    starter: true,
    manifest,
    source,
    sha256: hashSha256(["\0persi-starter\0", text, "\0", source], "hex"),
    problems: [],
  };
});

/** Reads the mod folders of one mods folder in name order, up to `limit`. */
const readModFolders = Effect.fn(function* (modsDir: string, limit: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs
    .readDirectory(modsDir)
    .pipe(Effect.orElseSucceed((): Array<string> => []));
  const mods: InspectedMod[] = [];
  for (const entry of entries.toSorted()) {
    if (entry.startsWith(".")) continue;
    const folderPath = path.join(modsDir, entry);
    // A link is listed, as invalid, whatever it points at: `stat` would follow
    // it, and a link to a file or to nothing would vanish from the list.
    if (!isSymbolicLink(folderPath)) {
      const info = yield* fs.stat(folderPath).pipe(Effect.option);
      if (info._tag === "None" || info.value.type !== "Directory") continue;
    }
    if (mods.length >= limit) {
      yield* Effect.logWarning("ignoring mod folders past the limit", { path: modsDir, limit });
      break;
    }
    mods.push(inspectModFolder(folderPath, entry));
  }
  return mods;
});

/** Reads what each project shares. A `.specweave/mods` that is not a plain folder inside its project offers nothing. */
const readProjectMods = Effect.fn(function* (projects: ReadonlyArray<ProjectModsRead["project"]>) {
  const reads: ProjectModsRead[] = [];
  for (const project of projects) {
    const folder = resolveProjectModsFolder(project.workspaceRoot);
    if (folder.kind === "missing") continue;
    if (folder.kind === "refused") {
      // A folder that is simply not on this machine is nothing to warn about.
      if (folder.absent === true) continue;
      yield* Effect.logWarning("ignoring a project's mods", {
        project: project.title,
        reason: folder.reason,
      });
      continue;
    }
    reads.push({ project, mods: yield* readModFolders(folder.path, MAX_PROJECT_MODS) });
  }
  return reads;
});

/**
 * Every mod this machine offers, in list order, up to `MAX_MODS`: the
 * machine's folders, the starters, then what the given projects share.
 */
export const readModsDirectory = Effect.fn(function* (
  modsDir: string,
  projects: ReadonlyArray<ProjectModsRead["project"]> = [],
) {
  return composeModInventory({
    machine: yield* readModFolders(modsDir, MAX_MODS),
    starters,
    projects: yield* readProjectMods(projects),
    limit: MAX_MODS,
  });
});

const make = Effect.gen(function* () {
  const { modsDir, modApprovalsPath } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const watcher = yield* ModsWatcher.ModsWatcher;
  const projects = yield* ModProjects;
  const writes = yield* Semaphore.make(1);
  /**
   * Machine folders a `discardable` proposal made and nobody decided about
   * yet, by name, with the hash written. Read and changed only under `writes`.
   */
  const undecided = new Map<string, string>();
  const serviceScope = yield* Effect.scope;
  /** The projects whose folders are followed now, as one comparable value. */
  const followedProjects = yield* Ref.make<string | null>(null);
  const followingChanges = yield* Ref.make(false);
  /** Held while the projects are read and the watcher is moved to them. */
  const following = yield* Semaphore.make(1);

  yield* fs
    .makeDirectory(modsDir, { recursive: true, mode: 0o700 })
    .pipe(Effect.ignoreCause({ log: true }));

  const readApprovals = Effect.gen(function* () {
    const text = yield* fs.readFileString(modApprovalsPath).pipe(Effect.option);
    if (text._tag === "None") return {} as ModApprovals;
    const approvals = parseModApprovals(text.value);
    if (approvals !== null) return approvals;
    // An unreadable file approves nothing; it is rewritten on the next approval.
    yield* Effect.logWarning("ignoring unreadable mod approvals", { path: modApprovalsPath });
    return {} as ModApprovals;
  });

  const writeApprovals = (approvals: ModApprovals) =>
    Effect.gen(function* () {
      const temporary = path.join(
        path.dirname(modApprovalsPath),
        `.mod-approvals.${process.pid}.${DateTime.toEpochMillis(DateTime.nowUnsafe())}.tmp`,
      );
      yield* fs.writeFileString(temporary, `${encodeApprovals(approvals)}\n`, { mode: 0o600 });
      yield* fs.rename(temporary, modApprovalsPath);
    }).pipe(
      Effect.mapError(
        (cause) => new ModsError({ detail: "Could not save the mod approval.", cause }),
      ),
    );

  /**
   * Follows the mods folder of each project that shares mods, and of no other:
   * never a project's tree, and never a folder that is a link or a file. A
   * project that is gone, archived or no longer eligible is let go of.
   */
  const followProjects = (shared: ReadonlyArray<ModProject>) =>
    Effect.gen(function* () {
      const key = projectsKey(shared);
      const before = yield* Ref.get(followedProjects);
      yield* watcher.sync(
        shared.map((project) => ({
          path: projectModsPath(project.workspaceRoot),
          usable: () => resolveProjectModsFolder(project.workspaceRoot).kind === "folder",
        })),
      );
      // Whoever sees the projects change first tells every window, once: a
      // listing that lands before the project's event must not swallow it.
      // The first listing has nothing to compare with, and most changes to a
      // project change nothing a mod's listing shows.
      //
      // Noting the projects and telling the windows are one step that cannot
      // be cut short. A caller that is interrupted before it (a client that
      // went away) leaves the old note, so the next caller sees the change
      // and tells them; it never leaves the change noted and untold.
      yield* Effect.uninterruptible(
        Ref.set(followedProjects, key).pipe(
          Effect.andThen(before !== null && before !== key ? watcher.notify : Effect.void),
        ),
      );
    });
  /**
   * The projects as they are now, followed. Reading them, noting them and
   * moving the watcher are one step, one caller at a time: a caller that read
   * an older list can then never finish after one that read a newer list and
   * put the watcher back on projects that are gone. Nothing in the step takes
   * `writes`, so a proposal that lists while it holds `writes` cannot be
   * waited on from here.
   */
  const currentProjects = following.withPermits(1)(
    Effect.gen(function* () {
      const shared = yield* projects.list;
      yield* followProjects(shared);
      return shared;
    }),
  );
  const inventory = Effect.gen(function* () {
    // The folder is never made here: a pull or a checkout that brings one is noticed.
    const shared = yield* currentProjects;
    return yield* readModsDirectory(modsDir, shared);
  }).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path));
  const projectsChanged = Effect.asVoid(currentProjects);
  const followProjectChanges = <E>(changes: Stream.Stream<unknown, E>) =>
    Effect.gen(function* () {
      if (yield* Ref.getAndSet(followingChanges, true)) return;
      yield* Stream.runForEach(changes, () => projectsChanged).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("stopped following project changes for mods", { cause }),
        ),
        // A later caller starts it again.
        Effect.ensuring(Ref.set(followingChanges, false)),
        Effect.forkIn(serviceScope),
      );
    });
  const list = Effect.gen(function* () {
    const approvals = yield* readApprovals;
    const mods = yield* inventory;
    return { modsDir, mods: mods.map((mod) => toModEntry(mod, approvals)) };
  });

  const described = (target: { readonly name: string; readonly projectId?: string | undefined }) =>
    target.projectId === undefined ? `Mod "${target.name}"` : `The project mod "${target.name}"`;

  const updateApproval = (
    target: { readonly name: string; readonly projectId?: string | undefined },
    update: (mod: InspectedMod, approvals: ModApprovals) => Effect.Effect<ModApprovals, ModsError>,
  ) =>
    writes.withPermits(1)(
      Effect.gen(function* () {
        // The mod of exactly this origin: a request for a project's mod never
        // reaches the machine's mod of that name, nor the other way round.
        const mod = (yield* inventory).find((item) => isSameMod(item, target));
        if (!mod) {
          return yield* new ModsError({ detail: `${described(target)} is no longer available.` });
        }
        const approvals = yield* readApprovals;
        yield* writeApprovals(yield* update(mod, approvals));
        // A person decided about this folder: it is theirs, whatever it holds later.
        if (mod.project === undefined && mod.starter !== true) undecided.delete(mod.name);
        // Approvals live outside the mods folder, so the watcher never sees this.
        yield* watcher.notify;
        return yield* list;
      }),
    );

  const originFields = (mod: InspectedMod) => ({
    ...(mod.starter ? { starter: true } : {}),
    ...(mod.project !== undefined ? { project: mod.project.id } : {}),
  });

  const approve = (input: ModsApproveInput) =>
    updateApproval(input, (mod, approvals) => {
      if (mod.problems.length > 0 || mod.sha256 === null) {
        return Effect.fail(
          new ModsError({
            detail: `${described(input)} cannot be loaded: ${mod.problems.join("; ")}`,
          }),
        );
      }
      if (mod.sha256 !== input.sha256) {
        return Effect.fail(
          new ModsError({
            detail: `${described(input)} changed after you reviewed it. Review it again before approving.`,
          }),
        );
      }
      return Effect.succeed({
        ...approvals,
        [modApprovalKey(mod)]: {
          ...originFields(mod),
          sha256: mod.sha256,
          approvedAt: DateTime.formatIso(DateTime.nowUnsafe()),
        },
      });
    });

  const disable = (input: ModsDisableInput) =>
    updateApproval(input, (mod, approvals) =>
      Effect.succeed({
        ...approvals,
        [modApprovalKey(mod)]: {
          ...originFields(mod),
          sha256: mod.sha256 ?? "",
          disabled: true,
        },
      }),
    );

  const reviewOf = (mod: InspectedMod): ModsReadResult => ({
    name: mod.name,
    ...(mod.project !== undefined ? { project: mod.project } : {}),
    sha256: mod.sha256,
    version: mod.manifest?.version ?? null,
    description: mod.manifest?.description ?? null,
    permissions: dedupePermissions(mod.manifest?.permissions),
    source: mod.source,
    problems: mod.problems,
  });

  const read = (input: ModsReadInput) =>
    input.projectId === undefined
      ? Effect.sync(() => reviewOf(inspectModFolder(path.join(modsDir, input.name), input.name)))
      : // A project's mod is read as the list holds it: from that project's
        // own folder, with the reason when its name is taken.
        inventory.pipe(
          Effect.map((mods): ModsReadResult =>
            reviewOf(
              mods.find((mod) => isSameMod(mod, input)) ?? {
                name: input.name,
                manifest: null,
                source: null,
                sha256: null,
                problems: [`No project on this machine shares a mod named "${input.name}" now.`],
              },
            ),
          ),
        );

  const proposalFailure = (cause: unknown) =>
    new ModsError({ detail: "Could not write the mod's files.", cause });

  const propose = (input: ModProposal) =>
    writes.withPermits(1)(
      Effect.gen(function* () {
        const refused = (...problems: ReadonlyArray<string>): ModProposalResult => ({
          written: false,
          problems,
        });
        if (!MOD_NAME_PATTERN.test(input.name)) {
          return refused(
            "The name must be lowercase letters, digits and dashes, starting with a letter (at most 64 characters).",
          );
        }
        // A machine folder of this name would hide the starter and stop it in
        // every window before anyone approved anything, and a project mod of
        // this name is never loaded. Only a person's own folder may hide one.
        if (starters.some((starter) => starter.name === input.name)) {
          return refused(
            `"${input.name}" is a built-in Persi starter. Choose another name for this mod.`,
          );
        }
        // Checked before anything is written: `main` is only then a plain file name.
        const checked = inspectModContents(input.name, input.manifestText, () => input.source);
        if (checked.problems.length > 0 || checked.manifest === null) {
          return refused(...checked.problems);
        }
        // A project mod goes into that project's own folder and nowhere else.
        const project =
          input.projectId === undefined
            ? undefined
            : (yield* projects.list).find((candidate) => candidate.id === input.projectId);
        if (input.projectId !== undefined && project === undefined) {
          return refused(
            'This thread\'s project does not share mods: it has no folder, is archived, or is not among the projects Persi reads mods from. Propose it with scope "machine" instead.',
          );
        }
        const shared =
          project === undefined ? null : resolveProjectModsFolder(project.workspaceRoot);
        if (shared?.kind === "refused") return refused(shared.reason);
        const folder = shared === null ? modsDir : shared.path;
        const place =
          shared === null ? "the mods folder" : `${PROJECT_MODS_PATH.join("/")} of the project`;
        const target = path.join(folder, input.name);
        // A link here could point the write outside the mods folder.
        if (Option.isSome(yield* fs.readLink(target).pipe(Effect.option))) {
          return refused(`${input.name} in ${place} is a link, not a mod folder.`);
        }
        const existing = yield* fs.stat(target).pipe(Effect.option);
        if (Option.isSome(existing) && existing.value.type !== "Directory") {
          return refused(`${input.name} in ${place} is not a folder.`);
        }
        const mainFile = checked.manifest.main.replace(/^\.\//u, "");
        // What the name holds at this moment: null for nothing, else the
        // folder's hash (empty for one that is not a loadable mod).
        const existingNow = Effect.gen(function* () {
          if (isSymbolicLink(target)) return "a link";
          const info = yield* fs.stat(target).pipe(Effect.option);
          if (Option.isNone(info)) return null;
          if (info.value.type !== "Directory") return "not a folder";
          return inspectModFolder(target, input.name).sha256 ?? "";
        });
        const expected = shared === null ? input.expectedExisting : undefined;
        const changedProblems = [
          `${input.name} in ${place} changed while this was being saved, so nothing was written there.`,
        ];
        const changedUnder = (): ModProposalResult => ({
          written: false,
          existingChanged: true,
          problems: changedProblems,
        });
        // Before the approval record is touched, and once more at the write.
        if (expected !== undefined && (yield* existingNow) !== expected) return changedUnder();
        let existingChanged = false;
        // A project's folder is the repository's, with work in it that Persi
        // did not write. Only the two files of a proposal are ever replaced
        // there, and nothing is deleted.
        const replaceInPlace = shared !== null && Option.isSome(existing);
        if (replaceInPlace) {
          const kept: string[] = [];
          for (const entry of (yield* fs
            .readDirectory(target)
            .pipe(Effect.mapError(proposalFailure))).toSorted()) {
            const file = path.join(target, entry);
            const plain =
              (entry === "mod.json" || entry === mainFile) &&
              Option.isNone(yield* fs.readLink(file).pipe(Effect.option)) &&
              Option.getOrUndefined(yield* fs.stat(file).pipe(Effect.option))?.type === "File";
            if (!plain) kept.push(entry);
          }
          if (kept.length > 0) {
            const named = kept.slice(0, 5).join(", ");
            return refused(
              `${input.name} in ${place} holds more than this proposal writes: ${named}${kept.length > 5 ? ` and ${kept.length - 5} more` : ""}. Persi replaces only mod.json and ${mainFile} there and never deletes anything else. Move or remove those yourself, or propose the mod under another name.`,
            );
          }
        }
        const wanted = { name: input.name, projectId: project?.id };
        const before = yield* inventory;
        // One name, one mod: a proposal never takes a name another origin holds.
        // The list is in precedence order, so the first entry of a name holds
        // it. A later one is a project mod that is refused for that very
        // name; it never stops the holder from being updated.
        const first = before.find((mod) => mod.name === input.name);
        const holder = first !== undefined && !isSameMod(first, wanted) ? first : undefined;
        if (holder !== undefined) {
          return refused(
            holder.project === undefined
              ? `This machine's mods folder already holds a mod named "${input.name}". Choose another name for the project mod.`
              : `The project "${holder.project.title}" already shares a mod named "${input.name}". Choose another name for this mod.`,
          );
        }
        // A folder the list does not hold is past a limit: written there, the
        // mod would never be listed and its card could never be approved.
        if (!before.some((mod) => isSameMod(mod, wanted))) {
          if (project === undefined) {
            // Starters and project mods only fill the slots machine folders leave.
            const local = before.filter((mod) => mod.starter !== true && mod.project === undefined);
            if (local.length >= MAX_MODS) {
              return refused(
                Option.isSome(existing)
                  ? `This machine's mods folder holds more than ${MAX_MODS} mods, the most Persi loads, and "${input.name}" is one of those left out. Remove a mod folder you do not use, then propose it again.`
                  : `This machine already holds ${MAX_MODS} mods, the most it loads. Remove a mod folder you do not use, then propose it again.`,
              );
            }
          } else {
            const ofProject = before.filter((mod) => mod.project?.id === project.id);
            if (ofProject.length >= MAX_PROJECT_MODS) {
              return refused(
                `This project already shares ${MAX_PROJECT_MODS} mods, the most Persi loads from one project. Remove one from ${PROJECT_MODS_PATH.join("/")}, then propose it again.`,
              );
            }
            if (before.length >= MAX_MODS) {
              return refused(
                `This machine already loads ${MAX_MODS} mods, the most it loads, so a new project mod would not be listed. Remove a mod you do not use, then propose it again.`,
              );
            }
          }
        }
        let approvalForgotten = false;
        const forgetApproval = Effect.gen(function* () {
          if (input.forgetApproval !== true) return;
          const key = modApprovalKey({ name: input.name, project });
          const approvals = yield* readApprovals;
          if (Object.hasOwn(approvals, key) && approvals[key]?.sha256 === checked.sha256) {
            const { [key]: _forgotten, ...kept } = approvals;
            yield* writeApprovals(kept);
            approvalForgotten = true;
          }
        });
        // A machine mod's record is dropped only once nothing can stop the
        // write any more (below): a write given up leaves the mod as it was.
        if (shared !== null) yield* forgetApproval;
        // Written beside the target and moved into place, so a reader never
        // sees half a mod. Dot folders are skipped by the list.
        const staging = path.join(
          folder,
          `.proposal-${input.name}-${process.pid}-${DateTime.toEpochMillis(DateTime.nowUnsafe())}`,
        );
        const write = Effect.gen(function* () {
          if (shared !== null) {
            yield* fs.makeDirectory(folder, { recursive: true });
            // Looked at again now that it exists: only a plain folder inside
            // the project is ever written into.
            const made = resolveProjectModsFolder(project?.workspaceRoot ?? "");
            if (made.kind !== "folder") {
              return {
                ...checked,
                sha256: null,
                problems: [
                  made.kind === "refused"
                    ? made.reason
                    : `${PROJECT_MODS_PATH.join("/")} could not be made in the project.`,
                ],
              } satisfies InspectedMod;
            }
          }
          yield* fs.makeDirectory(staging, {
            recursive: true,
            // A machine mod is private to this user; a project's folder is the repository's.
            ...(shared === null ? { mode: 0o700 } : {}),
          });
          yield* fs.writeFileString(path.join(staging, "mod.json"), input.manifestText);
          yield* fs.writeFileString(path.join(staging, mainFile), input.source);
          const staged = inspectModFolder(staging, input.name);
          if (staged.problems.length > 0 || staged.sha256 === null) return staged;
          if (replaceInPlace) {
            // The module first: a reader between the two sees contents nobody
            // approved, which pause the mod, never a half-written file.
            yield* fs.rename(path.join(staging, mainFile), path.join(target, mainFile));
            yield* fs.rename(path.join(staging, "mod.json"), path.join(target, "mod.json"));
          } else if (shared === null) {
            const stale = {
              ...checked,
              sha256: null,
              problems: changedProblems,
            } satisfies InspectedMod;
            if (expected !== undefined && (yield* existingNow) !== expected) {
              existingChanged = true;
              return stale;
            }
            // Before the files are in place, so they are never there approved.
            yield* forgetApproval;
            if (expected === null) {
              // Nothing is removed for a name that held nothing: a folder made
              // in this instant stops the move when it holds anything.
              const moved = yield* fs.rename(staging, target).pipe(Effect.option);
              if (Option.isNone(moved)) {
                existingChanged = true;
                return stale;
              }
            } else {
              yield* fs.remove(target, { recursive: true, force: true });
              yield* fs.rename(staging, target);
            }
          } else {
            // The folder was not there when this proposal was checked. One
            // that a pull or a person made since is theirs: it is never
            // removed, and never written into unseen.
            const appeared = {
              ...checked,
              sha256: null,
              problems: [
                `${input.name} appeared in ${place} while this proposal was being written, so nothing was written there. Propose it again.`,
              ],
            } satisfies InspectedMod;
            if (
              Option.isSome(yield* fs.readLink(target).pipe(Effect.option)) ||
              (yield* fs.exists(target))
            ) {
              return appeared;
            }
            // A folder made in the instant after that look stops the move when it holds anything.
            const moved = yield* fs.rename(staging, target).pipe(Effect.option);
            if (Option.isNone(moved)) return appeared;
          }
          // The hash a card names is the hash of what is on disk now.
          return inspectModFolder(target, input.name);
        }).pipe(
          Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
          Effect.mapError(proposalFailure),
          // The record went and the write then failed outright: windows list again.
          Effect.tapError(() =>
            approvalForgotten && shared === null ? watcher.notify : Effect.void,
          ),
        );
        const written = yield* write;
        if (existingChanged || written.problems.length > 0 || written.sha256 === null) {
          // The record went and the files did not arrive: windows list again.
          if (approvalForgotten && shared === null) yield* watcher.notify;
          return existingChanged ? changedUnder() : refused(...written.problems);
        }
        if (shared === null) {
          // Written again: what an earlier link made under this name is settled.
          undecided.delete(input.name);
          if (input.discardable === true && expected === null) {
            undecided.set(input.name, written.sha256);
            for (const oldest of undecided.keys()) {
              if (undecided.size <= MAX_UNDECIDED) break;
              undecided.delete(oldest);
            }
          }
        }
        yield* watcher.notify;
        // As the list holds it now, with its origin.
        const listed = (yield* inventory).find((mod) => isSameMod(mod, wanted));
        if (listed === undefined || listed.sha256 !== written.sha256) {
          return refused(
            `The files were written to ${place}, but Persi does not list the mod at these contents. Propose it again.`,
          );
        }
        if (listed.problems.length > 0) return refused(...listed.problems);
        const entry = toModEntry(listed, yield* readApprovals);
        return {
          written: true,
          mod: { ...entry, sha256: written.sha256 },
          folder: target,
        } as const;
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ),
    );

  const discardPending = (input: { readonly name: string; readonly sha256: string }) =>
    writes.withPermits(1)(
      Effect.gen(function* () {
        if (!MOD_NAME_PATTERN.test(input.name)) return false;
        // Only what a link made and nobody decided about, at exactly that hash.
        // Asking about another hash changes nothing.
        if (undecided.get(input.name) !== input.sha256) return false;
        undecided.delete(input.name);
        // A folder that hides a starter is a person's own: nothing writes one, nothing removes one.
        if (starters.some((starter) => starter.name === input.name)) return false;
        const target = path.join(modsDir, input.name);
        if (isSymbolicLink(target)) return false;
        const info = yield* fs.stat(target).pipe(Effect.option);
        if (Option.isNone(info) || info.value.type !== "Directory") return false;
        const folder = inspectModFolder(target, input.name);
        if (folder.manifest === null || folder.sha256 !== input.sha256) return false;
        // Anything a person added beside the two files is theirs.
        const mainFile = folder.manifest.main.replace(/^\.\//u, "");
        const entries = yield* fs.readDirectory(target).pipe(Effect.option);
        if (
          Option.isNone(entries) ||
          entries.value.length !== 2 ||
          !entries.value.includes("mod.json") ||
          !entries.value.includes(mainFile)
        ) {
          return false;
        }
        // Approved or turned off at these contents: a person decided about them.
        const approvals = yield* readApprovals;
        const key = modApprovalKey({ name: input.name });
        if (Object.hasOwn(approvals, key) && approvals[key]?.sha256 === input.sha256) return false;
        yield* fs
          .remove(target, { recursive: true })
          .pipe(
            Effect.mapError(
              (cause) => new ModsError({ detail: "Could not remove the mod's files.", cause }),
            ),
          );
        yield* watcher.notify;
        return true;
      }),
    );

  return StudioMods.of({
    list,
    discardPending,
    read,
    approve,
    disable,
    propose,
    projectsChanged,
    followProjectChanges,
  });
});

export const layer = Layer.effect(StudioMods, make);
