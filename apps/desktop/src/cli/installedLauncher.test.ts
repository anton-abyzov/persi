// @effect-diagnostics nodeBuiltinImport:off - Writes real launcher files into a temporary folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { installedCliName } from "@specweave-studio/shared/installedCli";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { renderAppImageLauncher, renderWindowsLauncher } from "./commandLineTool.ts";

describe("the desktop app's launchers", () => {
  let root: string;
  beforeEach(() => {
    root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-launcher-"));
  });
  afterEach(() => NodeFS.rmSync(root, { recursive: true, force: true }));

  const find = (platform: "linux" | "win32") =>
    installedCliName({
      env: { PATH: root },
      homeDir: NodePath.join(root, "home"),
      execPath: NodePath.join(root, "node/node"),
      platform,
    });

  it.each([
    ["linux", "", "echo another program\n", renderAppImageLauncher("/opt/Persi.AppImage")],
    ["win32", ".cmd", "@echo another program\r\n", renderWindowsLauncher("C:\\Persi\\cli.cmd")],
  ] as const)(
    "names specwithcode on %s when persi is another program",
    (platform, ext, other, ours) => {
      NodeFS.writeFileSync(NodePath.join(root, `persi${ext}`), other);
      NodeFS.writeFileSync(NodePath.join(root, `specwithcode${ext}`), ours);
      expect(find(platform)).toBe("specwithcode");
    },
  );
});
