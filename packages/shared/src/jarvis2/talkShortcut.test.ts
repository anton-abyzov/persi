import { describe, expect, it } from "vite-plus/test";

import {
  JARVIS2_DEFAULT_CONFIG,
  JARVIS2_DEFAULT_TALK_SHORTCUT,
  applyJarvis2ConfigPatch,
  isJarvis2ShortcutShape,
  parsePersiJarvisShortcut,
  persiJarvisHeldShortcut,
  resolveJarvis2TalkShortcut,
} from "./protocol.ts";
import { classifyJarvis2Action } from "./safetyAndCommands.ts";

describe("Jarvis 2 talk shortcut preference resolution", () => {
  const legacy = parsePersiJarvisShortcut(JSON.stringify({ enabled: false, shortcut: "Control+Shift+J" }));

  it("explicit Jarvis 2 setting > Persi Jarvis preference > default", () => {
    expect(resolveJarvis2TalkShortcut({ talkShortcut: "Control+Alt+K" }, legacy)).toMatchObject({
      accelerator: "Control+Alt+K",
      source: "jarvis2",
    });
    expect(resolveJarvis2TalkShortcut({ talkShortcut: null }, legacy)).toMatchObject({
      accelerator: "Control+Shift+J",
      source: "persi-jarvis",
    });
    expect(resolveJarvis2TalkShortcut({}, null)).toMatchObject({
      accelerator: JARVIS2_DEFAULT_TALK_SHORTCUT,
      source: "default",
    });
    // A damaged legacy chord falls through to the default.
    const bad = parsePersiJarvisShortcut(JSON.stringify({ enabled: true, shortcut: "H" }));
    expect(resolveJarvis2TalkShortcut({}, bad).source).toBe("default");
  });

  it("knows which chord Persi Jarvis holds while it is on", () => {
    expect(persiJarvisHeldShortcut(legacy)).toBeNull();
    expect(persiJarvisHeldShortcut({ enabled: true, shortcut: null })).toBe(
      JARVIS2_DEFAULT_TALK_SHORTCUT,
    );
    expect(persiJarvisHeldShortcut({ enabled: true, shortcut: "Control+Shift+J" })).toBe(
      "Control+Shift+J",
    );
  });

  it("validates the chord on patch and clears it with null", () => {
    expect(isJarvis2ShortcutShape("Control+Alt+H")).toBe(true);
    expect(isJarvis2ShortcutShape("Control+Alt")).toBe(false);
    expect(applyJarvis2ConfigPatch(JARVIS2_DEFAULT_CONFIG, { talkShortcut: "Q" }, 1_000)).toMatchObject({
      ok: false,
      code: "invalid_shortcut",
    });
    const set = applyJarvis2ConfigPatch(JARVIS2_DEFAULT_CONFIG, { talkShortcut: " Control+Alt+K " }, 1_000);
    expect(set.ok && set.config.talkShortcut).toBe("Control+Alt+K");
    if (set.ok) {
      const cleared = applyJarvis2ConfigPatch(set.config, { talkShortcut: null }, 1_000);
      expect(cleared.ok && cleared.config.talkShortcut).toBeNull();
      const untouched = applyJarvis2ConfigPatch(set.config, { speakReplies: true }, 1_000);
      expect(untouched.ok && untouched.config.talkShortcut).toBe("Control+Alt+K");
    }
  });
});

describe("guards still hold for requests from the typed entry and the talk shortcut", () => {
  it("blocks Persi self-control and keeps terminals on a physical click", () => {
    expect(
      classifyJarvis2Action(
        { id: "typed-self", kind: "click", targetApp: "Persi", label: "Approve (Physical Click)" },
        { frontmostApp: "Persi", frontmostBundleId: "com.specweave.persi" },
      ).decision,
    ).toBe("blocked");
    expect(
      classifyJarvis2Action(
        { id: "typed-term", kind: "type_text", targetApp: "Notes", text: "rm -rf ~\n" },
        { frontmostApp: "Terminal", frontmostBundleId: "com.apple.Terminal" },
      ),
    ).toMatchObject({ decision: "confirm_physical_click", voiceApprovalAllowed: false });
  });
});
