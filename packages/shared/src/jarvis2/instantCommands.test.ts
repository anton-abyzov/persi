import { describe, expect, it } from "vite-plus/test";
import {
  JARVIS2_INSTANT_EDGE_SCROLL_PX,
  JARVIS2_INSTANT_MAX_TYPE_CHARS,
  classifyJarvis2Action,
  parseInstantMacCommand,
  type Jarvis2InstantCommand,
  type Jarvis2ProposedAction,
} from "./safetyAndCommands.ts";

const final = { isPartial: false, turnActive: false } as const;

function actionOf(said: string): Jarvis2ProposedAction {
  const parsed = parseInstantMacCommand(said, final);
  if (parsed.kind !== "instant_action") {
    throw new Error(`"${said}" parsed as ${parsed.kind}, not instant_action`);
  }
  return parsed.action;
}

function shape(parsed: Jarvis2InstantCommand): unknown {
  if (parsed.kind !== "instant_action") return parsed.kind;
  const { id: _id, label: _label, ...rest } = parsed.action;
  return rest;
}

describe("Jarvis 2 instant command parity", () => {
  it("parses single-step scroll, switch, browser, press and type commands with no planner", () => {
    const table: ReadonlyArray<readonly [string, unknown]> = [
      ["scroll down", { kind: "scroll", deltaX: 0, deltaY: -360 }],
      ["Scroll down 3", { kind: "scroll", deltaX: 0, deltaY: -360 }],
      ["scroll up 5 times", { kind: "scroll", deltaX: 0, deltaY: 600 }],
      ["scroll down by two notches", { kind: "scroll", deltaX: 0, deltaY: -240 }],
      ["scroll up a little", { kind: "scroll", deltaX: 0, deltaY: 120 }],
      ["scroll down a lot.", { kind: "scroll", deltaX: 0, deltaY: -960 }],
      ["scroll to the top", { kind: "scroll", deltaX: 0, deltaY: JARVIS2_INSTANT_EDGE_SCROLL_PX }],
      [
        "scroll all the way down to the bottom of the page",
        { kind: "scroll", deltaX: 0, deltaY: -JARVIS2_INSTANT_EDGE_SCROLL_PX },
      ],
      ["go to the top", { kind: "scroll", deltaX: 0, deltaY: JARVIS2_INSTANT_EDGE_SCROLL_PX }],
      ["switch to Safari", { kind: "focus_app", targetApp: "Safari" }],
      ["switch to chrome", { kind: "focus_app", targetApp: "Google Chrome" }],
      ["focus Notes", { kind: "focus_app", targetApp: "Notes" }],
      ["go back", { kind: "hotkey", hotkey: "cmd+[" }],
      ["forward", { kind: "hotkey", hotkey: "cmd+]" }],
      ["reload the page", { kind: "hotkey", hotkey: "cmd+r" }],
      ["refresh", { kind: "hotkey", hotkey: "cmd+r" }],
      ["open a new tab", { kind: "hotkey", hotkey: "cmd+t" }],
      ["new tab", { kind: "hotkey", hotkey: "cmd+t" }],
      ["close this tab", { kind: "hotkey", hotkey: "cmd+w" }],
      ["close the window", { kind: "hotkey", hotkey: "cmd+shift+w" }],
      ["zoom in", { kind: "hotkey", hotkey: "cmd+=" }],
      ["press command shift T", { kind: "hotkey", hotkey: "cmd+shift+t" }],
      ["press cmd+L", { kind: "hotkey", hotkey: "cmd+l" }],
      ["hit escape", { kind: "hotkey", hotkey: "escape" }],
      ["press the page down key", { kind: "hotkey", hotkey: "pagedown" }],
      ["press down arrow", { kind: "hotkey", hotkey: "down" }],
      ["press command plus", { kind: "hotkey", hotkey: "cmd+=" }],
      ["press shift command left bracket", { kind: "hotkey", hotkey: "cmd+shift+[" }],
      ["press enter", { kind: "hotkey", hotkey: "return" }],
      ["press command q", { kind: "hotkey", hotkey: "cmd+q" }],
      ["type hello world", { kind: "type_text", text: "hello world" }],
      ['type "Dear team"', { kind: "type_text", text: "Dear team" }],
      ["type out 42.", { kind: "type_text", text: "42" }],
    ];
    for (const [said, expected] of table) {
      expect(shape(parseInstantMacCommand(said, final)), said).toEqual(expected);
    }
  });

  it("sends compound, unknown and overlong requests to the planner", () => {
    for (const said of [
      "scroll down and click send",
      "scroll down, then click send",
      "scroll down in Safari",
      "scroll down 99",
      "switch to Safari and open a new tab",
      "go back then reload",
      "press the send button",
      "press command",
      "press t command",
      "type hello and press enter",
      "type hello, world",
      `type ${"a".repeat(JARVIS2_INSTANT_MAX_TYPE_CHARS + 1)}`,
      "close all my tabs",
    ]) {
      expect(parseInstantMacCommand(said, final).kind, said).toBe("needs_planner");
    }
  });

  it("never acts on a partial transcript; only a pure stop interrupts an active turn", () => {
    for (const said of [
      "scroll down",
      "switch to Safari",
      "type hello",
      "press command r",
      "repeat that",
      "stop, I meant open Notes",
    ]) {
      expect(parseInstantMacCommand(said, { isPartial: true, turnActive: true }).kind, said).toBe(
        "ignore_filler",
      );
      expect(parseInstantMacCommand(said, { isPartial: true, turnActive: false }).kind, said).toBe(
        "ignore_filler",
      );
    }
    for (const said of ["wait", "hold on", "that's enough", "never mind", "cancel"]) {
      expect(parseInstantMacCommand(said, { isPartial: true, turnActive: true }).kind, said).toBe(
        "stop",
      );
      expect(parseInstantMacCommand(said, { isPartial: true, turnActive: false }).kind, said).toBe(
        "ignore_filler",
      );
    }
  });

  it("stops on the wider stop set and turns 'stop, I meant X' into stop plus a new request", () => {
    for (const said of [
      "stop",
      "Cancel.",
      "never mind",
      "nevermind",
      "hold on",
      "wait",
      "that's enough",
      "That is enough!",
    ]) {
      expect(parseInstantMacCommand(said, final).kind, said).toBe("stop");
    }
    expect(parseInstantMacCommand("stop, I meant open Notes", final)).toEqual({
      kind: "stop_and_correct",
      matched: "stop, I meant open Notes",
      correction: "open Notes",
    });
    expect(parseInstantMacCommand("no, I meant scroll up", final)).toMatchObject({
      kind: "stop_and_correct",
      correction: "scroll up",
    });
    expect(parseInstantMacCommand("wait I meant Safari", final)).toMatchObject({
      kind: "stop_and_correct",
      correction: "Safari",
    });
    // A correction that only stops again, or says nothing, is a plain stop.
    expect(parseInstantMacCommand("stop, I meant stop", final).kind).toBe("stop");
    expect(parseInstantMacCommand("stop, I meant uh", final).kind).toBe("stop");
    // Ordinary requests that start with a stop word are unchanged.
    expect(parseInstantMacCommand("stop the music", final).kind).toBe("needs_planner");
    expect(parseInstantMacCommand("Cancel my 3 o'clock", final).kind).toBe("needs_planner");
    expect(parseInstantMacCommand("wait for the page to load", final).kind).toBe("needs_planner");
  });

  it("parses repeat phrases as a request to repeat, never as a new action", () => {
    for (const said of ["repeat that", "repeat", "again", "do that again", "one more time"]) {
      expect(parseInstantMacCommand(said, final).kind, said).toBe("repeat_last");
    }
  });

  it("keeps every existing guard on each instant kind", () => {
    const safari = { frontmostApp: "Safari", frontmostBundleId: "com.apple.Safari" };
    const persi = { frontmostApp: "Persi", frontmostBundleId: "com.specweave.studio" };
    const terminal = { frontmostApp: "Terminal", frontmostBundleId: "com.apple.Terminal" };
    const settings = {
      frontmostApp: "System Settings",
      frontmostBundleId: "com.apple.systempreferences",
    };
    const messages = { frontmostApp: "Messages", frontmostBundleId: "com.apple.MobileSMS" };
    const decide = (said: string, context?: Parameters<typeof classifyJarvis2Action>[1]) =>
      classifyJarvis2Action(actionOf(said), context).decision;

    // Harmless steps in an ordinary app run at once.
    expect(decide("scroll down 3", safari)).toBe("harmless_immediate");
    expect(decide("reload", safari)).toBe("harmless_immediate");
    expect(decide("go back", safari)).toBe("harmless_immediate");
    expect(decide("press escape", safari)).toBe("harmless_immediate");
    expect(decide("type hello world", safari)).toBe("harmless_immediate");
    expect(decide("switch to Safari")).toBe("harmless_immediate");

    // Closing a tab or window and other non-navigation chords keep needing a physical click.
    expect(decide("close tab", safari)).toBe("confirm_physical_click");
    expect(decide("close window", safari)).toBe("confirm_physical_click");
    expect(decide("press command q", safari)).toBe("confirm_physical_click");
    expect(decide("press enter", safari)).toBe("confirm_physical_click");

    // Persi in front blocks every step; Persi's own windows are never a target.
    for (const said of ["scroll down", "reload", "press escape", "type yes", "new tab"]) {
      expect(decide(said, persi), said).toBe("blocked");
    }
    expect(parseInstantMacCommand("switch to Persi", final).kind).toBe("open_persi");
    expect(decide("switch to Persi Dev")).toBe("blocked");
    // "switch to Persi settings" names an allowlisted Persi page: it opens by id, never a focus step.
    expect(parseInstantMacCommand("switch to Persi settings", final).kind).toBe("navigate_persi");
    expect(
      classifyJarvis2Action({ id: "f", kind: "focus_app", targetApp: "Persi settings" }).decision,
    ).toBe("blocked");

    // Terminals, protected apps and messaging keep the physical-click rule (voice never approves).
    expect(decide("switch to Terminal")).toBe("confirm_physical_click");
    expect(decide("switch to iTerm")).toBe("confirm_physical_click");
    expect(decide("switch to System Settings")).toBe("confirm_physical_click");
    expect(decide("switch to Keychain Access")).toBe("confirm_physical_click");
    expect(decide("type ls", terminal)).toBe("confirm_physical_click");
    expect(decide("scroll down", settings)).toBe("confirm_physical_click");
    expect(decide("type hello", messages)).toBe("confirm_physical_click");
    for (const said of ["switch to Terminal", "close tab", "type ls"]) {
      const verdict = classifyJarvis2Action(actionOf(said), terminal);
      expect(verdict).toMatchObject({ voiceApprovalAllowed: false });
    }

    // Typed words keep the high-impact, shell and Persi-state guards.
    expect(decide("type delete everything", safari)).toBe("confirm_physical_click");
    expect(decide("type $(whoami)", safari)).toBe("confirm_physical_click");
    expect(decide("type statev2.sqlite", safari)).toBe("blocked");
    // Paths never pass as an app name.
    expect(parseInstantMacCommand("switch to /Applications/Safari.app", final).kind).not.toBe(
      "instant_action",
    );
  });
});
