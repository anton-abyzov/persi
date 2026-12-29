import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { IPHONE_PROVEN_EXAMPLES, IPHONE_STOP_SENTENCE } from "../../onboarding/iphoneExamples";
import { iphoneRowState, openIphoneMirroring } from "./IPhoneRow";

describe("iphoneRowState", () => {
  it.each([
    ["Mac apps allowed", { screenRecording: true, accessibility: true }, "ready"],
    ["neither", { screenRecording: false, accessibility: false }, "needs-mac-apps"],
    ["Accessibility missing", { screenRecording: true, accessibility: false }, "needs-mac-apps"],
    ["Screen Recording missing", { screenRecording: false, accessibility: true }, "needs-mac-apps"],
  ] as const)("%s", (_name, status, state) => {
    expect(iphoneRowState({ status, error: null })).toBe(state);
  });

  it("a failed check wins over an earlier granted answer", () => {
    const status = { screenRecording: true, accessibility: true };
    expect(iphoneRowState({ status, error: "Could not check permissions." })).toBe(
      "could-not-check",
    );
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("openIphoneMirroring", () => {
  it("is ready to try once Mac apps are allowed", async () => {
    await view("ready");
    expect(text()).toContain("Ready to try");
    expect(text()).not.toContain("Needs Mac apps first");
  });

  it("open, it shows the button, the three steps, the stop line and the limits", async () => {
    await view("needs-mac-apps", { open: true });
    for (const line of [
      "Open iPhone Mirroring and enter your iPhone's passcode once.",
      "Allow Mac apps above.",
      "Ask an agent, and approve the access card for iPhone Mirroring the first time.",
      "Tell the agent where to stop. These examples do.",
      "One Mac and one iPhone at a time.",
      "Not available in the EU.",
      "Latin text only.",
      "It pauses when you pick the phone up.",
    ]) {
      expect(text()).toContain(line);
    }
    const link = renderer.root.find(
      (node) => node.type === "a" && node.props.href === IPHONE_MIRRORING_SUPPORT_URL,
    );
    expect(link.props.target).toBe("_blank");
    expect(text()).not.toMatch(/asks? (you )?before posting/i);
  });

  it("is false without the bridge or when the call fails", async () => {
    vi.stubGlobal("window", { desktopBridge: undefined });
    await expect(openIphoneMirroring()).resolves.toBe(false);
    vi.stubGlobal("window", {
      desktopBridge: { openIphoneMirroring: () => Promise.reject(new Error("no")) },
    });
    await expect(openIphoneMirroring()).resolves.toBe(false);
  });
});

describe("what the row claims", () => {
  it("lists only the example that was run on a phone (1395 D-05)", () => {
    expect(IPHONE_PROVEN_EXAMPLES).toEqual([
      "Walk through the App Store app on the phone and screenshot each screen.",
    ]);
  });

  it("gives a stop to say and never claims the app asks before posting (D-01, D-07)", () => {
    expect(IPHONE_STOP_SENTENCE).toBe(
      'Tell the agent where to stop, for example "stop before Share and ask me".',
    );
    for (const line of [IPHONE_STOP_SENTENCE, ...IPHONE_PROVEN_EXAMPLES]) {
      expect(line).not.toMatch(/\b(Persi|the app|we)\b.*\b(asks?|stops?)\b/i);
      expect(line).not.toMatch(/These examples do/);
    }
  });
});
