// @effect-diagnostics nodeBuiltinImport:off
/**
 * InstructionSample - the small, capped set of a folder's files a draft of its
 * instruction file is written from.
 *
 * Only named files in a few named folders are probed, never the whole tree:
 * a large dot folder cannot push the README out, and nothing the person did
 * not expect is read. Links, secret-named files and ignored files are skipped.
 *
 * @module InstructionSample
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export type InstructionSampleKind = "agents" | "guides" | "readme" | "manifests" | "tools" | "ci";

/** Bytes kept per file and files kept per kind, sized for a prompt of about 10,000 tokens. */
export const INSTRUCTION_SAMPLE_CAPS: Readonly<
  Record<InstructionSampleKind, { readonly bytes: number; readonly files: number }>
> = {
  readme: { bytes: 8_192, files: 1 },
  guides: { bytes: 6_144, files: 2 },
  agents: { bytes: 4_096, files: 3 },
  manifests: { bytes: 3_072, files: 4 },
  tools: { bytes: 1_024, files: 6 },
  ci: { bytes: 2_048, files: 3 },
};
export const INSTRUCTION_SAMPLE_TOTAL_BYTES = 40_960;
/** Entries read from one probed folder. */
export const INSTRUCTION_SAMPLE_FOLDER_ENTRIES = 200;

/** The folders probed, relative to the root; "" is the root itself. */
const PROBED_FOLDERS = ["", ".github", ".github/workflows", ".cursor/rules", ".circleci", "docs"];
/** The order kinds are filled in, most telling first. */
const KIND_ORDER: ReadonlyArray<InstructionSampleKind> = [
  "agents",
  "guides",
  "readme",
  "manifests",
  "tools",
  "ci",
];

const SECRET_NAME =
  /(?:^|[._-])(?:env|secrets?|credentials?|passwords?|passwd|tokens?|private|keys?|auth)(?:[._-]|$)|\.(?:pem|key|p12|pfx|jks|keystore|crt|cer)$|^id_(?:rsa|dsa|ecdsa|ed25519)|^\.(?:npmrc|netrc|pypirc)$/iu;

/** True when any part of the path is named like something that holds a secret. */
export function isSecretNamedPath(relativePath: string): boolean {
  return relativePath.split("/").some((segment) => SECRET_NAME.test(segment));
}

const MANIFESTS = new Set([
  "package.json",
  "makefile",
  "justfile",
  "pyproject.toml",
  "cargo.toml",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "gemfile",
  "composer.json",
  "deno.json",
  "taskfile.yml",
  "pnpm-workspace.yaml",
  "mix.exs",
]);
const TOOLS =
  /^(?:\.editorconfig|eslint\.config\.[cm]?[jt]s|\.eslintrc(?:\.[a-z]+)?|\.prettierrc(?:\.[a-z]+)?|biome\.jsonc?|ruff\.toml|\.rubocop\.yml|tsconfig\.json|\.oxlintrc\.json|rustfmt\.toml|\.golangci\.ya?ml|lefthook\.ya?ml|\.pre-commit-config\.yaml)$/u;
const AGENT_ROOT = new Set([
  "agents.md",
  "claude.md",
  "gemini.md",
  ".cursorrules",
  ".windsurfrules",
  ".clinerules",
]);
const GUIDE =
  /^(?:contributing|development|developing|style(?:guide)?|code[-_]?review|conventions|hacking)(?:\.(?:md|rst|txt))?$/u;

/** The kind a probed path is sampled as, or null when it is not sampled. */
export function instructionSampleKind(relativePath: string): InstructionSampleKind | null {
  const folder = NodePath.posix.dirname(relativePath);
  const name = NodePath.posix.basename(relativePath).toLowerCase();
  if (folder === ".") {
    if (/^readme(?:\.(?:md|rst|txt))?$/u.test(name)) return "readme";
    if (AGENT_ROOT.has(name)) return "agents";
    if (MANIFESTS.has(name)) return "manifests";
    if (TOOLS.test(name)) return "tools";
    if (name === ".gitlab-ci.yml") return "ci";
  }
  if (folder === ".github" && name === "copilot-instructions.md") return "agents";
  if (folder === ".cursor/rules" && /\.mdc?$/u.test(name)) return "agents";
  if ((folder === "." || folder === "docs" || folder === ".github") && GUIDE.test(name))
    return "guides";
  if (folder === ".github/workflows" && /\.ya?ml$/u.test(name)) return "ci";
  if (folder === ".circleci" && name === "config.yml") return "ci";
  return null;
}

const SECRET_LINE =
  /(?:api[_-]?key|secret|token|password|passwd|credential|authorization|private[_-]?key)["']?\s*[:=]\s*\S/iu;

/** Replaces lines that assign something secret-looking; the rest is unchanged. */
export function redactSecretLines(text: string): string {
  return text
    .split("\n")
    .map((line) => (SECRET_LINE.test(line) ? "[line left out]" : line))
    .join("\n");
}

/** `text` cut back to whole lines until it is at most `bytes` long. */
const withinBytes = (text: string, bytes: number): string => {
  let kept = text;
  while (Buffer.byteLength(kept, "utf8") > bytes) {
    const lastBreak = kept.lastIndexOf("\n");
    if (lastBreak <= 0) return "";
    kept = kept.slice(0, lastBreak);
  }
  return kept;
};

export interface InstructionSampleFile {
  readonly path: string;
  readonly kind: InstructionSampleKind;
  /** The text as given to the model, cut to the kind's cap. */
  readonly text: string;
}

const readHead = async (path: string, bytes: number): Promise<string | null> => {
  const handle = await NodeFSP.open(path, "r");
  try {
    const buffer = Buffer.alloc(bytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, bytes + 1, 0);
    let head = buffer.subarray(0, Math.min(bytesRead, bytes));
    if (bytesRead > bytes) {
      // A cut file ends on its last whole line, so no quote or character is cut in two.
      const lastBreak = head.lastIndexOf(0x0a);
      if (lastBreak <= 0) return null;
      head = head.subarray(0, lastBreak);
    }
    if (head.includes(0)) return null;
    // Bytes that are not UTF-8 text are skipped, not repaired into something longer.
    return new TextDecoder("utf-8", { fatal: true }).decode(head).replace(/\r\n/gu, "\n");
  } finally {
    await handle.close();
  }
};

/**
 * Samples `root`. `ignored` answers which of the given paths the folder's
 * `.gitignore` rules exclude; `exclude` names files never sampled (the
 * instruction file being drafted).
 */
export async function collectInstructionSample(input: {
  readonly root: string;
  readonly ignored: (paths: ReadonlyArray<string>) => Promise<ReadonlySet<string>>;
  readonly exclude?: ReadonlyArray<string>;
}): Promise<ReadonlyArray<InstructionSampleFile>> {
  const realRoot = await NodeFSP.realpath(input.root);
  const excluded = new Set((input.exclude ?? []).map((name) => name.toLowerCase()));
  const candidates: Array<{ path: string; kind: InstructionSampleKind }> = [];
  for (const folder of PROBED_FOLDERS) {
    const absolute = NodePath.join(realRoot, folder);
    let entries;
    try {
      // A probed folder that is a link, or is reached through one, is not followed.
      if (folder !== "" && (await NodeFSP.realpath(absolute)) !== absolute) continue;
      if (folder !== "" && !(await NodeFSP.lstat(absolute)).isDirectory()) continue;
      entries = await NodeFSP.readdir(absolute, { withFileTypes: true });
    } catch {
      continue;
    }
    const names = entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .toSorted()
      .slice(0, INSTRUCTION_SAMPLE_FOLDER_ENTRIES);
    for (const name of names) {
      const path = folder === "" ? name : `${folder}/${name}`;
      if (excluded.has(path.toLowerCase()) || isSecretNamedPath(path)) continue;
      const kind = instructionSampleKind(path);
      if (kind !== null) candidates.push({ path, kind });
    }
  }
  const ignored = await input.ignored(candidates.map((candidate) => candidate.path));
  const files: Array<InstructionSampleFile> = [];
  let total = 0;
  for (const kind of KIND_ORDER) {
    const cap = INSTRUCTION_SAMPLE_CAPS[kind];
    let taken = 0;
    for (const candidate of candidates) {
      if (candidate.kind !== kind || ignored.has(candidate.path)) continue;
      if (taken >= cap.files) break;
      const room = Math.min(cap.bytes, INSTRUCTION_SAMPLE_TOTAL_BYTES - total);
      if (room < 256) break;
      const head = await readHead(NodePath.join(realRoot, candidate.path), room).catch(() => null);
      if (head === null) continue;
      const text = withinBytes(redactSecretLines(head).trim(), room);
      if (text.length === 0) continue;
      files.push({ path: candidate.path, kind, text });
      total += Buffer.byteLength(text, "utf8");
      taken += 1;
    }
  }
  return files;
}
