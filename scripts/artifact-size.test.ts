// @effect-diagnostics nodeBuiltinImport:off - Tests measure real files in a temporary folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  artifactSizeKey,
  artifactSizeMode,
  artifactSizeReport,
  artifactSizeViolations,
  desktopArtifactSizes,
  directoryBytes,
  isBudgetedArtifact,
  printArtifactSizeReport,
  readArtifactSizeBaseline,
  serverBundleSizes,
} from "./artifact-size.ts";

const roots: string[] = [];
function scratch(): string {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "artifact-size-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

describe("artifact size budget", () => {
  it("fails a pull request, warns any other build, and obeys an explicit mode", () => {
    expect(artifactSizeMode({ GITHUB_EVENT_NAME: "pull_request" })).toBe("fail");
    expect(artifactSizeMode({ GITHUB_EVENT_NAME: "workflow_dispatch" })).toBe("warn");
    expect(artifactSizeMode({})).toBe("warn");
    expect(
      artifactSizeMode({ GITHUB_EVENT_NAME: "pull_request", STUDIO_ARTIFACT_SIZE_BUDGET: "off" }),
    ).toBe("off");
    expect(artifactSizeMode({ STUDIO_ARTIFACT_SIZE_BUDGET: " FAIL " })).toBe("fail");
    expect(artifactSizeMode({ STUDIO_ARTIFACT_SIZE_BUDGET: "maybe" })).toBe("warn");
  });

  it("keys a file by its name without the version and skips feeds and stable copies", () => {
    expect(artifactSizeKey("Persi-1.3.49-arm64.dmg", "1.3.49")).toBe("Persi-{version}-arm64.dmg");
    expect(isBudgetedArtifact("Persi-1.3.49-arm64.dmg", "1.3.49")).toBe(true);
    expect(isBudgetedArtifact("Persi-1.3.49-arm64.dmg.blockmap", "1.3.49")).toBe(false);
    expect(isBudgetedArtifact("latest-mac.yml", "1.3.49")).toBe(false);
    expect(isBudgetedArtifact("Persi-arm64.dmg", "1.3.49")).toBe(false);
  });

  it("accepts growth inside the tolerance and names what is over it", () => {
    const ceilings = { a: 100_000_000, b: 100_000_000 };
    expect(artifactSizeViolations({ a: 103_000_000, b: 99_000_000 }, ceilings)).toEqual([]);
    const violations = artifactSizeViolations({ a: 103_000_001, c: 999_000_000 }, ceilings);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("a: 103.0 MB is over 103.0 MB");
  });

  it("stops the build only in fail mode", () => {
    const sizes = { a: 200 };
    const ceilings = { a: 100 };
    const failing = artifactSizeReport(sizes, { mode: "fail", ceilings });
    expect(failing.failed).toBe(true);
    expect(failing.message).toContain("scripts/artifact-size.baseline.json");
    const warning = artifactSizeReport(sizes, { mode: "warn", ceilings });
    expect(warning.failed).toBe(false);
    expect(warning.violations).toHaveLength(1);
    const off = artifactSizeReport(sizes, { mode: "off", ceilings });
    expect(off).toMatchObject({ failed: false, violations: [], lines: [] });
  });

  it("prints sizes for every entry and a GitHub annotation for each violation", () => {
    const out: string[] = [];
    const report = artifactSizeReport(
      { a: 200_000_000, fresh: 5_000_000 },
      { mode: "warn", ceilings: { a: 100_000_000 } },
    );
    printArtifactSizeReport(report, (line) => out.push(line), { GITHUB_ACTIONS: "true" });
    expect(out.some((line) => line.includes("fresh") && line.includes("no baseline"))).toBe(true);
    expect(
      out.filter((line) => line.startsWith("::warning title=Artifact size grew::")),
    ).toHaveLength(1);
    const failing: string[] = [];
    printArtifactSizeReport(
      artifactSizeReport({ a: 200_000_000 }, { mode: "fail", ceilings: { a: 100_000_000 } }),
      (line) => failing.push(line),
      { GITHUB_ACTIONS: "true" },
    );
    expect(failing.some((line) => line.startsWith("::error "))).toBe(true);
  });

  it("measures a folder without following a link out of it", () => {
    const root = scratch();
    const outside = scratch();
    NodeFS.writeFileSync(NodePath.join(outside, "big"), Buffer.alloc(50_000));
    NodeFS.mkdirSync(NodePath.join(root, "nested"));
    NodeFS.writeFileSync(NodePath.join(root, "one"), Buffer.alloc(1_000));
    NodeFS.writeFileSync(NodePath.join(root, "nested", "two"), Buffer.alloc(2_000));
    NodeFS.symlinkSync(outside, NodePath.join(root, "link"));
    const bytes = directoryBytes(root);
    expect(bytes).toBeGreaterThanOrEqual(3_000);
    expect(bytes).toBeLessThan(10_000);
    expect(directoryBytes(NodePath.join(root, "missing"))).toBe(0);
  });

  it("measures a desktop build: versioned files and unpacked app folders", () => {
    const stage = scratch();
    const output = scratch();
    NodeFS.mkdirSync(NodePath.join(stage, "win-arm64-unpacked"));
    NodeFS.writeFileSync(NodePath.join(stage, "win-arm64-unpacked", "app.exe"), Buffer.alloc(700));
    NodeFS.mkdirSync(NodePath.join(stage, "mac-arm64"));
    NodeFS.writeFileSync(NodePath.join(stage, "mac-arm64", "bin"), Buffer.alloc(300));
    NodeFS.mkdirSync(NodePath.join(stage, "node_modules"));
    NodeFS.writeFileSync(NodePath.join(stage, "node_modules", "x"), Buffer.alloc(900));
    const files = ["Persi-9.9.9-arm64.dmg", "Persi-arm64.dmg", "latest-mac.yml"].map((name) => {
      const path = NodePath.join(output, name);
      NodeFS.writeFileSync(path, Buffer.alloc(400));
      return path;
    });
    expect(
      desktopArtifactSizes({ artifactPaths: files, stageDistDir: stage, version: "9.9.9" }),
    ).toEqual({
      "Persi-{version}-arm64.dmg": 400,
      "unpacked/win-arm64": 700,
      "unpacked/mac-arm64": 300,
    });
  });

  it("measures a server bundle by target", () => {
    const root = scratch();
    const archive = NodePath.join(root, "bundle.tar.gz");
    const tree = NodePath.join(root, "tree");
    NodeFS.mkdirSync(tree);
    NodeFS.writeFileSync(archive, Buffer.alloc(120));
    NodeFS.writeFileSync(NodePath.join(tree, "bin.mjs"), Buffer.alloc(480));
    expect(
      serverBundleSizes({ archivePath: archive, outputDir: tree, platform: "linux", arch: "x64" }),
    ).toEqual({ "server/linux-x64.tar.gz": 120, "server-unpacked/linux-x64": 480 });
  });

  it("ships a baseline for every platform the release builds", () => {
    const ceilings = readArtifactSizeBaseline();
    for (const key of [
      "Persi-{version}-arm64.dmg",
      "Persi-{version}-arm64.zip",
      "Persi-{version}-x64.exe",
      "Persi-{version}-arm64.exe",
      "Persi-{version}-x86_64.AppImage",
      "Persi-{version}-arm64.AppImage",
      "Persi-{version}-amd64.deb",
      "Persi-{version}-arm64.deb",
      "unpacked/mac-arm64",
      "unpacked/win",
      "unpacked/win-arm64",
      "unpacked/linux",
      "unpacked/linux-arm64",
      "server/darwin-arm64.tar.gz",
      "server/linux-x64.tar.gz",
      "server/linux-arm64.tar.gz",
      "server-unpacked/darwin-arm64",
      "server-unpacked/linux-x64",
      "server-unpacked/linux-arm64",
    ]) {
      expect(ceilings[key], key).toBeGreaterThan(100_000_000);
    }
  });
});
