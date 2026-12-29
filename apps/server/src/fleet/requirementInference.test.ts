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
  // Replaced bare lowercase "Use widgetmaker" (2073 standalone rule encoded the
  // false-positive bug where any lowercase clause-ending English word such as
  // "scheduled run alone", "the run saw", "its run status", or "run headless"
  // became an unknown program). Lowercase unfamiliar programs with explicit
  // markers or flags remain refused:
  "Required program: widgetmaker",
  "Use the widgetmaker app",
  "Open widgetmaker.app",
  "Use the installed Python",
  "Use the installed python",
  "Required program: curl",
  "Required program: python3",
  "Required program: `WidgetMaker`",
  "Open OBS",
  "Use GIMP",
  "Use VLC",
  "Use iMovie",
  "Use Docker",
  "Use Chrome",
  "Open Slack",
  "Inspect the WidgetMaker executable",
  "Use WidgetMaker to create a document",
  "Use Blender, FFmpeg, and WidgetMaker",
  "Use Postiz API and WidgetMaker",
  "Use Git, Postiz API, and WidgetMaker",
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
  // Review round 1 regressions: real software must stay refused
  "First run WidgetMaker to export the clips",
  "Next run WidgetMaker",
  "Have the agent run WidgetMaker",
  "Requires WidgetMaker to verify the export",
  "Needs Photoshop to send the file",
  "Requires Photoshop at the Mac",
  "Needs WidgetMaker available",
  "Use Google Chrome",
  "Use Google Earth Pro",
  "Open Google Drive for desktop",
  "Open Notion",
  "Open Linear",
  "Open OBS settings",
  "Open Photoshop preferences",
  "Use Photoshop's export dialog",
  "Use WidgetMaker service",
  "Tell Codex to open Photoshop",
  "Ask subagents to use WidgetMaker",
  "Use openSCAD",
  // Review round 3 regressions: pronouns/prepositions before use/run
  "To do this use Photoshop",
  "For this use Photoshop",
  "For that use OBS",
  "On the computer use Photoshop",
  "After that run WidgetMaker --export",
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
  "Run python 3.12",
  "Run curl v8.5",
  "Use curl >= 8",
  "First run Python 3.12",
  "Use FFmpeg and Python 3.12",
  "Use Blender and Node 22",
  "Use Blender and Python >= 3.12",
  "Use Node and Python 3.12",
  // Review round 2 regressions: .x wildcards, prerelease tags, and slash ranges
  "Use FFmpeg 7.x",
  "Requires FFmpeg >= 7.x",
  "Requires Blender 4.x",
  "Requires Xcode 26.x",
  "Requires macOS 15.x",
  "Use macOS 15-beta",
  "Run FFmpeg v7-beta",
  "Use FFmpeg 7/8",
  "Use Node 22.x",
  "Requires Node >=22.x",
  "Use Python 3.x",
  "Use Node 22-alpine",
  // Review round 3 regressions: tight operators, parenthesized known versions, slash range
  "Requires FFmpeg>=7.1",
  "Requires Blender>=4.2",
  "Requires Xcode>=26",
  "Requires macOS>=15",
  "Use FFmpeg<8",
  "Use FFmpeg=7.1",
  "Use Node>=22",
  "Requires Python>=3.12",
  "Requires Python~=3.12",
  "Requires WidgetMaker>=3",
  "Use Blender(4.2)",
  "Requires macOS(15)",
  "Use Node 22/24",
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
  "Use Node 22/npm 10",
  "Use Node 22/Python 3.12",
  "Use Python 3/pip",
  "Use Node 22/lts",
  "Use Node 22/24/26",
  "Use Node 22/npm/pnpm",
  "Use Python 3/pip/uv",
  "Use Python 3/Node.js 22",
  "Use Node 22/Next.js 15",
  "Run Node 22/npm/pnpm",
  "Run Python 3/Node.js 22",
  "Use Git and Node 22/npm/pnpm",
  "run node 22/24/26",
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
  // Real December 28, 2026 diagnosis phrases (routines & thread launches):
  "Run `curl -s -A 'facebookexternalhit/1.1' https://example.com` and confirm:",
  "In /Users/anton/.specwithcode/m5/evidence/new-year/, run `python3 -I status.py`.",
  "A later successful scheduled run alone cannot prove this one.",
  "Spoken requests need Anton at the Mac, so they cannot run in the same idle window.",
  "If it still arrives after January 15, 2027, recommend that the owner open Bing Webmaster Tools to read the example URLs.",
  "Report how many such pages the run saw; fix it once",
  "Read the owner thread with studio_thread_read: the latest messages and its run status.",
  'On M5 run python3 -B "/Users/anton/.specwithcode/m4/scratch/2026-12-24-s1-s5-release/s1-preflight.py".',
  "Read expected exact caption and use GET only on the scheduler.",
  "For Instagram, only use the Postiz API for the status and returned release URL.",
  "The run finished.",
  "Run headless in CI.",
  "Run headless",
  // Additional prose, CLI, HTTP verb, person, and web-service regressions:
  "Use POST for webhook creation and HEAD to check headers",
  "Use PUT or PATCH only on draft records, never DELETE",
  "Run git -C repo status",
  "Run vitest --run",
  "Run status.py --json",
  "Needs Anton to unlock the phone",
  "Requires Elena's approval before proceeding",
  "Open Google Search Console to check indexing",
  "Open Cloudflare Dashboard for error counts",
  "Start Monday at 10:00 AM",
  "Run Step 1 and verify outputs",
  "Use JSON or YAML for configuration",
  "Verify Persi #2134 in normal use",
  "On January 2, 2027 (run date 20270102): fetch public receipt.",
  "Run sleep 60 before retrying",
  "Made with Claude in Persi, the free open source app I build.",
  "Use transferId to check progress or resume interrupted transfers.",
  "Always use clientRequestId f12-threads-2026-12-27-handoff in every run.",
  // Review round 1 regressions: ordinary local phrases, CLI args, lists, inspect
  "Inspect the local crash evidence",
  "Run local smoke checks",
  "Open the local server",
  "Run sleep 0.5",
  "Run timeout 0.5 cmd",
  "Run ssh 192.168.1.5",
  "Run bash 01-build.sh",
  "Run node 1-setup.mjs",
  "Run python3 2026-report.py",
  "Run touch -t 202612290000 marker.txt",
  "Use HTML and Tailwind",
  "Use SVG or Canvas",
  "Run tests, Anton said",
  "Do not edit, commit, push, run simulators or xcodebuild",
  "Inspect Increment 2104",
  "Inspect Figure 3",
  "Inspect Slide 4",
  "Needs Anton for approval",
  "Needs Anton and Elena to confirm",
  // Review round 2 regressions: desktop-app APIs, determiner+run, function calls
  "Use the Slack API",
  "Use the Notion API to read the page",
  "Use the Telegram API for the status",
  "Use the Figma API",
  "Use the Linear API",
  "this run uses --jobs 1",
  "In this run WebFetch saved files",
  "The scheduled run Anton started",
  "Use crypto.randomBytes(32)",
  "Use setTimeout(100)",
  "Use Math.max(3)",
  "Use Array(10)",
  // Review round 3 regressions: numeric filenames, paths, and ISO dates as CLI args
  "run python3 1.py",
  "run node 3.test.js",
  "run node 22/index.js",
  "run python3 2026/report.py",
  "run bash 2026-12-29/run.sh",
  "run bash 10-setup/install.sh",
  "run git 2026-12-29",
  "run python3 7-zip/extract.py",
  "run node 10-setup/bin/start",
  "run node 10-setup/start",
  "Run node 10-setup/start",
  "execute node 10-setup/start",
  "run node 2026/12/run.sh",
  "run git and node 10-setup/start",
  "run bash 10-setup/01-start.sh",
  "run node 10-setup/1.js",
  "run python3 2026/12/29.py",
  "run python3 2026/12-29/run.py",
  "run node 10-setup/2-foo/start.js",
])("leaves ordinary work unconstrained in %s", (message) => {
  expect(resolve(message)).toEqual({ needs: [], unknown: undefined });
});

it.each([
  ["Run FFmpeg without audio", "ffmpeg"],
  ["Run FFmpeg 2 times", "ffmpeg"],
  ["Run `ffmpeg -i input.mp4`", "ffmpeg"],
  ["Use `Blender`", "blender"],
  ["Use Git and Blender", "blender"],
  ["Use FFmpeg and Anton will review", "ffmpeg"],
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
  ["Requires Anton and Blender at the Mac", "blender"],
  ["Run build.sh and ffmpeg", "ffmpeg"],
  ["Run checks and FFmpeg", "ffmpeg"],
  ["Use tests and Blender", "blender"],
  ["Use the postiz API and Blender", "blender"],
])("keeps the execution requirement in %s", (message, program) => {
  expect(resolve(message)).toEqual({ needs: [program], unknown: undefined });
});

it("combines typed and inferred constraints without relaxing explicit ones", () => {
  expect(resolveNeeds(["macos"], "", "Do not check minimum version. Update README.")).toEqual({
    needs: ["macos"],
    unknown: undefined,
  });
  expect(
    resolveNeeds(
      ["macos"],
      "Check status",
      "Run `curl -s https://example.com` and use GET only. Spoken requests need Anton at the Mac.",
    ),
  ).toEqual({
    needs: ["macos"],
    unknown: undefined,
  });
  expect(resolveNeeds(["macos"], "", "Use WidgetMaker").unknown).toBe("widgetmaker");
  expect(resolveNeeds(["macos"], "", "Use Postiz API and WidgetMaker").unknown).toBe("widgetmaker");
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

it("stays linear on long hyphenated or slash-separated CLI arguments", () => {
  expect(resolve(`Run node 1${"-".repeat(120)}`).uncertain).toMatch(/cannot verify.*version/i);
  expect(resolve(`run python3 1${"-a".repeat(50)}`).uncertain).toMatch(/cannot verify.*version/i);
  expect(resolve(`run node 1${"/1".repeat(50)}`).uncertain).toMatch(/cannot verify.*version/i);
  expect(
    resolve(
      "run persi 2104-fix-the-wording-of-every-launch-check-so-that-a-plain-daily-brief-can-start-again-on-each-machine-at-any-hour-of-a-day",
    ),
  ).toEqual({ needs: [], unknown: undefined });
});
