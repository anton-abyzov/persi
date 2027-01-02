import { describe, expect, it } from "vite-plus/test";
import { englishPhrase } from "../../i18n";
import {
  EXTEND_COOLDOWN_MS,
  extendExplanation,
  extendPhase,
  extendRefusal,
  extendResult,
} from "./extendAccess.logic";
import { workAccessResult } from "./machineAccessCopy";

const names = { here: "Studio Mac", there: "Garden Mac" };
const idle = { sent: false, working: false, waited: false, slow: false, error: null };

describe("Extend on a machine's outgoing access", () => {
  it("explains before sending, follows the change, and ends on its answer", () => {
    expect(extendPhase({ ...idle, sinceChange: null })).toBe("explain");
    const sent = { ...idle, sent: true, working: true, sinceChange: null };
    expect(extendPhase(sent)).toBe("working");
    expect(extendPhase({ ...sent, waited: true })).toBe("waiting");
    expect(extendPhase({ ...sent, waited: true, slow: true })).toBe("unconfirmed");
    expect(extendPhase({ ...sent, working: false, sinceChange: 0 })).toBe("done");
    expect(extendPhase({ ...sent, working: false, error: "No.", sinceChange: null })).toBe(
      "failed",
    );
  });

  it("offers no second send inside the other machine's minute", () => {
    expect(extendPhase({ ...idle, sinceChange: EXTEND_COOLDOWN_MS - 1 })).toBe("recent");
    expect(extendPhase({ ...idle, sinceChange: EXTEND_COOLDOWN_MS })).toBe("explain");
    // A refusal on the line is still said, with a retry.
    expect(extendPhase({ ...idle, error: "No.", sinceChange: 1 })).toBe("failed");
  });

  it("says what is extended, that the term is replaced, and what stays as it is", () => {
    const { title, lines } = extendExplanation(
      { ...names, access: "full-access", expiresAt: "2027-01-26T15:00:00.000Z", locale: "en-US" },
      englishPhrase,
    );
    expect(title).toBe("Extend Studio Mac's access to Garden Mac");
    const text = lines.join("\n");
    expect(text).toContain("Agents on Studio Mac can start work on Garden Mac with Full access.");
    expect(text).toContain("This access ends January 26, 2027");
    expect(text).toContain("replaces the time left and does not add to it");
    expect(text).toContain("Nobody has to approve it on Garden Mac");
    expect(text).toContain("Screen sharing and remote unlock have their own dates");
  });

  it("tells two ends on one day apart, in the popup and in the toast", () => {
    const previous = { expiresAt: "2027-02-01T09:00:00.000Z" };
    const next = { expiresAt: "2027-02-01T09:05:00.000Z" };
    const result = extendResult({ ...names, previous, next, locale: "en-US" }, englishPhrase);
    expect(result.before).not.toBeNull();
    const ended = (text: string) => /(\d+:\d\d)/u.exec(text)![1];
    expect(ended(result.now)).not.toBe(ended(result.before!));
    // The same end again is not reported as a change.
    expect(
      extendResult({ ...names, previous: next, next, locale: "en-US" }, englishPhrase).before,
    ).toBeNull();

    const grant = { access: "auto" as const, renewable: false };
    const toast = workAccessResult(
      names.here,
      names.there,
      { ...grant, ...next },
      "en-US",
      englishPhrase,
      true,
      { ...grant, ...previous },
    );
    expect(toast.title).toBe("Extended Studio Mac's access to Garden Mac");
    expect(toast.description).toContain("Before this it ended");
    // A level change is not an extension, and keeps the plain wording.
    expect(
      workAccessResult(
        names.here,
        names.there,
        { ...grant, ...next },
        "en-US",
        englishPhrase,
        true,
        { ...grant, access: "full-access", ...previous },
      ).title,
    ).toBe("Studio Mac can start work on Garden Mac");
  });

  it("words the one-minute limit as a recent change, and leaves other refusals alone", () => {
    expect(
      extendRefusal(
        new Error("Wait a minute before allowing workers on this machine again."),
        "Garden Mac",
        englishPhrase,
      ),
    ).toContain("changed less than a minute ago");
    expect(extendRefusal(new Error("That machine could not be reached."), "Garden Mac", englishPhrase)).toBeNull();
  });
});
