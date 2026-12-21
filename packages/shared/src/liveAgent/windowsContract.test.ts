import { describe, expect, it } from "vite-plus/test";
import { matchApp, nameReply, type AppEntry } from "./appNames.ts";
import fixtures from "./fixtures.json" with { type: "json" };
import {
  LIVE_AGENT_LIVE_AUDIO_RECIPIENT,
  LIVE_AGENT_PLAN_VOICE_AUDIO_RECIPIENT,
  LIVE_AGENT_SETUP_REFUSALS,
  LIVE_AGENT_START_REFUSALS,
  parseSessionRequest,
  parseTurnRequest,
  speechAudioRecipients,
  type AgentCommand,
} from "./protocol.ts";
import {
  WINDOWS_TERMINAL_HOST_APP_IDS,
  assessCommand,
  describeAction,
  isDeniedWindowsAppName,
  type SafetyContext,
} from "./safetyRules.ts";

// Increment 1954: the optional Windows additions the desktop, server and web lanes call. Every
// case also pins the macOS answer of the same input, so a Mac caller that passes nothing new sees
// nothing new.

describe("Persi Jarvis on Windows: turn, session, refusal and speech glue", () => {
  const turn = fixtures.routes.turn[0]!.body as Record<string, unknown>;

  it("carries the PC platform on a turn and a session start, and reads no other value", () => {
    expect(parseTurnRequest({ ...turn, platform: "windows" })?.platform).toBe("windows");
    expect(parseTurnRequest(turn)?.platform).toBeUndefined();
    const start = { action: "start", mode: "act" } as const;
    expect(parseSessionRequest({ ...start, platform: "windows" })).toEqual({
      ...start,
      platform: "windows",
    });
    expect(parseSessionRequest(start)).toEqual(start);
    for (const platform of ["macos", "Windows", "", true, null]) {
      expect(parseTurnRequest({ ...turn, platform }), String(platform)).toBeNull();
      expect(parseSessionRequest({ ...start, platform }), String(platform)).toBeNull();
    }
    // An end request never names a platform.
    expect(
      parseSessionRequest({ action: "end", session: "session-1234", platform: "windows" }),
    ).toBeNull();
    // A PC that cannot run a session is told so, as a notice rather than a setup step.
    expect(LIVE_AGENT_START_REFUSALS).toContain("not_windows_ready");
    expect(LIVE_AGENT_SETUP_REFUSALS).not.toContain("not_windows_ready");
  });

  it("names audio recipients for the helper's platform, and the Mac ones as before", () => {
    const live = { speechBackend: "openai-live" } as const;
    const plan = { speechBackend: "chatgpt-voice" } as const;
    const cloud = { speechBackend: "openai-realtime" } as const;
    expect(speechAudioRecipients(live, true, true, true)).toEqual([
      LIVE_AGENT_LIVE_AUDIO_RECIPIENT,
    ]);
    expect(speechAudioRecipients(plan, true, true, true)).toEqual([
      LIVE_AGENT_PLAN_VOICE_AUDIO_RECIPIENT,
    ]);
    // GPT-Live and ChatGPT voice are not offered on Windows: the local model hears instead.
    expect(speechAudioRecipients(live, true, true, true, "windows")).toEqual([]);
    expect(speechAudioRecipients(plan, true, true, true, "windows")).toEqual([]);
    expect(speechAudioRecipients(cloud, true, true, true, "windows")).toEqual(["OpenAI"]);
    expect(speechAudioRecipients(cloud, false, true, true, "windows")).toEqual([]);
  });

  it("says this PC when nothing is found on Windows, and this Mac otherwise", () => {
    const index: AppEntry[] = [{ bundleId: "notepad.exe", names: ["Notepad"], running: true }];
    const none = matchApp("Photoshop", index);
    const browser = matchApp("the browser", index);
    if (none.kind === "one" || browser.kind === "one") throw new Error("expected no match");
    expect(nameReply("app", "Photoshop", none, "windows")).toBe(
      "I couldn't find an app called Photoshop on this PC.",
    );
    expect(nameReply("app", "the browser", browser, "windows")).toBe(
      "I couldn't find a browser on this PC.",
    );
    expect(nameReply("app", "Photoshop", none)).toBe(
      "I couldn't find an app called Photoshop on this Mac.",
    );
  });
});

describe("Persi Jarvis on Windows: the shared safety rules", () => {
  const base: SafetyContext = {
    task: "open my notes",
    app: { name: "Notepad", bundleId: "notepad.exe" },
    target: null,
    focused: null,
    typedSinceFocus: false,
    speculative: false,
  };
  const onPc = (command: AgentCommand, over: Partial<SafetyContext> = {}) =>
    assessCommand(command, { ...base, ...over }, "windows");
  const onMac = (command: AgentCommand, over: Partial<SafetyContext> = {}) =>
    assessCommand(command, { ...base, ...over });
  const field = (name: string, role = "AXTextField") => ({
    role,
    name,
    isTextField: true,
    isSecure: false,
  });
  const inApp = (bundleId: string) => ({ app: { name: bundleId, bundleId } });

  it("never opens a protected app, Persi or a terminal on a PC, by id, file or shown name", () => {
    const open = (name: string): AgentCommand => ({ verb: "open", name });
    for (const name of [
      "Windows Terminal",
      "powershell",
      "PowerShell 7",
      "pwsh",
      "Command Prompt",
      "cmd.exe",
      "C:\\Windows\\System32\\cmd.exe",
      "wsl",
      "KeePass",
      "1Password",
      "Persi",
      "persi-live-control.exe",
      "Settings",
      ...fixtures.denylistWindows.terminalAppIds,
    ])
      expect(onPc(open(name)), name).toMatchObject({
        verdict: "deny",
        reason: "never opens this app",
      });
    for (const name of ["Notepad", "Visual Studio Code", "msedge.exe", "Spotify"])
      expect(onPc(open(name)).verdict, name).toBe("allow");
    // The Mac rules read Mac names only: a Mac has no PowerShell app to refuse by name.
    expect(onMac(open("powershell")).verdict).toBe("allow");
    expect(onMac(open("Terminal")).verdict).toBe("deny");
    expect(onPc(open("Terminal")).verdict).toBe("deny");

    for (const app of ["windowsterminal.exe", "powershell.exe", "keepassxc.exe", "persi.exe"]) {
      const folder: AgentCommand = { verb: "openFolder", path: "C:\\Users\\Ada\\code", app };
      expect(onPc(folder).verdict, app).toBe("deny");
      // A Mac refuses Persi by name ("persi..."), and no other Windows id.
      expect(onMac(folder).verdict, `mac ${app}`).toBe(app === "persi.exe" ? "deny" : "allow");
    }
    expect(
      onPc({ verb: "openFolder", path: "C:\\Users\\Ada\\code", app: "code.exe" }).verdict,
    ).toBe("allow");
    const visit = (app: string): AgentCommand => ({
      verb: "visit",
      url: "https://example.com",
      app,
    });
    expect(onPc(visit("Windows PowerShell")).verdict).toBe("deny");
    expect(onPc(visit("Microsoft Edge")).verdict).toBe("allow");
  });

  it("opens a file on a PC only in a code editor, named by its Windows app id", () => {
    const file = (app: string): AgentCommand => ({
      verb: "openFile",
      path: "C:\\Users\\Ada\\code\\billing\\main.py",
      app,
    });
    for (const app of ["code.exe", "cursor.exe", "code---insiders.exe", "idea64.exe", "zed.exe"])
      expect(onPc(file(app)).verdict, app).toBe("allow");
    for (const app of [
      "cmd.exe",
      "wt.exe",
      "python.exe",
      "wscript.exe",
      "explorer.exe",
      "persi.exe",
    ])
      expect(onPc(file(app)), app).toMatchObject({
        verdict: "deny",
        reason: "opens files only in a code editor",
      });
    // The Mac rule is unchanged: a Windows id is no Mac editor.
    expect(onMac(file("code.exe")).verdict).toBe("deny");
    expect(describeAction(file("code.exe"), base)).toBe("Open the file \u201cmain.py\u201d");
    expect(
      describeAction({ verb: "openFolder", path: "/Users/ada/back\\slash", app: null }, base),
    ).toBe("Open the folder \u201cback\\slash\u201d");
  });

  it("never types, presses or clicks in a Windows terminal, nor acts in a protected app", () => {
    const type: AgentCommand = { verb: "type", text: "hello" };
    const press: AgentCommand = { verb: "press", keys: ["return"] };
    const click: AgentCommand = { verb: "click", x: 1, y: 1, button: "left", count: 1 };
    const focused = field("Command line");
    for (const id of fixtures.denylistWindows.terminalAppIds) {
      expect(onPc(type, { ...inApp(id), focused }), id).toMatchObject({
        verdict: "deny",
        reason: "never types or presses keys in a terminal",
      });
      expect(onPc(press, { ...inApp(id), focused }).verdict, id).toBe("deny");
      expect(onPc(click, inApp(id)).reason, id).toBe("never clicks or scrolls in a terminal");
    }
    // A Mac reading of the same id sees an ordinary text field.
    expect(onMac(type, { ...inApp("cmd.exe"), focused }).verdict).toBe("allow");
    for (const id of [...fixtures.denylistWindows.appIds, ...fixtures.denylistWindows.persiAppIds])
      expect(onPc(click, inApp(id)).reason, id).toBe("never acts in this app");
  });

  it("types in a Windows editor only while focus is known and is not its terminal", () => {
    expect([...WINDOWS_TERMINAL_HOST_APP_IDS]).toEqual(fixtures.terminalHostsWindows.appIds);
    const type: AgentCommand = { verb: "type", text: "const a = 1" };
    for (const id of fixtures.terminalHostsWindows.appIds) {
      const editor = inApp(id);
      expect(onPc(type, editor).reason, id).toBe("cannot tell whether a terminal has focus");
      expect(onPc(type, { ...editor, focused: field("Terminal 1, pwsh") }).verdict, id).toBe(
        "deny",
      );
      expect(onPc(type, { ...editor, focused: field("main.py", "AXTextArea") }).verdict, id).toBe(
        "allow",
      );
      expect(
        onPc({ verb: "click", x: 1, y: 1, button: "right", count: 1 }, editor).reason,
        id,
      ).toBe("never right or middle clicks in a terminal host");
    }
    expect(isDeniedWindowsAppName("code.exe")).toBe(false);
    expect(isDeniedWindowsAppName("")).toBe(false);
  });
});
