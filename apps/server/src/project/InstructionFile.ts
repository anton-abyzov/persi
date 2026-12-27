// @effect-diagnostics nodeBuiltinImport:off
/**
 * InstructionFile - which repository instruction file a project edits, and the
 * guarded read and write of that one file.
 *
 * The write never leaves the project root after links are resolved, creates a
 * file only when none exists, rewrites one only when its bytes still hash to
 * what was read, and keeps the byte order mark and line endings it found.
 *
 * @module InstructionFile
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  INSTRUCTION_FILE_MAX_BYTES,
  type InstructionFileLock,
  type InstructionFileName,
  type InstructionFileReason,
} from "@specweave-studio/contracts";

import { randomBytes, sha256 } from "../nodeCrypto.ts";

const BOM = "\uFEFF";

/** True when the file's only content is an import of `AGENTS.md`, with or without comments. */
export function claudeOnlyImportsAgents(text: string): boolean {
  const lines = text
    .replace(/^\uFEFF/u, "")
    .replace(/<!--[\s\S]*?-->/gu, "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.length > 0 && lines.every((line) => /^@(?:\.\/)?AGENTS\.md$/u.test(line));
}

/**
 * The file to edit: `AGENTS.md` when it exists or when neither does;
 * `CLAUDE.md` only when it is the sole file and does more than import `AGENTS.md`.
 */
export function chooseInstructionFile(input: {
  readonly agentsExists: boolean;
  /** `CLAUDE.md`'s text, or null when there is none or it cannot be read as text. */
  readonly claudeText: string | null;
  readonly claudeExists: boolean;
}): { readonly name: InstructionFileName; readonly reason: InstructionFileReason } {
  if (input.agentsExists) return { name: "AGENTS.md", reason: "agents_exists" };
  if (!input.claudeExists) return { name: "AGENTS.md", reason: "none_exists" };
  if (input.claudeText !== null && claudeOnlyImportsAgents(input.claudeText))
    return { name: "AGENTS.md", reason: "claude_imports_agents" };
  return { name: "CLAUDE.md", reason: "claude_only" };
}

export const instructionFileHash = (bytes: Uint8Array): string => sha256([bytes], "hex");

/** How the bytes on disk were written, so a save can write them the same way. */
export interface InstructionTextShape {
  readonly bom: boolean;
  readonly crlf: boolean;
}

/** Decodes file bytes for the editor; null when they are not UTF-8 text. */
export function decodeInstructionBytes(
  bytes: Uint8Array,
): { readonly text: string; readonly shape: InstructionTextShape } | null {
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
  if (decoded.includes("\u0000")) return null;
  const bom = decoded.startsWith(BOM);
  const body = bom ? decoded.slice(1) : decoded;
  // CRLF only when every line break is one: a mixed file keeps what the editor holds.
  const breaks = body.match(/\r?\n/gu) ?? [];
  const crlf = breaks.length > 0 && breaks.every((value) => value === "\r\n");
  return { text: crlf ? body.replace(/\r\n/gu, "\n") : body, shape: { bom, crlf } };
}

/** Encodes editor text the way the file on disk was written. */
export function encodeInstructionText(text: string, shape: InstructionTextShape): Uint8Array {
  const body = shape.crlf ? text.replace(/\r?\n/gu, "\r\n") : text;
  return new TextEncoder().encode(shape.bom ? BOM + body : body);
}

const isInside = (root: string, target: string) => {
  const relative = NodePath.relative(root, target);
  return (
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${NodePath.sep}`) &&
    !NodePath.isAbsolute(relative)
  );
};

const code = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "code" in cause ? String(cause.code) : "";

export type InstructionFileState =
  | { readonly kind: "missing" }
  | { readonly kind: "locked"; readonly lock: InstructionFileLock }
  | {
      readonly kind: "file";
      /** Where the bytes are, after links are resolved; inside the root. */
      readonly realPath: string;
      readonly bytes: Uint8Array;
      readonly hash: string;
      readonly text: string;
      readonly shape: InstructionTextShape;
    };

/**
 * Reads one file by its path under the root. A link is followed only when it stays
 * inside the real root; a dangling link is a link, not a missing file.
 */
export async function readRootFile(
  root: string,
  name: string,
  maxBytes: number = INSTRUCTION_FILE_MAX_BYTES,
): Promise<InstructionFileState> {
  const realRoot = await NodeFSP.realpath(root);
  const path = NodePath.join(realRoot, name);
  let stat;
  try {
    stat = await NodeFSP.lstat(path);
  } catch (cause) {
    if (code(cause) === "ENOENT") return { kind: "missing" };
    return { kind: "locked", lock: "unreadable" };
  }
  // Resolved always: a folder on the way to the file may be the link.
  let realPath;
  try {
    realPath = await NodeFSP.realpath(path);
  } catch {
    return { kind: "locked", lock: stat.isSymbolicLink() ? "link_outside" : "unreadable" };
  }
  if (!isInside(realRoot, realPath)) return { kind: "locked", lock: "link_outside" };
  if (stat.isSymbolicLink()) {
    try {
      stat = await NodeFSP.stat(realPath);
    } catch {
      return { kind: "locked", lock: "unreadable" };
    }
  }
  if (!stat.isFile()) return { kind: "locked", lock: "unreadable" };
  if (stat.size > maxBytes) return { kind: "locked", lock: "too_large" };
  let bytes: Uint8Array;
  try {
    bytes = await NodeFSP.readFile(realPath);
  } catch {
    return { kind: "locked", lock: "unreadable" };
  }
  if (bytes.byteLength > maxBytes) return { kind: "locked", lock: "too_large" };
  const decoded = decodeInstructionBytes(bytes);
  if (decoded === null) return { kind: "locked", lock: "not_text" };
  return {
    kind: "file",
    realPath,
    bytes,
    hash: instructionFileHash(bytes),
    text: decoded.text,
    shape: decoded.shape,
  };
}

/** The instruction file a project edits and its state on disk. */
export async function resolveInstructionFile(root: string): Promise<{
  readonly name: InstructionFileName;
  readonly reason: InstructionFileReason;
  readonly state: InstructionFileState;
}> {
  const agents = await readRootFile(root, "AGENTS.md");
  if (agents.kind !== "missing")
    return { name: "AGENTS.md", reason: "agents_exists", state: agents };
  const claude = await readRootFile(root, "CLAUDE.md");
  const choice = chooseInstructionFile({
    agentsExists: false,
    claudeExists: claude.kind !== "missing",
    claudeText: claude.kind === "file" ? claude.text : null,
  });
  return { ...choice, state: choice.name === "CLAUDE.md" ? claude : agents };
}

export type InstructionWriteRefusal =
  | "conflict"
  | "outside_project"
  | "too_large"
  | "not_text"
  | "failed";

export class InstructionWriteRefused extends Error {
  readonly refusal: InstructionWriteRefusal;
  constructor(refusal: InstructionWriteRefusal) {
    super(refusal);
    this.refusal = refusal;
  }
}

/**
 * Writes the instruction file. `expectedHash` null creates it and fails when
 * anything is already there; otherwise the file is replaced only while its
 * bytes still hash to `expectedHash`.
 */
export async function writeInstructionFile(input: {
  readonly root: string;
  readonly name: InstructionFileName;
  readonly contents: string;
  readonly expectedHash: string | null;
}): Promise<void> {
  const current = await resolveInstructionFile(input.root);
  // Another file took over since the read (AGENTS.md appeared beside CLAUDE.md).
  if (current.name !== input.name) throw new InstructionWriteRefused("conflict");
  const state = current.state;
  if (state.kind === "locked") {
    throw new InstructionWriteRefused(
      state.lock === "link_outside"
        ? "outside_project"
        : state.lock === "too_large"
          ? "too_large"
          : state.lock === "not_text"
            ? "not_text"
            : "failed",
    );
  }
  if (state.kind === "missing") {
    if (input.expectedHash !== null) throw new InstructionWriteRefused("conflict");
    const bytes = encodeInstructionText(input.contents, { bom: false, crlf: false });
    if (bytes.byteLength > INSTRUCTION_FILE_MAX_BYTES)
      throw new InstructionWriteRefused("too_large");
    const realRoot = await NodeFSP.realpath(input.root);
    try {
      // `wx` fails on anything already at the path, a link included.
      await NodeFSP.writeFile(NodePath.join(realRoot, input.name), bytes, { flag: "wx" });
    } catch (cause) {
      throw new InstructionWriteRefused(code(cause) === "EEXIST" ? "conflict" : "failed");
    }
    return;
  }
  if (input.expectedHash !== state.hash) throw new InstructionWriteRefused("conflict");
  const bytes = encodeInstructionText(input.contents, state.shape);
  if (bytes.byteLength > INSTRUCTION_FILE_MAX_BYTES) throw new InstructionWriteRefused("too_large");
  const temp = NodePath.join(
    NodePath.dirname(state.realPath),
    `.${NodePath.basename(state.realPath)}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    const mode = (await NodeFSP.stat(state.realPath)).mode & 0o777;
    await NodeFSP.writeFile(temp, bytes, { flag: "wx", mode });
    // The check and the rename are as close as they can be: re-read just before replacing.
    const latest = await NodeFSP.readFile(state.realPath);
    if (instructionFileHash(latest) !== input.expectedHash)
      throw new InstructionWriteRefused("conflict");
    await NodeFSP.rename(temp, state.realPath);
  } catch (cause) {
    await NodeFSP.rm(temp, { force: true }).catch(() => undefined);
    if (cause instanceof InstructionWriteRefused) throw cause;
    throw new InstructionWriteRefused("failed");
  }
}
