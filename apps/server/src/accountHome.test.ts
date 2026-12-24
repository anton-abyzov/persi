// @effect-diagnostics nodeBuiltinImport:off - Persi roots in a temp user home.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  accountsOnComputer,
  applyAccountHomeEnvironment,
  inheritedAccountHomeEnvironment,
  serviceHomesIn,
  withOwnAccountHome,
} from "./accountHome.ts";

describe("account home environment", () => {
  it("sends an extra account's agents and terminals to its own server", () => {
    const env: NodeJS.ProcessEnv = { STUDIO_HOME: "/r/.specwithcode", PATH: "/bin" };
    applyAccountHomeEnvironment("/r/.specwithcode/accounts/b2", env);
    expect(env).toEqual({
      STUDIO_HOME: "/r/.specwithcode/accounts/b2",
      SPECWEAVE_STUDIO_HOME_ID: "b2",
      PATH: "/bin",
    });
    // Terminals drop STUDIO_* and get them back from here.
    expect(inheritedAccountHomeEnvironment(env)).toEqual({
      STUDIO_HOME: "/r/.specwithcode/accounts/b2",
      SPECWEAVE_STUDIO_HOME_ID: "b2",
    });
  });

  it("leaves the main account's processes unmarked", () => {
    const env: NodeJS.ProcessEnv = { SPECWEAVE_STUDIO_HOME_ID: "b2" };
    applyAccountHomeEnvironment("/r/.specwithcode", env);
    expect(env).toEqual({});
    // Started from an extra account's shell: main's CLI calls must not reach that account.
    const fromShell: NodeJS.ProcessEnv = {
      SPECWEAVE_STUDIO_HOME_ID: "b2",
      STUDIO_HOME: "/r/.specwithcode/accounts/b2",
    };
    applyAccountHomeEnvironment("/r/.specwithcode", fromShell);
    expect(fromShell).toEqual({ STUDIO_HOME: "/r/.specwithcode" });
    // A home of the person's own choosing stays.
    const chosen: NodeJS.ProcessEnv = { STUDIO_HOME: "/elsewhere" };
    applyAccountHomeEnvironment("/r/.specwithcode", chosen);
    expect(chosen).toEqual({ STUDIO_HOME: "/elsewhere" });
    // A marker that does not match the home names no account.
    expect(
      inheritedAccountHomeEnvironment({
        SPECWEAVE_STUDIO_HOME_ID: "b2",
        STUDIO_HOME: "/r/.specwithcode/accounts/c3",
      }),
    ).toEqual({});
  });
});

describe("a child's environment over the server's", () => {
  const extra = { STUDIO_HOME: "/r/a/accounts/b2", SPECWEAVE_STUDIO_HOME_ID: "b2" };

  it("keeps an extra account's home over a terminal's or an agent's own variables", () => {
    expect(
      withOwnAccountHome({ STUDIO_HOME: "/r/a", PATH: "/bin" }, { ...extra, PATH: "/x" }, "darwin"),
    ).toEqual({ ...extra, PATH: "/bin" });
    // Windows names are one variable whatever their case.
    expect(withOwnAccountHome({ studio_home: "/r/a", Path: "C:\\bin" }, extra, "win32")).toEqual({
      ...extra,
      Path: "C:\\bin",
    });
  });

  it("never marks the main account's process as another account's", () => {
    expect(
      withOwnAccountHome({ SPECWEAVE_STUDIO_HOME_ID: "b2", STUDIO_HOME: "/s" }, {}, "linux"),
    ).toEqual({ STUDIO_HOME: "/s" });
  });
});

describe("accounts beside an unmigrated legacy root", () => {
  it("finds the app's accounts and the service across the two roots", () => {
    const user = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-account-roots-"));
    try {
      const branded = NodePath.join(user, ".specwithcode");
      const service = NodePath.join(user, ".specweave-studio", "m3");
      NodeFS.mkdirSync(NodePath.join(branded, "userdata"), { recursive: true });
      NodeFS.mkdirSync(service, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(service, "installation.json"), "{}");
      NodeFS.writeFileSync(NodePath.join(branded, "userdata", "accounts.json"), "{}");
      expect(accountsOnComputer(service)).toEqual({ id: "main", root: branded });
      expect(serviceHomesIn(branded)).toEqual([service]);
    } finally {
      NodeFS.rmSync(user, { recursive: true, force: true });
    }
  });
});
