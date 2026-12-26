import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("studio/no-bare-windows-system-tool", {
  filename: "apps/server/src/fixture.ts",
});

describe("studio/no-bare-windows-system-tool", () => {
  rule.invalid(
    "reports a bare tool with arguments",
    `
    NodeChildProcess.spawn("tasklist", ["/FI", "PID eq 4"]);
  `,
  );

  rule.invalid(
    "reports a tool picked by a ternary",
    `
    const file = win ? "wscript.exe" : "sh";
    spawn(file, [script]);
  `,
  );

  rule.invalid(
    "reports ComSpec from the environment",
    `
    run(process.env.ComSpec ?? shell, ["/c", script]);
  `,
  );

  rule.valid(
    "allows a full path from the helper",
    `
    NodeChildProcess.spawn(windowsSystem32Path("tasklist.exe"), ["/FI", "PID eq 4"]);
  `,
  );

  rule.valid(
    "allows comparing and listing names",
    `
    if (name === "cmd.exe" || name.endsWith("pwsh.exe")) quote(name);
    const KNOWN = new Set(["cmd.exe", "powershell.exe"]);
  `,
  );

  rule.invalid(
    "reports a tool started through a second name",
    `
    const tool = "reg";
    const binary = tool;
    spawn(binary, ["query"]);
  `,
  );

  rule.valid(
    "allows a name that is only shown",
    `
    const shell = "cmd.exe";
    console.log(shell);
    export const title = "reg.exe";
    label(\`Blocked: \${title}\`);
  `,
  );

  rule.valid(
    "allows a tool name as an argument",
    `
    adb(serial, ["shell", "cmd", "uimode", "night"]);
  `,
  );
});
