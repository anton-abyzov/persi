// Runs under the repository's Vitest run and under `node --test` alike: both provide `it`.
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  CHECKER_FILE,
  COMMIT_FILE,
  PLATFORM_FILE,
  SUMS_FILE,
  SWITCH_OFF,
  SWITCH_ON,
  switchOn,
  turnSwitchOn,
  writeManifest,
} from "./jarvis-windows-test-package.mjs";

const { describe, it } = process.env.VITEST
  ? await import("vite-plus/test")
  : await import("node:test");
const assert = NodeAssert;

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../..",
);
const sha = (text) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const scratch = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jarvis-test-package-"));

describe("jarvis-windows-test-package switch-on", () => {
  // A dispatch waits for the helper tests before it reaches this step, so a reworded switch line
  // must fail here first. Once the source turns the switch on (T-21) the step is no longer needed.
  it("finds the switch in platform.ts in the one form it edits", () => {
    // turnSwitchOn keeps a trailing CR; compare LF lines whatever the checkout's line endings.
    const source = NodeFS.readFileSync(NodePath.join(REPO_ROOT, PLATFORM_FILE), "utf8").replace(
      /\r\n/g,
      "\n",
    );
    if (source.split("\n").includes(SWITCH_ON)) return;
    const next = turnSwitchOn(source);
    assert.equal(next.split("\n").filter((line) => line === SWITCH_ON).length, 1);
    assert.equal(next.replace(SWITCH_ON, SWITCH_OFF), source);
  });

  it("changes nothing outside GitHub Actions or without exactly one off line", () => {
    const cases = [
      {
        name: "outside CI",
        env: {},
        source: `a\n${SWITCH_OFF}\nb\n`,
        error: /only in a GitHub Actions/,
      },
      {
        name: "missing",
        env: { GITHUB_ACTIONS: "true" },
        source: "a\nb\n",
        error: /found 0 declarations/,
      },
      {
        name: "already on",
        env: { GITHUB_ACTIONS: "true" },
        source: `${SWITCH_ON}\n`,
        error: /found 1 declarations and 0/,
      },
      {
        name: "twice",
        env: { GITHUB_ACTIONS: "true" },
        source: `${SWITCH_OFF}\n${SWITCH_OFF}\n`,
        error: /found 2 declarations/,
      },
      {
        name: "another form",
        env: { GITHUB_ACTIONS: "true" },
        source: "export const LIVE_AGENT_WINDOWS = false;\n",
        error: /found 1 declarations and 0/,
      },
    ];
    for (const { name, env, source, error } of cases) {
      const file = NodePath.join(scratch(), "platform.ts");
      NodeFS.writeFileSync(file, source);
      assert.throws(() => switchOn({ file, env }), error, name);
      assert.equal(NodeFS.readFileSync(file, "utf8"), source, name);
    }
    const file = NodePath.join(scratch(), "platform.ts");
    NodeFS.writeFileSync(file, `a\r\n${SWITCH_OFF}\r\nb\r\n`);
    switchOn({ file, env: { GITHUB_ACTIONS: "true" } });
    assert.equal(NodeFS.readFileSync(file, "utf8"), `a\r\n${SWITCH_ON}\r\nb\r\n`);
  });
});

describe("jarvis-windows-test-package manifest", () => {
  const commit = "0123456789abcdef0123456789abcdef01234567";
  const setup = ({ jarvis = {}, extra = {}, checker = true } = {}) => {
    const root = scratch();
    const app = NodePath.join(root, "app");
    const files = {
      "SpecWithCode.exe": "app",
      "resources/app.asar": "asar",
      "resources/jarvis/persi-live-control.exe": "helper",
      "resources/jarvis/sherpa-onnx-c-api.dll": "sherpa",
      "resources/jarvis/onnxruntime.dll": "onnx",
      ...jarvis,
      ...extra,
    };
    for (const [name, text] of Object.entries(files)) {
      if (text === null) continue;
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(app, name)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(app, name), text);
    }
    const helper = NodePath.join(root, "built.exe");
    NodeFS.writeFileSync(helper, "helper");
    const packageDir = NodePath.join(root, "package");
    NodeFS.mkdirSync(packageDir);
    NodeFS.writeFileSync(
      NodePath.join(packageDir, "Persi-1.0.0-pr.jarvis-windows.1.g0123456-x64.zip"),
      "zip",
    );
    if (checker) NodeFS.writeFileSync(NodePath.join(packageDir, CHECKER_FILE), "check");
    return {
      app,
      helper,
      packageDir,
      commit,
      ref: "refs/heads/main",
      version: "1.0.0-pr.jarvis-windows.1.g0123456",
      run: "https://example.invalid/runs/1",
      pins: { "sherpa-onnx-c-api.dll": sha("sherpa"), "onnxruntime.dll": sha("onnx") },
    };
  };

  it("lists every file of a good package and refuses one Persi Jarvis would not run from", async () => {
    const input = setup();
    const summary = await writeManifest(input);
    assert.equal(summary.appFiles, 5);
    assert.equal(summary.helperSha256, sha("helper"));
    assert.equal(summary.checkerSha256, sha("check"));
    const sums = NodeFS.readFileSync(NodePath.join(input.packageDir, SUMS_FILE), "utf8");
    assert.equal(summary.sumsSha256, sha(sums));
    const commitText = NodeFS.readFileSync(NodePath.join(input.packageDir, COMMIT_FILE), "utf8");
    assert.match(commitText, new RegExp(`commit: ${commit}`));
    assert.deepEqual(sums.trimEnd().split("\n"), [
      `${sha("zip")}  Persi-1.0.0-pr.jarvis-windows.1.g0123456-x64.zip`,
      `${sha(commitText)}  ${COMMIT_FILE}`,
      `${sha("check")}  jarvis-windows-test-package.ps1`,
      `${sha("app")}  app/SpecWithCode.exe`,
      `${sha("asar")}  app/resources/app.asar`,
      `${sha("onnx")}  app/resources/jarvis/onnxruntime.dll`,
      `${sha("helper")}  app/resources/jarvis/persi-live-control.exe`,
      `${sha("sherpa")}  app/resources/jarvis/sherpa-onnx-c-api.dll`,
    ]);

    const refusals = [
      {
        name: "switch off",
        options: {
          jarvis: Object.fromEntries(
            ["persi-live-control.exe", "sherpa-onnx-c-api.dll", "onnxruntime.dll"].map((f) => [
              `resources/jarvis/${f}`,
              null,
            ]),
          ),
        },
        error: /did not stage Persi Jarvis/,
      },
      {
        name: "extra file",
        options: { extra: { "resources/jarvis/notes.txt": "x" } },
        error: /did not stage Persi Jarvis/,
      },
      {
        name: "other helper",
        options: { jarvis: { "resources/jarvis/persi-live-control.exe": "other" } },
        error: /not the one cargo built/,
      },
      {
        name: "unpinned library",
        options: { jarvis: { "resources/jarvis/onnxruntime.dll": "changed" } },
        error: /onnxruntime\.dll has SHA-256/,
      },
      {
        name: "update feed",
        options: { extra: { "resources/app-update.yml": "provider: github" } },
        error: /no update feed/,
      },
      {
        name: "no checker",
        options: { checker: false },
        error: /lacks jarvis-windows-test-package\.ps1/,
      },
    ];
    for (const { name, options, error } of refusals) {
      const bad = setup(options);
      await assert.rejects(writeManifest(bad), error, name);
      assert.equal(NodeFS.existsSync(NodePath.join(bad.packageDir, SUMS_FILE)), false, name);
    }
  });
});
