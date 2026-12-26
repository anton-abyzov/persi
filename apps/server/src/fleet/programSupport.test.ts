// @effect-diagnostics nodeBuiltinImport:off -- isolated executable fixtures.
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import { MachineNeeds } from "@specweave-studio/contracts";
import * as Schema from "effect/Schema";
import { needsFit, readMachinePlatform, resolveNeeds, unmetNeeds } from "./launchNeeds.ts";
import { checkExecutable, programFiles } from "./programSupport.ts";

it("checks the nested application and executable permissions without running the program", async () => {
  const dir = await mkdtemp(join(tmpdir(), "program-probe-"));
  try {
    expect(programFiles("skydive", "darwin", dir, "")).toContain(
      "/Applications/ChatGPT.app/Contents/Resources/Skydive.app/Contents/MacOS/Skydive",
    );
    expect(programFiles("skydive", "linux", dir, dir)).toEqual([]);
    const path = join(dir, "ffmpeg");
    expect(await checkExecutable(path)).toBe("missing");
    await writeFile(path, "fixture", { mode: 0o600 });
    if (process.platform !== "win32") expect(await checkExecutable(path)).toBe("disabled");
    await chmod(path, 0o700);
    expect(await checkExecutable(path)).toBe("enabled");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("requires every program, current observations, and a supported OS", () => {
  const observedAt = Date.now();
  const ffmpeg = { name: "ffmpeg", status: "enabled", observedAt } as const;
  const linux = { os: "linux", arch: "x64", programs: [ffmpeg] } as const;
  expect(needsFit(["linux", "ffmpeg"], linux)).toBe("yes");
  expect(needsFit(["windows", "ffmpeg"], linux)).toBe("no");
  expect(needsFit(["linux", "ffmpeg", "blender"], linux)).toBe("unknown");
  expect(unmetNeeds(["skydive"], { ...linux, programs: [{ ...ffmpeg, name: "skydive" }] })).toEqual(
    ["Skydive unavailable on Linux"],
  );
  for (const programs of [
    undefined,
    [ffmpeg, ffmpeg],
    [{ ...ffmpeg, observedAt: observedAt - 61000 }],
    [{ ...ffmpeg, status: true }],
    [{ ...ffmpeg, observedAt: observedAt + 60000 }],
  ]) {
    expect(needsFit(["ffmpeg"], readMachinePlatform({ platform: { ...linux, programs } }))).toBe(
      "unknown",
    );
  }
  expect(Schema.is(MachineNeeds)(["/tmp/program"])).toBe(false);
});

it("distinguishes local execution from discussion and flags an unverifiable program", () => {
  expect(
    resolveNeeds(undefined, "Document Skydive alternatives", "Compare with Blender").needs,
  ).toEqual([]);
  expect(
    resolveNeeds(
      undefined,
      "Investigate",
      "using the copy of Skydive and the tools already installed",
    ).needs,
  ).toEqual(["skydive"]);
  expect(resolveNeeds(undefined, "Render with Blender", "Run FFmpeg").needs.sort()).toEqual([
    "blender",
    "ffmpeg",
  ]);
  expect(resolveNeeds(undefined, "Run", "Required program: WidgetMaker").unknown).toBe(
    "widgetmaker",
  );
});
