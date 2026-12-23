import { describe, expect, it } from "vite-plus/test";

import { applyAccountHomeEnvironment, inheritedAccountHomeEnvironment } from "./accountHome.ts";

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
    // A marker that does not match the home names no account.
    expect(
      inheritedAccountHomeEnvironment({
        SPECWEAVE_STUDIO_HOME_ID: "b2",
        STUDIO_HOME: "/r/.specwithcode/accounts/c3",
      }),
    ).toEqual({});
  });
});
