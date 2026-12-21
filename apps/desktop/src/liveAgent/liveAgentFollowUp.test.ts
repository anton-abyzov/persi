import { WINDOWS_FOLDER_EDITOR_APP_IDS } from "@specweave-studio/shared/liveAgent/appNames";
import {
  LIVE_AGENT_FOLLOW_UP_TTL_MS,
  type FrontWindow,
} from "@specweave-studio/shared/liveAgent/protocol";
import { describe, expect, it } from "vite-plus/test";

import {
  RecentTargets,
  WINDOWS_TITLED_EDITORS,
  answerTarget,
  followUpFact,
  followUpOpen,
  isWorkspaceApp,
  sameWindow,
  targetOf,
  workspaceLabel,
  type FollowUpFront,
} from "./liveAgentFollowUp.ts";

const VSCODE = { name: "Visual Studio Code", bundleId: "com.microsoft.VSCode", pid: 99 };
const SAFARI = { name: "Safari", bundleId: "com.apple.Safari", pid: 7 };
const PYTHON: FrontWindow = {
  id: 11,
  title: "main.py \u2014 Python Test \u2014 Visual Studio Code",
};
const OTHER: FrontWindow = {
  id: 12,
  title: "notes.md \u2014 Other Project \u2014 Visual Studio Code",
};

function rig() {
  const clock = { now: 1_000 };
  const record = new RecentTargets(() => clock.now);
  return { clock, record };
}

const ZED = { name: "Zed", bundleId: "dev.zed.Zed", pid: 42 };
// The same apps on a PC, by Windows app id (increment 1954).
const PC_VSCODE = { name: "Visual Studio Code", bundleId: "code.exe", pid: 99 };
const PC_EDGE = { name: "Microsoft Edge", bundleId: "msedge.exe", pid: 7 };
const PC_EXPLORER = { name: "File Explorer", bundleId: "explorer.exe", pid: 5 };
const PC_PYTHON: FrontWindow = { id: 11, title: "main.py - Python Test - Visual Studio Code" };
const PC_OTHER: FrontWindow = { id: 12, title: "notes.md - Other Project - Visual Studio Code" };
const TERMINAL = { name: "Terminal", bundleId: "com.apple.Terminal", pid: 31 };
const ONE_PASSWORD = { name: "1Password", bundleId: "com.1password.1password", pid: 32 };

const front = (
  app: FollowUpFront["app"],
  window: FrontWindow | null,
  chosen = true,
  windows?: number,
  focusOnOtherDisplay = false,
): FollowUpFront => ({
  app,
  window,
  chosen,
  ...(windows === undefined ? {} : { windows }),
  ...(focusOnOtherDisplay ? { focusOnOtherDisplay } : {}),
});

describe("the follow-up record", () => {
  it.each([
    ["the person's editor, nothing kept", false, front(VSCODE, PYTHON), "focus", "Python Test"],
    ["another app, nothing kept", false, front(SAFARI, null), "none", null],
    ["the same editor window as kept", true, front(VSCODE, PYTHON), "focus", "Python Test"],
    ["the kept editor behind Persi", true, front(VSCODE, PYTHON, false), "recent", "Python Test"],
    [
      "another app behind Persi",
      true,
      front(SAFARI, null, false),
      "ask",
      "In Safari or in Python Test?",
    ],
    [
      "another app the person chose",
      true,
      front(SAFARI, null),
      "ask",
      "In Safari or in Python Test?",
    ],
    [
      "another window of the same editor",
      true,
      front(VSCODE, OTHER),
      "ask",
      "In Other Project or in Python Test?",
    ],
    [
      "another window of the same editor behind Persi",
      true,
      front(VSCODE, OTHER, false),
      "ask",
      "In Other Project or in Python Test?",
    ],
  ] as const)("resolves %s", (_, kept, look, kind, detail) => {
    const { record } = rig();
    if (kept) record.confirm(targetOf(VSCODE, PYTHON));
    const found = record.resolve(look);
    expect(found.kind).toBe(kind);
    if (found.kind === "ask") expect(found.text).toBe(detail);
    else if (found.kind !== "none") expect(found.target.workspace).toBe(detail);
  });

  it.each([
    [
      "the person's editor, nothing kept",
      false,
      front(PC_VSCODE, PC_PYTHON),
      "focus",
      "Python Test",
    ],
    ["another app, nothing kept", false, front(PC_EDGE, null), "none", null],
    ["the same editor window as kept", true, front(PC_VSCODE, PC_PYTHON), "focus", "Python Test"],
    [
      "the kept editor behind Persi",
      true,
      front(PC_VSCODE, PC_PYTHON, false),
      "recent",
      "Python Test",
    ],
    [
      "another app the person chose",
      true,
      front(PC_EDGE, null),
      "ask",
      "In Microsoft Edge or in Python Test?",
    ],
    [
      "another window of the same editor",
      true,
      front(PC_VSCODE, PC_OTHER),
      "ask",
      "In Other Project or in Python Test?",
    ],
  ] as const)("resolves %s on a PC", (_, kept, look, kind, detail) => {
    const clock = { now: 1_000 };
    const record = new RecentTargets(() => clock.now, "windows");
    if (kept) record.confirm(targetOf(PC_VSCODE, PC_PYTHON, null, "windows"));
    const found = record.resolve(look);
    expect(found.kind).toBe(kind);
    if (found.kind === "ask") expect(found.text).toBe(detail);
    else if (found.kind !== "none") expect(found.target.workspace).toBe(detail);
  });

  it("keeps the Mac record blind to Windows app ids and the PC record blind to Mac ones", () => {
    const mac = rig().record;
    expect(mac.resolve(front(PC_VSCODE, PC_PYTHON)).kind).toBe("none");
    mac.confirm(targetOf(PC_VSCODE, PC_PYTHON));
    expect(mac.latest()).toBeNull();
    const pc = new RecentTargets(() => 1_000, "windows");
    expect(pc.resolve(front(VSCODE, PYTHON)).kind).toBe("none");
    pc.confirm(targetOf(VSCODE, PYTHON, null, "windows"));
    expect(pc.latest()).toBeNull();
  });

  it("never guesses between two windows it cannot tell apart", () => {
    const { record } = rig();
    // A cold launch was proven before its window showed: app only.
    record.confirm(targetOf(VSCODE, null));
    const two = record.resolve(front(VSCODE, OTHER, false, 2));
    expect(two).toMatchObject({ kind: "ask", options: [] });
    if (two.kind === "ask")
      expect(two.text).toBe(
        "Which Visual Studio Code window? Bring it to the front, then say it again.",
      );
    // The person's own front window is theirs to pick.
    expect(record.resolve(front(VSCODE, OTHER, true, 2)).kind).toBe("focus");
    // A window count the helper never said is no proof of one window.
    expect(record.resolve(front(VSCODE, OTHER, false)).kind).toBe("ask");
    expect(record.resolve(front(VSCODE, OTHER, false, 1)).kind).toBe("recent");
  });

  it("never takes a window that is not on this display as the target", () => {
    const { record } = rig();
    // Nothing kept: the person's editor with no window here, or its focus on another display.
    expect(record.resolve(front(VSCODE, null)).kind).toBe("none");
    expect(record.resolve(front(VSCODE, PYTHON, true, 1, true)).kind).toBe("none");
    record.confirm(targetOf(VSCODE, null));
    for (const look of [
      front(VSCODE, null),
      front(VSCODE, null, true, 0),
      front(VSCODE, PYTHON, true, 1, true),
      front(VSCODE, null, false, 0),
      front(VSCODE, null, false, 1),
      front(VSCODE, PYTHON, false, 0),
      front(VSCODE, PYTHON, false, 1, true),
    ])
      expect(record.resolve(look)).toMatchObject({ kind: "ask", options: [] });
    // Exactly one window of the app here, and it is in the picture.
    expect(record.resolve(front(VSCODE, PYTHON, false, 1)).kind).toBe("recent");
  });

  it.each([
    ["Terminal", TERMINAL],
    ["a denied app", ONE_PASSWORD],
  ])("never confirms, offers or uses %s", (_, app) => {
    const { record } = rig();
    record.confirm(targetOf(app, { id: 3, title: "Python Test" }));
    expect(record.latest()).toBeNull();
    expect(record.size).toBe(1);
    expect(record.resolve(front(app, { id: 3, title: "Python Test" })).kind).toBe("none");
    record.confirm(targetOf(VSCODE, PYTHON));
    // The person's terminal is never an option, and nothing is switched without a question.
    expect(record.resolve(front(app, { id: 3, title: "Python Test" })).kind).toBe("none");
    expect(record.resolve(front(app, { id: 3, title: "Python Test" }, false, 1)).kind).toBe("none");
  });

  it("takes the editor window the person put in front when no name tells two apart", () => {
    const { record } = rig();
    record.confirm(targetOf(ZED, { id: 11, title: "main.rs" }));
    // Zed titles name no workspace: a question could not be answered.
    expect(record.resolve(front(ZED, { id: 12, title: "notes.md" }))).toMatchObject({
      kind: "focus",
      target: { windowId: 12 },
    });
    // Behind Persi the window is not the person's pick: it still asks them to bring it forward.
    expect(record.resolve(front(ZED, { id: 12, title: "notes.md" }, false, 2))).toMatchObject({
      kind: "ask",
      options: [],
    });
  });

  it("takes the front one of two editor windows that show the same workspace name", () => {
    const { record } = rig();
    record.confirm(targetOf(VSCODE, PYTHON));
    // A second worktree whose folder has the same name.
    const twin = { id: 12, title: "notes.md \u2014 Python Test \u2014 Visual Studio Code" };
    expect(record.resolve(front(VSCODE, twin))).toMatchObject({
      kind: "focus",
      target: { windowId: 12, workspace: "Python Test" },
    });
    // Two names that differ still get the question.
    expect(record.resolve(front(VSCODE, OTHER))).toMatchObject({
      kind: "ask",
      text: "In Other Project or in Python Test?",
    });
  });

  it("dates a question's recent option from when it was confirmed", () => {
    const { clock, record } = rig();
    record.confirm(targetOf(VSCODE, PYTHON));
    clock.now += 30_000;
    expect(record.resolve(front(SAFARI, null))).toMatchObject({ kind: "ask", recentAt: 1_000 });
  });

  it("keeps failures but never uses one as a target", () => {
    const { record } = rig();
    record.fail();
    expect(record.latest()).toBeNull();
    expect(record.resolve(front(SAFARI, null, false)).kind).toBe("none");
    record.confirm(targetOf(VSCODE, PYTHON));
    record.fail();
    expect(record.latest()?.target.workspace).toBe("Python Test");
    expect(record.size).toBe(3);
  });

  it("forgets by age, by count and on clear", () => {
    const { clock, record } = rig();
    record.confirm(targetOf(VSCODE, PYTHON));
    clock.now += LIVE_AGENT_FOLLOW_UP_TTL_MS;
    expect(record.latest()).not.toBeNull();
    clock.now += 1;
    expect(record.latest()).toBeNull();
    expect(record.size).toBe(0);

    record.confirm(targetOf(VSCODE, PYTHON));
    // Four more requests that proved nothing keep it; the fifth pushes it out.
    for (let i = 0; i < 4; i++) record.fail();
    expect(record.latest()).not.toBeNull();
    record.fail();
    expect(record.latest()).toBeNull();
    expect(record.size).toBe(5);

    record.confirm(targetOf(VSCODE, PYTHON));
    record.clear();
    expect(record.size).toBe(0);
  });
});

describe("follow-up words and facts", () => {
  it.each([
    ["main.py \u2014 Python Test \u2014 Visual Studio Code", "Python Test"],
    ["\u25cf main.py - Python Test - Visual Studio Code - Insiders", "Python Test"],
    // One name before the app may be a file or a tab with no folder open: no workspace.
    ["Python Test", null],
    ["Welcome \u2014 Visual Studio Code", null],
    ["Python Test (Workspace) \u2014 Visual Studio Code", "Python Test"],
    ["Visual Studio Code", null],
    ["", null],
  ])("reads the workspace of %j", (title, label) => {
    expect(workspaceLabel("com.microsoft.VSCode", title)).toBe(label);
  });

  it("never cuts a character in half at the length limit", () => {
    const label = workspaceLabel("com.apple.finder", `${"a".repeat(119)}\u{1F600}b`);
    expect(label).toBe("a".repeat(119));
  });

  it("reads no workspace from a window it does not know", () => {
    expect(workspaceLabel("com.apple.Safari", "Python Test \u2014 Docs")).toBeNull();
    expect(workspaceLabel("com.apple.finder", "Chapter 3")).toBe("Chapter 3");
  });

  it.each([
    ["code.exe", "main.py - Python Test - Visual Studio Code", "Python Test"],
    ["Code.exe", "\u25cf main.py - Python Test - Visual Studio Code", "Python Test"],
    ["code---insiders.exe", "main.py - Python Test - Visual Studio Code - Insiders", "Python Test"],
    ["cursor.exe", "main.py - Python Test - Cursor", "Python Test"],
    ["windsurf.exe", "Python Test (Workspace) - Windsurf", "Python Test"],
    ["vscodium.exe", "Welcome - VSCodium", null],
    ["code.exe", "Visual Studio Code", null],
    ["explorer.exe", "Chapter 3 - File Explorer", "Chapter 3"],
    ["explorer.exe", "Chapter 3", "Chapter 3"],
    // The full path in the title bar: only the folder's own name, never the path.
    ["explorer.exe", "C:\\Users\\someone\\Documents\\Chapter 3", "Chapter 3"],
    [
      "explorer.exe",
      `C:\\Users\\someone\\Documents\\${"nested-folder\\".repeat(12)}invoices - File Explorer`,
      "invoices",
    ],
    [
      "explorer.exe",
      `C:\\Users\\someone\\Documents\\${"a".repeat(150)} - File Explorer`,
      "a".repeat(120),
    ],
    ["msedge.exe", "Python Test - Docs - Microsoft Edge", null],
    // A Mac id reads nothing on a PC.
    ["com.microsoft.VSCode", "main.py - Python Test - Visual Studio Code", null],
    ["com.apple.finder", "Chapter 3", null],
  ])("reads the workspace of %s %j on a PC", (id, title, label) => {
    expect(workspaceLabel(id, title, "windows")).toBe(label);
  });

  it("keeps the Mac reading of Windows app ids as it was", () => {
    expect(workspaceLabel("code.exe", "main.py - Python Test - Visual Studio Code")).toBeNull();
    expect(workspaceLabel("explorer.exe", "Chapter 3")).toBeNull();
    expect(isWorkspaceApp("code.exe")).toBe(false);
    expect(isWorkspaceApp("com.microsoft.VSCode")).toBe(true);
    expect(isWorkspaceApp("com.apple.finder")).toBe(true);
  });

  it("names a PC's folder editors and File Explorer as workspace apps by their Windows ids", () => {
    for (const id of WINDOWS_TITLED_EDITORS) {
      expect(WINDOWS_FOLDER_EDITOR_APP_IDS.has(id), id).toBe(true);
      expect(isWorkspaceApp(id, "windows"), id).toBe(true);
    }
    for (const id of ["zed.exe", "sublime-text.exe", "idea64.exe", "pycharm64.exe", "explorer.exe"])
      expect(isWorkspaceApp(id, "windows"), id).toBe(true);
    for (const id of ["msedge.exe", "notepad.exe", "com.microsoft.VSCode", "com.apple.finder"])
      expect(isWorkspaceApp(id, "windows"), id).toBe(false);
  });

  it.each([
    ["Python Test", "Python Test"],
    ["in Visual Studio Code", "Python Test"],
    ["VS Code", "Python Test"],
    ["Safari", "Safari"],
    ["the first one", "Safari"],
    ["second", "Python Test"],
    ["open chapter 4", null],
    ["in the Python Test window, please", "Python Test"],
    ["quit Safari", null],
    ["not Safari", null],
    ["open Safari", null],
    ["close Python Test", null],
    ["search Safari for cats", null],
    ["type hello in Visual Studio Code", null],
  ])("answers the question with %j", (text, picked) => {
    const options = [targetOf(SAFARI, null), targetOf(VSCODE, PYTHON)];
    expect(answerTarget(text, options)?.workspace ?? answerTarget(text, options)?.app ?? null).toBe(
      picked,
    );
  });

  it("asks again when an answer fits two windows of one app", () => {
    const options = [targetOf(VSCODE, OTHER), targetOf(VSCODE, PYTHON)];
    expect(answerTarget("Visual Studio Code", options)).toBeNull();
    expect(answerTarget("Other Project", options)?.windowId).toBe(12);
  });

  it.each([
    ["VS Code", "code.exe"],
    ["in VS Code", "code.exe"],
    ["Edge", "msedge.exe"],
    ["in Edge, please", "msedge.exe"],
    ["Python Test", "code.exe"],
    ["the first one", "msedge.exe"],
    ["second", "code.exe"],
    ["quit Edge", null],
  ])("answers a Windows follow-up question with %j", (text, bundleId) => {
    const options = [
      targetOf(PC_EDGE, null, null, "windows"),
      targetOf(PC_VSCODE, PC_PYTHON, null, "windows"),
    ];
    expect(answerTarget(text, options, "windows")?.bundleId ?? null).toBe(bundleId);
  });

  it("matches Windows spoken aliases for Chrome and Word without changing macOS default", () => {
    const chrome = { name: "Google Chrome", bundleId: "chrome.exe", pid: 40 };
    const word = { name: "Microsoft Word", bundleId: "winword.exe", pid: 41 };
    const options = [
      targetOf(chrome, null, null, "windows"),
      targetOf(word, null, null, "windows"),
    ];
    expect(answerTarget("Chrome", options, "windows")?.bundleId).toBe("chrome.exe");
    expect(answerTarget("Word", options, "windows")?.bundleId).toBe("winword.exe");
    // Default macOS lookup does not map Windows executable ids through WINDOWS_ALIAS_BUNDLE_IDS.
    expect(answerTarget("Word", options)).toBeNull();
    expect(
      answerTarget("VS Code", [
        targetOf(PC_EDGE, null, null, "windows"),
        targetOf(PC_VSCODE, PC_PYTHON, null, "windows"),
      ]),
    ).toBeNull();
  });

  it.each([
    ["Open Chapter 3", "Chapter 3"],
    ["open chapter three", "chapter three"],
    ["open the chapter 3 folder", null],
    ["open chapter 3 in VS Code", null],
    ["open the Foo app", null],
    ["Open Photoshop", null],
    ["open Teams", null],
  ])("takes %j as a follow-up open", (text, name) => {
    expect(followUpOpen(text)).toBe(name);
  });

  it("names the workspace only for the window in the picture", () => {
    const target = targetOf(VSCODE, PYTHON);
    expect(followUpFact(target, "recent", 0, 42_400, VSCODE, PYTHON)).toEqual({
      app: "Visual Studio Code",
      workspace: "Python Test",
      source: "recent",
      agoS: 42,
    });
    expect(followUpFact(target, "recent", 0, 1_000, VSCODE, OTHER)).toEqual({
      app: "Visual Studio Code",
      source: "recent",
      agoS: 1,
    });
    expect(followUpFact(target, "focus", 0, 1_000, SAFARI, null)).toBeNull();
    // A folder Persi opened is kept by its last name only; only a title in the picture is sent.
    const opened = targetOf(VSCODE, { id: 11, title: "" }, "/Users/someone/code/python-test/");
    expect(opened.workspace).toBe("python-test");
    expect(followUpFact(opened, "recent", 0, 0, VSCODE, { id: 11, title: "" })).toEqual({
      app: "Visual Studio Code",
      source: "recent",
      agoS: 0,
    });
  });

  it("names the workspace only for the window in the picture on a PC", () => {
    const target = targetOf(PC_VSCODE, PC_PYTHON, null, "windows");
    expect(target.workspace).toBe("Python Test");
    expect(followUpFact(target, "recent", 0, 42_400, PC_VSCODE, PC_PYTHON, "windows")).toEqual({
      app: "Visual Studio Code",
      workspace: "Python Test",
      source: "recent",
      agoS: 42,
    });
    expect(followUpFact(target, "recent", 0, 1_000, PC_VSCODE, PC_OTHER, "windows")).toEqual({
      app: "Visual Studio Code",
      source: "recent",
      agoS: 1,
    });
    expect(sameWindow(target, { ...PC_VSCODE, pid: 100 }, PC_OTHER, "windows")).toBe(false);
    // A folder Persi opened on a PC is kept by its last name only, after a backslash too.
    const opened = targetOf(
      PC_EXPLORER,
      { id: 11, title: "" },
      "C:\\Users\\someone\\code\\python-test\\",
      "windows",
    );
    expect(opened.workspace).toBe("python-test");
    expect(
      followUpFact(opened, "recent", 0, 0, PC_EXPLORER, { id: 11, title: "" }, "windows"),
    ).toEqual({ app: "File Explorer", source: "recent", agoS: 0 });
  });
});
