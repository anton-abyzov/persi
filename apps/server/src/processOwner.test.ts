// @effect-diagnostics nodeBuiltinImport:off - real data folders and a symlink in a temp folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  applyProcessOwner,
  ownProcessOwnerId,
  PROCESS_OWNER_ENV,
  processOwnerId,
} from "./processOwner.ts";
import {
  codexShellEnvironmentArgs,
  withSpecweaveAgentEnvironment,
} from "./provider/RuntimeInstructions.ts";

describe("process owner", () => {
  let root = "";
  beforeEach(() => {
    root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-owner-"));
    NodeFS.mkdirSync(NodePath.join(root, "one"));
    NodeFS.mkdirSync(NodePath.join(root, "two"));
  });
  afterEach(() => NodeFS.rmSync(root, { recursive: true, force: true }));

  it("is one id per data folder, the same through a symlink", () => {
    const one = processOwnerId(NodePath.join(root, "one"));
    expect(one).toMatch(/^[0-9a-f]{16}$/);
    expect(processOwnerId(NodePath.join(root, "two"))).not.toBe(one);
    NodeFS.symlinkSync(NodePath.join(root, "one"), NodePath.join(root, "link"));
    expect(processOwnerId(NodePath.join(root, "link"))).toBe(one);
  });

  it("marks every agent with this server's id and nothing else the server starts", () => {
    const env: NodeJS.ProcessEnv = {
      [PROCESS_OWNER_ENV]: "another-copy",
      SPECWEAVE_STUDIO_THREAD_ID: "thread-of-the-shell",
      PERSI_KEEP_PROCESS: "1",
      PATH: "/bin",
    };
    applyProcessOwner(NodePath.join(root, "one"), env);
    const own = processOwnerId(NodePath.join(root, "one"));
    expect(ownProcessOwnerId()).toBe(own);
    expect(env).toEqual({ PATH: "/bin" });
    const identity = { threadId: "thread-1", tool: "codex" };
    expect(
      withSpecweaveAgentEnvironment({ [PROCESS_OWNER_ENV]: "another-copy" }, identity)[
        PROCESS_OWNER_ENV
      ],
    ).toBe(own);
    expect(codexShellEnvironmentArgs(identity)).toContain(
      `shell_environment_policy.set.${PROCESS_OWNER_ENV}="${own}"`,
    );
  });
});
