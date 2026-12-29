// @effect-diagnostics nodeBuiltinImport:off - runs lsof and reads /proc directly; no Effect service covers either.
/**
 * `db compact-copy <input> <output>`: writes a new database in which handoff
 * payload lists are stored once (persistence/databaseCompactCopy.ts). The
 * input is only read; it must be a copy (`db snapshot`), never the live
 * database, and no process may have it open.
 *
 * @module cli/dbCompact
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

import * as ServerConfig from "../config.ts";
import { resolveBaseDir } from "../os-jank.ts";
import {
  compactCopy,
  type CompactCopyOptions,
  type CompactCopyResult,
} from "../persistence/databaseCompactCopy.ts";
import { PAYLOAD_PARTS_MIGRATION } from "../persistence/contextHandoffPayloadParts.ts";
import { baseDirFlag } from "./config.ts";

export class CliCompactCopyError extends Schema.TaggedError<CliCompactCopyError>()(
  "CliCompactCopyError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/** The live database of `--base-dir`, else of STUDIO_HOME, else of the default home (as `db` resolves it). */
const liveDatabasePathOf = Effect.fn("cli.db.compact_copy.live_path")(function* (
  baseDir: Option.Option<string>,
) {
  const envHome = yield* Config.String("STUDIO_HOME").pipe(Config.option);
  const home = yield* resolveBaseDir(Option.getOrUndefined(Option.orElse(baseDir, () => envHome)));
  return (yield* ServerConfig.deriveServerPaths(home, undefined)).dbPath;
});

const LSOF_TIMEOUT_MS = 60_000;

/** Process ids in `lsof -F p` output, this process left out. */
export function parseLsofPids(stdout: string, self: number): ReadonlyArray<number> {
  const pids = new Set<number>();
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("p")) continue;
    const pid = Number(line.slice(1));
    if (Number.isSafeInteger(pid) && pid > 0 && pid !== self) pids.add(pid);
  }
  return [...pids];
}

/** lsof exits 1 with no output when nothing has the file open; anything else is unknown. */
const lsofHolders = (path: string) =>
  new Promise<ReadonlyArray<number> | null>((resolve) => {
    NodeChildProcess.execFile(
      "lsof",
      ["-n", "-P", "-w", "-F", "p", "--", path],
      { timeout: LSOF_TIMEOUT_MS, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) resolve(parseLsofPids(stdout, process.pid));
        else if (error.code === 1 && stdout.trim() === "" && stderr.trim() === "") resolve([]);
        else resolve(null);
      },
    );
  });

/** Linux: every /proc/<pid>/fd link that points at `path`. Null when /proc cannot be read. */
const procHolders = (path: string): ReadonlyArray<number> | null => {
  let target: string;
  let names: Array<string>;
  try {
    target = NodeFS.realpathSync(path);
    names = NodeFS.readdirSync("/proc");
  } catch {
    return null;
  }
  const pids: Array<number> = [];
  for (const name of names) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    let fds: Array<string>;
    try {
      fds = NodeFS.readdirSync(NodePath.join("/proc", name, "fd"));
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        if (NodeFS.readlinkSync(NodePath.join("/proc", name, "fd", fd)) === target) {
          pids.push(Number(name));
          break;
        }
      } catch {
        // The descriptor closed while it was read.
      }
    }
  }
  return pids;
};

/** Processes that have `path` open, without this one; null where that cannot be told. */
export const openHoldersOf = (platform: NodeJS.Platform) => (path: string) =>
  platform === "linux"
    ? Promise.resolve(procHolders(path))
    : platform === "win32"
      ? Promise.resolve(null)
      : lsofHolders(path);

const GIB = 1024 ** 3;
const size = (bytes: number) =>
  bytes >= GIB ? `${(bytes / GIB).toFixed(2)} GiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;

const duration = (ms: number) => {
  const seconds = Math.round(ms / 1000);
  return seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`;
};

/** The lines the command prints for a result. */
export function formatCompactCopy(result: CompactCopyResult): ReadonlyArray<string> {
  const { scan } = result;
  const lines = [
    `Input ${result.inputPath}: ${size(result.inputBytes)}, ${scan.handoffEvents} handoff events.`,
    `Handoff events stored once: ${scan.markers.length} (${scan.movedLists} lists, ${size(scan.movedListBytes)}); already stored once: ${scan.alreadyStoredOnce}; left whole: ${scan.leftWhole}.`,
    `New distinct parts: ${scan.newParts.size} (${size(scan.newPartBytes)}).`,
    `Expected output: about ${size(result.estimatedBytes)}; it needs ${size(result.neededFreeBytes)} free where it is written.`,
    `Open the output only with a build that has migration ${PAYLOAD_PARTS_MIGRATION.id} (${PAYLOAD_PARTS_MIGRATION.name}) or newer: an older build reads the stored-once lists as empty, and a projection rebuild there would keep them empty.${result.recordsPartsMigration ? ` The input lacks that migration, so the output records it, and an older build logs that the migration history diverges.` : ""}`,
  ];
  if (result.dryRun || result.verification === null || result.outputBytes === null) {
    return [...lines, `Dry run in ${duration(result.elapsedMs)}: nothing was written.`];
  }
  const check = result.verification;
  return [
    ...lines,
    `Output ${result.outputPath}: ${size(result.outputBytes)} (${size(result.inputBytes - result.outputBytes)} less than the input).`,
    `Checked: integrity_check ${check.integrityCheck}; ${check.tablesChecked} tables and ${check.rowsChecked} rows equal to the input, ${check.eventsChecked} events equal after their payloads are put back; ${check.partsChecked} parts match their hashes; the input is unchanged.`,
    `Done in ${duration(result.elapsedMs)}. The input was only read.`,
  ];
}

export const compactCopyCommand = Command.make("compact-copy", {
  baseDir: baseDirFlag,
  input: Argument.String("input").pipe(
    Argument.withDescription(
      "A database copy made with `db snapshot`. It is only read; it must not be the live database or open in any process.",
    ),
  ),
  output: Argument.String("output").pipe(
    Argument.withDescription("New file to write. It must not exist yet."),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription(
      "Read the input and print what the copy would store once and the free space it needs; write nothing.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Write a new database file in which the id lists of handoff events are stored once, from a copy of the database. Unlike compact, it never changes, moves or deletes its input and deletes no data: the new file reads back equal to the input, which it checks before it is saved. Needs about the new file's size free, not twice the database.",
  ),
  Command.withHandler(
    Effect.fn("cli.db.compact_copy")(function* (flags) {
      const liveDatabasePath = yield* liveDatabasePathOf(flags.baseDir);
      const platform = yield* HostProcessPlatform;
      const console = yield* Console.Console;
      const options: Omit<CompactCopyOptions, "signal"> = {
        inputPath: flags.input,
        outputPath: flags.output,
        liveDatabasePath,
        dryRun: flags.dryRun,
        openHolders: openHoldersOf(platform),
        log: (line) => console.log(line),
      };
      const result = yield* Effect.callback<CompactCopyResult, CliCompactCopyError>((resume) => {
        const controller = new AbortController();
        const run = compactCopy({ ...options, signal: controller.signal }).then(
          (value) => resume(Effect.succeed(value)),
          (cause: unknown) =>
            resume(
              Effect.fail(
                new CliCompactCopyError({
                  reason: cause instanceof Error ? cause.message : String(cause),
                }),
              ),
            ),
        );
        // A stop (Ctrl-C) waits until the copy has removed its partial file.
        return Effect.promise(() => {
          controller.abort();
          return run;
        });
      });
      for (const line of formatCompactCopy(result)) yield* Console.log(line);
    }),
  ),
);
