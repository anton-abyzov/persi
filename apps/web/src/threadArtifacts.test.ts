import { expect, it } from "vite-plus/test";

import { expandBraceShorthand, fileLinkMetaAtPath } from "./markdown-links";
import {
  collectThreadArtifacts,
  findArtifactIndex,
  settleThreadArtifacts,
} from "./threadArtifacts";

const CWD = "/Users/me/Projects/github/specweave-studio";

it("lists the files, pages and links a thread names, newest first, once each", () => {
  const artifacts = collectThreadArtifacts(
    [
      {
        id: "m1",
        text: [
          "Draft: `/tmp/promo/victoria_email.html`, cover `/tmp/promo/snap-cover.jpg`.",
          "See [gitops #254](https://github.com/acme/gitops/pull/254).",
        ].join("\n"),
      },
      {
        id: "m2",
        text: [
          "Cut `/tmp/promo/snap-18s-master.mp4` and `/tmp/promo/voice.m4a`.",
          "Fixed `apps/web/src/app.ts:12` and again at `apps/web/src/app.ts:40`.",
          "Worktree: `~/Projects/github/studio-machine-label` and `png/app/`.",
          "Report: `docs/report.md`, deck https://example.com/deck.",
          "```",
          "cp /tmp/promo/example-only.png /tmp/promo/copy.png",
          "```",
        ].join("\n"),
      },
    ],
    CWD,
  );
  expect(artifacts.map((artifact) => [artifact.kind, artifact.name])).toEqual([
    ["link", "deck"],
    ["markdown", "report.md"],
    ["code", "app.ts"],
    ["audio", "voice.m4a"],
    ["video", "snap-18s-master.mp4"],
    ["link", "gitops #254"],
    ["image", "snap-cover.jpg"],
    ["html", "victoria_email.html"],
  ]);
  expect(artifacts[0]).toMatchObject({ url: "https://example.com/deck", host: "example.com" });
  expect(artifacts.find((artifact) => artifact.name === "app.ts")).toMatchObject({
    messageId: "m2",
    // The worktree the message names is the first guess; the host settles it.
    meta: { filePath: "/Users/me/Projects/github/studio-machine-label/apps/web/src/app.ts" },
  });
});

it("lists each file a brace list names, not the pattern", () => {
  const authored = collectThreadArtifacts(
    [
      {
        id: "a1",
        text: "Screenshots: `/tmp/run-identity/run-identity-{1440-dark,1440-light,1000-light}.png`.",
      },
    ],
    "/work",
  );
  expect(authored).toHaveLength(1);
  const artifacts = settleThreadArtifacts(authored, new Map());
  expect(artifacts.map((artifact) => artifact.name).toSorted()).toEqual([
    "run-identity-1000-light.png",
    "run-identity-1440-dark.png",
    "run-identity-1440-light.png",
  ]);
  expect(expandBraceShorthand("a-{x,y}-{1,2}.png")).toEqual([
    "a-x-1.png",
    "a-x-2.png",
    "a-y-1.png",
    "a-y-2.png",
  ]);
});

it("lists a fenced path list and files written outside the workspace", () => {
  const cws = "/Users/me/Downloads/cws";
  const artifacts = collectThreadArtifacts(
    [
      { id: "m1", text: `Assets are in \`${cws}/\`.` },
      { id: "m2", text: "Screenshots:\n```\nscreenshot-1.png\nscreenshot-2.png\n```\n" },
    ],
    CWD,
    [
      { path: `${cws}/SUBMISSION.md`, itemId: "write-1" },
      { path: `${CWD}/src/app.ts`, itemId: "write-2" },
    ],
  );
  const names = artifacts.map((artifact) => artifact.name);
  expect(names).toEqual(["screenshot-2.png", "screenshot-1.png", "SUBMISSION.md"]);
  const first = artifacts[0]!;
  expect("meta" in first && first.meta.filePath).toBe(`${cws}/screenshot-2.png`);
});

it("keeps the entries of an unchanged message, and reads it again when its places change", () => {
  const reply = { id: "m1", text: "Cover `cover.png`, notes `docs/notes.md`." };
  const paths = (messages: ReadonlyArray<{ id: string; text: string }>, cwd: string) =>
    collectThreadArtifacts(messages, cwd).flatMap((artifact) =>
      "meta" in artifact ? [artifact.meta.filePath] : [],
    );
  const before = collectThreadArtifacts([reply], CWD);
  // A running thread's list keeps its checks and rows while these are the same objects.
  const after = collectThreadArtifacts([reply, { id: "m2", text: "See `docs/plan.md`." }], CWD);
  expect(after.slice(1).every((artifact, index) => artifact === before[index])).toBe(true);
  expect(after).toHaveLength(before.length + 1);

  const folder = { id: "m3", text: "Assets are in `/Users/me/Downloads/cws/`." };
  expect(paths([reply, folder], CWD)).toEqual([
    `${CWD}/docs/notes.md`,
    "/Users/me/Downloads/cws/cover.png",
  ]);
  expect(paths([reply], "/work")).toEqual(["/work/docs/notes.md", "/work/cover.png"]);
});

it("lists a file once however its path is spelled", () => {
  const names = (text: string) => {
    const authored = collectThreadArtifacts([{ id: "m1", text }], "/work");
    return settleThreadArtifacts(authored, new Map()).map((artifact) => artifact.name);
  };
  expect(
    names(
      "`/tmp/e/x.png` `/tmp/e//x.png` `/tmp/e/./x.png` `/tmp/e/../e/x.png` [x](file:///tmp/e/x.png)",
    ),
  ).toEqual(["x.png"]);
  expect(names("`C:\\e\\x.png` `C:\\e\\.\\x.png` `C:/e/f/../x.png`")).toEqual(["x.png"]);
  // Another case, or another folder, may be another file.
  expect(names("`/tmp/e/x.png` `/tmp/e/X.png` `/tmp/f/x.png`")).toHaveLength(3);
});

it("lists a relative name the host settled and a full path to the same file once", () => {
  const authored = collectThreadArtifacts(
    [
      { id: "m1", text: "Saved `src/x.png`." },
      { id: "m2", text: "Notes in `docs/notes.md`." },
      { id: "m3", text: "See [the shot](/work/apps/web/src/x.png)." },
    ],
    "/work",
  );
  expect(authored).toHaveLength(3);
  const relative = authored.find((artifact) => artifact.messageId === "m1")!;
  // What the host answers when a search finds the file in a nested folder.
  const found = fileLinkMetaAtPath({}, "/work/apps/web/src/x.png", "/work");
  const settled = new Map([[relative.key, found]]);

  const artifacts = settleThreadArtifacts(authored, settled);
  expect(artifacts.map((artifact) => [artifact.name, artifact.messageId])).toEqual([
    ["x.png", "m3"],
    ["notes.md", "m2"],
  ]);
  // Listed where it is newest, under the key of its oldest mention: a viewer opened on the
  // older entry stays open when the newer message arrives.
  expect(artifacts[0]?.key).toBe(relative.key);
  expect(new Set(artifacts.map((artifact) => artifact.key)).size).toBe(artifacts.length);
  // Alone, it keeps the key it was written under, so an open viewer stays on it, and points at
  // the file the host found.
  const [alone] = settleThreadArtifacts([relative], settled);
  expect(alone?.key).toBe(relative.key);
  expect(alone && "meta" in alone ? alone.meta.filePath : null).toBe("/work/apps/web/src/x.png");
});

it("finds a file opened under its newer name once the older name settles", () => {
  const authored = collectThreadArtifacts(
    [
      { id: "m1", text: "Saved `src/x.png`." },
      { id: "m2", text: "See [the shot](/work/apps/web/src/x.png)." },
    ],
    "/work",
  );
  const [newer, older] = authored;
  // Before the host answers, the older name points at a first guess: two entries.
  const before = settleThreadArtifacts(authored, new Map());
  expect(before.map((artifact) => artifact.key)).toEqual([newer!.key, older!.key]);
  const opened = newer!.key;

  const settled = new Map([
    [older!.key, fileLinkMetaAtPath({}, "/work/apps/web/src/x.png", "/work")],
  ]);
  const after = settleThreadArtifacts(authored, settled);
  expect(after).toHaveLength(1);
  expect(after[0]?.key).toBe(older!.key);
  expect(findArtifactIndex(after, opened)).toBe(0);
  expect(findArtifactIndex(after, older!.key)).toBe(0);
  expect(findArtifactIndex(after, "file:/work/other.png")).toBe(-1);
});

it("leaves out placeholder paths and keeps real names with other punctuation", () => {
  const names = (text: string) => {
    const authored = collectThreadArtifacts([{ id: "m1", text }], "/work");
    return settleThreadArtifacts(authored, new Map()).map((artifact) => artifact.name);
  };
  for (const path of ["/tmp/<id>/x.png", "/tmp/$RUN/x.png", "/tmp/.../x.png"]) {
    expect(names(`Saved \`${path}\`.`)).toEqual([]);
    expect(names(`Saved [the shot](${path}).`)).toEqual([]);
  }
  expect(names("Saved `/tmp/<id>/{a,b}.png`.")).toEqual([]);
  expect(names("Saved [the shot](</tmp/a (1)/x.png>).")).toEqual(["x.png"]);
  for (const path of [["/tmp/", "{run}/x.png"].join("$"), "/tmp/$RUN_DIR/x.png"]) {
    expect(names(`Saved [the shot](${path}).`)).toEqual([]);
  }
  for (const path of ["/tmp/a(1)/x.png", "/tmp/a$b/x.png", "/tmp/a...b/x.png", "/tmp/$id/x.png"]) {
    expect(names(`Saved \`${path}\`.`)).toEqual(["x.png"]);
  }
  // Route files and prices start with a dollar sign.
  expect(names("See [the route](/work/src/routes/$id.tsx).")).toEqual(["$id.tsx"]);
  expect(names("See [the plan](/work/$100-plan.png).")).toEqual(["$100-plan.png"]);
});

it("keeps a file named beside a placeholder once the host finds it", () => {
  const authored = collectThreadArtifacts(
    [{ id: "m1", text: "Runs write `/tmp/<id>/x.png`; this one is `cover.png`." }],
    "/work",
  );
  expect(authored.map((artifact) => artifact.name)).toEqual(["cover.png"]);
  const settled = new Map([[authored[0]!.key, fileLinkMetaAtPath({}, "/work/cover.png", "/work")]]);
  expect(settleThreadArtifacts(authored, settled)).toMatchObject([
    { name: "cover.png", meta: { filePath: "/work/cover.png" } },
  ]);
});
