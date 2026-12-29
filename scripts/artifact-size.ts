// @effect-diagnostics nodeBuiltinImport:off - A standalone measurement the build script and the plain-Node bundle script both import.
// A size budget for what a build ships: installers, update archives, server
// bundles and their unpacked trees. Sizes are compared with the ceilings in
// artifact-size.baseline.json, the bytes of a published release. A build that
// outgrows a ceiling by more than the tolerance fails on a pull request and
// warns everywhere else, so an unattended release is never stopped by size.
//
// Only erasable TypeScript here: scripts/studio-fleet/bundle.mjs imports this
// file through Node's type stripping.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** Growth over a ceiling that is still accepted: signing and timestamps move a file a little. */
export const ARTIFACT_SIZE_TOLERANCE = 0.03;

const BASELINE_PATH = new URL("./artifact-size.baseline.json", import.meta.url);

export type ArtifactSizeMode = "fail" | "warn" | "off";

export interface ArtifactSizeReport {
  readonly mode: ArtifactSizeMode;
  /** One line per measured entry, largest first. */
  readonly lines: ReadonlyArray<string>;
  readonly violations: ReadonlyArray<string>;
  /** True when the build must stop. */
  readonly failed: boolean;
  /** The text to print when there are violations; empty otherwise. */
  readonly message: string;
}

/**
 * `fail`, `warn` or `off` from STUDIO_ARTIFACT_SIZE_BUDGET; unset, a pull
 * request fails and any other build warns.
 */
export function artifactSizeMode(env: Record<string, string | undefined>): ArtifactSizeMode {
  const explicit = env.STUDIO_ARTIFACT_SIZE_BUDGET?.trim().toLowerCase();
  if (explicit === "fail" || explicit === "warn" || explicit === "off") return explicit;
  return env.GITHUB_EVENT_NAME === "pull_request" ? "fail" : "warn";
}

/** The baseline key of an artifact file: its name with the version replaced by `{version}`. */
export function artifactSizeKey(fileName: string, version: string): string {
  return version.length > 0 ? fileName.split(version).join("{version}") : fileName;
}

/**
 * Files a budget does not cover: update feeds, block maps, signatures and
 * checksums are tiny, and a version-free name is a copy of a versioned one.
 */
export function isBudgetedArtifact(fileName: string, version: string): boolean {
  if (/\.(ya?ml|blockmap|asc|json|txt)$/i.test(fileName)) return false;
  if (/^SHA256SUMS/.test(fileName)) return false;
  return version.length > 0 && fileName.includes(version);
}

/** Bytes of every file under a folder. Links are counted as links, never followed. */
export function directoryBytes(root: string): number {
  let total = 0;
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop()!;
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = NodePath.join(current, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else {
        try {
          total += NodeFS.lstatSync(path).size;
        } catch {
          // A file that left during the walk adds nothing.
        }
      }
    }
  }
  return total;
}

export function readArtifactSizeBaseline(): Record<string, number> {
  const parsed: unknown = JSON.parse(NodeFS.readFileSync(BASELINE_PATH, "utf8"));
  const ceilings: Record<string, number> = {};
  if (parsed === null || typeof parsed !== "object") return ceilings;
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) ceilings[key] = value;
  }
  return ceilings;
}

const megabytes = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;

/** One line per entry that outgrew its ceiling by more than the tolerance. */
export function artifactSizeViolations(
  sizes: Readonly<Record<string, number>>,
  ceilings: Readonly<Record<string, number>>,
  tolerance: number = ARTIFACT_SIZE_TOLERANCE,
): string[] {
  const violations: string[] = [];
  for (const [key, size] of Object.entries(sizes)) {
    const ceiling = ceilings[key];
    if (ceiling === undefined) continue;
    const limit = Math.floor(ceiling * (1 + tolerance));
    if (size > limit) {
      violations.push(
        `${key}: ${megabytes(size)} is over ${megabytes(limit)} ` +
          `(baseline ${megabytes(ceiling)} plus ${Math.round(tolerance * 100)} %) ` +
          `by ${megabytes(size - limit)}`,
      );
    }
  }
  return violations;
}

/** Compares measured sizes with the baseline and says whether the build stops. */
export function artifactSizeReport(
  sizes: Readonly<Record<string, number>>,
  options: {
    readonly mode: ArtifactSizeMode;
    readonly ceilings?: Readonly<Record<string, number>>;
    readonly tolerance?: number;
  },
): ArtifactSizeReport {
  if (options.mode === "off") {
    return { mode: "off", lines: [], violations: [], failed: false, message: "" };
  }
  const ceilings = options.ceilings ?? readArtifactSizeBaseline();
  const lines = Object.entries(sizes)
    .toSorted(([, a], [, b]) => b - a)
    .map(([key, size]) => {
      const ceiling = ceilings[key];
      const room = ceiling === undefined ? "no baseline" : `baseline ${megabytes(ceiling)}`;
      return `${megabytes(size).padStart(10)}  ${key}  (${room})`;
    });
  const violations = artifactSizeViolations(sizes, ceilings, options.tolerance);
  const message =
    violations.length === 0
      ? ""
      : `Artifact size grew:\n${violations.map((line) => `  ${line}`).join("\n")}\n` +
        "Cut what was added, or raise the entry in scripts/artifact-size.baseline.json " +
        "and say why in the commit message.";
  return {
    mode: options.mode,
    lines,
    violations,
    failed: options.mode === "fail" && violations.length > 0,
    message,
  };
}

/**
 * Prints the report the way a build log and a GitHub run show it: the sizes,
 * then the violations as an error (stopping) or a warning annotation.
 */
export function printArtifactSizeReport(
  report: ArtifactSizeReport,
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  env: Record<string, string | undefined> = process.env,
): void {
  if (report.mode === "off") return;
  write("[artifact-size] Sizes:");
  for (const line of report.lines) write(`[artifact-size] ${line}`);
  if (report.violations.length === 0) return;
  for (const line of report.message.split("\n")) write(`[artifact-size] ${line}`);
  if (env.GITHUB_ACTIONS === "true") {
    const level = report.failed ? "error" : "warning";
    for (const violation of report.violations) {
      write(`::${level} title=Artifact size grew::${violation}`);
    }
  }
}

/**
 * Sizes of a desktop build: every versioned artifact file in `artifactPaths`
 * and every unpacked app folder electron-builder left in `stageDistDir`
 * (`mac-arm64`, `win-unpacked`, `linux-arm64-unpacked` and so on).
 */
export function desktopArtifactSizes(input: {
  readonly artifactPaths: ReadonlyArray<string>;
  readonly stageDistDir: string;
  readonly version: string;
}): Record<string, number> {
  const sizes: Record<string, number> = {};
  for (const path of input.artifactPaths) {
    const name = NodePath.basename(path);
    if (!isBudgetedArtifact(name, input.version)) continue;
    try {
      sizes[artifactSizeKey(name, input.version)] = NodeFS.statSync(path).size;
    } catch {
      // A file the build did not keep is not measured.
    }
  }
  let entries: NodeFS.Dirent[] = [];
  try {
    entries = NodeFS.readdirSync(input.stageDistDir, { withFileTypes: true });
  } catch {
    // No stage folder: only the files are measured.
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!/^(mac|win|linux)(-[a-z0-9]+)?(-unpacked)?$/.test(entry.name)) continue;
    const bytes = directoryBytes(NodePath.join(input.stageDistDir, entry.name));
    if (bytes > 0) sizes[`unpacked/${entry.name.replace(/-unpacked$/, "")}`] = bytes;
  }
  return sizes;
}

/** Sizes of a server bundle: its archive and the tree the archive was made from. */
export function serverBundleSizes(input: {
  readonly archivePath: string;
  readonly outputDir: string;
  readonly platform: string;
  readonly arch: string;
}): Record<string, number> {
  const target = `${input.platform}-${input.arch}`;
  return {
    [`server/${target}.tar.gz`]: NodeFS.statSync(input.archivePath).size,
    [`server-unpacked/${target}`]: directoryBytes(input.outputDir),
  };
}
