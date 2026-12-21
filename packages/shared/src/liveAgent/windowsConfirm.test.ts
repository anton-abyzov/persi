import { describe, expect, it } from "vite-plus/test";
import { isDeniedApp, isDeniedWindowsApp, isWindowsTerminalApp } from "./protectedApps.ts";
import {
  LIVE_AGENT_CONSENT_VERSION,
  LIVE_AGENT_DEFAULT_CONFIG,
  LIVE_AGENT_SHARE_SCREEN,
  consentCovers,
  parseConfig,
  parseConfigPatch,
  parseGrant,
  sameLiveAgentShare,
  type AgentCommand,
  type LiveAgentShare,
} from "./protocol.ts";
import {
  TERMINAL_HOST_BUNDLE_IDS,
  WINDOWS_CONFIRM_KIND_IDS,
  WINDOWS_TERMINAL_HOST_APP_IDS,
  assessCommand,
  couldBeKept,
  isTerminalApp,
  type SafetyContext,
} from "./safetyRules.ts";

// Increment 1954: a PC asks wherever a Mac asks. Windows apps of a kind the confirm rules know
// (messaging, mail, file managers, browsers) are read as that kind, and the Windows chords that
// close, quit, paste or send mail are judged as their Mac twins. Every case pins the Mac answer of the same
// input too, so a Mac caller sees nothing new.

const base: SafetyContext = {
  task: "tidy up",
  app: { name: "Notepad", bundleId: "notepad.exe" },
  target: null,
  focused: null,
  typedSinceFocus: false,
  speculative: false,
};
const inApp = (bundleId: string, over: Partial<SafetyContext> = {}): SafetyContext => ({
  ...base,
  app: { name: bundleId, bundleId },
  ...over,
});
const onPc = (command: AgentCommand, ctx: SafetyContext) => assessCommand(command, ctx, "windows");
const onMac = (command: AgentCommand, ctx: SafetyContext) => assessCommand(command, ctx);
const button = (name: string) => ({ role: "AXButton", name, isTextField: false, isSecure: false });
// A field whose name says nothing of sending: only the app's kind makes Return ask.
const notes = { role: "AXTextArea", name: "Notes", isTextField: true, isSecure: false };

describe("Persi Jarvis on Windows: confirmations", () => {
  it("maps only apps that no deny, terminal or terminal-host rule reads, on either platform", () => {
    for (const [pc, mac] of Object.entries(WINDOWS_CONFIRM_KIND_IDS)) {
      expect(pc, pc).toBe(pc.toLowerCase());
      expect(pc.endsWith(".exe"), pc).toBe(true);
      for (const id of [pc, mac]) {
        expect(isDeniedApp(id), id).toBe(false);
        expect(isDeniedWindowsApp(id), id).toBe(false);
        expect(isTerminalApp(id), id).toBe(false);
        expect(isWindowsTerminalApp(id), id).toBe(false);
        expect(TERMINAL_HOST_BUNDLE_IDS.has(id), id).toBe(false);
        expect(WINDOWS_TERMINAL_HOST_APP_IDS.has(id), id).toBe(false);
      }
    }
  });

  it("asks before Return in a messaging or mail app on a PC, as in its Mac twin", () => {
    const press: AgentCommand = { verb: "press", keys: ["return"] };
    for (const [pc, mac] of [
      ["slack.exe", "com.tinyspeck.slackmacgap"],
      ["ms-teams.exe", "com.microsoft.teams2"],
      ["outlook.exe", "com.microsoft.outlook"],
      ["olk.exe", "com.microsoft.outlook"],
    ] as const) {
      const focused = { focused: notes };
      expect(onPc(press, inApp(pc, focused)), pc).toMatchObject({
        verdict: "confirm",
        // A PC keyboard says Enter.
        confirmText: `Press Enter to send in ${pc}`,
      });
      expect(onMac(press, inApp(mac, focused)), mac).toMatchObject({
        verdict: "confirm",
        confirmText: `Press Return to send in ${mac}`,
      });
      // The Mac rules read Mac ids only, as before increment 1954.
      expect(onMac(press, inApp(pc, focused)).verdict, `mac ${pc}`).toBe("allow");
      // Typing there may draft a message: the action risk check scores it on a PC too.
      const type: AgentCommand = { verb: "type", text: "on my way" };
      expect(couldBeKept(type, inApp(pc, focused), "windows"), pc).toBe(true);
      expect(couldBeKept(type, inApp(pc, focused)), `mac ${pc}`).toBe(false);
    }
    // An app of no known kind is unchanged on a PC.
    expect(onPc(press, inApp("notepad.exe", { focused: notes })).verdict).toBe("allow");
  });

  it("asks before a drag in File Explorer, and names the Recycle Bin for a drop on it", () => {
    const drag: AgentCommand = {
      verb: "drag",
      x1: 10,
      y1: 10,
      x2: 400,
      y2: 400,
      via: [],
      button: "left",
      holdMs: 0,
      ms: null,
      mods: [],
    };
    const file = { target: button("report.pdf") };
    expect(onPc(drag, inApp("explorer.exe", file))).toMatchObject({
      verdict: "confirm",
      reason: "moves files",
      confirmText: "Move \u201creport.pdf\u201d in explorer.exe",
    });
    expect(onMac(drag, inApp("explorer.exe", file)).verdict).toBe("allow");
    const toBin = {
      ...file,
      drop: {
        app: { name: "File Explorer", bundleId: "explorer.exe" },
        target: button("Recycle Bin"),
        inWindow: true,
      },
    };
    expect(onPc(drag, inApp("explorer.exe", toBin))).toMatchObject({
      verdict: "confirm",
      reason: "delete action",
      confirmText: "Move \u201creport.pdf\u201d to the Recycle Bin in explorer.exe",
    });
    // The Mac pill keeps its word.
    expect(onMac(drag, inApp("com.apple.finder", toBin))).toMatchObject({
      confirmText: "Move \u201creport.pdf\u201d to the Trash in com.apple.finder",
    });
  });

  it("judges Alt+F4, Ctrl+W and Ctrl+V as Cmd+Q, Cmd+W and Cmd+V, and names the chord pressed", () => {
    const press = (...keys: string[]): AgentCommand => ({ verb: "press", keys });
    // Named as the app is, so a request that names it can ask to quit it.
    const ctx = base;
    for (const keys of [
      ["alt", "f4"],
      ["ctrl", "w"],
      ["ctrl", "f4"],
      ["ctrl", "v"],
    ]) {
      const pc = onPc(press(...keys), ctx);
      expect(pc.verdict, keys.join("+")).toBe("confirm");
      if (pc.verdict !== "confirm") continue;
      expect(pc.confirmText, keys.join("+")).toContain(keys.join("+"));
      expect(pc.confirmText, keys.join("+")).not.toContain("cmd");
      // A Mac never reads these chords as closing, quitting or pasting.
      expect(onMac(press(...keys), ctx).verdict, `mac ${keys.join("+")}`).toBe("allow");
    }
    // A close the request asked for is routine, as on a Mac.
    expect(onPc(press("alt", "f4"), { ...ctx, task: "quit Notepad" }).verdict).toBe("allow");
    expect(onPc(press("ctrl", "w"), { ...ctx, task: "close this tab" }).verdict).toBe("allow");
    // Pasting into a text field is typing, on both.
    const field = { ...ctx, focused: notes };
    expect(onPc(press("ctrl", "v"), field).verdict).toBe(onMac(press("cmd", "v"), field).verdict);
    // Any other Ctrl chord is unchanged.
    expect(onPc(press("ctrl", "t"), ctx).verdict).toBe("allow");
  });

  it("judges Alt+S in a mail app as Mail's send shortcut, and names Alt+S", () => {
    const altS: AgentCommand = { verb: "press", keys: ["alt", "s"] };
    const body = { role: "AXTextArea", name: "Message body", isTextField: true, isSecure: false };
    for (const pc of ["outlook.exe", "olk.exe", "hxoutlook.exe"]) {
      expect(onPc(altS, inApp(pc, { focused: body })), pc).toMatchObject({
        verdict: "confirm",
        reason: "send shortcut",
        confirmText: `Press alt+s to send in ${pc}`,
      });
      // A Mac reads neither the Windows id nor the chord as sending.
      expect(onMac(altS, inApp(pc, { focused: body })).verdict, `mac ${pc}`).toBe("allow");
    }
    // The Mac control: Mail's own send chord asks there, as before increment 1954.
    expect(
      onMac({ verb: "press", keys: ["cmd", "shift", "d"] }, inApp("com.apple.mail")),
    ).toMatchObject({
      verdict: "confirm",
      confirmText: "Press cmd+shift+d to send in com.apple.mail",
    });
    // A message composer in any app asks too; elsewhere Alt+S is unchanged.
    const reply = { role: "AXTextArea", name: "Reply", isTextField: true, isSecure: false };
    expect(onPc(altS, inApp("notepad.exe", { focused: reply })).verdict).toBe("confirm");
    expect(onPc(altS, inApp("notepad.exe", { focused: notes })).verdict).toBe("allow");
  });
});

describe("Persi Jarvis on Windows: one app shared in the config, consent and grant", () => {
  const pcApp: LiveAgentShare = {
    kind: "app",
    name: "Visual Studio Code",
    bundleId: "code.exe",
    path: "C:\\Users\\Example\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe",
  };
  const consent = {
    recipients: ["OpenAI"],
    version: LIVE_AGENT_CONSENT_VERSION,
    share: pcApp,
  };
  const config = { ...LIVE_AGENT_DEFAULT_CONFIG, enabled: true, share: pcApp, consent };

  it("reads a Windows app share only for a PC, and keeps the Mac reading as before", () => {
    expect(parseConfig(config, "windows")).toMatchObject({ share: pcApp });
    expect(parseConfig(config)).toBeNull();
    expect(parseConfigPatch({ share: pcApp }, "windows")).toEqual({ share: pcApp });
    expect(parseConfigPatch({ share: pcApp })).toBeNull();
    expect(parseConfigPatch({ consent }, "windows")).toEqual({ consent });
    expect(parseConfigPatch({ consent })).toBeNull();
    // The whole screen is the same on both.
    for (const platform of ["macos", "windows"] as const)
      expect(parseConfigPatch({ share: LIVE_AGENT_SHARE_SCREEN }, platform)).toEqual({
        share: LIVE_AGENT_SHARE_SCREEN,
      });
  });

  it("covers consent and grants for the PC app it names, and nothing for a Mac reader", () => {
    expect(consentCovers(config, ["OpenAI"], [], "windows")).toBe(true);
    expect(consentCovers(config, ["OpenAI"])).toBe(false);
    const other = { ...pcApp, path: "C:\\Tools\\Code.exe" };
    expect(consentCovers({ ...config, share: other }, ["OpenAI"], [], "windows")).toBe(false);
    expect(sameLiveAgentShare(pcApp, { ...pcApp }, "windows")).toBe(true);
    expect(sameLiveAgentShare(pcApp, { ...pcApp })).toBe(false);
    const grant = {
      session: "hands-0123456789abcdef0123456789abcdef",
      expiresAtMs: 1_000,
      share: pcApp,
      configVersion: 1,
      provider: "openai",
      model: "gpt-test",
      mode: "act",
      decider: "planner",
      recipients: ["OpenAI"],
      grid: false,
      capUsd: 1,
    };
    expect(parseGrant(grant, "windows")).toEqual(grant);
    expect(parseGrant(grant)).toBeNull();
  });
});
