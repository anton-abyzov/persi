// @effect-diagnostics nodeBuiltinImport:off -- real instruction files in temporary folders.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  chooseInstructionFile,
  claudeOnlyImportsAgents,
  decodeInstructionBytes,
  encodeInstructionText,
  instructionFileHash,
  InstructionWriteRefused,
  readRootFile,
  resolveInstructionFile,
  writeInstructionFile,
} from "./InstructionFile.ts";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })));
});
const tempDir = async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "instruction-file-"));
  dirs.push(dir);
  return NodeFSP.realpath(dir);
};
const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (cause) {
    if (cause instanceof InstructionWriteRefused) return cause.refusal;
    throw cause;
  }
  return null;
};

describe("chooseInstructionFile", () => {
  it("edits AGENTS.md when it exists, even beside a CLAUDE.md", () => {
    expect(
      chooseInstructionFile({ agentsExists: true, claudeExists: true, claudeText: "# Rules" }),
    ).toEqual({ name: "AGENTS.md", reason: "agents_exists" });
  });
  it("creates AGENTS.md when neither file exists", () => {
    expect(
      chooseInstructionFile({ agentsExists: false, claudeExists: false, claudeText: null }),
    ).toEqual({ name: "AGENTS.md", reason: "none_exists" });
  });
  it("edits CLAUDE.md only when it is the sole file and does more than import AGENTS.md", () => {
    expect(
      chooseInstructionFile({
        agentsExists: false,
        claudeExists: true,
        claudeText: "- Run `make`",
      }),
    ).toEqual({ name: "CLAUDE.md", reason: "claude_only" });
  });
  it("edits AGENTS.md when CLAUDE.md only imports it", () => {
    expect(
      chooseInstructionFile({
        agentsExists: false,
        claudeExists: true,
        claudeText: "<!-- shared rules -->\n@AGENTS.md\n",
      }),
    ).toEqual({ name: "AGENTS.md", reason: "claude_imports_agents" });
    expect(claudeOnlyImportsAgents("@./AGENTS.md")).toBe(true);
    expect(claudeOnlyImportsAgents("@AGENTS.md\n- Also run tests")).toBe(false);
    expect(claudeOnlyImportsAgents("")).toBe(false);
  });
});

describe("byte order mark and line endings", () => {
  it("keeps a byte order mark and CRLF line endings through an edit", () => {
    const original = new TextEncoder().encode("\uFEFF# Rules\r\n- one\r\n");
    const decoded = decodeInstructionBytes(original)!;
    expect(decoded.text).toBe("# Rules\n- one\n");
    expect(decoded.shape).toEqual({ bom: true, crlf: true });
    const written = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      encodeInstructionText(`${decoded.text}- two\n`, decoded.shape),
    );
    expect(written).toBe("\uFEFF# Rules\r\n- one\r\n- two\r\n");
  });
  it("leaves a mixed file's line endings as the editor holds them", () => {
    const decoded = decodeInstructionBytes(new TextEncoder().encode("a\r\nb\nc"))!;
    expect(decoded.shape.crlf).toBe(false);
    expect(decoded.text).toBe("a\r\nb\nc");
  });
  it("refuses bytes that are not UTF-8 text", () => {
    expect(decodeInstructionBytes(new Uint8Array([0xff, 0xfe, 0x41]))).toBeNull();
    expect(decodeInstructionBytes(new Uint8Array([0x41, 0x00, 0x42]))).toBeNull();
  });
});

describe("writeInstructionFile", () => {
  it("creates AGENTS.md only when no file exists", async () => {
    const root = await tempDir();
    await writeInstructionFile({
      root,
      name: "AGENTS.md",
      contents: "- one\n",
      expectedHash: null,
    });
    expect(await NodeFSP.readFile(NodePath.join(root, "AGENTS.md"), "utf8")).toBe("- one\n");
    // A second create finds the file and refuses.
    expect(
      await refusal(
        writeInstructionFile({ root, name: "AGENTS.md", contents: "- two\n", expectedHash: null }),
      ),
    ).toBe("conflict");
  });

  it("rewrites only while the file still hashes to what was read", async () => {
    const root = await tempDir();
    const file = NodePath.join(root, "AGENTS.md");
    await NodeFSP.writeFile(file, "\uFEFF- one\r\n");
    const read = await resolveInstructionFile(root);
    if (read.state.kind !== "file") throw new Error("expected a file");
    // Someone else edits the file after the read.
    await NodeFSP.writeFile(file, "\uFEFF- changed\r\n");
    expect(
      await refusal(
        writeInstructionFile({
          root,
          name: "AGENTS.md",
          contents: "- mine\n",
          expectedHash: read.state.hash,
        }),
      ),
    ).toBe("conflict");
    expect(await NodeFSP.readFile(file, "utf8")).toBe("\uFEFF- changed\r\n");
    const fresh = await resolveInstructionFile(root);
    if (fresh.state.kind !== "file") throw new Error("expected a file");
    await writeInstructionFile({
      root,
      name: "AGENTS.md",
      contents: "- mine\n- two\n",
      expectedHash: fresh.state.hash,
    });
    expect(await NodeFSP.readFile(file, "utf8")).toBe("\uFEFF- mine\r\n- two\r\n");
    expect(fresh.state.hash).toBe(
      instructionFileHash(new TextEncoder().encode("\uFEFF- changed\r\n")),
    );
  });

  it("refuses a link that leaves the project folder, and a dangling one", async () => {
    const root = await tempDir();
    const outside = await tempDir();
    await NodeFSP.writeFile(NodePath.join(outside, "rules.md"), "- outside\n");
    await NodeFSP.symlink(NodePath.join(outside, "rules.md"), NodePath.join(root, "AGENTS.md"));
    const read = await resolveInstructionFile(root);
    expect(read.state).toEqual({ kind: "locked", lock: "link_outside" });
    expect(
      await refusal(
        writeInstructionFile({ root, name: "AGENTS.md", contents: "- x\n", expectedHash: null }),
      ),
    ).toBe("outside_project");
    expect(await NodeFSP.readFile(NodePath.join(outside, "rules.md"), "utf8")).toBe("- outside\n");

    const dangling = await tempDir();
    await NodeFSP.symlink(
      NodePath.join(outside, "missing.md"),
      NodePath.join(dangling, "AGENTS.md"),
    );
    expect(
      await refusal(
        writeInstructionFile({
          root: dangling,
          name: "AGENTS.md",
          contents: "- x\n",
          expectedHash: null,
        }),
      ),
    ).toBe("outside_project");
    await expect(NodeFSP.access(NodePath.join(outside, "missing.md"))).rejects.toThrow();
  });

  it("refuses a file reached through a linked folder that leaves the project", async () => {
    const root = await tempDir();
    const outside = await tempDir();
    await NodeFSP.writeFile(NodePath.join(outside, "CONTRIBUTING.md"), "private\n");
    await NodeFSP.symlink(outside, NodePath.join(root, "docs"));
    expect(await readRootFile(root, "docs/CONTRIBUTING.md")).toEqual({
      kind: "locked",
      lock: "link_outside",
    });
  });

  it("follows a link that stays inside the project folder", async () => {
    const root = await tempDir();
    await NodeFSP.mkdir(NodePath.join(root, "docs"));
    await NodeFSP.writeFile(NodePath.join(root, "docs", "agents.md"), "- inner\n");
    await NodeFSP.symlink("docs/agents.md", NodePath.join(root, "AGENTS.md"));
    const read = await resolveInstructionFile(root);
    if (read.state.kind !== "file") throw new Error("expected a file");
    await writeInstructionFile({
      root,
      name: "AGENTS.md",
      contents: "- edited\n",
      expectedHash: read.state.hash,
    });
    expect(await NodeFSP.readFile(NodePath.join(root, "docs", "agents.md"), "utf8")).toBe(
      "- edited\n",
    );
    expect((await NodeFSP.lstat(NodePath.join(root, "AGENTS.md"))).isSymbolicLink()).toBe(true);
  });

  it("refuses more than 512 KiB, on disk and in a save", async () => {
    const root = await tempDir();
    expect(
      await refusal(
        writeInstructionFile({
          root,
          name: "AGENTS.md",
          contents: "x".repeat(512 * 1024 + 1),
          expectedHash: null,
        }),
      ),
    ).toBe("too_large");
    await NodeFSP.writeFile(NodePath.join(root, "AGENTS.md"), "y".repeat(512 * 1024 + 1));
    expect((await resolveInstructionFile(root)).state).toEqual({
      kind: "locked",
      lock: "too_large",
    });
  });

  it("refuses to rewrite a file that is not UTF-8", async () => {
    const root = await tempDir();
    await NodeFSP.writeFile(NodePath.join(root, "AGENTS.md"), Buffer.from([0xff, 0xfe, 0x00]));
    expect(
      await refusal(
        writeInstructionFile({ root, name: "AGENTS.md", contents: "- x\n", expectedHash: "any" }),
      ),
    ).toBe("not_text");
  });

  it("writes CLAUDE.md when it is the only file, and refuses once AGENTS.md appears", async () => {
    const root = await tempDir();
    await NodeFSP.writeFile(NodePath.join(root, "CLAUDE.md"), "- Run `make test`\n");
    const read = await resolveInstructionFile(root);
    expect(read.name).toBe("CLAUDE.md");
    if (read.state.kind !== "file") throw new Error("expected a file");
    await NodeFSP.writeFile(NodePath.join(root, "AGENTS.md"), "- new\n");
    expect(
      await refusal(
        writeInstructionFile({
          root,
          name: "CLAUDE.md",
          contents: "- edited\n",
          expectedHash: read.state.hash,
        }),
      ),
    ).toBe("conflict");
  });
});
