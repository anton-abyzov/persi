// @effect-diagnostics nodeBuiltinImport:off -- Real files in a temporary folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { makeAccountProcessOutput } from "./accountProcessOutput.ts";

const dirs: Array<string> = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

describe("an account process's error output", () => {
  it("is redacted, capped with two older files, and its end is kept for the trace", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const home = NodePath.join(dir, "home", "someone");
    const filePath = NodePath.join(dir, "logs", "account-n2.stderr.log");
    const output = makeAccountProcessOutput({
      filePath,
      homeDir: home,
      limits: { maxBytes: 200, flushMs: 60_000 },
    });
    output.started(11);
    output.write(`opened ${home}/project/file.txt\n`);
    output.write("Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789\n");
    const tail = output.tail();
    expect(tail).toContain("opened");
    expect(tail).not.toContain(home);
    expect(tail).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
    expect(NodeFS.readFileSync(filePath, "utf8")).toContain("--- start pid=11");
    for (let line = 0; line < 40; line += 1) {
      output.write(`line ${line} ${"x".repeat(40)}\n`);
      output.tail();
    }
    const files = NodeFS.readdirSync(NodePath.dirname(filePath)).toSorted();
    expect(files).toEqual([
      "account-n2.stderr.log",
      "account-n2.stderr.log.1",
      "account-n2.stderr.log.2",
    ]);
    for (const file of files) {
      expect(NodeFS.statSync(NodePath.join(dir, "logs", file)).size).toBeLessThanOrEqual(200);
    }
  });

  it("redacts a token and keeps a character that arrive split across two batches", async () => {
    vi.useFakeTimers();
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account-n3.stderr.log");
    const output = makeAccountProcessOutput({ filePath, homeDir: null, limits: { flushMs: 10 } });
    const euro = Buffer.from("€");
    output.write(Buffer.concat([Buffer.from("cost "), euro.subarray(0, 1)]));
    output.write(
      Buffer.concat([euro.subarray(1), Buffer.from("\nAuthorization: Bearer abcdefghij")]),
    );
    await vi.advanceTimersByTimeAsync(20);
    output.write("klmnopqrstuvwxyz0123456789\n");
    await vi.advanceTimersByTimeAsync(20);
    output.flush();
    vi.useRealTimers();
    const text = NodeFS.readFileSync(filePath, "utf8");
    expect(text).toContain("cost €\n");
    expect(text).not.toContain("0123456789");
  });

  it("holds an unfinished line with no timer, so a token split by a long pause is redacted", async () => {
    vi.useFakeTimers();
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account-n4.stderr.log");
    const output = makeAccountProcessOutput({ filePath, homeDir: null, limits: { flushMs: 10 } });
    output.write("whole line\nkey sk-");
    await vi.advanceTimersByTimeAsync(20);
    expect(NodeFS.readFileSync(filePath, "utf8")).toBe("whole line\n");
    // Only a fragment is held: nothing wakes the app until more output or the exit.
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(NodeFS.readFileSync(filePath, "utf8")).toBe("whole line\n");
    output.write("syntheticexample123456\n");
    await vi.advanceTimersByTimeAsync(20);
    const tail = output.tail();
    vi.useRealTimers();
    const text = NodeFS.readFileSync(filePath, "utf8");
    expect(text).toContain("key <redacted-key>\n");
    expect(text).not.toContain("syntheticexample123456");
    expect(tail).toContain("<redacted-key>");
    expect(tail).not.toContain("syntheticexample123456");
  });

  it("writes a line that outgrows the memory limit as a cut fragment and hides its rest", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account-n5.stderr.log");
    const output = makeAccountProcessOutput({
      filePath,
      homeDir: null,
      limits: { flushMs: 60_000, pendingBytes: 64 },
    });
    output.write("before\nword word word Bearer abcdefghij");
    output.write("klmnopqrstuvwxyz0123456789 more");
    output.write(" and its end\nnext line\n");
    const tail = output.tail();
    const text = NodeFS.readFileSync(filePath, "utf8");
    for (const written of [text, tail]) {
      expect(written).toContain("before\n");
      expect(written).toContain("word word word Bearer [line cut]\nnext line");
      expect(written).not.toContain("abcdefghij");
      expect(written).not.toContain("0123456789");
      expect(written).not.toContain("its end");
    }
  });

  it("hides a line too long to redact whole, in the file and in the trace end", async () => {
    vi.useFakeTimers();
    try {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
      dirs.push(dir);
      const home = NodePath.join(dir, "home", "someone");
      const filePath = NodePath.join(dir, "account-n6.stderr.log");
      const output = makeAccountProcessOutput({ filePath, homeDir: home });
      // The token and the home path each straddle the end of one redaction read.
      output.write(`before\n${" ".repeat(8_189)}sk-`);
      await vi.advanceTimersByTimeAsync(1_000);
      output.write("syntheticexample123456\n");
      output.write(`${" ".repeat(8_192 - home.length + 4)}${home}/project\nlast\n`);
      const tail = output.tail();
      const text = NodeFS.readFileSync(filePath, "utf8");
      for (const written of [text, tail]) {
        expect(written).toContain("characters hidden]\nlast");
        expect(written).not.toContain("syntheticexample123456");
        expect(written).not.toContain("sk-");
        expect(written).not.toContain("someone");
      }
      expect(text).toContain("before\n[line of 8215 characters hidden]\n");
    } finally {
      vi.useRealTimers();
    }
  });

  it("hides a cut fragment that is too long to redact whole", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account-n7.stderr.log");
    const output = makeAccountProcessOutput({
      filePath,
      homeDir: null,
      limits: { flushMs: 60_000, pendingBytes: 9_000 },
    });
    output.write(`${" ".repeat(8_189)}sk-syntheticexample123456 word `);
    output.write(`${"x".repeat(2_000)} end\nnext line\n`);
    const tail = output.tail();
    const text = NodeFS.readFileSync(filePath, "utf8");
    for (const written of [text, tail]) {
      expect(written).toContain("characters hidden]\n");
      expect(written).toContain("next line");
      expect(written).not.toContain("syntheticexample123456");
      expect(written).not.toContain(" end");
    }
  });
  it("redacts a coloured credential, also one split across two writes", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account-n8.stderr.log");
    const output = makeAccountProcessOutput({
      filePath,
      homeDir: null,
      limits: { flushMs: 60_000 },
    });
    output.write("\u001B[31msk-syntheticexample123456\u001B[0m\n");
    output.write("\u001B[1mAuthorization: \u001B[33mBearer abcdefghijklmnop");
    output.write("qrstuvwxyz0123456789\u001B[0m\n\u001B[32mAKIAIOSFODNN7EXAMPLE\u001B[0m\nlast\n");
    const tail = output.tail();
    const text = NodeFS.readFileSync(filePath, "utf8");
    for (const written of [text, tail]) {
      expect(written).toContain("last");
      expect(written).not.toContain("syntheticexample123456");
      expect(written).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
      expect(written).not.toContain("AKIAIOSFODNN7EXAMPLE");
      expect(written).not.toContain("[31m");
    }
  });

  it("keeps a restarted process's lines apart from the late end of the one before", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account-n9.stderr.log");
    const output = makeAccountProcessOutput({
      filePath,
      homeDir: null,
      limits: { flushMs: 60_000 },
    });
    const first = output.started(1);
    first.write("first is ending Bearer abcdefghij");
    const second = output.started(2);
    second.write("sk-");
    // The first process's pipe closes late, and something still holding it writes on.
    first.write("klmnopqrstuvwxyz0123456789\n");
    first.close();
    first.write("after the close sk-latesyntheticexample1234\n");
    first.flush();
    second.write("syntheticexample123456\nsecond goes on\n");
    const tail = second.tail();
    const text = NodeFS.readFileSync(filePath, "utf8");
    expect(text).toContain("--- start pid=1");
    expect(text).toContain("--- start pid=2");
    expect(text).toContain("first is ending");
    expect(tail).not.toContain("first is ending");
    for (const written of [text, tail]) {
      expect(written).toContain("second goes on");
      expect(written).not.toContain("syntheticexample123456");
      expect(written).not.toContain("abcdefghij");
      expect(written).not.toContain("0123456789");
      expect(written).not.toContain("after the close");
    }
  });
  it("hides a redrawn line that holds a credential and keeps the lines after a title", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account-n10.stderr.log");
    const output = makeAccountProcessOutput({
      filePath,
      homeDir: null,
      limits: { flushMs: 60_000 },
    });
    // The cursor goes back to the first column: the key starts a word, or continues one.
    output.write("loading\u001B[2K\u001B[1G\u001B[31msk-syntheticexample123456\u001B[0m\n");
    output.write("loading\u001B[2K\u001B[1GBearer abcdefghijklmnopqr\n");
    output.write("sk-synthetic\u001B[Kexample123456\rdone\r\n");
    output.write("progress 1\u001B[2K\u001B[1Gprogress 2\r\n");
    // A title takes no column, between an erase that starts a word and the rest of it.
    output.write("loading\u001B[2K\u001B[1GBea\u001B]0;status\u0007rer abcdefghijklmnopqr\n");
    output.write("loading\rsk-\u001B[?25lsyntheticexample123456\u001B[?25h\n");
    output.write("before\n\u001B]0;complete title\u009C\nafter the title\n");
    output.write("\u001B]0;a title that never ends\nfatal: final failure");
    const tail = output.tail();
    const text = NodeFS.readFileSync(filePath, "utf8");
    for (const written of [text, tail]) {
      expect(written).not.toContain("syntheticexample123456");
      expect(written).not.toContain("sk-synthetic");
      expect(written).not.toContain("example123456");
      expect(written).not.toContain("abcdefghijklmnopqr");
      expect(written).not.toContain("\u001B");
      expect(written).not.toContain("rer ");
      expect(written).not.toContain("progress");
      const hidden = "[line with terminal control codes hidden]\n";
      expect(written).toContain(`before\n${hidden}after the title\n${hidden}fatal: final failure`);
    }
  });
  it("ends one process's unfinished last line before the next one's mark and lines", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account-n11.stderr.log");
    const output = makeAccountProcessOutput({
      filePath,
      homeDir: null,
      limits: { flushMs: 60_000 },
    });
    const first = output.started(1);
    first.write("old fatal");
    const second = output.started(2);
    second.write("new fatal\n");
    first.close();
    second.close();
    const third = output.started(3);
    third.write("third fatal");
    expect(third.tail()).toBe("third fatal");
    output.started(4);
    const lines = NodeFS.readFileSync(filePath, "utf8").split("\n");
    expect(lines).toContain("old fatal");
    expect(lines).toContain("new fatal");
    expect(lines).toContain("third fatal");
    expect(lines.filter((line) => line.startsWith("--- start pid="))).toHaveLength(4);
  });
  it("hides a coloured line whole and redacts a scheme padded to a column", async () => {
    vi.useFakeTimers();
    try {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
      dirs.push(dir);
      const filePath = NodePath.join(dir, "account-n12.stderr.log");
      const output = makeAccountProcessOutput({ filePath, homeDir: null });
      const first = output.started(1);
      // A colour change between a label and a key leaves no word boundary once removed.
      first.write("error\u001B[");
      await vi.advanceTimersByTimeAsync(1_000);
      output.started(2).close();
      first.write("31msk-syntheticexample123456\u001B[0m\n");
      first.write("request\u001B[32mBea\u001B[33mrer abcdefghijklmnopqr\u001B[0m\n");
      first.write(`eight Bearer${" ".repeat(8)}abcdefghijklmnopqr\n`);
      first.write(`nine Bearer${" ".repeat(4)}`);
      await vi.advanceTimersByTimeAsync(1_000);
      first.write(`${" ".repeat(5)}abcdefghijklmnopqr\n`);
      first.write(`tabs token${"\t".repeat(9)}abcdefghijklmnopqr\nlast\n`);
      const tail = first.tail();
      const text = NodeFS.readFileSync(filePath, "utf8");
      for (const written of [text, tail]) {
        expect(written).not.toContain("syntheticexample123456");
        expect(written).not.toContain("abcdefghijklmnopqr");
        expect(written).not.toContain("request");
        expect(written).toContain("eight Bearer <redacted>\n");
        expect(written).toContain("nine Bearer <redacted>\n");
        expect(written).toContain("tabs token <redacted>\nlast");
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
