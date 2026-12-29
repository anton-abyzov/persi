// @effect-diagnostics nodeBuiltinImport:off - the list is a real file in a temporary folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { SCREEN_SHARE_TAKE_BACKS_MAX } from "@specweave-studio/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  SCREEN_SHARE_TAKE_BACKS_FILE,
  ScreenShareTakeBacks,
  takeBacksFile,
  type ScreenShareTakeBack,
} from "./ScreenShareTakeBacks.ts";

const entry = (name: string): ScreenShareTakeBack => ({
  thumbprint: `device-thumbprint-${name}`,
  label: `Laptop ${name}`,
  shortId: "7F3A",
  by: { label: "Phone", shortId: "8B4C" },
});

describe("the file of take-backs (2101)", () => {
  let folder = "";
  let path = "";
  beforeEach(() => {
    folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-take-backs-"));
    path = NodePath.join(folder, SCREEN_SHARE_TAKE_BACKS_FILE);
  });
  afterEach(() => NodeFS.rmSync(folder, { recursive: true, force: true }));
  const open = () => new ScreenShareTakeBacks(takeBacksFile(path));

  it("starts healthy and empty without a file, and reads back what it kept", () => {
    const first = open();
    expect(first.healthy).toBe(true);
    expect(first.list()).toEqual([]);
    expect(first.add(entry("a"))).toBe(true);
    expect(first.add(entry("b"))).toBe(true);
    expect(first.clear(entry("a").thumbprint)).toBe(true);

    const second = open();
    expect(second.healthy).toBe(true);
    expect(second.list()).toEqual([entry("b")]);
    // Written whole and moved into place: no half-written copy is left.
    expect(NodeFS.readdirSync(folder)).toEqual([SCREEN_SHARE_TAKE_BACKS_FILE]);
  });

  it.skipIf(process.getuid === undefined)("is readable by this user only", () => {
    NodeFS.writeFileSync(path, JSON.stringify({ v: 1, devices: [] }), { mode: 0o644 });
    open().add(entry("a"));
    expect(NodeFS.statSync(path).mode & 0o777).toBe(0o600);
  });

  it("says so when the file does not read, and still refuses the devices it could read", () => {
    for (const text of ["", "{", "null", JSON.stringify({ v: 2, devices: [] })]) {
      NodeFS.writeFileSync(path, text);
      expect(open().healthy).toBe(false);
    }
    const damaged = { ...entry("b"), thumbprint: "short" };
    NodeFS.writeFileSync(path, JSON.stringify({ v: 1, devices: [entry("a"), damaged] }));
    const partly = open();
    expect(partly.healthy).toBe(false);
    expect(partly.list()).toEqual([entry("a")]);
    // Something else in its place is not "no file".
    NodeFS.rmSync(path);
    NodeFS.mkdirSync(path);
    expect(open().healthy).toBe(false);
  });
});

describe("the list of take-backs (2101)", () => {
  function memory() {
    const file = { text: null as string | null, broken: false, writes: 0 };
    const open = () =>
      new ScreenShareTakeBacks({
        read: () => file.text,
        write: (text) => {
          if (file.broken) throw new Error("no space left");
          file.writes += 1;
          file.text = text;
        },
      });
    return { file, open };
  }

  it("takes no more than its limit, and drops none it has", () => {
    const { open } = memory();
    const list = open();
    for (let index = 0; index < SCREEN_SHARE_TAKE_BACKS_MAX; index += 1)
      expect(list.add(entry(String(index)))).toBe(true);
    expect(list.add(entry("extra"))).toBe(false);
    expect(list.has(entry("extra").thumbprint)).toBe(false);
    expect(list.list()).toHaveLength(SCREEN_SHARE_TAKE_BACKS_MAX);
    // One it already has may be taken back again.
    expect(list.add(entry("0"))).toBe(true);
  });

  it("writes a change that failed when it is flushed, and only then", () => {
    const { file, open } = memory();
    const list = open();
    file.broken = true;
    expect(list.add(entry("a"))).toBe(false);
    // Refused already, though a restart would not know it.
    expect(list.has(entry("a").thumbprint)).toBe(true);
    expect(open().list()).toEqual([]);
    file.broken = false;
    list.flush();
    expect(open().list()).toEqual([entry("a")]);

    // A confirmed one that stayed in the file would refuse a device a person allowed again.
    file.broken = true;
    expect(list.clear(entry("a").thumbprint)).toBe(false);
    file.broken = false;
    list.flush();
    expect(open().list()).toEqual([]);
    list.flush();
    expect(file.writes).toBe(2);
  });

  it("never writes over a list that did not read, until a person decides again", () => {
    const { file, open } = memory();
    file.text = "damaged";
    const list = open();
    expect(list.add(entry("a"))).toBe(false);
    expect(list.has(entry("a").thumbprint)).toBe(true);
    list.flush();
    expect(file.text).toBe("damaged");
    expect(open().healthy).toBe(false);

    file.broken = true;
    list.startAfresh();
    expect(list.healthy).toBe(false);
    file.broken = false;
    list.startAfresh();
    expect(list.healthy).toBe(true);
    expect(open().list()).toEqual([entry("a")]);
  });
});
