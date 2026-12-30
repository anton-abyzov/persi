import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { IPHONE_PROVEN_EXAMPLES, IPHONE_STOP_SENTENCE } from "../../onboarding/iphoneExamples";
import {
  IPHONE_MIRRORING_SUPPORT_URL,
  iphoneRowState,
  IPhoneRowView,
  openIphoneMirroring,
  type IPhoneRowState,
} from "./IPhoneRow";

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

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

const view = async (state: IPhoneRowState, open = false) => {
  await act(() => {
    renderer = create(
      <IPhoneRowView
        state={state}
        open={open}
        onOpenChange={() => {}}
        onOpenMirroring={() => {}}
        onRetry={() => {}}
        examples={[]}
      />,
    );
  });
};
const text = () => JSON.stringify(renderer!.toJSON());

describe("IPhoneRowView", () => {
  it("is ready to try only once Mac apps are allowed", async () => {
    await view("ready");
    expect(text()).toContain("Ready to try");
    expect(text()).not.toContain("Needs Mac apps first");
    await act(() => renderer!.unmount());
    await view("needs-mac-apps");
    expect(text()).toContain("Needs Mac apps first");
    expect(text()).not.toContain("Ready to try");
  });

  it("open, it names the approvals, the pause on pick-up and Apple's own page", async () => {
    await view("needs-mac-apps", true);
    for (const line of [
      "Allow Mac apps above.",
      "Ask an agent, and approve the access card for iPhone Mirroring the first time.",
      "The iPhone's camera and microphone do not work while mirrored, Face ID included.",
      "It pauses after a while with no activity, and stops when the iPhone is unlocked.",
      "It pauses when you pick the phone up.",
    ]) {
      expect(text()).toContain(line);
    }
    const link = renderer!.root.findByType("a");
    expect(link.props.href).toBe(IPHONE_MIRRORING_SUPPORT_URL);
    expect(link.props.target).toBe("_blank");
    expect(link.props.rel).toBe("noreferrer");
  });
});

describe("openIphoneMirroring", () => {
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
