// @effect-diagnostics nodeBuiltinImport:off - Runs the .deb's maintainer scripts in a throwaway root.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { LINUX_SCREEN_SYSTEM_FILES } from "./build-desktop-artifact.ts";

const RESOURCES = NodeURL.fileURLToPath(
  new URL("../apps/desktop/resources/linux/", import.meta.url),
);
const read = (name: string) => NodeFS.readFileSync(NodePath.join(RESOURCES, name), "utf8");

/** electron-builder's own templates, from the copy the desktop build uses. */
const defaultTemplate = (name: string) => {
  const desktop = NodeModule.createRequire(
    new URL("../apps/desktop/package.json", import.meta.url),
  );
  const builder = NodeModule.createRequire(desktop.resolve("electron-builder/package.json"));
  const library = NodePath.dirname(builder.resolve("app-builder-lib/package.json"));
  return NodeFS.readFileSync(NodePath.join(library, "templates/linux", name), "utf8");
};

describe("the .deb's maintainer scripts", () => {
  // A custom script replaces the template, so a new electron-builder's changes (the AppArmor profile,
  // the sandbox mode) would be lost without this.
  it.each(["after-install.tpl", "after-remove.tpl"])(
    "keeps electron-builder's %s and adds to it",
    (name) => {
      const own = read(name);
      const upstream = defaultTemplate(name).trimEnd();
      expect(own.startsWith(`${upstream}\n`)).toBe(true);
      // electron-builder fails the build on any ${word} it does not know.
      expect(own.slice(upstream.length)).not.toMatch(/\$\{[a-zA-Z]+\}/);
    },
  );
});

describe("the names the package and the native broker share (2018)", () => {
  const root = new URL("../", import.meta.url);
  const file = (path: string) => NodeFS.readFileSync(new URL(path, root), "utf8");

  it("are the same in the broker, the scripts and the unit", () => {
    const unit = /pub const UNIT: &str = "([^"]+)"/.exec(
      file("native/linux-screen-broker/src/linux/systemd.rs"),
    )?.[1];
    expect(unit).toBeDefined();
    expect(LINUX_SCREEN_SYSTEM_FILES.map(([, to]) => to)).toContain(
      `/usr/lib/systemd/system/${unit}`,
    );
    expect(read("before-remove.sh")).toContain(`UNIT=${unit}\n`);
    for (const name of ["after-install.tpl", "after-remove.tpl"])
      expect(read(name)).toContain(unit);
    const service = read(`screen/${unit}`).replaceAll('"', "");
    expect(service).toContain(
      "ExecStart=/usr/lib/specwithcode/persi-screen-broker run @APP_DIR@/@APP_EXECUTABLE@ /usr/lib/specwithcode/screen-host.cjs\n",
    );
  });

  it("are files of the repository", () => {
    for (const [name] of LINUX_SCREEN_SYSTEM_FILES) expect(read(`screen/${name}`)).not.toBe("");
  });
});

// The scripts run with every absolute path moved into a temporary root and with a PATH that holds
// only the stubs and a few file tools, so a real systemctl or /etc is never touched.
describe.skipIf(HostProcessPlatform.defaultValue() === "win32")(
  "installing, updating and removing",
  () => {
    let root = "";
    const at = (path: string) => NodePath.join(root, path);
    const write = (path: string, text = "") => {
      NodeFS.mkdirSync(NodePath.dirname(at(path)), { recursive: true });
      NodeFS.writeFileSync(at(path), text);
    };
    const exists = (path: string) => NodeFS.lstatSync(at(path), { throwIfNoEntry: false }) != null;
    const stub = (path: string, body: string) => {
      write(path, `#!/bin/sh\nprintf '%s %s\\n' "\${0##*/}" "$*" >> '${at("calls")}'\n${body}\n`);
      NodeFS.chmodSync(at(path), 0o755);
    };
    const setSystemctl = (enabled: boolean, failing = "none") =>
      stub(
        "stubs/systemctl",
        `case "$1" in is-enabled) exit ${enabled ? 0 : 1} ;; ${failing}) exit 1 ;; esac`,
      );
    const run = (name: string, ...args: string[]) => {
      NodeFS.rmSync(at("calls"), { force: true });
      const text = read(name)
        .replaceAll("${executable}", "specweave-studio-desktop")
        .replaceAll("${sanitizedProductName}", "SpecWithCode")
        .replace(/(?<=^|[\s'"=!])\/(?=(?:usr|opt|etc|run|var|proc)\/)/gm, `${root}/`);
      const script = at(`script-${name}`);
      NodeFS.writeFileSync(script, text);
      const shell = text.startsWith("#!/bin/bash") ? "/bin/bash" : "/bin/sh";
      const result = NodeChildProcess.spawnSync(shell, [script, ...args], {
        encoding: "utf8",
        env: { PATH: at("stubs") },
        timeout: 30_000,
      });
      const calls = exists("calls") ? NodeFS.readFileSync(at("calls"), "utf8").trim() : "";
      return {
        status: result.status,
        stderr: result.stderr,
        service: calls.split("\n").filter((line) => /^(systemctl|persi-screen-broker) /.test(line)),
        calls: calls.split("\n"),
      };
    };
    const OWNER_FILES = [
      "etc/persi/screen-host.conf",
      "etc/persi/screen-host.pub",
      "var/lib/persi-screen/store.bin",
    ];

    beforeEach(() => {
      root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "maintainer-scripts-"));
      for (const folder of [
        "stubs",
        "usr/bin",
        "opt/SpecWithCode",
        "run/udev",
        "run/systemd/system",
      ])
        NodeFS.mkdirSync(at(folder), { recursive: true });
      for (const tool of ["rm", "rmdir", "ln", "chmod", "readlink"]) {
        const found = ["/bin", "/usr/bin"]
          .map((folder) => `${folder}/${tool}`)
          .find((path) => NodeFS.existsSync(path));
        NodeFS.symlinkSync(found!, at(`stubs/${tool}`));
      }
      write("opt/SpecWithCode/chrome-sandbox");
      stub("stubs/systemd-sysusers", "");
      stub("stubs/udevadm", "");
      setSystemctl(true);
      stub("usr/lib/specwithcode/persi-screen-broker", "");
      for (const file of OWNER_FILES) write(file, "owner");
      write("etc/persi/other.conf", "someone else's");
      write("etc/systemd/system/multi-user.target.wants/persi-screen-host.service");
    });
    afterEach(() => NodeFS.rmSync(root, { recursive: true, force: true }));

    it("prepares the machine on install and leaves hosting off", () => {
      setSystemctl(false);
      const result = run("after-install.tpl", "configure", "");
      expect(result.status, result.stderr).toBe(0);
      expect(
        result.calls.some((line) => /^systemd-sysusers .*persi-screen\.conf$/.test(line)),
      ).toBe(true);
      expect(result.calls).toContain("udevadm control --reload");
      expect(result.service).toEqual([
        "systemctl daemon-reload",
        "systemctl is-enabled --quiet persi-screen-host.service",
      ]);
      expect(exists("usr/bin/specweave-studio-desktop")).toBe(true);
    });

    // dpkg's order: the old version's before-remove and after-remove both get "upgrade", then the new
    // version's after-install gets "configure".
    it("ends a session before an update, keeps every grant, and starts again only if it was on", () => {
      const before = run("before-remove.sh", "upgrade", "1.2.4");
      expect(before.service).toEqual(["systemctl stop persi-screen-host.service"]);
      expect(run("after-remove.tpl", "upgrade", "1.2.4").service).toEqual([]);
      expect(run("after-install.tpl", "configure", "1.2.3").service.slice(-1)).toEqual([
        "systemctl restart persi-screen-host.service",
      ]);
      for (const file of OWNER_FILES) expect(exists(file)).toBe(true);
      expect(exists("etc/systemd/system/multi-user.target.wants/persi-screen-host.service")).toBe(
        true,
      );
    });

    it("locks a machine a dead service left unlocked, before the update and before the removal", () => {
      write("run/persi-screen/armed", "3");
      for (const action of ["upgrade", "remove"])
        expect(run("before-remove.sh", action).service.slice(-1)).toEqual([
          "persi-screen-broker relock-if-armed",
        ]);
    });

    it("turns hosting off and deletes grants and keys on removal, and nothing else", () => {
      for (const file of ["armed", "attempts", "app.sock"]) write(`run/persi-screen/${file}`, "3");
      expect(run("before-remove.sh", "remove").service.slice(0, 2)).toEqual([
        "systemctl disable --quiet persi-screen-host.service",
        "systemctl stop persi-screen-host.service",
      ]);
      // A purge runs the same script a second time.
      for (const action of ["remove", "purge"])
        expect(run("after-remove.tpl", action).status).toBe(0);
      for (const file of [
        ...OWNER_FILES,
        "var/lib/persi-screen",
        "run/persi-screen",
        "etc/systemd/system/multi-user.target.wants/persi-screen-host.service",
      ])
        expect(exists(file), file).toBe(false);
      expect(exists("etc/persi/other.conf")).toBe(true);
    });

    it("never fails a package operation: no systemd, or a service that will not stop or start", () => {
      const all = () => [
        run("before-remove.sh", "upgrade").status,
        run("after-remove.tpl", "upgrade").status,
        run("after-install.tpl", "configure").status,
        run("before-remove.sh", "remove").status,
        run("after-remove.tpl", "remove").status,
      ];
      setSystemctl(true, "stop | restart | daemon-reload | disable | reset-failed");
      stub("stubs/udevadm", "exit 1");
      stub("stubs/systemd-sysusers", "exit 1");
      expect(all()).toEqual([0, 0, 0, 0, 0]);
      for (const path of ["stubs/systemctl", "stubs/udevadm", "stubs/systemd-sysusers", "run/udev"])
        NodeFS.rmSync(at(path), { recursive: true });
      NodeFS.rmSync(at("run/systemd"), { recursive: true });
      expect(all()).toEqual([0, 0, 0, 0, 0]);
    });
  },
);
