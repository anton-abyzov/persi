// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { cli } from "../binCli.ts";
import { formatBootServiceProblem } from "../cloud/bootService.ts";
import { LiveDatabaseFileAccessError } from "../persistence/liveDatabaseGuard.ts";
import { buildRuntimeInstructions } from "../provider/RuntimeInstructions.ts";
import { DesktopAppSshUnsupportedError } from "./app.ts";
import { NoRunningServerError } from "./pair.ts";
import { formatServiceStatus } from "./service.ts";
import { formatScriptRemoval } from "./uninstall.ts";

describe("text under the name persi", () => {
  beforeEach(() => vi.stubEnv("STUDIO_CLI_NAME", "persi"));
  afterEach(() => vi.unstubAllEnvs());

  it("names persi in status, repair steps, errors and agent instructions", () => {
    const status = formatServiceStatus(
      { supported: true, installed: false } as Parameters<typeof formatServiceStatus>[0],
      "1.3.45",
    );
    expect(status).toContain("Next: Run `persi service install`.");
    const texts = [
      status,
      formatBootServiceProblem("service-disabled"),
      new NoRunningServerError({ checkedStatePaths: [] }).message,
      new DesktopAppSshUnsupportedError({}).message,
      new LiveDatabaseFileAccessError("open", "/x").message,
      buildRuntimeInstructions({ harness: "Codex" }),
    ];
    for (const text of texts) {
      expect(text).toContain("`persi ");
      expect(text).not.toMatch(/specweave-studio|specwithcode /);
    }
  });

  it("names the npm package that is really installed when it cannot remove itself", () => {
    expect(formatScriptRemoval("/usr/lib/node_modules/persi/bin.mjs")).toContain(
      "`npm uninstall -g persi`",
    );
    expect(formatScriptRemoval("/usr/lib/node_modules/specwithcode/bin.mjs")).toContain(
      "`npm uninstall -g specwithcode`",
    );
    expect(formatScriptRemoval("/src/apps/server/dist/bin.mjs")).not.toContain("npm");
  });
});

const root = NodeURL.fileURLToPath(new URL("../../../../", import.meta.url));

/** Source that runs in the CLI, a server, the desktop app or a browser. */
const SOURCES = [
  "apps/server/src",
  "apps/desktop/src",
  "apps/web/src",
  "packages/shared/src",
  "packages/contracts/src",
  "packages/client-runtime/src",
];

/** Text that is not a command to run. Add a line only with its reason. */
const LITERAL = [
  // A label saved in session records, which older builds match on.
  "export const PROJECT_CLI_SESSION_LABEL",
  // The path of the executable inside the WSL runtime.
  "${linuxAppRoot}/specweave-studio --version failed",
  // Words that settings search matches, so the older name still finds the page.
  "tunnel saved persi specweave-studio connect",
  "offline queue mailbox persi specweave-studio connect",
];

const files = (folder: string): ReadonlyArray<string> =>
  NodeFS.readdirSync(NodePath.join(root, folder), { recursive: true, encoding: "utf8" })
    .filter(
      (file) => /\.tsx?$/.test(file) && !/\.(?:test|fixture)\.|(?:^|[\\/])testing[\\/]/.test(file),
    )
    .map((file) => NodePath.join(folder, file));

const isComment = (line: string) => /^\s*(?:\/\/|\/?\*)/.test(line);

describe("command names in text", () => {
  it("are never hard-coded as specweave-studio, which most installs do not have", () => {
    const commands = [
      ...cli.subcommands.flatMap((group) => group.commands.map((command) => command.name)),
      "managed-agents",
    ];
    expect(commands).toContain("service");
    const command = new RegExp(`specweave-studio (?:(?:${commands.join("|")})\\b|--\\w|\\./|<)`);
    const found = SOURCES.flatMap(files).flatMap((file) => {
      const text = NodeFS.readFileSync(NodePath.join(root, file), "utf8");
      if (!text.includes("specweave-studio ")) return [];
      return text
        .split("\n")
        .map((line, index) => ({ line, at: `${file}:${index + 1}` }))
        .filter(
          ({ line }) =>
            !isComment(line) &&
            command.test(line) &&
            !LITERAL.some((literal) => line.includes(literal)),
        )
        .map(({ line, at }) => `${at} ${line.trim()}`);
    });
    // Use currentCliName() in the server and CLI, localCliName() in the desktop app and
    // cliNameForText() in code a browser also loads.
    expect(found).toEqual([]);
  });
});
