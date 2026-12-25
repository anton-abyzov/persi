// @effect-diagnostics nodeBuiltinImport:off -- A build plugin stores transform results with node:fs.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * Keeps what a slow per-file transform returned, on disk, between builds.
 *
 * The React Compiler runs through Babel on one thread: 207 s of a 225 s web build on a CI
 * runner (December 25, 2026). Its result for a file depends only on that file's text and on
 * the compiler, so a build that finds the same text again can take the stored result.
 *
 * Off unless STUDIO_WEB_TRANSFORM_CACHE names a folder: CI check jobs set it, release builds
 * and local builds do not.
 */

/** The part of a Rollup-style transform plugin this wrapper reads and replaces. */
export interface TransformPlugin {
  transform?:
    | { handler: (this: any, code: string, id: string, options?: any) => unknown }
    | ((this: any, code: string, id: string, options?: any) => unknown)
    | null
    | undefined;
  buildEnd?: unknown;
}

export interface TransformCacheOptions {
  /** Folder for the stored results. */
  readonly directory: string;
  /** Changes whenever the transform itself may answer differently: see `transformCacheSalt`. */
  readonly salt: string;
  /** Files whose transform must run every time, for example because it reports to a logger. */
  readonly always?: ((id: string) => boolean) | undefined;
}

/** One hash over the files that decide what the transform does: lockfile, config, own plugins. */
export function transformCacheSalt(files: ReadonlyArray<string>, extra: ReadonlyArray<string>) {
  const hash = NodeCrypto.createHash("sha256");
  for (const file of files) {
    hash.update(file).update("\0").update(NodeFS.readFileSync(file)).update("\0");
  }
  for (const value of extra) hash.update(value).update("\0");
  return hash.digest("hex");
}

/**
 * Makes `plugin.transform` answer from `directory` when it has seen the same file text, id,
 * module type and environment under the same salt. A file it has not seen runs the transform
 * and is stored. Stored results no build asked for are removed when a build ends without an
 * error, so the folder holds one build's worth.
 *
 * Written for a build with one environment, which the web app's is. With several, the first
 * to end would remove what the others stored in an earlier build: give each its own folder.
 */
export function withTransformCache<P extends TransformPlugin>(
  plugin: P,
  options: TransformCacheOptions,
): P {
  const transform = plugin.transform;
  if (transform === null || transform === undefined) return plugin;
  const original = typeof transform === "function" ? transform : transform.handler;
  const used = new Set<string>();

  const fileFor = (code: string, id: string, moduleType: string, environment: string) => {
    const key = NodeCrypto.createHash("sha256")
      .update([options.salt, environment, moduleType, id].join("\0"))
      .update("\0")
      .update(code)
      .digest("hex");
    return NodePath.join(options.directory, key.slice(0, 2), `${key}.json`);
  };

  const handler = async function (this: any, code: string, id: string, hookOptions?: any) {
    if (options.always?.(id)) return original.call(this, code, id, hookOptions);
    const file = fileFor(
      code,
      id,
      String(hookOptions?.moduleType ?? ""),
      String(this?.environment?.name ?? ""),
    );
    used.add(file);
    try {
      const stored: unknown = JSON.parse(NodeFS.readFileSync(file, "utf8"));
      if (typeof stored === "object" && stored !== null && "result" in stored) {
        return stored.result ?? undefined;
      }
    } catch {
      // Not stored yet, or half-written by a build that was stopped: run the transform.
    }
    const result = await original.call(this, code, id, hookOptions);
    try {
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      const partial = `${file}.${process.pid}.tmp`;
      NodeFS.writeFileSync(partial, JSON.stringify({ result: result ?? null }));
      NodeFS.renameSync(partial, file);
    } catch {
      // A full or read-only disk costs the next build time, never this build its result.
    }
    return result;
  };

  if (typeof transform === "function") (plugin as TransformPlugin).transform = handler;
  else transform.handler = handler;

  const buildEnd = plugin.buildEnd as
    | { handler: (this: unknown, error?: unknown) => unknown }
    | ((this: unknown, error?: unknown) => unknown)
    | null
    | undefined;
  const originalEnd = typeof buildEnd === "function" ? buildEnd : buildEnd?.handler;
  (plugin as TransformPlugin).buildEnd = function (this: unknown, error?: unknown) {
    if (!error) removeUnused(options.directory, used);
    return originalEnd?.call(this, error);
  };
  return plugin;
}

function removeUnused(directory: string, used: ReadonlySet<string>) {
  let folders: Array<string>;
  try {
    folders = NodeFS.readdirSync(directory);
  } catch {
    return;
  }
  for (const folder of folders) {
    const path = NodePath.join(directory, folder);
    let names: Array<string>;
    try {
      names = NodeFS.readdirSync(path);
    } catch {
      continue;
    }
    for (const name of names) {
      const file = NodePath.join(path, name);
      if (!used.has(file)) NodeFS.rmSync(file, { force: true });
    }
  }
}
