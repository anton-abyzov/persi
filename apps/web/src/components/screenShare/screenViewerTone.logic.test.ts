import { describe, expect, it } from "vite-plus/test";

import { screenViewerEndWords, type ScreenViewerEnd } from "./screenViewer.logic";
import { screenViewerEndTone, screenViewerHeaderState } from "./screenViewerTone.logic";

const ENDS: ReadonlyArray<ScreenViewerEnd> = [
  { kind: "ended_here" },
  { kind: "reason", reason: "viewer_ended" },
  { kind: "reason", reason: "stopped_at_machine" },
  { kind: "reason", reason: "denied" },
  { kind: "reason", reason: "protocol_error" },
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
  it("never says the same thing in an end's title and its detail", () => {
    for (const end of ENDS) {
      const words = screenViewerEndWords(end);
      const said = (text: string) => text.toLowerCase().replace(/[^a-z ]/g, "");
      expect(said(words.detail)).not.toContain(said(words.title));
      expect(said(words.detail)).not.toBe("you ended the view");
    }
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
    expect(
      screenViewerHeaderState({ kind: "ended", end: { kind: "connection_lost" } })?.variant,
    ).toBe("error");
    expect(
      screenViewerHeaderState({
        kind: "needs_code",
        triesLeft: 3,
        triesHere: 3,
        wrong: false,
        sent: true,
      })?.label,
    ).toBe("Checking the code");
  });
});
