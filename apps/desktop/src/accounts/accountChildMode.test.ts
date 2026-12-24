import { accountHome } from "@specweave-studio/shared/accountHomes";
import { describe, expect, it } from "vite-plus/test";

import { accountChildEnv, resolveAccountProcessRole } from "./accountChildMode.ts";

describe("account process role", () => {
  const env = { STUDIO_ACCOUNT_ID: "b1", STUDIO_HOME: accountHome("/home/x/.specwithcode", "b1") };

  it("is the hub without an account id, whatever the home", () => {
    expect(resolveAccountProcessRole({ env: { STUDIO_HOME: "/x" }, hasPipe: true }).role).toBe(
      "hub",
    );
  });

  it("runs an account only on that account's home and with the hub's pipe", () => {
    expect(resolveAccountProcessRole({ env, hasPipe: true })).toEqual({
      role: "child",
      id: "b1",
      home: env.STUDIO_HOME,
    });
    const refused = [
      { env, hasPipe: false },
      // The app started from a terminal of that account.
      { env: { STUDIO_HOME: env.STUDIO_HOME }, hasPipe: false },
      { env: { STUDIO_ACCOUNT_ID: "b1" }, hasPipe: true },
      { env: { ...env, STUDIO_HOME: "/home/x/.specwithcode" }, hasPipe: true },
      { env: { ...env, STUDIO_HOME: accountHome("/home/x/.specwithcode", "c") }, hasPipe: true },
      { env: { ...env, STUDIO_HOME: "accounts/b1" }, hasPipe: true },
      { env: { ...env, STUDIO_ACCOUNT_ID: "main" }, hasPipe: true },
    ];
    for (const input of refused) expect(resolveAccountProcessRole(input).role).toBe("refused");
  });

  it("does not hand the hub's own home, port or pipe to an account", () => {
    const child = accountChildEnv({
      env: { PATH: "/bin", STUDIO_HOME: "/main", STUDIO_PORT: "1", NODE_CHANNEL_FD: "3" },
      id: "b1",
      baseDir: "/main",
      port: 9001,
      shown: false,
      lookProfile: "/profile",
    });
    expect(child).toMatchObject({
      PATH: "/bin",
      STUDIO_HOME: "/main/accounts/b1",
      STUDIO_PORT: "9001",
    });
    expect(child).not.toHaveProperty("NODE_CHANNEL_FD");
    expect(resolveAccountProcessRole({ env: child, hasPipe: true }).role).toBe("child");
  });

  it("opens as the main account when a browser started from an account sends a link", () => {
    const child = accountChildEnv({
      env: { PATH: "/bin", STUDIO_PORT: "1" },
      id: "b1",
      baseDir: "/main",
      port: 9001,
      shown: false,
      lookProfile: "/profile",
    });
    // What the account's process keeps, and so passes on to what it opens.
    const inherited = {
      ...child,
      STUDIO_ACCOUNT_ID: undefined,
      STUDIO_ACCOUNT_LOOK_PROFILE: undefined,
    };
    expect(resolveAccountProcessRole({ env: inherited, hasPipe: false })).toEqual({
      role: "hub",
      env: {
        STUDIO_HOME: undefined,
        STUDIO_PORT: "1",
        SPECWITHCODE_DISABLE_AUTO_UPDATE: undefined,
        SPECWITHCODE_TERMINAL_PATH: undefined,
        SPECWEAVE_STUDIO_HOME_ID: undefined,
        STUDIO_ACCOUNT_HUB_ENV: undefined,
      },
    });
  });
});
