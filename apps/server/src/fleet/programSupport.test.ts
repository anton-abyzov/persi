// @effect-diagnostics nodeBuiltinImport:off -- isolated executable fixtures.
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { checkLocalNeeds } from "./thisMachinePlatform.ts";
import { MachineNeeds } from "@specweave-studio/contracts";
import * as Schema from "effect/Schema";
import { needsFit, readMachinePlatform, resolveNeeds, unmetNeeds } from "./launchNeeds.ts";
import { checkExecutable, programFiles, ProgramSupport } from "./programSupport.ts";

it("checks the nested application and executable permissions without running the program", async () => {
  const dir = await mkdtemp(join(tmpdir(), "program-probe-"));
  try {
    expect(programFiles("skydive", "darwin", dir, "")).toContain(
      "/Applications/ChatGPT.app/Contents/Resources/Skydive.app/Contents/MacOS/Skydive",
    );
    expect(programFiles("skydive", "linux", dir, dir)).toEqual([]);
    expect(programFiles("ffmpeg", "darwin", dir, "/usr/bin")).toContain("/opt/homebrew/bin/ffmpeg");
    expect(programFiles("blender", "darwin", dir, "")).toContain("/usr/local/bin/blender");
    const path = join(dir, "ffmpeg");
    expect(await checkExecutable(path)).toBe("missing");
    await writeFile(path, "fixture", { mode: 0o600 });
    if (process.platform !== "win32") expect(await checkExecutable(path)).toBe("disabled");
    await chmod(path, 0o700);
    expect(await checkExecutable(path)).toBe("enabled");
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      await chmod(dir, 0o600);
      try {
        expect(await checkExecutable(join(dir, "absent"))).toBe("unknown");
      } finally {
        await chmod(dir, 0o700);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("requires every program, current observations, and a supported OS", () => {
  const observedAt = 100_000;
  const ffmpeg = { name: "ffmpeg", status: "enabled", observedAt } as const;
  const linux = { os: "linux", arch: "x64", programs: [ffmpeg], sampledAt: observedAt } as const;
  expect(needsFit(["linux", "ffmpeg"], linux, observedAt)).toBe("yes");
  expect(needsFit(["windows", "ffmpeg"], linux, observedAt)).toBe("no");
  expect(needsFit(["linux", "ffmpeg", "blender"], linux, observedAt)).toBe("unknown");
  expect(unmetNeeds(["skydive"], { ...linux, programs: [{ ...ffmpeg, name: "skydive" }] })).toEqual(
    ["Skydive unavailable on Linux"],
  );
  for (const programs of [
    undefined,
    [ffmpeg, ffmpeg],
    [{ ...ffmpeg, observedAt: NaN }],
    [{ ...ffmpeg, observedAt: observedAt - 61000 }],
    [{ ...ffmpeg, observedAt: observedAt + 500 }],
    [{ ...ffmpeg, status: true }],
  ]) {
    expect(
      needsFit(
        ["ffmpeg"],
        readMachinePlatform({ platform: { ...linux, programs } }, observedAt),
        observedAt,
      ),
    ).toBe("unknown");
  }
  expect(needsFit(["ffmpeg"], linux, observedAt + 60_001)).toBe("unknown");
  expect(needsFit(["ffmpeg"], linux, observedAt - 1)).toBe("unknown");
  expect(needsFit(["ffmpeg"], readMachinePlatform({ platform: linux }), observedAt)).toBe(
    "unknown",
  );
  for (const started of [0, 10_000_000]) {
    const fromPeer = readMachinePlatform({ platform: linux }, started);
    expect(needsFit(["ffmpeg"], fromPeer, started + 100)).toBe("yes");
    expect(needsFit(["ffmpeg"], fromPeer, started + 60_001)).toBe("unknown");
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

it("recognizes operating an app without mistaking a mention for a requirement", () => {
  for (const prompt of [
    "Open the project in Skydive",
    "Check the microphone with Skydive",
    "Use Skydive’s debugger",
    "Skydive internals investigation",
    "Open the installed Skydive.app",
    "Don't use FFmpeg, but inspect Skydive.",
    "Required program: Skydive",
  ])
    expect(resolveNeeds(undefined, "", prompt), prompt).toEqual({
      needs: ["skydive"],
      unknown: undefined,
    });
  for (const prompt of [
    "Do not use ffmpeg",
    "Don't run Blender",
    "Without Skydive",
    "No Xcode build required",
    "Write docs about how to run Skydive",
    "Compare with Blender",
    "Use the installed dependencies",
    "Using the installed CLI",
    "Requires installed packages",
    "This needs app permissions",
  ])
    expect(resolveNeeds(undefined, "", prompt), prompt).toEqual({ needs: [], unknown: undefined });
  for (const prompt of [
    "Required app: WidgetMaker",
    "Use the installed copy of WidgetMaker",
    "Use the installed WidgetMaker",
    "Requires app WidgetMaker",
    "Open WidgetMaker.app",
  ])
    expect(resolveNeeds(undefined, "", prompt).unknown).toBe("widgetmaker");
  expect(resolveNeeds(["ffmpeg"], "", "Do not use FFmpeg").needs).toEqual(["ffmpeg"]);
});

it.effect("probes a repeated requirement once and reports a single refusal if missing", () =>
  Effect.gen(function* () {
    const probes: string[] = [];
    yield* checkLocalNeeds(["ffmpeg", "ffmpeg"]).pipe(
      Effect.provideService(ProgramSupport, {
        check: async (name) => {
          probes.push(name);
          return "enabled";
        },
      }),
    );
    expect(probes).toEqual(["ffmpeg"]);
    expect(unmetNeeds(["ffmpeg", "ffmpeg"], undefined)).toEqual(["FFmpeg status unknown"]);
  }),
);

it.effect("does not treat a timed out program check as a known installation", () =>
  Effect.gen(function* () {
    const check = yield* checkLocalNeeds(["ffmpeg"]).pipe(
      Effect.provideService(ProgramSupport, { check: () => new Promise(() => {}) }),
      Effect.flip,
      Effect.forkChild,
    );
    yield* TestClock.adjust("3 seconds");
    const failure = yield* Fiber.join(check);
    expect(failure.message).toContain("FFmpeg status unknown");
  }),
);
