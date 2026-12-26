// @effect-diagnostics nodeBuiltinImport:off -- A build plugin and CI cache-key helper reads files with node:fs.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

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
  /** Changes whenever the transform itself may answer differently: see `webTransformCacheSalt`. */
  readonly salt: string;
  /** Files whose transform must run every time, for example because it reports to a logger. */
  readonly always?: ((id: string) => boolean) | undefined;
}

export interface WebTransformCacheSaltOptions {
  /** Directory holding `apps/web/package.json` and `vite.config.ts`. Defaults to `apps/web`. */
  readonly webDir?: string | undefined;
  /** Path to `pnpm-lock.yaml`. Defaults to `../../pnpm-lock.yaml` from `webDir`. */
  readonly lockfile?: string | undefined;
  /** Node version string (e.g. `v22.20.0`). Defaults to `process.version`. */
  readonly nodeVersion?: string | undefined;
  /** Vite command (`"build"`). Defaults to `"build"`. */
  readonly command?: string | undefined;
  /** Vite mode (`"production"`). Defaults to `"production"`. */
  readonly mode?: string | undefined;
  /** `NODE_ENV` value; defaults to `process.env.NODE_ENV`, or `"production"` for production builds. */
  readonly nodeEnv?: string | undefined;
  /** `BABEL_ENV` value; defaults to `process.env.BABEL_ENV ?? ""`. */
  readonly babelEnv?: string | undefined;
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalizeJson(record[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Normalizes `package.json` for cache salting by dropping only the top-level `"version"` field.
 * Automated 6-hour releases bump `"version"` without changing dependencies, scripts or compiler
 * inputs; Vite injects `APP_VERSION` via `define` rather than the Babel transform plugin.
 * Falls back to raw bytes when the file is not a JSON object so changes never hide.
 */
function readPackageManifestForSalt(filePath: string): Buffer | string {
  const raw = NodeFS.readFileSync(filePath);
  try {
    const parsed: unknown = JSON.parse(raw.toString("utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const rest: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (key !== "version") rest[key] = value;
      }
      return JSON.stringify(canonicalizeJson(rest));
    }
  } catch {
    // Fall back to raw bytes when the manifest is unreadable JSON so changes never hide.
  }
  return raw;
}

/**
 * Single source of truth for both the per-file transform cache salt in `apps/web/vite.config.ts`
 * and the GitHub Actions cache keys in `checks.yml` and `desktop-windows-linux.yml`.
 */
export function webTransformCacheSalt(options: WebTransformCacheSaltOptions = {}): string {
  const defaultWebDir = NodePath.resolve(
    NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
    "..",
  );
  const webDir = options.webDir ?? defaultWebDir;
  const lockfile = options.lockfile ?? NodePath.resolve(webDir, "../../pnpm-lock.yaml");
  const command = options.command ?? "build";
  const mode = options.mode ?? "production";
  const nodeVersion = options.nodeVersion ?? process.version;
  const nodeEnv =
    options.nodeEnv ??
    (process.env.NODE_ENV || (command === "build" && mode === "production" ? "production" : ""));
  const babelEnv = options.babelEnv ?? process.env.BABEL_ENV ?? "";

  const entries: ReadonlyArray<readonly [label: string, content: Buffer | string]> = [
    ["pnpm-lock.yaml", NodeFS.readFileSync(lockfile)],
    ["apps/web/package.json", readPackageManifestForSalt(NodePath.join(webDir, "package.json"))],
    ["apps/web/vite.config.ts", NodeFS.readFileSync(NodePath.join(webDir, "vite.config.ts"))],
    [
      "apps/web/vite/compiledComponents.ts",
      NodeFS.readFileSync(NodePath.join(webDir, "vite/compiledComponents.ts")),
    ],
    [
      "apps/web/vite/scopeFreeCallbacks.ts",
      NodeFS.readFileSync(NodePath.join(webDir, "vite/scopeFreeCallbacks.ts")),
    ],
    [
      "apps/web/vite/transformCache.ts",
      NodeFS.readFileSync(NodePath.join(webDir, "vite/transformCache.ts")),
    ],
  ];

  const hash = NodeCrypto.createHash("sha256");
  for (const [label, content] of entries) {
    hash.update(label).update("\0").update(content).update("\0");
  }
  for (const value of [nodeVersion, command, mode, nodeEnv, babelEnv]) {
    hash.update(value).update("\0");
  }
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

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (typeof entry !== "string" || entry.length === 0) return false;
  const self = NodeURL.fileURLToPath(import.meta.url);
  const normalize = (filePath: string) =>
    process.platform === "win32" ? filePath.toLowerCase() : filePath;
  try {
    return normalize(NodeFS.realpathSync(entry)) === normalize(NodeFS.realpathSync(self));
  } catch {
    return normalize(NodePath.resolve(entry)) === normalize(NodePath.resolve(self));
  }
}

if (isDirectExecution()) {
  const args = process.argv.slice(2);
  let printKey = false;
  let command: string | undefined;
  let mode: string | undefined;
  let nodeVersion: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--print-key") {
      printKey = true;
    } else if (arg === "--command" && i + 1 < args.length) {
      command = args[++i];
    } else if (arg === "--mode" && i + 1 < args.length) {
      mode = args[++i];
    } else if (arg === "--node-version" && i + 1 < args.length) {
      nodeVersion = args[++i];
    } else {
      process.stderr.write(`Unknown argument: ${arg}\n`);
      process.exit(2);
    }
  }
  if (!printKey) {
    process.stderr.write(
      "Usage: node apps/web/vite/transformCache.ts --print-key [--mode <mode>] [--command <cmd>] [--node-version <ver>]\n",
    );
    process.exit(2);
  }
  process.stdout.write(`${webTransformCacheSalt({ command, mode, nodeVersion })}\n`);
}
