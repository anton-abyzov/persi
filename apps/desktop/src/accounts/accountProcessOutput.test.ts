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

  it("replaces a line that outgrows the memory limit with a mark and hides its rest", () => {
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
      expect(written).toContain("before\n[line cut]\nnext line");
      expect(written).not.toContain("word");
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
      expect(text).toContain("before\n[line of 8214 characters hidden]\n");
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes nothing of a long cut line", () => {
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
      expect(written).toContain("[line cut]\n");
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
  it("redacts each line by itself, so a heading never takes the next line's name", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account-n13.stderr.log");
    const output = makeAccountProcessOutput({
      filePath,
      homeDir: null,
      limits: { flushMs: 60_000 },
    });
    output.write("Error refreshing token:\nCookie: sid=synthetic_sid_99; csrf=synthetic_csrf_99\n");
    output.write('Error refreshing token:\n  "api_key": "synthetic_key_value_99"\n');
    output.write("missing password=\nsecret = synthetic_pw_value_99\n\nlast\n");
    const tail = output.tail();
    const text = NodeFS.readFileSync(filePath, "utf8");
    for (const written of [text, tail]) {
      expect(written).toContain("Error refreshing token:\n");
      expect(written).toContain("\n\nlast");
      expect(written).not.toContain("synthetic_sid_99");
      expect(written).not.toContain("synthetic_csrf_99");
      expect(written).not.toContain("synthetic_key_value_99");
      expect(written).not.toContain("synthetic_pw_value_99");
    }
  });

  it("writes whole lines before a cut, and nothing of a quoted value that is cut", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account-n14.stderr.log");
    const output = makeAccountProcessOutput({
      filePath,
      homeDir: null,
      limits: { flushMs: 60_000, pendingBytes: 400 },
    });
    // Whole lines fill the limit; the short unfinished line after them is not cut.
    output.write("ok line\n".repeat(40));
    output.write('{"Cookie":"sid=alpha12345678; csrf=beta987654321; x=1');
    output.write(`23"}\n${"y".repeat(120)}\n`);
    // One line that itself outgrows the limit, cut inside a quoted value.
    output.write(`{"password":"firstword secondsecret999 ${"a".repeat(300)}`);
    output.write("a".repeat(200));
    output.write('aaaaaaa"}\nafter the cut\n');
    // The rest of a cut line stays hidden across a flush of the open stream.
    output.write(`Authorization: Bearer ${"b".repeat(300)}`);
    output.write("b".repeat(200));
    output.flush();
    output.write("LEAKED_TAIL_12345\nlast\n");
    const tail = output.tail();
    const text = NodeFS.readFileSync(filePath, "utf8");
    expect(text).toContain('{"Cookie":<redacted>}\n');
    for (const written of [text, tail]) {
      expect(written).toContain("[line cut]\nafter the cut\n");
      expect(written).toContain("last");
      expect(written).not.toContain("beta987654321");
      expect(written).not.toContain("secondsecret999");
      expect(written).not.toContain("firstword");
      expect(written).not.toContain("LEAKED_TAIL_12345");
      expect(written).not.toContain("bbbb");
    }
  });
  it("hides an unfinished quoted value at exit and a value on the line after its name", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account-n15.stderr.log");
    const output = makeAccountProcessOutput({ filePath, homeDir: null });
    const first = output.started(1);
    first.write('Caused by:\n    at start (main.js:1:1)\n{"api_key":\n');
    // The value arrives in a later write than its name.
    first.flush();
    first.write('  "synthetic_value_99"}\nstill shown\n');
    // The process ends inside a quoted value.
    first.write('{"password":"firstword secondsecret999');
    first.close();
    const tail = first.tail();
    const text = NodeFS.readFileSync(filePath, "utf8");
    for (const written of [text, tail]) {
      expect(written).toContain("Caused by:\n    at start (main.js:1:1)\n");
      expect(written).toContain("[line after a field name hidden]\nstill shown\n");
      expect(written).toContain("still shown\n[line with an unclosed quote hidden]");
      expect(written).not.toContain("synthetic_value_99");
      expect(written).not.toContain("firstword");
      expect(written).not.toContain("secondsecret999");
    }
  });

  it("keeps split fields private across blank lines, hidden lines and flushes", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account.stderr.log");
    const stream = makeAccountProcessOutput({ filePath, homeDir: null }).started(1);
    stream.write('{"api_key"\n');
    stream.flush();
    stream.write('  : "split_value_99"}\n{"password"\n  :\n\n');
    stream.flush();
    stream.write(' "delayed_value_99"}\n');
    stream.write('\u001b[31m"api_key":\u001b[0m\n "coloured_value_99"\n');
    stream.write(" ".repeat(8_192) + '"api_key":\n "long_value_99"\n');
    stream.write('probevalue1234567 "api_key":\n  \u001b[0m\n "next_value_99"\n');
    stream.write("can't start the worker\n");
    stream.close();
    for (const written of [NodeFS.readFileSync(filePath, "utf8"), stream.tail()]) {
      expect(written).not.toContain("_value_99");
      expect(written).toContain("can't start the worker");
    }
  });

  it("remembers a field at the end of a discarded line, even across a cut", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account.stderr.log");
    const stream = makeAccountProcessOutput({
      filePath,
      homeDir: null,
      limits: { pendingBytes: 64 },
    }).started(1);
    stream.write("x".repeat(58) + ' "api_');
    stream.write('key":   ');
    stream.flush();
    stream.write('\n  "cut_value_99"\n');
    stream.write("x".repeat(100) + ' "api_key":\n');
    stream.write('\n  "dropped_value_99"\n');
    stream.write("x".repeat(55) + ' "token":');
    stream.write('"first\nmultiline_value_99\nend"\n');
    stream.write("x".repeat(41) + " Authorization: Bea");
    stream.write("rer\nscheme_value_99\nnormal error\n");
    stream.close();
    for (const written of [NodeFS.readFileSync(filePath, "utf8"), stream.tail()]) {
      expect(written).not.toContain("_value_99");
      expect(written).toContain("normal error");
    }
  });

  it.each([
    ['password="'.padEnd(63, "a") + "\\", '"x\nprivate_marker99\nend"\nlast\n'],
    ['password="'.padEnd(64, "a") + "\n", 'one\nprivate_marker99\nend"\nlast\n'],
    ["loading\u001b[2K\u001b[1GBearer\n", "private_marker99\nlast\n"],
    ["password=\u001b[31m'first\n", "one\nprivate_marker99'\nlast\n"],
    ["Bearer\u0007\n", "private_marker99\nlast\n"],
    ["password=".padStart(61, " ") + "\u001b[3", "1m'first\none\nprivate_marker99'\nlast\n"],
    ["password=\u001b[31m'first".padEnd(64, "x") + "\n", "one\nprivate_marker99'\nlast\n"],
  ])("preserves quoting and scheme context across discarded output (%#)", (first, second) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account.stderr.log");
    const stream = makeAccountProcessOutput({
      filePath,
      homeDir: null,
      limits: { pendingBytes: 64 },
    }).started(1);
    stream.write(first);
    stream.write(second);
    stream.close();
    for (const written of [NodeFS.readFileSync(filePath, "utf8"), stream.tail()]) {
      expect(written).not.toContain("private_marker99");
      expect(written).toContain("last");
    }
  });

  it("protects fields outside the shared redactor's space and length limits", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account.stderr.log");
    const stream = makeAccountProcessOutput({ filePath, homeDir: null }).started(1);
    stream.write("password         = padded_value_99\n");
    stream.write("Bearer\u00a0scheme_value_99\n");
    stream.write("Cookie: a=" + "a ".repeat(2_001) + "sid=long_value_99\n");
    stream.write("still running\n");
    stream.close();
    for (const written of [NodeFS.readFileSync(filePath, "utf8"), stream.tail()]) {
      expect(written).not.toContain("_value_99");
      expect(written).toContain("still running");
    }
  });

  it.each([
    '{"password":"firstword \\"secondsecret999',
    '{"password":"firstword \\"secondsecret999\\" more"}',
    "password='firstword secondsecret999",
    "password='firstword \\'secondsecret999",
    '{"password":"firstword\nsecondsecret999"}',
  ])("hides ambiguous quoted output at exit (%#)", (line) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account.stderr.log");
    const stream = makeAccountProcessOutput({ filePath, homeDir: null }).started(1);
    stream.write("startup failed\n" + line);
    stream.close();
    for (const written of [NodeFS.readFileSync(filePath, "utf8"), stream.tail()]) {
      expect(written).toContain("startup failed");
      expect(written).not.toContain("firstword");
      expect(written).not.toContain("secondsecret999");
    }
  });

  it("keeps the files within their size when markers outgrow what was read", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account-n16.stderr.log");
    const maxBytes = 64 * 1024;
    const output = makeAccountProcessOutput({
      filePath,
      homeDir: null,
      limits: { maxBytes, flushMs: 60_000 },
    });
    // Three bytes a line in, a marker of 42 a line out.
    for (let batch = 0; batch < 8; batch += 1) output.write("\u001BX\n".repeat(8_192));
    output.flush();
    const files = NodeFS.readdirSync(dir);
    expect(files.length).toBeGreaterThan(1);
    for (const file of files) {
      expect(NodeFS.statSync(NodePath.join(dir, file)).size).toBeLessThanOrEqual(maxBytes);
    }
  });
  it("hides a value continued on the next lines after a backslash or a block marker", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account-continued.stderr.log");
    const output = makeAccountProcessOutput({
      filePath,
      homeDir: null,
      limits: { flushMs: 60_000 },
    });
    output.write("token = \\\nbackslash_secret99\nshown after one\n");
    // The continued value is itself continued, across a flush of the open stream.
    output.write("export API_KEY=\\\n  first_part_secret98\\\n");
    output.flush();
    output.write("  second_part_secret97\nshown after two\n");
    output.write(
      "config:\n  password: |\n    yaml_secret99\n\n    yaml_more_secret96\n  user: someone\n",
    );
    output.write("secret: >-\n  folded_secret95\nshown after four\n");
    // A comment, a tag or an anchor at the marker, the marker on its own line, a coloured name.
    output.write("password: | # note\n  commented_secret94\nshown after five\n");
    output.write("secret: !vault |\n  vault_secret93\n  vault_more_secret92\nshown after six\n");
    output.write("password: &pw |\n  anchored_secret91\nshown after seven\n");
    output.write("password:\n  |\n    own_line_secret90\nshown after eight\n");
    output.write("\u001b[33mpassword\u001b[0m: |\n  coloured_secret89\n  coloured_more_secret88\n");
    output.write("shown after nine\n");
    // Not a private name, and a path that ends in a backslash: both stay readable.
    output.write("description: |\n  plain words\nfolder = C:\\work\\\nplain next line\n");
    // A private word that names nothing, a command that goes on, an empty block, a hash arrow.
    output.write("Loading tokenizer from C:\\models\\\nserver on port 3000\n");
    output.write("Session dir: C:\\a\\\nCopying C:\\b\\\ncopied both\n");
    output.write("Running: app --session=abc \\\n  --port 3001 \\\n  --verbose\n");
    output.write("Note: tokens are escaped with \\\nordinary sentence\n");
    output.write("password: |\nnext: visible\n");
    output.write("{:session =>\n  {:id=>1}}\n");
    const tail = output.tail();
    const text = NodeFS.readFileSync(filePath, "utf8");
    for (const written of [text, tail]) {
      for (const secret of [
        "backslash_secret99",
        "first_part_secret98",
        "second_part_secret97",
        "yaml_secret99",
        "yaml_more_secret96",
        "folded_secret95",
        "commented_secret94",
        "vault_secret93",
        "vault_more_secret92",
        "anchored_secret91",
        "own_line_secret90",
        "coloured_secret89",
        "coloured_more_secret88",
        "abc",
      ]) {
        expect(written).not.toContain(secret);
      }
      expect(written).toContain("[line after a field name hidden]\nshown after one\n");
      expect(written).toContain("[line after a field name hidden]\nshown after two\n");
      expect(written).toContain("  user: someone\n");
      expect(written).toContain("shown after four\n");
      expect(written).toContain("  plain words\n");
      expect(written).toContain("plain next line");
      for (const shown of ["five", "six", "seven", "eight", "nine"]) {
        expect(written).toContain(`[line after a field name hidden]\nshown after ${shown}\n`);
      }
      for (const shown of [
        "server on port 3000\n",
        "Copying C:\\b\\\ncopied both\n",
        "  --port 3001 \\\n  --verbose\n",
        "ordinary sentence\n",
        "next: visible\n",
        "  {:id=>1}}",
      ]) {
        expect(written).toContain(shown);
      }
    }
  });
  it("hides a block value when a logger labels every line of it", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account-labelled.stderr.log");
    const output = makeAccountProcessOutput({
      filePath,
      homeDir: null,
      limits: { flushMs: 60_000 },
    });
    // The value at the name's own column, deeper, and after a blank labelled line.
    output.write("ERR password: |\nERR labelled_secret87\nERR   deeper_secret86\nERR\n");
    output.write("ERR again_secret85\nERR user: someone\nERR shown after one\n");
    // A time that differs on every line is the same label.
    output.write(
      "2026-01-02T03:04:05Z [api] secret: >-\n2026-01-02T03:04:06Z [api] timed_secret84\n",
    );
    output.write("2026-01-02T03:04:07Z [api] level: info\n");
    // An empty labelled block, and a line without the label, end the block at once.
    output.write("ERR token: |\nERR next: visible\n");
    output.write("ERR api_key: |\nERR unlabelled_secret83\nplain line\nERR shown after two\n");
    const tail = output.tail();
    const text = NodeFS.readFileSync(filePath, "utf8");
    for (const written of [text, tail]) {
      for (const secret of [
        "labelled_secret87",
        "deeper_secret86",
        "again_secret85",
        "timed_secret84",
        "unlabelled_secret83",
      ]) {
        expect(written).not.toContain(secret);
      }
      for (const shown of [
        "ERR user: someone\nERR shown after one\n",
        "2026-01-02T03:04:07Z [api] level: info\n",
        "ERR next: visible\n",
        "plain line\nERR shown after two",
      ]) {
        expect(written).toContain(shown);
      }
    }
  });

  it("hides a block value when a flush split the line that names it", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const marker = "  api_key: !vault | # kept";
    // Every place a flush of the open stream can fall, inside the name and the marker too.
    for (let at = 0; at <= marker.length; at += 1) {
      const filePath = NodePath.join(dir, `account-split-${at}.stderr.log`);
      const output = makeAccountProcessOutput({
        filePath,
        homeDir: null,
        limits: { flushMs: 60_000 },
      });
      output.write(marker.slice(0, at));
      output.flush();
      output.write(
        `${marker.slice(at)}\n    split_secret82\n    split_more_secret81\n  user: someone\n`,
      );
      const tail = output.tail();
      const text = NodeFS.readFileSync(filePath, "utf8");
      for (const written of [text, tail]) {
        expect(written).not.toContain("split_secret82");
        expect(written).not.toContain("split_more_secret81");
        expect(written).toContain("  user: someone");
      }
    }
  });

  it("hides the value after a name on a line that was cut or dropped", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const cases: ReadonlyArray<readonly [ReadonlyArray<string>, ReadonlyArray<string>]> = [
      // A line that outgrew the limit is cut, and its end names a block.
      [
        [
          "a".repeat(30),
          "bbbb password: |",
          "\n  cut_secret80\n",
          "  cut_more_secret79\n",
          "shown\n",
        ],
        ["cut_secret80", "cut_more_secret79"],
      ],
      // The cut line arrives in pieces that end in a blank.
      [
        ["a".repeat(30), "bbbb password: ", "|\n", "  cut_piece_secret73\n", "shown\n"],
        ["cut_piece_secret73"],
      ],
      // The same, with a value continued after a backslash.
      [
        ["a".repeat(30), "bbbb token = \\", "\n  cut_continued_secret78\n", "shown\n"],
        ["cut_continued_secret78"],
      ],
      // A chunk too large to keep is dropped whole, and its last line names a block.
      [
        [
          `${"x".repeat(50)} password: |\n`,
          "  dropped_secret77\n",
          "  dropped_more_secret76\n",
          "shown\n",
        ],
        ["dropped_secret77", "dropped_more_secret76"],
      ],
      // The dropped chunk ends inside the line that names the block.
      [
        [
          `${"x".repeat(50)}\n  secret:`,
          " >-\n",
          "    dropped_open_secret75\n",
          "    dropped_open_more74\n",
          "shown\n",
        ],
        ["dropped_open_secret75", "dropped_open_more74"],
      ],
    ];
    cases.forEach(([chunks, secrets], index) => {
      const filePath = NodePath.join(dir, `account-cut-${index}.stderr.log`);
      const output = makeAccountProcessOutput({
        filePath,
        homeDir: null,
        limits: { flushMs: 60_000, pendingBytes: 40 },
      });
      for (const chunk of chunks) output.write(chunk);
      const tail = output.tail();
      const text = NodeFS.readFileSync(filePath, "utf8");
      for (const written of [text, tail]) {
        for (const secret of secrets) expect(written).not.toContain(secret);
        expect(written).toContain("shown");
      }
    });
  });

  // Each case: what is written (FLUSH is a flush of the open stream), what must stay
  // out of the log, and what must stay readable in it.
  const FLUSH = Symbol("flush");
  type Step = string | typeof FLUSH;
  const hidesAndShows: ReadonlyArray<{
    readonly name: string;
    readonly steps: ReadonlyArray<Step>;
    readonly pendingBytes?: number;
    readonly hidden: ReadonlyArray<string>;
    readonly shown: ReadonlyArray<string>;
  }> = [
    {
      name: "a block line split by a flush",
      steps: [
        "password: |\n  first_half_",
        FLUSH,
        "second_half_s71\n  third_line_s70\nuser: visible\n",
      ],
      hidden: ["second_half_s71", "third_line_s70"],
      shown: ["user: visible"],
    },
    {
      name: "a labelled block line split by a flush",
      steps: [
        "ERR password: |\nERR first_half_",
        FLUSH,
        "second_half_s69\nERR third_line_s68\nERR user: visible\n",
      ],
      hidden: ["second_half_s69", "third_line_s68"],
      shown: ["ERR user: visible"],
    },
    {
      name: "a block line split by a flush inside its indent",
      steps: ["password: |\n  ", FLUSH, "after_spaces_s67\n  second_s66\nuser: visible\n"],
      hidden: ["after_spaces_s67", "second_s66"],
      shown: ["user: visible"],
    },
    {
      name: "a labelled block marker followed by a blank",
      steps: ["ERR password: | \nERR trailing_blank_s65\nERR user: visible\n"],
      hidden: ["trailing_blank_s65"],
      shown: ["ERR user: visible"],
    },
    {
      name: "a timed block marker followed by a blank",
      steps: [
        "2026-01-02T03:04:05Z [api] secret: >- \n2026-01-02T03:04:06Z [api] timed_blank_s64\n2026-01-02T03:04:07Z [api] level: info\n",
      ],
      hidden: ["timed_blank_s64"],
      shown: ["[api] level: info"],
    },
    {
      name: "a cut line longer than what is kept of it, with blanks inside",
      pendingBytes: 550,
      steps: [
        `${"a".repeat(100)}    ${"b".repeat(400)}`,
        `${"b".repeat(97)} password: |\n`,
        "  long_cut_s63\n",
        "  long_cut_more_s62\n",
        "shown\n",
      ],
      hidden: ["long_cut_s63", "long_cut_more_s62"],
      shown: ["shown"],
    },
    {
      name: "a dropped line longer than what is kept of it, with blanks inside",
      pendingBytes: 40,
      steps: [
        `${"a".repeat(100)}    ${"b".repeat(497)} password: |\n`,
        "  long_drop_s61\n",
        "  long_drop_more_s60\n",
        "shown\n",
      ],
      hidden: ["long_drop_s61", "long_drop_more_s60"],
      shown: ["shown"],
    },
    {
      name: "a dropped line too long to read, ending in a block marker",
      pendingBytes: 4_096,
      steps: [
        `first\n${"c".repeat(9_000)} password: |\n`,
        "  huge_drop_s59\n",
        "  huge_drop_more_s58\n",
        "shown\n",
      ],
      hidden: ["huge_drop_s59", "huge_drop_more_s58"],
      shown: ["shown"],
    },
    {
      name: "a continued value with a blank before its backslash",
      steps: ["token = \\\n  first_part \\\n  blank_backslash_s57\nshown\n"],
      hidden: ["first_part", "blank_backslash_s57"],
      shown: ["shown"],
    },
    {
      name: "a continued value line that is only a backslash",
      steps: ["token = \\\n  \\\n  lone_backslash_s56\nshown\n"],
      hidden: ["lone_backslash_s56"],
      shown: ["shown"],
    },
    {
      name: "a value on the same line that is continued",
      steps: ["export API_KEY=abc\\\n  same_line_rest_s55\nshown\n"],
      hidden: ["same_line_rest_s55"],
      shown: ["shown"],
    },
    {
      name: "a scheme continued with a backslash",
      steps: ["Authorization: Bearer \\\n  scheme_value_s54\nshown\n"],
      hidden: ["scheme_value_s54"],
      shown: ["shown"],
    },
    {
      name: "a marker on its own line split by a flush",
      steps: [
        "password:\n  |",
        FLUSH,
        "-\n    bare_split_s53\n    bare_split_more_s52\nuser: visible\n",
      ],
      hidden: ["bare_split_s53", "bare_split_more_s52"],
      shown: ["user: visible"],
    },
    {
      name: "a tagged marker on its own line split by a flush",
      steps: [
        "password:\n  !vault",
        FLUSH,
        " |\n    tag_split_s51\n    tag_split_more_s50\nuser: visible\n",
      ],
      hidden: ["tag_split_s51", "tag_split_more_s50"],
      shown: ["user: visible"],
    },
    {
      name: "a continued value split by a flush before its backslash",
      steps: ["token = \\\n  first_part", FLUSH, "\\\n  split_continued_s49\nshown\n"],
      hidden: ["split_continued_s49"],
      shown: ["shown"],
    },
    {
      name: "a labelled list item",
      steps: [
        "ERR - password: |\nERR   list_item_s48\nERR   list_item_more_s47\nERR - user: visible\n",
      ],
      hidden: ["list_item_s48", "list_item_more_s47"],
      shown: ["ERR - user: visible"],
    },
    {
      name: "a cut marker on its own line",
      pendingBytes: 40,
      steps: [
        "password:\n",
        "  !very_long_vault_tag_name_0123456789",
        "_extra |\n",
        "  cut_bare_s46\n",
        "  cut_bare_more_s45\n",
        "shown\n",
      ],
      hidden: ["cut_bare_s46", "cut_bare_more_s45"],
      shown: ["shown"],
    },
    {
      name: "a dropped chunk that ends in a blank line after the marker",
      pendingBytes: 40,
      steps: [
        `${"x".repeat(50)} password: |\n\n`,
        "  after_blank_s44\n",
        "  after_blank_more_s43\n",
        "shown\n",
      ],
      hidden: ["after_blank_s44", "after_blank_more_s43"],
      shown: ["shown"],
    },
    {
      name: "a dropped chunk that holds the marker and the first block line",
      pendingBytes: 40,
      steps: [
        `${"x".repeat(50)}\npassword: |\n  inside_drop_s42\n`,
        "  after_drop_s41\n",
        "  after_drop_more_s40\n",
        "shown\n",
      ],
      hidden: ["inside_drop_s42", "after_drop_s41", "after_drop_more_s40"],
      shown: ["shown"],
    },
    {
      name: "a block value between its name and a deeper marker",
      steps: ["password:\n  |\n shallow_s39\n shallow_more_s38\nuser: visible\n"],
      hidden: ["shallow_s39", "shallow_more_s38"],
      shown: ["user: visible"],
    },
    {
      name: "a comparison that is not a block marker, under a label",
      steps: ["ERR active_sessions: >0\nERR server listening on port 3000\nERR health check ok\n"],
      hidden: [],
      shown: ["ERR server listening on port 3000\nERR health check ok"],
    },
    {
      name: "a comparison that is not a block marker, indented",
      steps: ["  max_tokens: >32\n    model: sonnet\n    temperature: 0.2\n"],
      hidden: [],
      shown: ["    model: sonnet\n    temperature: 0.2"],
    },
    {
      name: "a longer word that starts like the label",
      steps: [
        "ERR password: |\nERR label_word_s37\nERROR connection failed\nERRNO 2 missing file\n",
      ],
      hidden: ["label_word_s37"],
      shown: ["ERROR connection failed\nERRNO 2 missing file"],
    },
    {
      name: "a labelled line left of the name",
      steps: [
        "ERR   password: |\nERR     dedent_s36\nERR server ready on port 3000\nERR listening\n",
      ],
      hidden: ["dedent_s36"],
      shown: ["ERR server ready on port 3000\nERR listening"],
    },
    {
      name: "a cut line that ends the block",
      pendingBytes: 40,
      steps: [
        "  password: |\n    block_then_cut_s35\n",
        "ordinary_line_at_indent_0_",
        "rest_of_ordinary_line\n",
        "    ordinary_after_1\n",
        "    ordinary_after_2\n",
      ],
      hidden: ["block_then_cut_s35"],
      shown: ["    ordinary_after_1\n    ordinary_after_2"],
    },
    {
      name: "a flush right after what only looked like a marker",
      steps: [
        "  api_key: |",
        FLUSH,
        "   not_a_comment\n    ordinary_indented_1\n    ordinary_indented_2\n",
      ],
      hidden: [],
      shown: ["    ordinary_indented_1\n    ordinary_indented_2"],
    },
    {
      name: "a block that a large dropped chunk goes on with",
      steps: [
        "password: |\n",
        `  ${"k".repeat(98)}\n`.repeat(3_000),
        "  after_large_s34\n  after_large_more_s33\nuser: visible\n",
      ],
      hidden: ["after_large_s34", "after_large_more_s33"],
      shown: ["user: visible"],
    },
    {
      name: "a block that starts in a large dropped chunk",
      steps: [
        `password: |\n${`  ${"k".repeat(98)}\n`.repeat(3_000)}`,
        "  in_large_s32\n  in_large_more_s31\nuser: visible\n",
      ],
      hidden: ["in_large_s32", "in_large_more_s31"],
      shown: ["user: visible"],
    },
    {
      name: "a long dropped line that names a block, then a blank line",
      pendingBytes: 4_096,
      steps: [
        `${"a".repeat(9_000)} password: |\n\n`,
        "  long_blank_s30\n  long_blank_more_s29\nshown\n",
      ],
      hidden: ["long_blank_s30", "long_blank_more_s29"],
      shown: ["shown"],
    },
    {
      name: "a long dropped line that names a block, then a block line",
      pendingBytes: 4_096,
      steps: [
        `${"a".repeat(9_000)} password: |\n  in_drop_s28\n`,
        "  long_line_s27\n  long_line_more_s26\nshown\n",
      ],
      hidden: ["in_drop_s28", "long_line_s27", "long_line_more_s26"],
      shown: ["shown"],
    },
    {
      name: "an escaped quote split by a flush inside a quoted value",
      steps: [
        'secret = "hello\\',
        FLUSH,
        '" quoted_split_s25\nquoted_split_more_s24\n"\nordinary after the quote\n',
      ],
      hidden: ["quoted_split_s25", "quoted_split_more_s24"],
      shown: ["ordinary after the quote"],
    },
    {
      name: "an escaped quote split by a flush outside a quoted value",
      steps: ["msg = \\", FLUSH, '"after_escaped_quote\nordinary line 1\nordinary line 2\n'],
      hidden: [],
      shown: ["ordinary line 1\nordinary line 2"],
    },
    {
      name: "a line of only control codes inside a block",
      steps: [
        "password: |\n  codes_s23\n\u001b[0m\n  codes_more_s22\n  codes_last_s21\nuser: visible\n",
      ],
      hidden: ["codes_s23", "codes_more_s22", "codes_last_s21"],
      shown: ["user: visible"],
    },
    {
      name: "a line of only control codes inside a labelled block",
      steps: [
        "ERR password: |\nERR label_codes_s20\n\u001b[0m\nERR label_codes_more_s19\nERR user: visible\n",
      ],
      hidden: ["label_codes_s20", "label_codes_more_s19"],
      shown: ["ERR user: visible"],
    },
    {
      name: "a control code split by a flush at the start of a block line",
      steps: [
        "  password: |\n\u001b[",
        FLUSH,
        "31m    code_split_s18\n    code_split_more_s17\n    code_split_last_s16\nuser: visible\n",
      ],
      hidden: ["code_split_s18", "code_split_more_s17", "code_split_last_s16"],
      shown: ["user: visible"],
    },
    {
      name: "a control code split by a flush at the start of a labelled block line",
      steps: [
        "ERR password: |\n\u001b[",
        FLUSH,
        "31mERR code_label_s15\nERR code_label_more_s14\nERR code_label_last_s13\nERR user: visible\n",
      ],
      hidden: ["code_label_s15", "code_label_more_s14", "code_label_last_s13"],
      shown: ["ERR user: visible"],
    },
    {
      name: "a control code split by a cut at the start of a block line",
      pendingBytes: 40,
      steps: [
        "  password: |\n",
        `${"\u001b[0m".repeat(9)}\u001b[`,
        "31m    code_cut_s12\n",
        "    code_cut_more_s11\n",
        "    code_cut_last_s10\n",
        "user: visible\n",
      ],
      hidden: ["code_cut_s12", "code_cut_more_s11", "code_cut_last_s10"],
      shown: ["user: visible"],
    },
    {
      name: "a block line after more control codes than are kept",
      steps: [
        `password: |\n${"\u001b[0m".repeat(300)}  many_codes_s09`,
        FLUSH,
        "\n  many_codes_more_s08\n  many_codes_last_s07\nuser: visible\n",
      ],
      hidden: ["many_codes_s09", "many_codes_more_s08", "many_codes_last_s07"],
      shown: ["user: visible"],
    },
    {
      name: "a quote inside a block line split by a flush",
      steps: [
        'password: |\n  {"secret": "quote_in_block_s06',
        FLUSH,
        '_rest"}\nuser: visible\nstatus: healthy\n',
      ],
      hidden: ["quote_in_block_s06"],
      shown: ["user: visible\nstatus: healthy"],
    },
    {
      name: "an apostrophe inside a block line split by a flush",
      steps: ["password: |\n  don", FLUSH, "'t_tell_s05\nuser: visible\nstatus: healthy\n"],
      hidden: ["t_tell_s05"],
      shown: ["user: visible\nstatus: healthy"],
    },
    {
      name: "an apostrophe inside a cut block line",
      pendingBytes: 40,
      steps: [
        "password: |\n",
        `  ${"a".repeat(30)}`,
        "don't_cut_s04\n",
        "user: visible\nstatus: healthy\n",
      ],
      hidden: ["t_cut_s04"],
      shown: ["user: visible\nstatus: healthy"],
    },
    {
      name: "an apostrophe inside a long dropped block line",
      pendingBytes: 4_096,
      steps: [
        `password: |\n  don't_${"x".repeat(9_000)}\n`,
        "  dropped_quote_s03\n",
        "user: visible\nstatus: ok\n",
      ],
      hidden: ["dropped_quote_s03"],
      shown: ["user: visible\nstatus: ok"],
    },
    {
      name: "a Windows line end after a flush in the middle of a line",
      steps: ["Server starting on ", FLUSH, "port 3000\r\nReady to accept connections\r\n"],
      hidden: [],
      shown: ["Ready to accept connections"],
    },
    {
      name: "a scheme and the start of its value, continued",
      steps: ["Authorization: Bearer eyJhbGciOiJIUzI1NiJ9\\\n  .scheme_rest_s02\nshown\n"],
      hidden: ["scheme_rest_s02"],
      shown: ["shown"],
    },
    {
      name: "a value and a blank before the backslash on the line of its name",
      steps: ["token = first_part \\\n  apart_rest_s01\nshown\n"],
      hidden: ["apart_rest_s01"],
      shown: ["shown"],
    },
    {
      name: "a flag with a scheme word in a command that goes on",
      steps: ["Running: app --token abc \\\n  --port 3002 \\\n  --quiet\n"],
      hidden: [],
      shown: ["  --port 3002 \\\n  --quiet"],
    },
    {
      name: "what looks like a block marker inside a quoted value",
      steps: ['msg = "begin\npassword: |\n  end"\nordinary line 1\nordinary line 2\n'],
      hidden: [],
      shown: ["ordinary line 1\nordinary line 2"],
    },
    {
      name: "a short value line split by a flush",
      steps: ["password:\n  short_value_s00", FLUSH, "_rest\nordinary after the value\n"],
      hidden: ["short_value_s00"],
      shown: ["ordinary after the value"],
    },
    {
      name: "a coloured ordinary line split by a flush",
      steps: ["\u001b[32mStarting server", FLUSH, " on port 3000\nListening on localhost\n"],
      hidden: [],
      shown: ["Listening on localhost"],
    },
    {
      name: "a labelled block named on the last, unfinished line of a large dropped chunk",
      steps: [
        `${`info line ${"x".repeat(90)}\n`.repeat(3_000)}ERR password: |`,
        "\nERR drop_end_r1\nERR drop_end_more_r2\nERR user: visible\n",
      ],
      hidden: ["drop_end_r1", "drop_end_more_r2"],
      shown: ["ERR user: visible"],
    },
    {
      name: "a marker on its own line at the end of a large dropped chunk",
      steps: [
        `${`info line ${"x".repeat(90)}\n`.repeat(3_000)}password:\n  |`,
        "\n  drop_bare_r3\n  drop_bare_more_r4\nuser: visible\n",
      ],
      hidden: ["drop_bare_r3", "drop_bare_more_r4"],
      shown: ["user: visible"],
    },
    {
      name: "a labelled block line split by a flush and ended by a dropped chunk",
      pendingBytes: 100,
      steps: [
        "ERR pass",
        FLUSH,
        `word: |\n${"ERR in_drop_r5\n".repeat(10)}`,
        "ERR drop_split_r6\nERR drop_split_more_r7\nERR user: visible\n",
      ],
      hidden: ["in_drop_r5", "drop_split_r6", "drop_split_more_r7"],
      shown: ["ERR user: visible"],
    },
    {
      name: "a long signed token after a scheme, continued",
      steps: [`Authorization: Bearer ${"e".repeat(600)}\\\n  .long_scheme_r8\nshown\n`],
      hidden: ["long_scheme_r8"],
      shown: ["shown"],
    },
    {
      name: "a long key, continued",
      steps: [`API_KEY=${"k".repeat(600)}\\\n  long_key_r9\nshown\n`],
      hidden: ["long_key_r9"],
      shown: ["shown"],
    },
    {
      name: "a long value and a blank before the backslash",
      steps: [`token = ${"k".repeat(600)} \\\n  long_apart_r10\nshown\n`],
      hidden: ["long_apart_r10"],
      shown: ["shown"],
    },
    {
      name: "a long key that is cut, continued",
      pendingBytes: 300,
      steps: [
        `API_KEY=${"k".repeat(290)}`,
        `${"k".repeat(290)}`,
        `${"k".repeat(100)}\\\n`,
        "  long_cut_r11\n",
        "shown\n",
      ],
      hidden: ["long_cut_r11"],
      shown: ["shown"],
    },
    {
      name: "a long flag value in a command that goes on",
      steps: [`Running: app --session=${"s".repeat(600)} \\\n  --port 3003 \\\n  --quiet\n`],
      hidden: [],
      shown: ["  --port 3003 \\\n  --quiet"],
    },
    {
      name: "a quoted name split by a flush after a labelled block, with a quoted value over lines",
      steps: [
        "ERR password: |\n",
        'ERR "next_key',
        FLUSH,
        '": "quoted_after_r12\nquoted_after_more_r13\n"\nERR ordinary after\n',
      ],
      hidden: ["quoted_after_r12", "quoted_after_more_r13"],
      shown: ["ERR ordinary after"],
    },
    {
      name: "a quoted name split by a flush after a labelled block",
      steps: [
        "ERR password: |\n",
        'ERR "user',
        FLUSH,
        '": visible\nERR ordinary 1\nERR ordinary 2\n',
      ],
      hidden: [],
      shown: ["ERR ordinary 1\nERR ordinary 2"],
    },
    {
      name: "a labelled block line that ends in an equals sign",
      steps: ["ERR password: |\nERR dXNlcjpwYXNzr14=\nERR after_equals_r15\nERR user: visible\n"],
      hidden: ["dXNlcjpwYXNzr14=", "after_equals_r15"],
      shown: ["ERR user: visible"],
    },
    {
      name: "a labelled block line split by a flush right after a colon",
      steps: [
        "ERR password: |\n",
        "ERR raw_r16_9f8e7d6c:",
        FLUSH,
        "part2_r17\nERR after_colon_r18\nERR user: visible\n",
      ],
      hidden: ["raw_r16_9f8e7d6c", "part2_r17", "after_colon_r18"],
      shown: ["ERR user: visible"],
    },
    {
      name: "many control codes before a labelled block name, split by a flush",
      steps: [
        `${"\u001b[0m".repeat(130)}ERR password: |`,
        FLUSH,
        "\nERR codes_label_r19\nERR codes_label_more_r20\nERR user: visible\n",
      ],
      hidden: ["codes_label_r19", "codes_label_more_r20"],
      shown: ["ERR user: visible"],
    },
    {
      name: "a quote opened on the line that looks like a block name",
      steps: ['msg = "hello password: |\n  end"\nordinary line 1\nordinary line 2\n'],
      hidden: [],
      shown: ["ordinary line 1\nordinary line 2"],
    },
    {
      name: "a quote closed on the line that names a block",
      steps: [
        'msg = "hello\n  end" password: |\n    after_quote_r21\n    after_quote_more_r22\nuser: visible\n',
      ],
      hidden: ["after_quote_r21", "after_quote_more_r22"],
      shown: ["user: visible"],
    },
    {
      name: "a folder named like a scheme at the end of a path",
      steps: [
        "C:\\apps\\tool\\token\\\nordinary after the token path\nC:\\Program Files\\Basic\\\nordinary after the basic path\n",
      ],
      hidden: [],
      shown: ["ordinary after the token path", "ordinary after the basic path"],
    },
    {
      name: "a quoted header in a command that goes on",
      steps: ['curl -H "Authorization: Bearer abc" \\\n  --retry 3 \\\n  https://example.test/\n'],
      hidden: [],
      shown: ["  --retry 3 \\\n  https://example.test/"],
    },
    {
      name: "a window title with an apostrophe split by a flush",
      steps: [
        "\u001b]0;Someone",
        FLUSH,
        "'s shell\u0007Starting\nordinary line 1\nordinary line 2\n",
      ],
      hidden: [],
      shown: ["ordinary line 2"],
    },
  ];
  it.each(hidesAndShows.map((entry) => [entry.name, entry] as const))(
    "hides the value and shows the rest: %s",
    (_name, entry) => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
      dirs.push(dir);
      const filePath = NodePath.join(dir, "account-case.stderr.log");
      const output = makeAccountProcessOutput({
        filePath,
        homeDir: null,
        limits: {
          flushMs: 60_000,
          ...(entry.pendingBytes ? { pendingBytes: entry.pendingBytes } : {}),
        },
      });
      for (const step of entry.steps) {
        if (step === FLUSH) output.flush();
        else output.write(step);
      }
      const tail = output.tail();
      const text = NodeFS.readFileSync(filePath, "utf8");
      for (const written of [text, tail]) {
        for (const secret of entry.hidden) expect(written).not.toContain(secret);
        for (const shown of entry.shown) expect(written).toContain(shown);
      }
    },
  );

  it("ends a labelled block after 64 lines", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const filePath = NodePath.join(dir, "account-cap.stderr.log");
    const output = makeAccountProcessOutput({
      filePath,
      homeDir: null,
      limits: { flushMs: 60_000 },
    });
    output.write("ERR password: |\n");
    for (let line = 1; line <= 66; line += 1) output.write(`ERR words of line ${line}.\n`);
    const tail = output.tail();
    const text = NodeFS.readFileSync(filePath, "utf8");
    for (const written of [text, tail]) {
      expect(written).not.toContain("words of line 64.");
      expect(written).toContain("ERR words of line 65.\nERR words of line 66.");
    }
  });

  it("reads a long run of carriage returns in linear time", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "account-output-"));
    dirs.push(dir);
    const run = "\r".repeat(250_000);
    const started = performance.now();
    // Kept and redacted as one line, then dropped whole as a chunk over the limit.
    const kept = makeAccountProcessOutput({
      filePath: NodePath.join(dir, "account-kept.stderr.log"),
      homeDir: null,
      limits: { flushMs: 60_000 },
    });
    kept.write(`${run}\nshown\n`);
    expect(kept.tail()).toContain("shown");
    const droppedWhole = makeAccountProcessOutput({
      filePath: NodePath.join(dir, "account-dropped.stderr.log"),
      homeDir: null,
      limits: { flushMs: 60_000, pendingBytes: 4_096 },
    });
    droppedWhole.write(run);
    droppedWhole.write("\nhidden after a drop\nshown\n");
    expect(droppedWhole.tail()).toContain("shown");
    // A quadratic read of this takes over twenty seconds.
    expect(performance.now() - started).toBeLessThanOrEqual(5_000);
  });
});
