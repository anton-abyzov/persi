// @effect-diagnostics nodeBuiltinImport:off -- real folders to sample.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  collectInstructionSample,
  INSTRUCTION_SAMPLE_CAPS,
  INSTRUCTION_SAMPLE_TOTAL_BYTES,
  instructionSampleKind,
  isSecretNamedPath,
  redactSecretLines,
} from "./InstructionSample.ts";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })));
});
const folder = async (files: Record<string, string>) => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "instruction-sample-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    await NodeFSP.mkdir(NodePath.dirname(NodePath.join(root, path)), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(root, path), text);
  }
  return root;
};
const noIgnores = async () => new Set<string>();

describe("instructionSampleKind", () => {
  it("names the kinds it samples and nothing else", () => {
    expect(instructionSampleKind("README.md")).toBe("readme");
    expect(instructionSampleKind("package.json")).toBe("manifests");
    expect(instructionSampleKind("Makefile")).toBe("manifests");
    expect(instructionSampleKind("CONTRIBUTING.md")).toBe("guides");
    expect(instructionSampleKind("docs/development.md")).toBe("guides");
    expect(instructionSampleKind(".github/workflows/ci.yml")).toBe("ci");
    expect(instructionSampleKind(".editorconfig")).toBe("tools");
    expect(instructionSampleKind("GEMINI.md")).toBe("agents");
    expect(instructionSampleKind("src/index.ts")).toBeNull();
    expect(instructionSampleKind("docs/README.md")).toBeNull();
  });
});

describe("secret names", () => {
  it("skips anything named like a secret", () => {
    for (const path of [
      ".env",
      ".env.local",
      "secrets.json",
      "config/credentials.yml",
      "server.pem",
      "id_ed25519",
      ".npmrc",
      "deploy-token.txt",
    ])
      expect(isSecretNamedPath(path), path).toBe(true);
    for (const path of ["README.md", "package.json", "tokenizer.md", "keyboard.md"])
      expect(isSecretNamedPath(path), path).toBe(false);
  });
  it("leaves out lines that assign a secret", () => {
    expect(redactSecretLines("run `make`\nAPI_KEY=abc123\npassword: hunter2")).toBe(
      "run `make`\n[line left out]\n[line left out]",
    );
  });
});

describe("collectInstructionSample", () => {
  it("keeps each kind and the whole sample under their caps", async () => {
    const files: Record<string, string> = {
      "README.md": `${"Read me line.\n".repeat(2_000)}`,
      "package.json": `${"{}\n".repeat(4_000)}`,
    };
    for (let index = 0; index < 12; index += 1)
      files[`.github/workflows/job-${String(index).padStart(2, "0")}.yml`] = "on: push\n".repeat(
        500,
      );
    const root = await folder(files);
    const sample = await collectInstructionSample({ root, ignored: noIgnores });
    const readme = sample.find((file) => file.path === "README.md")!;
    expect(Buffer.byteLength(readme.text)).toBeLessThanOrEqual(
      INSTRUCTION_SAMPLE_CAPS.readme.bytes,
    );
    expect(sample.filter((file) => file.kind === "ci")).toHaveLength(
      INSTRUCTION_SAMPLE_CAPS.ci.files,
    );
    const total = sample.reduce((sum, file) => sum + Buffer.byteLength(file.text), 0);
    expect(total).toBeLessThanOrEqual(INSTRUCTION_SAMPLE_TOTAL_BYTES);
    // A cut file ends on a whole line.
    expect(readme.text.endsWith("Read me line.")).toBe(true);
  });

  it("finds the README even when a dot folder holds thousands of files", async () => {
    const files: Record<string, string> = { "README.md": "Run `make test` before a commit." };
    for (let index = 0; index < 3_000; index += 1) files[`.specweave/increments/${index}.md`] = "x";
    const root = await folder(files);
    const sample = await collectInstructionSample({ root, ignored: noIgnores });
    expect(sample.map((file) => file.path)).toEqual(["README.md"]);
  });

  it("skips secret-named, ignored, linked and excluded files", async () => {
    const root = await folder({
      "README.md": "Use pnpm.",
      ".env": "TOKEN=1",
      Makefile: "test:\n\tgo test ./...",
      "AGENTS.md": "",
      "CLAUDE.md": "- old rule",
    });
    const outside = await folder({ "notes.md": "private" });
    await NodeFSP.symlink(
      NodePath.join(outside, "notes.md"),
      NodePath.join(root, "CONTRIBUTING.md"),
    );
    const sample = await collectInstructionSample({
      root,
      ignored: async (paths) => new Set(paths.filter((path) => path === "Makefile")),
      exclude: ["AGENTS.md"],
    });
    expect(sample.map((file) => file.path).toSorted()).toEqual(["CLAUDE.md", "README.md"]);
  });

  it("does not follow a linked folder on the way to a probed folder", async () => {
    const root = await folder({ "README.md": "Use pnpm." });
    const outside = await folder({
      "workflows/ci.yml": "on: push",
      "rules/leak.md": "private",
      "CONTRIBUTING.md": "private",
    });
    await NodeFSP.symlink(outside, NodePath.join(root, ".github"));
    await NodeFSP.symlink(outside, NodePath.join(root, ".cursor"));
    const sample = await collectInstructionSample({ root, ignored: noIgnores });
    expect(sample.map((file) => file.path)).toEqual(["README.md"]);
  });

  it("keeps the cap when lines are left out, and skips bytes that are not text", async () => {
    const root = await folder({
      "README.md": "Use pnpm.",
      ".editorconfig": "token=x\n".repeat(128),
    });
    await NodeFSP.writeFile(NodePath.join(root, "Makefile"), Buffer.alloc(1_024, 0x80));
    const sample = await collectInstructionSample({ root, ignored: noIgnores });
    expect(sample.map((file) => file.path)).not.toContain("Makefile");
    for (const file of sample)
      expect(Buffer.byteLength(file.text)).toBeLessThanOrEqual(
        INSTRUCTION_SAMPLE_CAPS[file.kind].bytes,
      );
  });
});
