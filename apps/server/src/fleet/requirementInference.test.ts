import { expect, it } from "@effect/vitest";
import { resolveNeeds } from "./launchNeeds.ts";
import { requiredNeeds } from "./thisMachinePlatform.ts";
import * as Effect from "effect/Effect";

const resolve = (message: string) => resolveNeeds(undefined, "", message);

it.each([
  "Open Logic Pro",
  "Run DaVinci Resolve",
  "Run FFmpeg and Logic Pro",
  "Run Python 3.12",
  "Use WidgetMaker",
  "Use widgetmaker",
  "Use iMovie",
  "Use Docker",
  "Use Chrome",
  "Open Slack",
  "Inspect the WidgetMaker executable",
  "Use WidgetMaker to create a document",
  "Use Blender, FFmpeg, and WidgetMaker",
  "Please open WidgetMaker and export the clips",
  "Launch GraphMaster Pro",
  "This task requires Photoshop",
  "Run widgetmaker --export",
  "Inspect the installed copy of FooBar",
  "Use the WidgetMaker desktop app",
  "Required programs: Blender, FFmpeg, WidgetMaker",
  "Use Blender and WidgetMaker",
  "Use WidgetMaker and run FFmpeg",
  "Open the project in WidgetMaker",
  "Use Blender and then open WidgetMaker",
  "Requires WidgetMaker on Linux",
])("surfaces unfamiliar software in %s", (message) => {
  expect(resolve(message).unknown).toBeTruthy();
});

it.each([
  "Use the required application",
  "Requires a locally installed program",
  "Use Blender or FFmpeg",
  "Required program: unknown",
  "OS: FreeBSD",
  "OS: Linux or Windows",
  "Must run on Ubuntu",
])("does not silently place uncertain work in %s", (message) => {
  const result = resolve(message);
  expect(result.uncertain ?? result.unknown).toBeTruthy();
});

it.effect.each([
  "Run FFmpeg 7.1 or newer",
  "Use Blender >= 4.0",
  "FFmpeg v6.0 is required",
  "Requires Xcode version 16",
  "Requires macOS 15.2",
  "Use Node 22",
  "Use Blender 4",
  "Use WidgetMaker v3",
  "Use FFmpeg. Minimum version 7.",
  "Must run on Windows 11",
  "Use the latest Blender",
  "Use version 4.2 of Blender",
  "Use WidgetMaker 3.1",
  "Use the latest version of WidgetMaker",
  "Requires iOS Simulator 18",
  "Use FFmpeg (minimum version 6)",
  "Use macOS Sonoma",
])("does not silently drop a version in %s", (message) =>
  Effect.gen(function* () {
    const refused = yield* requiredNeeds(["macos"], "Check", message).pipe(Effect.flip);
    expect(refused.message).toMatch(/cannot verify.*version/i);
  }),
);

it.each([
  "Fix typo in Skydive README",
  "Review integration with FFmpeg",
  "Document how to open Persi.app",
  "Write docs about how to launch MyApp.app",
  "Use the existing dependencies and write a summary",
  "Run unit tests and update README",
  "Use Markdown for the report",
  "Use TypeScript and React to improve the form",
  "Write documentation about how to use WidgetMaker",
  "Compare WidgetMaker with Blender",
  "Do not use WidgetMaker",
  "Inspect the current branch",
  "Inspect RemoteWorkers and check caching",
  "Inspect ProjectionStore",
  "Use `checkLocalNeeds` in `HandoffReceiver`",
  "Use the ScheduledTaskService class",
  "Use SpecWeave",
  "Open Persi Settings",
  "Run Vitest",
  "Use AWS",
  "Use JWT",
  "Needs someone to confirm",
  "Needs Alex to confirm",
  "Fix the bug and run make.",
  "Run the build and review the logs",
  "Use the installed CLI",
  "Open the README",
  "Open Guide.md",
  "Run now",
  "Run locally",
  "Use English",
  "Prepare the release notes for version 4.0",
  "Explain how to use FFmpeg 7.0",
  "Use the project style and existing helpers",
  "Summarize the thread",
])("leaves ordinary work unconstrained in %s", (message) => {
  expect(resolve(message)).toEqual({ needs: [], unknown: undefined });
});

it.each([
  ["Run FFmpeg without audio", "ffmpeg"],
  ["Run FFmpeg 2 times", "ffmpeg"],
  ["Use Blender 3D to render the scene", "blender"],
  ["Run on macOS: 1. Build the app", "macos"],
  ["Never guess, render with Blender", "blender"],
  ["Check that there are no regressions and test in iOS Simulator", "ios_simulator"],
  ["Run Blender with no GPU", "blender"],
  ["Run Xcode build without code signing", "xcode"],
  ["Inspect Skydive internals without launching it", "skydive"],
  ["Inspect Skydive internals and explain how to fix the crash", "skydive"],
  ["Without audio, run FFmpeg", "ffmpeg"],
  ["Do not use Blender and then run FFmpeg", "ffmpeg"],
  ["Convert the video with FFmpeg", "ffmpeg"],
])("keeps the execution requirement in %s", (message, program) => {
  expect(resolve(message)).toEqual({ needs: [program], unknown: undefined });
});

it("combines typed and inferred constraints without relaxing explicit ones", () => {
  expect(resolveNeeds(["macos"], "", "Do not check minimum version. Update README.")).toEqual({
    needs: ["macos"],
    unknown: undefined,
  });
  expect(resolveNeeds(["macos"], "", "Use WidgetMaker").unknown).toBe("widgetmaker");
  expect(resolveNeeds(["linux"], "Render", "Use Blender and FFmpeg").needs.sort()).toEqual([
    "blender",
    "ffmpeg",
    "linux",
  ]);
  expect(resolve("Use Blender on Linux").needs.sort()).toEqual(["blender", "linux"]);
  expect(resolve("Requires app Blender").needs).toEqual(["blender"]);
  expect(resolve("Do not use FFmpeg. Open the file in Blender").needs).toEqual(["blender"]);
  expect(resolve("Use Skydive without changing any settings").needs).toEqual(["skydive"]);
  expect(resolve("This must run on macOS with Skydive").needs.sort()).toEqual(["macos", "skydive"]);
});
