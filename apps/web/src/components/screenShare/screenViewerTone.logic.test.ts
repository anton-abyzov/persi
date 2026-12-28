import { describe, expect, it } from "vite-plus/test";

import { screenViewerEndWords, type ScreenViewerEnd } from "./screenViewer.logic";
import { screenViewerEndTone, screenViewerHeaderState } from "./screenViewerTone.logic";

const ENDS: ReadonlyArray<ScreenViewerEnd> = [
  { kind: "ended_here" },
  { kind: "reason", reason: "viewer_ended" },
  { kind: "reason", reason: "stopped_at_machine" },
  { kind: "reason", reason: "denied" },
  { kind: "reason", reason: "protocol_error" },
  { kind: "reason", reason: "time_limit" },
  { kind: "reason", reason: "app_quit" },
  { kind: "machine_key_changed" },
  { kind: "wrong_machine" },
  { kind: "code_mismatch" },
  { kind: "handshake" },
  { kind: "signed_out" },
  { kind: "not_let_in" },
  { kind: "connection_lost" },
  { kind: "no_device_key" },
];

describe("screen viewer tone", () => {
  it("never quotes an end's title in its detail", () => {
    for (const end of ENDS) {
      const words = screenViewerEndWords(end);
      const said = (text: string) => text.toLowerCase().replace(/[^a-z ]/g, "");
      expect(said(words.detail)).not.toContain(said(words.title));
      expect(said(words.detail)).not.toBe("you ended the view");
    }
  });

  it("says what to do next, not the title again, after a drop or a sign-out", () => {
    expect(screenViewerEndWords({ kind: "connection_lost" }).detail).toBe(
      "View again to reconnect to {machine}.",
    );
    expect(screenViewerEndWords({ kind: "signed_out" }).detail).toBe(
      "Sign in again on this device, then view the screen.",
    );
    // A limit reached is an end, and its title, mark and badge agree.
    const limit: ScreenViewerEnd = { kind: "reason", reason: "time_limit" };
    expect(screenViewerEndWords(limit).title).toBe("The view has ended");
    expect(screenViewerHeaderState({ kind: "ended", end: limit })?.label).toBe("Ended");
  });

  it("words an end the person chose once, whichever side reports it", () => {
    const here = screenViewerEndWords({ kind: "ended_here" });
    expect(here.title).toBe("You ended the view");
    expect(screenViewerEndWords({ kind: "reason", reason: "viewer_ended" })).toEqual(here);
  });

  it("keeps a chosen end neutral, a refusal a caution and a broken link an error", () => {
    expect(ENDS.map(screenViewerEndTone)).toEqual([
      "neutral",
      "neutral",
      "neutral",
      "caution",
      "error",
      "neutral",
      "error",
      "security",
      "security",
      "security",
      "error",
      "caution",
      "error",
      "error",
      "caution",
    ]);
  });

  it("gives the header one badge before and after a view and none while live", () => {
    expect(screenViewerHeaderState({ kind: "connecting" })?.label).toBe("Connecting");
    expect(screenViewerHeaderState({ kind: "ended", end: { kind: "ended_here" } })).toEqual({
      label: "Ended",
      variant: "outline",
    });
    expect(screenViewerHeaderState({ kind: "ended", end: { kind: "connection_lost" } })).toEqual({
      label: "Disconnected",
      variant: "error",
    });
    expect(
      screenViewerHeaderState({ kind: "ended", end: { kind: "reason", reason: "denied" } }),
    ).toEqual({ label: "Not shown", variant: "warning" });
    // The machine stopped showing its screen by choice: an error, but not a dropped link.
    expect(
      screenViewerHeaderState({ kind: "ended", end: { kind: "reason", reason: "banner_lost" } }),
    ).toEqual({ label: "Not shown", variant: "error" });
    expect(screenViewerHeaderState({ kind: "waiting_for_approval" })?.variant).toBe("info");
    expect(
      screenViewerHeaderState({
        kind: "needs_code",
        triesLeft: 3,
        triesHere: 3,
        wrong: false,
        sent: true,
      })?.label,
    ).toBe("Checking");
  });

  it("treats preempted as a neutral ended state and other busy details as caution (2090)", () => {
    const busyEnds: ReadonlyArray<ScreenViewerEnd> = [
      { kind: "reason", reason: "busy" },
      { kind: "reason", reason: "busy", busy: "viewing" },
      { kind: "reason", reason: "busy", busy: "viewing", takeOver: "takeover_token_0123456789" },
      { kind: "reason", reason: "busy", busy: "asking" },
      { kind: "reason", reason: "busy", busy: "approving" },
      { kind: "reason", reason: "busy", busy: "preempted", wasLive: false },
      { kind: "reason", reason: "busy", busy: "preempted", wasLive: true },
    ];
    const said = (text: string) => text.toLowerCase().replace(/[^a-z ]/g, "");
    for (const end of busyEnds) {
      const words = screenViewerEndWords(end);
      expect(said(words.detail)).not.toContain(said(words.title));
    }
    expect(busyEnds.map(screenViewerEndTone)).toEqual([
      "caution",
      "caution",
      "caution",
      "caution",
      "caution",
      "caution",
      "neutral",
    ]);
    expect(
      screenViewerHeaderState({
        kind: "ended",
        end: { kind: "reason", reason: "busy", busy: "preempted", wasLive: true },
      }),
    ).toEqual({ label: "Ended", variant: "outline" });
    expect(
      screenViewerHeaderState({
        kind: "ended",
        end: { kind: "reason", reason: "busy", busy: "preempted", wasLive: false },
      }),
    ).toEqual({ label: "Not shown", variant: "warning" });
    expect(
      screenViewerHeaderState({
        kind: "ended",
        end: { kind: "reason", reason: "busy", busy: "viewing" },
      }),
    ).toEqual({ label: "Not shown", variant: "warning" });
  });
});
