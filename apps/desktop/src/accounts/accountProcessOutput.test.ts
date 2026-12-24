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

  it("holds an unfinished line without polling, then writes it once the process goes quiet", async () => {
    vi.useFakeTimers();
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account-n4.stderr.log");
    const output = makeAccountProcessOutput({
      filePath,
      homeDir: null,
      limits: { flushMs: 10, idleFlushMs: 1_000 },
    });
    output.write("whole line\nhalf a line");
    await vi.advanceTimersByTimeAsync(20);
    expect(NodeFS.readFileSync(filePath, "utf8")).toBe("whole line\n");
    // Only the idle deadline is left, not a 10 ms timer that keeps re-arming.
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(NodeFS.readFileSync(filePath, "utf8")).toBe("whole line\nhalf a line");
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});
