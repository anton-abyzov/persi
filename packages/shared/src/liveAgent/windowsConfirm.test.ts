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
    // A message composer in any app asks too; elsewhere Alt+S is a menu accelerator, which asks
    // with its own words rather than the send wording.
    const reply = { role: "AXTextArea", name: "Reply", isTextField: true, isSecure: false };
    expect(onPc(altS, inApp("notepad.exe", { focused: reply }))).toMatchObject({
      verdict: "confirm",
      reason: "send shortcut",
    });
    expect(onPc(altS, inApp("notepad.exe", { focused: notes }))).toMatchObject({
      verdict: "confirm",
      reason: "activates a control",
      confirmText: "Press alt+s in notepad.exe",
    });
  });

  it("reads a paste or close chord with Shift or Alt added as its Mac twin, as the Mac rules do", () => {
    const press = (...keys: string[]): AgentCommand => ({ verb: "press", keys });
    for (const keys of [
      ["ctrl", "alt", "v"],
      ["ctrl", "shift", "alt", "v"],
      ["ctrl", "alt", "w"],
      ["ctrl", "shift", "f4"],
      ["ctrl", "alt", "f4"],
      ["alt", "shift", "f4"],
    ]) {
      const chord = keys.join("+");
      const pc = onPc(press(...keys), base);
      expect(pc.verdict, chord).toBe("confirm");
      if (pc.verdict !== "confirm") continue;
      // The pill names the keys pressed, never the Mac twin.
      expect(pc.confirmText, chord).toBe(`Press ${chord} in Notepad`);
      expect(pc.reason, chord).toBe(
        keys.includes("v") ? "pastes outside a text field" : "can close a window or quit an app",
      );
      // A Mac reads no Ctrl chord as pasting, closing or quitting.
      expect(onMac(press(...keys), base).verdict, `mac ${chord}`).toBe("allow");
    }
    // The Mac control: Paste and Match Style with Option asks there, as before increment 1954.
    expect(onMac(press("cmd", "alt", "v"), base)).toMatchObject({
      verdict: "confirm",
      reason: "pastes outside a text field",
    });
    // Paste Special into a credential field is refused, as any paste is.
    const pin = { role: "AXTextField", name: "PIN", isTextField: true, isSecure: false };
    expect(onPc(press("ctrl", "alt", "v"), { ...base, focused: pin })).toMatchObject({
      verdict: "deny",
      reason: "never pastes into a credential field",
    });
    // A close the request asks for is still routine with Shift added; with Alt it always asks.
    expect(onPc(press("ctrl", "shift", "f4"), { ...base, task: "close this window" }).verdict).toBe(
      "allow",
    );
    expect(onPc(press("ctrl", "alt", "w"), { ...base, task: "close this window" }).verdict).toBe(
      "confirm",
    );
  });

  it("asks before Alt with a letter or digit on a PC: a menu or dialog accelerator", () => {
    const press = (...keys: string[]): AgentCommand => ({ verb: "press", keys });
    const dialog = inApp("explorer.exe", {
      app: { name: "File Explorer", bundleId: "explorer.exe" },
    });
    for (const keys of [
      ["alt", "y"],
      ["alt", "n"],
      ["alt", "shift", "y"],
      ["shift", "alt", "d"],
      ["alt", "1"],
    ]) {
      const chord = keys.join("+");
      expect(onPc(press(...keys), dialog), chord).toMatchObject({
        verdict: "confirm",
        reason: "activates a control",
        confirmText: `Press ${chord} in File Explorer`,
      });
      // A Mac reads Option with a letter as typing a character, as before increment 1954.
      expect(onMac(press(...keys), dialog).verdict, `mac ${chord}`).toBe("allow");
    }
    // AltGr (Ctrl+Alt) types a character on a PC and stays as it was.
    expect(onPc(press("ctrl", "alt", "e"), dialog).verdict).toBe("allow");
    expect(onPc(press("ctrl", "alt", "shift", "q"), dialog).verdict).toBe("allow");
    // Alt with a named key is no accelerator: browser back and forward run as before.
    expect(onPc(press("alt", "left"), inApp("msedge.exe")).verdict).toBe("allow");
    expect(onPc(press("alt", "right"), inApp("msedge.exe")).verdict).toBe("allow");
    // A plain letter is typing.
    expect(onPc(press("y"), { ...dialog, focused: notes }).verdict).toBe("allow");
    // Alt+S in Outlook keeps its send wording.
    expect(onPc(press("alt", "s"), inApp("outlook.exe"))).toMatchObject({
      reason: "send shortcut",
      confirmText: "Press alt+s to send in outlook.exe",
    });
  });

  it("asks before Alt alone, F10 or a letter on a menu or a dialog's button on a PC", () => {
    const press = (...keys: string[]): AgentCommand => ({ verb: "press", keys });
    const explorer = inApp("explorer.exe", {
      app: { name: "File Explorer", bundleId: "explorer.exe" },
    });
    // Alt alone and F10 open the menu bar, where the next letter runs an item; Alt+Space opens
    // the window's system menu, where the next letter moves, sizes or closes the window.
    for (const keys of [
      ["alt"],
      ["shift", "alt"],
      ["f10"],
      ["shift", "f10"],
      ["alt", "space"],
      ["shift", "alt", "space"],
    ]) {
      const chord = keys.join("+");
      expect(onPc(press(...keys), explorer), chord).toMatchObject({
        verdict: "confirm",
        reason: "activates a control",
        confirmText: `Press ${chord} in File Explorer`,
      });
      expect(onMac(press(...keys), explorer).verdict, `mac ${chord}`).toBe("allow");
    }
    // In a delete dialog with Yes focused, or in an open menu, a letter alone picks a control.
    for (const focused of [
      button("Yes"),
      { role: "AXCheckBox", name: "Do this for all", isTextField: false, isSecure: false },
      { role: "AXMenuItem", name: "File", isTextField: false, isSecure: false },
      { role: "AXMenuBar", name: "Application", isTextField: false, isSecure: false },
    ]) {
      for (const keys of [["y"], ["d"], ["shift", "n"], ["3"]]) {
        const label = `${keys.join("+")} on ${focused.role}`;
        expect(onPc(press(...keys), { ...explorer, focused }), label).toMatchObject({
          verdict: "confirm",
          reason: "activates a control",
          confirmText: `Press ${keys.join("+")} in File Explorer`,
        });
        expect(onMac(press(...keys), { ...explorer, focused }).verdict, `mac ${label}`).toBe(
          "allow",
        );
      }
    }
    // Typing a letter into a field, a list's type-ahead and a key with unknown focus run as before.
    const row = { role: "AXRow", name: "notes.txt", isTextField: false, isSecure: false };
    expect(onPc(press("y"), { ...explorer, focused: notes }).verdict).toBe("allow");
    expect(onPc(press("n"), { ...explorer, focused: row }).verdict).toBe("allow");
    expect(onPc(press("y"), explorer).verdict).toBe("allow");
    // Other keys are no menu keys: F11, Ctrl+F10, Alt with Ctrl, Tab and Escape run as before, and
    // so do Ctrl+Space and AltGr+Space (Ctrl+Alt), which open no system menu.
    for (const keys of [
      ["f11"],
      ["ctrl", "f10"],
      ["ctrl", "alt"],
      ["tab"],
      ["escape"],
      ["ctrl", "space"],
      ["ctrl", "alt", "space"],
    ])
      expect(onPc(press(...keys), explorer).verdict, keys.join("+")).toBe("allow");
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
