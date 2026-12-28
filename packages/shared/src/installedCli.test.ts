// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { installedCliName, localCliName } from "./installedCli.ts";

const LAUNCHER = '#!/bin/sh\nexec /usr/bin/env -i "STUDIO_CLI_NAME=${0##*/}" node bin.mjs "$@"\n';

describe("installedCliName", () => {
  let root: string;
  const put = (path: string, text: string) => {
    const file = NodePath.join(root, path);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, text);
    return file;
  };
  const find = (...path: ReadonlyArray<string>) =>
    installedCliName({
      env: { PATH: path.map((entry) => NodePath.join(root, entry)).join(NodePath.delimiter) },
      homeDir: NodePath.join(root, "home"),
      execPath: NodePath.join(root, "node/bin/node"),
      platform: "linux",
    });

  beforeEach(() => {
    root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "installed-cli-"));
  });
  afterEach(() => NodeFS.rmSync(root, { recursive: true, force: true }));

  it("prefers persi on a machine that has all three", () => {
    for (const name of ["specweave-studio", "specwithcode", "persi"]) put(`bin/${name}`, LAUNCHER);
    expect(find("bin")).toBe("persi");
  });

  it("names what the npm package specwithcode installs, which has no persi", () => {
    put("bin/specwithcode", LAUNCHER);
    put("bin/specweave-studio", LAUNCHER);
    expect(find("bin")).toBe("specwithcode");
  });

  it("skips another program that owns the name persi", () => {
    put("bin/persi", "#!/bin/sh\necho weather in persia\n");
    put("later/persi", LAUNCHER);
    put("bin/specwithcode", LAUNCHER);
    expect(find("bin", "later")).toBe("specwithcode");
  });

  it.skipIf(process.platform === "win32")(
    "finds an npm link beside the running Node.js when the service's PATH is short",
    () => {
      const entry = put("node/lib/node_modules/persi/bin.mjs", "// cli\n");
      put("node/lib/node_modules/persi/package.json", '{"name":"persi"}');
      NodeFS.mkdirSync(NodePath.join(root, "node/bin"), { recursive: true });
      NodeFS.symlinkSync(entry, NodePath.join(root, "node/bin/persi"));
      expect(find("empty")).toBe("persi");
    },
  );

  it.skipIf(process.platform === "win32")(
    "skips an npm command called persi that another package installed",
    () => {
      const entry = put("lib/node_modules/unrelated/bin.mjs", "// other\n");
      put("lib/node_modules/unrelated/package.json", '{"name":"unrelated"}');
      put("bin/specwithcode", LAUNCHER);
      NodeFS.symlinkSync(entry, NodePath.join(root, "bin/persi"));
      expect(find("bin")).toBe("specwithcode");
      NodeFS.rmSync(NodePath.join(root, "lib/node_modules/unrelated/package.json"));
      expect(find("bin")).toBe("specwithcode");
    },
  );

  it("finds the Windows command files", () => {
    put("bin/persi.cmd", '@echo off\r\nset "STUDIO_CLI_NAME=persi"\r\n');
    expect(
      installedCliName({
        env: { Path: NodePath.join(root, "bin") },
        homeDir: root,
        execPath: NodePath.join(root, "x/node.exe"),
        platform: "win32",
      }),
    ).toBe("persi");
  });

  it("skips persi on Windows when another program's persi.exe runs before our persi.cmd", () => {
    const shim = '@echo off\r\nset "STUDIO_CLI_NAME=persi"\r\n';
    put("bin/persi.exe", "MZ another program");
    put("bin/persi.cmd", shim);
    put("bin/specweave-studio.cmd", shim);
    const lookup = (env: Record<string, string>) =>
      installedCliName({
        env: { Path: NodePath.join(root, "bin"), ...env },
        homeDir: root,
        execPath: NodePath.join(root, "x/node.exe"),
        platform: "win32",
      });
    expect(lookup({})).toBe("specweave-studio");
    expect(lookup({ PATHEXT: ".COM;.EXE;.BAT;.CMD" })).toBe("specweave-studio");
    expect(lookup({ PATHEXT: ".CMD;.EXE" })).toBe("persi");
  });

  it("does not take a name from a fallback folder when another program has it on PATH", () => {
    put("bin/persi", "#!/bin/sh\necho another program\n");
    put("home/.local/bin/persi", LAUNCHER);
    put("home/.local/bin/specwithcode", LAUNCHER);
    expect(find("bin")).toBe("specwithcode");
  });

  it("falls back to persi when nothing is installed", () => {
    expect(find("empty")).toBeUndefined();
    expect(localCliName({ env: { PATH: "" }, homeDir: root, execPath: `${root}/n/node` })).toBe(
      "persi",
    );
  });
});
