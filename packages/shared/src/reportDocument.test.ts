import { describe, expect, it } from "vite-plus/test";

import {
  frontmatterProperties,
  markdownDocument,
  readableFrontmatterDate,
  isNoBlockerText,
  reportBlocker,
  reportBlockerMarkdown,
  reportBlockerVerdict,
  reportWaitReason,
  reportDocument,
  reportSentences,
} from "./reportDocument.ts";
import { reportFrontmatter, reportSummary, reportTitle } from "./threadReport.ts";
import { parseStudioThreadHref } from "./studioThreadLinks.ts";

const WORKER_REPORT = [
  '**Outcome:** Thread rows now show the harness first, then the model. Native threads read "Claude Code · Opus 5.5".',
  "",
  "**Evidence:** commit `d7c074f0b` on local branch `feat/thread-harness-label`, not pushed. Headless screenshots are at `threads-{light,dark}.png`. `npx vp test run --project unit` on the 6 test files: 262/262 pass. The full suite has 5 failures (in `session-logic`, `coordinatorRecovery`), and the same 5 fail on clean `origin/main`; `tsc` shows the same 2 errors with and without the change.",
  "",
  "**Blockers:** none.",
].join("\n");

describe("reportDocument", () => {
  it("lays out an Outcome/Evidence/Blockers report as lead, list section and property", () => {
    const document = reportDocument(WORKER_REPORT)!;
    expect(document.lead).toBe(
      'Thread rows now show the harness first, then the model. Native threads read "Claude Code · Opus 5.5".',
    );
    expect(document.properties).toEqual([{ label: "Blockers", markdown: "None" }]);
    expect(document.sections).toHaveLength(1);
    expect(document.sections[0]!.label).toBe("Evidence");
    expect(document.sections[0]!.markdown.split("\n")).toEqual([
      "- Commit `d7c074f0b` on local branch `feat/thread-harness-label`, not pushed.",
      "- Headless screenshots are at `threads-{light,dark}.png`.",
      "- `npx vp test run --project unit` on the 6 test files: 262/262 pass.",
      "- The full suite has 5 failures (in `session-logic`, `coordinatorRecovery`), and the same 5 fail on clean `origin/main`",
      "- `tsc` shows the same 2 errors with and without the change.",
    ]);
  });

  it("keeps headings as sections, drops the title heading, and leaves lists as written", () => {
    const document = reportDocument(
      [
        "# Review cycle 2",
        "",
        "No critical findings remain.",
        "",
        "## Fixed",
        "",
        "- A",
        "- B",
      ].join("\n"),
    )!;
    expect(document.lead).toBe("No critical findings remain.");
    expect(document.properties).toEqual([]);
    expect(document.sections).toEqual([{ label: "Fixed", markdown: "- A\n- B" }]);
  });

  it("returns null for a report with no labeled parts", () => {
    expect(reportDocument("Just a long answer.\n\nWith two paragraphs.")).toBeNull();
  });

  it("does not split code fences into blocks", () => {
    const document = reportDocument(
      ["**Outcome:** done.", "", "**Log:**", "```", "a", "", "b", "```"].join("\n"),
    )!;
    expect(document.sections).toEqual([{ label: "Log", markdown: "```\na\n\nb\n```" }]);
  });
});

describe("reportDocument with frontmatter", () => {
  it("shows flat frontmatter as properties, lists as chips, and takes the title from it", () => {
    const text = [
      "---",
      "title: OG monitoring call",
      "date: 2026-10-12",
      "review_cycle: 2",
      "tags: [meeting, datadog]",
      "attendees:",
      "  - Anton",
      '  - "Olli"',
      "---",
      "",
      "# OG monitoring call",
      "",
      "Teams call about the operating model.",
      "",
      "## Covered",
      "",
      "- Why the migration paused",
    ].join("\n");
    expect(reportTitle(text, "Thread")).toBe("OG monitoring call");
    expect(reportSummary(text)).toBe("Teams call about the operating model.");
    expect(reportDocument(text)).toEqual({
      lead: "Teams call about the operating model.",
      properties: [
        { label: "Date", markdown: readableFrontmatterDate("2026-10-12") },
        { label: "Review cycle", markdown: "2" },
        { label: "Tags", markdown: "", chips: ["meeting", "datadog"] },
        { label: "Attendees", markdown: "", chips: ["Anton", "Olli"] },
      ],
      sections: [{ label: "Covered", markdown: "- Why the migration paused" }],
    });
  });

  it("leaves frontmatter it cannot show flat in the body", () => {
    const text = "---\nmeta:\n  nested: 1\n---\n\nBody.";
    expect(reportDocument(text)).toBeNull();
  });
});

describe("reportSentences", () => {
  it("does not split inside code spans, links or after abbreviations", () => {
    expect(
      reportSentences("Ran `a. B` and [x. Y](u). Fixed e.g. Foo too. Next step; Done"),
    ).toEqual(["Ran `a. B` and [x. Y](u).", "Fixed e.g. Foo too.", "Next step;", "Done"]);
  });
});

describe("reportBlocker", () => {
  it("returns the blocker a report names, as plain text", () => {
    expect(
      reportBlocker(
        "**Outcome:** built.\n\n**Blockers:** Decision needed: ship `1.0.20` today, or wait for the Windows signer?",
      ),
    ).toBe("Decision needed: ship 1.0.20 today, or wait for the Windows signer?");
    expect(reportBlocker("---\nblockers: [Apple notarization key expired]\n---\n\nBody")).toBe(
      "Apple notarization key expired",
    );
    expect(reportBlocker("## Blocked on\n\n- The staging token")).toBe("The staging token");
  });

  it("reads none, no blockers and missing parts as not blocked", () => {
    for (const text of [
      "**Blockers:** none.",
      "**Blockers:** None. The fixture was stale; I fixed it in the same commit.",
      "Blockers: n/a",
      "**Blockers:** no blockers remain.",
      "**Outcome:** done.",
      "Plain answer.",
      "**Blockers:** None — fixed in the same commit.",
      "**Blockers:** -",
      "Blocked: no.",
    ]) {
      expect(reportBlocker(text)).toBeNull();
    }
  });

  it("reads none with a time or addressee qualifier, then a note, as not blocked", () => {
    for (const text of [
      "**Blockers:** none for now. You'll be asked to approve the report-sharing design when it's ready.",
      "**Blockers:** None at this time.",
      "**Blockers:** none yet; the review is still running.",
      "**Blockers:** Nothing right now.",
      "**Blockers:** not blocked for now. You'll be asked when it's ready.",
      "**Blockers:**\n\n- None for now.\n- None yet.",
      "**Blockers:** none. Files are in the increment:\n- spec.md\n- reports/review-rounds-2-3.md",
      "**Blockers:**\n\n- None for now.\n  - CI is still running.",
      "**Blockers:** none for now. Checked steps\n1. build and\n2. tests; both passed.",
      "**Blockers:** no blockers at the moment, the build is green.",
      "Blockers: none so far",
      "**Blockers:** none currently (CI is running).",
      "**Blockers:** none for you right now. When the new deck ships, I'll ask you for two minutes.",
      "**Blockers:** none that need you. The app updates itself when a machine is idle.",
      "**Blockers:** none today; the scheduled retry is the next step.",
      "**Blockers:**\n  - None for now.\n    - CI is still running.",
      "## Blockers\n  - None for now.\n  - None yet.",
      "**Blockers:** none (CI is running). The next step is the scheduled retry.",
      "**Blockers:** none requiring Anton’s action.",
      "**Blockers:** none requiring Anton's action.",
      "**Blockers:** None requiring your action. I incorrectly described outstanding verification as a blocker.",
      "**Blockers:** none requiring your decision.",
      "**Blockers:** none requiring human action.",
      "**Blockers:** none requiring action from Anton.",
      "**Blockers:** none requiring any decision from you.",
      "**Blockers:** none in this thread. The R1 hold-or-override question is open on the M4 worker's card, not here.",
      "**Blockers:** none on your side.",
      "**Blockers:** none from you right now.",
      "**Blockers:** no blockers requiring Anton’s action.",
      "**Blockers:** no action required from you.",
      "**Blockers:** no human action needed.",
      "**Blockers:** no decision needed right now.",
      "**Blockers:** nothing needs you yet. Two steps will, once the checks pass:\n- On M5: plug the iPhone in.",
      "**Blockers:** nothing requiring Anton’s action.",
      "**Blockers:** No user action needed. Merge and live verification remain pending.",
      "**Blockers:** No user action needed. Merge and live verification remain pending. Continuous camera streaming and independent foreground control remain unsupported.",
    ]) {
      expect(reportBlocker(text), text).toBeNull();
    }
  });

  it("reads none followed by an exception as a blocker", () => {
    for (const text of [
      "**Blockers:** None except the staging token. Can you grant it?",
      "**Blockers:** none for now unless you want the Windows build too",
      "**Blockers:** Nothing until you approve the plan.",
      "**Blockers:** none other than the expired certificate",
      "**Blockers:** no blockers besides the signing key",
      "**Blockers:** none for #913. On M5, if you want to settle it: #937 needs your call.",
      "**Blockers:** none for the fix. The open question is the review requirement.",
      "**Blockers:** Unchanged. Anton needs to unlock the M5.",
      "**Blockers:** none right now, but I need your call on AC-03 before 1646 closes.",
      "**Blockers:** None; however, the release needs your approval.",
      "**Blockers:** none - except the signing key",
      "**Blockers:** none for now (except the staging token).",
      "**Blockers:** none right now (but I need your call on AC-03).",
      "**Blockers:** none (for now), but I need your approval.",
      "**Blockers:** none, yet I need your approval on AC-03.",
      "**Blockers:** None on my side. The locked-phone test still needs you to leave the phone locked.",
      "**Blockers:** None from me. Your only remaining step is to change your password.",
      "**Blockers:** Nothing found. Can you tell me which account holds the certificate?",
      "---\nblockers:\n  - none for now\n  - Approve the payment flow on M5\n---\n\nBody",
      "**Blockers:**\n\n- None for now.\n- On M5: approve the redirect URI.",
      "**Blockers:**\n\n- None for now.\n\n- On M5: approve the redirect URI.",
      "**Blockers:**\n\n1. None for now.\n\n2. On M5: approve the redirect URI.",
      "**Blockers:** Should we ship 1.1.76 without the Windows signer?\n- No (wait for the signer - recommended)\n- N/A (cancel this release)",
      "**Blockers:** On M5: approve the redirect URI before merge. Status by track:\n- None for now (iOS)\n- None yet (Windows)",
      "**Blockers:** none (for now, but I need your call on AC-03).",
      "**Blockers:** none (for now — except the staging token).",
      "**Blockers:**\n  - None for now.\n  - On M5: approve the redirect URI.",
      "## Blockers\n  - None for now.\n  - On M5: approve the redirect URI.",
      "**Blockers:**\n  - None for now.\n\n  - On M5: approve the redirect URI.",
      "**Blockers:** none (CI is running), but I need your approval on AC-03.",
      "**Blockers:** none (for you right now), but I need your call on AC-03.",
      "**Blockers:** none (remaining), except the staging token.",
      "**Blockers:** none (for you right now, but I need your call on AC-03).",
      "**Blockers:** none requiring Anton’s action, except the signing key.",
      "**Blockers:** none requiring your action right now, but I need your call on AC-03.",
      "**Blockers:** none requiring my action. You still need to approve the deploy.",
      "**Blockers:** no action needed from me. You still need to sign in.",
      "**Blockers:** no action needed from CI. Anton needs to sign in on M5.",
      "**Blockers:** none requiring action from agent. You need to approve the deploy.",
      "**Blockers:** no review needed from CI. Waiting on your sign-off.",
      "**Blockers:** no action needed from worker. Please pick Option A or B.",
      "**Blockers:**\n- None for now.\n- On M5, reconnect the Work drive for Unreal Engine testing.",
      "**Blockers:**\n- None for now.\n- Apple notarization key expired.",
      "**Blockers:**\n- None for now.\n- Connect the iPhone and unlock it.",
      "---\nblockers:\n  - none for now\n  - Apple notarization key expired\n---\n\nBody",
      "**Blockers:** none for this check. The thread stays open until Anton answers its approval card.",
      "**Blockers:** none for recording. Two decisions are still Anton's before posting.",
      "**Blockers:** none for the build. The real run needs your answer on the card.",
      "**Blockers:** None for review delivery. Cut selection remains with Anton.",
      "**Blockers:** none new yet. Still open from before: connect the iPhone.",
      "**Blockers:** no new action needed. Still waiting on your approval.",
      "**Blockers:** two decisions are yours, and neither stops current work.",
    ]) {
      expect(reportBlocker(text), text).not.toBeNull();
    }
  });

  it("identifies no-blocker text without suppressing trailing human-action blockers", () => {
    for (const text of [
      "",
      "   ",
      "none requiring Anton’s action.",
      "None requiring your action.",
      "None requiring your action. I incorrectly described outstanding verification as a blocker.",
      "none requiring your decision.",
      "none in this thread.",
      "no action required from you.",
      "nothing needs you yet.",
      "No user action needed. Merge and live verification remain pending.",
      "No user action needed. Merge and live verification remain pending. Continuous camera streaming and independent foreground control remain unsupported.",
    ]) {
      expect(isNoBlockerText(text), text).toBe(true);
    }
    for (const text of [
      "none requiring Anton’s action, except the signing key.",
      "No user action needed, except approving the Stripe live key.",
      "none requiring my action.",
      "None for now. On M5: approve the redirect URI.",
      "None for now. On M5, reconnect the Work drive for Unreal Engine testing.",
      "None for now. Apple notarization key expired.",
      "None for now. Connect the iPhone and unlock it.",
      "none for now; Apple notarization key expired",
      "No user action needed; Apple notarization key expired",
      "No user action needed. On M5, reconnect the Work drive.",
      "No user action needed. On M5: sign in to Apple Developer.",
      "No user action needed. Should we merge PR #1782?",
      "No user action needed. Waiting on your approval for the deploy.",
      "no action needed from CI. Anton needs to sign in on M5.",
      "none requiring action from agent. You need to approve the deploy.",
      "no review needed from CI. Waiting on your sign-off.",
      "two decisions are yours, and neither stops current work.",
      "On M5, reconnect the Work drive for Unreal Engine testing.",
    ]) {
      expect(isNoBlockerText(text), text).toBe(false);
    }
  });

  it("strips negated list items when returning an open multi-item blocker", () => {
    expect(
      reportBlocker(
        "**Blockers:**\n- None for now.\n- On M5, reconnect the Work drive for Unreal Engine testing.",
      ),
    ).toBe("On M5, reconnect the Work drive for Unreal Engine testing.");
    expect(reportBlocker("**Blockers:**\n- None for now.\n- Apple notarization key expired.")).toBe(
      "Apple notarization key expired.",
    );
    expect(
      reportBlocker(
        "---\nblockers:\n  - none for now\n  - Apple notarization key expired\n---\n\nBody",
      ),
    ).toBe("Apple notarization key expired");
  });

  it("reads a blocker that opens with no as a blocker", () => {
    expect(reportBlocker("**Blockers:** No access to the staging token; can you grant it?")).toBe(
      "No access to the staging token; can you grant it?",
    );
    expect(reportBlocker("**Blockers:** Nonexistent signing key. Upload it or skip signing?")).toBe(
      "Nonexistent signing key. Upload it or skip signing?",
    );
  });
});

describe("reportBlockerMarkdown", () => {
  it("returns the full Blockers section as Markdown with options, recommendation and links", () => {
    const report = [
      "# Post 1: 4 v 2 (cut 1)",
      "",
      "## Summary",
      "",
      "Drafted seven captions.",
      "",
      '**Blockers:** Do you approve these seven captions word for word? Reply "approve all", or send your edits.',
      "",
      "**Options:**",
      "- **Approve all** (recommended): publish all seven as written.",
      "- **Send edits**: reply with changes.",
      "",
      "**Recommendation:** Approve all seven. See [captions](file:///tmp/captions.md) or [thread](studio://thread/abc).",
      "",
      "**Recommended follow-ups:**",
      "- Archive the raw footage next week.",
    ].join("\n");

    expect(reportBlockerMarkdown(report)).toBe(
      [
        '**Blockers:** Do you approve these seven captions word for word? Reply "approve all", or send your edits.',
        "",
        "**Options:**",
        "- **Approve all** (recommended): publish all seven as written.",
        "- **Send edits**: reply with changes.",
        "",
        "**Recommendation:** Approve all seven. See [captions](file:///tmp/captions.md) or [thread](studio://thread/abc).",
      ].join("\n"),
    );
  });

  it("keeps deeper subheadings and machine steps inside Blockers and stops at next section or rule", () => {
    const headed = [
      "# Audit",
      "",
      "## Blockers",
      "",
      "Choose how to proceed:",
      "",
      "### Options",
      "- Option A",
      "- Option B",
      "",
      "On Mac: approve the signing certificate.",
      "",
      "## Appendix",
      "",
      "Raw logs.",
    ].join("\n");

    expect(reportBlockerMarkdown(headed)).toBe(
      [
        "## Blockers",
        "",
        "Choose how to proceed:",
        "",
        "### Options",
        "- Option A",
        "- Option B",
        "",
        "On Mac: approve the signing certificate.",
      ].join("\n"),
    );

    const withRule = ["**Blockers:** Approve the deploy?", "", "---", "", "Generated footer."].join(
      "\n",
    );
    expect(reportBlockerMarkdown(withRule)).toBe("**Blockers:** Approve the deploy?");
  });

  it("formats frontmatter blockers and omits negated items", () => {
    expect(
      reportBlockerMarkdown("---\nblockers: Apple notarization key expired\n---\n\nBody"),
    ).toBe("**Blockers:** Apple notarization key expired");
    expect(
      reportBlockerMarkdown(
        "---\nblockers:\n  - none for now\n  - Approve the payment flow on M5\n---\n\nBody",
      ),
    ).toBe("**Blockers:** Approve the payment flow on M5");
    expect(
      reportBlockerMarkdown(
        "---\nblockers:\n  - Approve the payment flow on M5\n  - Confirm pricing\n---\n\nBody",
      ),
    ).toBe("**Blockers:**\n\n- Approve the payment flow on M5\n- Confirm pricing");
  });

  it("returns null for missing blockers, no-blocker verdicts, and pure dependency waits", () => {
    for (const text of [
      "# Report\n\nAll done.",
      "# Report\n\n**Blockers:** none.",
      "# Report\n\n**Blockers:** No user action needed. Merge remains pending.",
      "# Report\n\n**Blockers:** Waiting for CI on PR #886.",
      "# Report\n\n**Blockers:** Waiting for a fresh review of #899.",
    ]) {
      expect(reportBlockerMarkdown(text), text).toBeNull();
    }
    expect(
      reportBlockerMarkdown("**Blockers:** Waiting for CI. Can you approve the deployment?"),
    ).toBe("**Blockers:** Waiting for CI. Can you approve the deployment?");
  });

  it("keeps negated list blockers closed even when followed by Options or deeper headings", () => {
    const withOptionsHeading = [
      "## Blockers",
      "",
      "- None for now.",
      "",
      "### Options",
      "- Option A: SQLite",
      "- Option B: Postgres",
    ].join("\n");
    expect(reportBlockerVerdict(withOptionsHeading)).toEqual({ kind: "none" });
    expect(reportBlockerMarkdown(withOptionsHeading)).toBeNull();

    const withOptionsBold = [
      "**Blockers:**",
      "- None for now.",
      "",
      "**Options:**",
      "- Option A",
      "- Option B",
    ].join("\n");
    expect(reportBlockerVerdict(withOptionsBold)).toEqual({ kind: "none" });
    expect(reportBlockerMarkdown(withOptionsBold)).toBeNull();

    const withFollowups = [
      "## Blockers",
      "",
      "- None.",
      "",
      "### Follow-ups",
      "- Clean up legacy flags.",
    ].join("\n");
    expect(reportBlockerVerdict(withFollowups)).toEqual({ kind: "none" });
    expect(reportBlockerMarkdown(withFollowups)).toBeNull();
  });

  it("does not suppress an open human decision when an option mentions waiting for CI or review", () => {
    const report = [
      "**Blockers:** Pick one of the two release paths below.",
      "",
      "**Options:**",
      "- Ship 1.2.0 immediately.",
      "- Wait for CI to finish on PR #886.",
    ].join("\n");
    expect(reportBlockerVerdict(report)).toEqual({
      kind: "open",
      text: "Pick one of the two release paths below.",
    });
    expect(reportBlockerMarkdown(report)).toBe(report);
  });

  it("keeps multi-word machine steps, annotated option labels, and subheadings under bold Blockers", () => {
    const report = [
      "**Blockers:** Choose how to proceed with the release.",
      "",
      "### Options",
      "",
      "**Option A (recommended):** Publish now.",
      "",
      "**Option 1 — Defer:** Wait until Monday.",
      "",
      "**On M4 Max:** Approve the keychain prompt.",
      "",
      "On Build Mac: click Always Allow.",
      "",
      "### Recommendation",
      "Go with Option A.",
      "",
      "### Next steps",
      "Tag the release after confirmation.",
    ].join("\n");

    expect(reportBlockerMarkdown(report)).toBe(
      [
        "**Blockers:** Choose how to proceed with the release.",
        "",
        "### Options",
        "",
        "**Option A (recommended):** Publish now.",
        "",
        "**Option 1 — Defer:** Wait until Monday.",
        "",
        "**On M4 Max:** Approve the keychain prompt.",
        "",
        "On Build Mac: click Always Allow.",
        "",
        "### Recommendation",
        "Go with Option A.",
      ].join("\n"),
    );
  });

  it("strips negated bullets from mixed body blocker lists without touching options", () => {
    const report = [
      "**Blockers:**",
      "- None for now.",
      "- On M5, reconnect the Work drive.",
      "",
      "**Options:**",
      "- No — leave it disconnected.",
      "- Yes — reconnect now.",
    ].join("\n");

    expect(reportBlockerMarkdown(report)).toBe(
      [
        "**Blockers:**",
        "- On M5, reconnect the Work drive.",
        "",
        "**Options:**",
        "- No — leave it disconnected.",
        "- Yes — reconnect now.",
      ].join("\n"),
    );
  });

  it("keeps Yes/No option lists under a question and strips negated items from loose lists", () => {
    const yesNo = [
      "**Blockers:** Approve the $40 spend?",
      "",
      "- Yes, spend it.",
      "- No, keep the cap. (recommended)",
    ].join("\n");
    expect(reportBlockerVerdict(yesNo)?.kind).toBe("open");
    expect(reportBlockerMarkdown(yesNo)).toBe(yesNo);

    const looseMixed = [
      "## Blockers",
      "",
      "- None for now.",
      "",
      "- On M5, reconnect the Work drive.",
    ].join("\n");
    expect(reportBlockerMarkdown(looseMixed)).toBe(
      ["## Blockers", "", "- On M5, reconnect the Work drive."].join("\n"),
    );

    const fencedItem = [
      "**Blockers:**",
      "- None for now.",
      "- Check this diff:",
      "  ```",
      "  - None",
      "  ```",
    ].join("\n");
    expect(reportBlockerMarkdown(fencedItem)).toBe(
      ["**Blockers:**", "- Check this diff:", "  ```", "  - None", "  ```"].join("\n"),
    );
  });

  it("keeps bold-led options, bold opening sentences, and follow-up blocker labels", () => {
    const boldOptions = [
      "**Blockers:** Which database?",
      "",
      "**A. SQLite** (recommended): fast.",
      "",
      "**B. Postgres**: scales.",
      "",
      "**My recommendation:** use SQLite.",
      "",
      "**Why:** lower ops cost.",
    ].join("\n");
    expect(reportBlockerMarkdown(boldOptions)).toBe(boldOptions);

    const boldOpening = [
      "## Blockers",
      "",
      "**Approve the signing certificate.** It expires tomorrow.",
    ].join("\n");
    expect(reportBlockerVerdict(boldOpening)?.kind).toBe("open");
    expect(reportBlockerMarkdown(boldOpening)).toBe(boldOpening);

    const secondBlockerLabel = [
      "**Blockers:** Need two calls.",
      "",
      "**Decision needed:** Approve the $40 spend?",
    ].join("\n");
    expect(reportBlockerMarkdown(secondBlockerLabel)).toBe(secondBlockerLabel);
  });

  it("handles subheadings with None, leading rules, sibling headings, and status On-phrases", () => {
    expect(reportBlockerVerdict("## Blockers\n\n### For you\n\nNone.")).toEqual({ kind: "none" });
    expect(reportBlockerMarkdown("## Blockers\n\n### For you\n\nNone.")).toBeNull();
    expect(reportBlockerVerdict("## Blockers\n\n### None")).toEqual({ kind: "none" });
    expect(reportBlockerMarkdown("## Blockers\n\n### CI\n\nWaiting for CI.")).toBeNull();

    const leadingRule = "## Blockers\n\n---\n\nApprove the deploy?";
    expect(reportBlockerVerdict(leadingRule)?.kind).toBe("open");
    expect(reportBlockerMarkdown(leadingRule)).toBe("## Blockers\n\nApprove the deploy?");

    const siblingRecommendations = [
      "## Blockers",
      "",
      "Approve the $40 spend?",
      "",
      "## Recommendations",
      "",
      "1. Split the parser module.",
      "",
      "## Evidence",
      "",
      "logs",
    ].join("\n");
    expect(reportBlockerMarkdown(siblingRecommendations)).toBe(
      "## Blockers\n\nApprove the $40 spend?",
    );

    const onHold = "**Blockers:** Approve the deploy?\n\n**On hold:** Android build.";
    expect(reportBlockerMarkdown(onHold)).toBe("**Blockers:** Approve the deploy?");

    const testResults = "## Blockers\n\nApprove the deploy?\n\n### Test results\n\n262 passed.";
    expect(reportBlockerMarkdown(testResults)).toBe("## Blockers\n\nApprove the deploy?");
  });

  it("keeps mixed user steps and waits visible instead of suppressing as a pure wait", () => {
    const stepThenWait = "**Blockers:** Unlock the M5 keychain. Waiting for CI.";
    expect(reportBlockerMarkdown(stepThenWait)).toBe(stepThenWait);

    const waitThenMachineStep = [
      "**Blockers:** Waiting for CI.",
      "",
      "**On M5:** approve the keychain prompt so CI can run.",
    ].join("\n");
    expect(reportBlockerMarkdown(waitThenMachineStep)).toBe(waitThenMachineStep);

    const waitThenStepSentence = "**Blockers:** Waiting for CI. Unlock the M5 keychain.";
    expect(reportBlockerMarkdown(waitThenStepSentence)).toBe(waitThenStepSentence);
  });

  it("prefers an open body Blockers section over a frontmatter summary and preserves reference links", () => {
    const fmAndBody = [
      "---",
      "blockers: Decision on release path",
      "---",
      "",
      "**Blockers:** Pick one.",
      "",
      "**Options:**",
      "- A",
      "- B",
    ].join("\n");
    expect(reportBlockerMarkdown(fmAndBody)).toBe(
      ["**Blockers:** Pick one.", "", "**Options:**", "- A", "- B"].join("\n"),
    );

    const fmNoneBodyOpen = [
      "---",
      "blockers: none",
      "---",
      "",
      "**Blockers:** Approve the deploy?",
    ].join("\n");
    expect(reportBlockerVerdict(fmNoneBodyOpen)?.kind).toBe("open");
    expect(reportBlockerMarkdown(fmNoneBodyOpen)).toBe("**Blockers:** Approve the deploy?");

    const refLinks = [
      "# Release",
      "",
      "Summary.",
      "",
      "**Blockers:** Approve the [rollout plan][1]?",
      "",
      "## Appendix",
      "",
      "Details.",
      "",
      "[1]: https://persi.dev/rollout",
      "[unused]: https://persi.dev/unused",
    ].join("\n");
    expect(reportBlockerMarkdown(refLinks)).toBe(
      "**Blockers:** Approve the [rollout plan][1]?\n\n[1]: https://persi.dev/rollout",
    );

    const fenced4 = [
      "**Blockers:** Approve [plan][1]?",
      "",
      "## Appendix",
      "",
      "````md",
      "```",
      "````",
      "",
      "[1]: https://persi.dev/plan",
    ].join("\n");
    expect(reportBlockerMarkdown(fenced4)).toBe(
      "**Blockers:** Approve [plan][1]?\n\n[1]: https://persi.dev/plan",
    );

    const codeSpanRef =
      "**Blockers:** Approve `[a][1]`\n\n```\n[1]\n```\n\n## X\n\n[1]: https://persi.dev/a";
    expect(reportBlockerMarkdown(codeSpanRef)).toBe(
      "**Blockers:** Approve `[a][1]`\n\n```\n[1]\n```",
    );
  });

  it("handles blocker subheadings, Yes/No lists under questions, colonless trailing sections, mixed waits, and same-level Options", () => {
    expect(reportBlockerMarkdown("## Blockers\n\n### Approve the $40 spend?")).toBe(
      "## Blockers\n\n### Approve the $40 spend?",
    );
    expect(
      reportBlockerMarkdown(
        "## Blockers\n\n### For CI\n\nNone.\n\n### For you\n\nApprove the $40 spend?",
      ),
    ).toBe("## Blockers\n\n### For CI\n\nNone.\n\n### For you\n\nApprove the $40 spend?");
    expect(
      reportBlockerMarkdown(
        "## Blockers\n\n### Approve the signing certificate\n\nWaiting for CI.",
      ),
    ).toBe("## Blockers\n\n### Approve the signing certificate\n\nWaiting for CI.");

    const headingYesNo = [
      "## Blockers",
      "",
      "### Approve the $40 spend?",
      "",
      "- Yes, spend it.",
      "- No, keep the cap. (recommended)",
    ].join("\n");
    expect(reportBlockerVerdict(headingYesNo)).toEqual({
      kind: "open",
      text: "Approve the $40 spend? Yes, spend it. No, keep the cap. (recommended)",
    });
    expect(reportBlockerMarkdown(headingYesNo)).toBe(headingYesNo);

    const questionYesNo = "**Question for you:**\n\n- Yes, spend it\n- No, keep the cap";
    expect(reportBlockerMarkdown(questionYesNo)).toBe(questionYesNo);

    expect(reportBlockerVerdict("**Blockers:** None.\n\n**Next** Please review the PR.")).toEqual({
      kind: "none",
    });
    expect(
      reportBlockerVerdict(
        "**Blockers:** None.\n\n**What changed.** Please note the parser moved.",
      ),
    ).toEqual({ kind: "none" });
    expect(
      reportBlockerMarkdown(
        "**Blockers:** Approve the deploy?\n\n**Evidence** [log](https://persi.dev)",
      ),
    ).toBe("**Blockers:** Approve the deploy?");

    expect(
      reportBlockerMarkdown(
        "---\nblockers: Approve the $40 spend\n---\n\n**Blockers:** Waiting for CI.",
      ),
    ).toBe("**Blockers:** Approve the $40 spend");

    for (const mixedWait of [
      "**Blockers:** Waiting for CI. Run `npm publish` on M5.",
      "**Blockers:** Waiting for review. Restart the M4 server.",
      "**Blockers:** Waiting for CI, and restart the M4 server.",
      "**Blockers:**\n- Waiting for CI.\n- Rotate the Cloudflare key.",
    ]) {
      expect(reportBlockerMarkdown(mixedWait), mixedWait).toBe(mixedWait);
    }

    for (const boldOpening of [
      "## Blockers\n\n**M5 keychain:** unlock it.",
      "## Blockers\n\n**Signing certificate**: approve it today.",
      "## Blockers\n\n**Approve the signing certificate**\n\nIt expires tomorrow.",
    ]) {
      expect(reportBlockerMarkdown(boldOpening), boldOpening).toBe(boldOpening);
    }

    const sameLevelOptions = "## Blockers\n\nWhich db?\n\n## Options\n\n- A\n- B";
    expect(reportBlockerMarkdown(sameLevelOptions)).toBe(sameLevelOptions);

    const onYourMac = "**Blockers:** Two steps.\n\n**On your Mac:** unlock keychain.";
    expect(reportBlockerMarkdown(onYourMac)).toBe(onYourMac);
  });

  it("handles No-first Yes/No lists, informational subheadings after None, multiple bold blockers, scope labels, compound waits, and colon links", () => {
    for (const noFirst of [
      "**Decision needed:**\n\n- No, keep the cap.\n- Yes, spend it.",
      "**Question for you:**\n\n- No, keep the $40 cap. (recommended)\n- Yes, raise it to $80.",
      "## Blockers\n\n- No, keep the cap.\n- Yes, spend it.",
      "## Blockers\n\n### For you\n\n- No, keep the cap.\n- Yes, spend it.",
      "**Decision needed:**\n\n- No.\n- Yes.",
    ]) {
      expect(reportBlockerVerdict(noFirst)?.kind, noFirst).toBe("open");
      expect(reportBlockerMarkdown(noFirst), noFirst).toBe(noFirst);
    }

    const decNoneThenKey = "**Decision needed:**\n\n- None for now.\n- Rotate the Cloudflare key.";
    expect(reportBlockerVerdict(decNoneThenKey)).toEqual({
      kind: "open",
      text: "Rotate the Cloudflare key.",
    });
    expect(reportBlockerMarkdown(decNoneThenKey)).toBe(
      "**Decision needed:**\n\n- Rotate the Cloudflare key.",
    );

    const fmDecNone =
      "---\ndecision needed:\n  - None for now\n  - Rotate the Cloudflare key\n---\n\nBody";
    expect(reportBlockerVerdict(fmDecNone)).toEqual({
      kind: "open",
      text: "Rotate the Cloudflare key",
    });
    expect(reportBlockerMarkdown(fmDecNone)).toBe("**Decision needed:** Rotate the Cloudflare key");

    const fmYesNo = "---\ndecision needed:\n  - No, keep the cap.\n  - Yes, spend it.\n---\n\nBody";
    expect(reportBlockerVerdict(fmYesNo)?.kind).toBe("open");
    expect(reportBlockerMarkdown(fmYesNo)).toBe(
      "**Decision needed:**\n\n- No, keep the cap.\n- Yes, spend it.",
    );

    for (const settledNone of [
      "## Blockers\n\nNone.\n\n### Known risks\n\nThe parser moved.",
      "## Blockers\n\nNone.\n\n### Details\n\nThe CI run passed on both hosts.",
      "## Blockers\n\nNone.\n\n**Known risks:** The parser moved.",
      "## Blockers\n\nNone.\n\n## Options\n\n### Caching\n\nFast.",
      "## Blockers\n\n**For you:** None.\n\n**For CI:** None.",
      "## Blockers\n\n**CI:** none.",
      "## Blockers\n\n### M5\n\nNone.",
      "**Blockers:**\n\n**Files changed:** a.ts",
    ]) {
      expect(reportBlockerVerdict(settledNone), settledNone).toEqual({ kind: "none" });
      expect(reportBlockerMarkdown(settledNone), settledNone).toBeNull();
    }

    const noneThenForYou = "## Blockers\n\nNone.\n\n### For you\n\nApprove the $40 spend?";
    expect(reportBlockerVerdict(noneThenForYou)).toEqual({
      kind: "open",
      text: "Approve the $40 spend?",
    });
    expect(reportBlockerMarkdown(noneThenForYou)).toBe(noneThenForYou);

    const twoBold =
      "## Blockers\n\n**M5 keychain:** unlock it.\n\n**Signing certificate:** approve it today.";
    expect(reportBlockerVerdict(twoBold)).toEqual({
      kind: "open",
      text: "M5 keychain: unlock it. Signing certificate: approve it today.",
    });
    expect(reportBlockerMarkdown(twoBold)).toBe(twoBold);

    const ciNoneThenYou = "## Blockers\n\n**CI:** none.\n\n**You:** approve the $40 spend.";
    expect(reportBlockerVerdict(ciNoneThenYou)).toEqual({
      kind: "open",
      text: "You: approve the $40 spend.",
    });
    expect(reportBlockerMarkdown(ciNoneThenYou)).toBe(ciNoneThenYou);

    const inlineBoldMid = "## Blockers\n\nTwo things need you.\n\n**M5 keychain** needs unlocking.";
    expect(reportBlockerMarkdown(inlineBoldMid)).toBe(inlineBoldMid);

    const numberedSubheadings =
      "## Blockers\n\n### 1. Unlock keychain\n\nOn M5.\n\n### 2. Approve spend\n\n$40.";
    expect(reportBlockerVerdict(numberedSubheadings)).toEqual({
      kind: "open",
      text: "Unlock keychain On M5. Approve spend $40.",
    });
    expect(reportBlockerMarkdown(numberedSubheadings)).toBe(numberedSubheadings);

    for (const statusHeading of [
      "## Blockers\n\n### Status\n\nI need your approval to spend $40.",
      "## Blockers\n\n### Outcome\n\nApprove the deploy.",
      "## Blockers\n\n### Next\n\nApprove the deploy.",
      "## Blockers\n\n**Status:** I need your approval to spend $40.",
      "## Blockers\n\n### Tests\n\nNone.\n\n### For you\n\nApprove the $40 spend?",
    ]) {
      expect(reportBlockerVerdict(statusHeading)?.kind, statusHeading).toBe("open");
      expect(reportBlockerMarkdown(statusHeading), statusHeading).toBe(statusHeading);
    }

    for (const compoundWait of [
      "**Blockers:** Waiting for CI; restart the M4 server.",
      "**Blockers:** Waiting for CI and restart the M4 server.",
      "**Blockers:** Waiting for CI — then run npm publish on M5.",
      "**Blockers:** Waiting for CI. CI is running, restart the M4 server if it hangs.",
    ]) {
      expect(reportBlockerMarkdown(compoundWait), compoundWait).toBe(compoundWait);
    }

    const refColon =
      "**Blockers:** Approve [the plan][1]: it expires tomorrow.\n\n## X\n\n[1]: https://persi.dev/plan";
    expect(reportBlockerMarkdown(refColon)).toBe(
      "**Blockers:** Approve [the plan][1]: it expires tomorrow.\n\n[1]: https://persi.dev/plan",
    );
  });

  it("keeps peer On-machine and Decision labels open after None, exits Options at peer headings, and distinguishes pure waits from steps", () => {
    for (const peerAfterNone of [
      "## Blockers\n\n**On m5:** none.\n\n**On m4:** approve the $40 spend.",
      "**Blockers:**\n\n**On m5:** none.\n\n**On m4:** approve the $40 spend.",
      "## Blockers\n\n### On M5\n\nNone.\n\n### On M4\n\nUnlock the keychain.",
      "## Blockers\n\n### CI\n\nNone.\n\n### Decision needed\n\nApprove the $40 spend.",
      "## Blockers\n\n### CI\n\nNone.\n\n### Question for you\n\nApprove the $40 spend?",
      "## Blockers\n\n**CI:** none.\n\n**Decision needed:** approve the $40 spend.",
      "**Blockers:** None.\n\n**Decision needed:** Approve the $40 spend?",
      "## Blockers\n\n### CI\n\nNone.\n\n### Status\n\nI need your approval to spend $40.",
    ]) {
      expect(reportBlockerVerdict(peerAfterNone)?.kind, peerAfterNone).toBe("open");
      expect(reportBlockerMarkdown(peerAfterNone), peerAfterNone).toBe(peerAfterNone);
    }

    const afterOptions =
      "## Blockers\n\n### CI\n\nNone.\n\n### Options\n\n- A\n\n### Approve the $40 spend?\n\nIt is urgent.";
    expect(reportBlockerVerdict(afterOptions)).toEqual({
      kind: "open",
      text: "Approve the $40 spend? It is urgent.",
    });
    expect(reportBlockerMarkdown(afterOptions)).toBe(afterOptions);

    const certOptsUnlock =
      "## Blockers\n\n### Approve cert\n\n### Options\n\n- A\n\n### Unlock keychain";
    expect(reportBlockerVerdict(certOptsUnlock)).toEqual({
      kind: "open",
      text: "Approve cert Unlock keychain",
    });

    const boldNumbered =
      "## Blockers\n\n**1. Unlock keychain**\n\nOn M5.\n\n**2. Approve spend**\n\n$40.";
    expect(reportBlockerVerdict(boldNumbered)).toEqual({
      kind: "open",
      text: "Unlock keychain On M5. Approve spend $40.",
    });

    for (const answeredNone of [
      "## Blockers\n\n### Anything needed from you?\n\nNone.",
      "## Blockers\n\nNone.\n\n### Details\n\nPlease note the parser moved.",
    ]) {
      expect(reportBlockerVerdict(answeredNone), answeredNone).toEqual({ kind: "none" });
      expect(reportBlockerMarkdown(answeredNone), answeredNone).toBeNull();
    }

    for (const ordinaryWait of [
      "**Blockers:** Waiting for CI on PR #2098 and the Round 3 review; I will merge PR #2098 once both clear.",
      "**Blockers:** Waiting for CI (server 3, web 2).",
      "**Blockers:** Waiting for CI, which takes 10 minutes.",
      "**Blockers:** Waiting for the reviewer and the Windows build.",
    ]) {
      expect(reportBlockerMarkdown(ordinaryWait), ordinaryWait).toBeNull();
    }

    for (const actionAfterWait of [
      "**Blockers:** Waiting for CI, then deploy to production.",
      "**Blockers:** Waiting for CI; review the spec.",
      "**Blockers:** Waiting for CI and merge PR #12 yourself.",
      "**Blockers:** Waiting for CI (please unlock M5).",
    ]) {
      expect(reportBlockerMarkdown(actionAfterWait), actionAfterWait).toBe(actionAfterWait);
    }
  });
});

describe("markdownDocument", () => {
  // The opening of a research report as an agent wrote it (October 19, 2026).
  const RESEARCH = [
    "---",
    "title: Project joining, folder handoff and machine pairing",
    "date: October 19, 2026",
    "source: anton-abyzov/specwithcode origin/main 8358add5d9 (read-only checkout ~/Projects/github/studio-live-activity-base)",
    "installed: M4 1.0.54, M3 1.0.53",
    "status: research and design only, nothing implemented",
    "---",
    "",
    "# Project joining, folder handoff and machine pairing",
    "",
    "**Verdict.** Build three things.",
    "",
    "## 1. The session",
    "",
    "| Field | Value |",
    "|---|---|",
    "| App | Claude desktop |",
  ].join("\n");

  it("turns frontmatter into the title and properties and keeps the body as written", () => {
    expect(markdownDocument(RESEARCH)).toEqual({
      title: "Project joining, folder handoff and machine pairing",
      properties: [
        { label: "Date", markdown: "October 19, 2026" },
        {
          label: "Source",
          markdown:
            "anton-abyzov/specwithcode origin/main 8358add5d9 (read-only checkout ~/Projects/github/studio-live-activity-base)",
        },
        { label: "Installed", markdown: "M4 1.0.54, M3 1.0.53" },
        { label: "Status", markdown: "research and design only, nothing implemented" },
      ],
      body: [
        "**Verdict.** Build three things.",
        "",
        "## 1. The session",
        "",
        "| Field | Value |",
        "|---|---|",
        "| App | Claude desktop |",
      ].join("\n"),
    });
  });

  it("names the page from its opening heading and keeps a heading that differs", () => {
    expect(markdownDocument("---\ndate: today\n---\n\n# Notes\n\nBody.")).toMatchObject({
      title: "Notes",
      body: "Body.",
    });
    expect(markdownDocument("---\ntitle: A\n---\n\n# B\n\nBody.")).toMatchObject({
      title: "A",
      properties: [],
      body: "# B\n\nBody.",
    });
  });

  it("shows frontmatter too rich for a table as YAML, never as a rule and a heading", () => {
    expect(markdownDocument("---\nmeta:\n  nested: 1\n---\n\nBody.")).toEqual({
      title: null,
      properties: [],
      body: "~~~~yaml\nmeta:\n  nested: 1\n~~~~\n\nBody.",
    });
  });

  it("leaves rules around prose as written", () => {
    for (const text of [
      "---\n\nNote: draft only\n\n---\n\n# Real\n\nText",
      "---\n\nJust an intro\n\n---",
      "---\nJust an intro\n---\n",
    ]) {
      expect(markdownDocument(text)).toEqual({ title: null, properties: [], body: text });
    }
  });

  it("leaves a file without frontmatter untouched", () => {
    const text = "# Title\n\n---\n\nBody.\n";
    expect(markdownDocument(text)).toEqual({ title: null, properties: [], body: text });
  });
});

describe("explicit dependency reports", () => {
  it.each([
    ["Now waiting on CI for #886, #198 and #890; I'll merge each once green.", "Waiting for CI"],
    ["**Blockers:** Waiting for a fresh review of #899.", "Waiting for review"],
    ["Waiting for PR #899 to merge.", "Waiting for PR merge"],
    ["Waiting for subagents to finish.", "Waiting for subagents"],
  ])("classifies %s", (text, reason) => expect(reportWaitReason(text)).toBe(reason));
  it.each([
    "Waiting for CI. Can you approve the deployment?",
    "Waiting for your review",
    "Waiting for a license",
    "CI passed. Nothing is waiting.",
    "> Waiting for CI",
    "Waiting for CI\n\nAll checks passed; completed.",
    "Waiting for CI\n\n**Blockers:** none.",
  ])("does not turn a user request or old wait into a dependency: %s", (text) =>
    expect(reportWaitReason(text)).toBeNull(),
  );
});

describe("saved report frontmatter", () => {
  const SAVED = [
    "---",
    "title: Review of PR 877",
    "thread: thread:delegated-task:command%3Amcp%3Aa1%3Areview-pr877",
    "threadTitle: Review PR 877 suggestion clipboard",
    "savedAt: 2026-11-24T16:16:00.739Z",
    "headSHA: afa86003",
    "review_cycle: 2",
    "date: 2026-11-24",
    "---",
    "",
    "Body.",
  ].join("\n");

  it("shows the thread as one link named by its title, and dates in words", () => {
    const parts = frontmatterProperties(reportFrontmatter(SAVED).fields.slice(1), {
      locale: "en-US",
      timeZone: "UTC",
    });
    expect(parts.map((part) => part.label)).toEqual([
      "Thread",
      "Saved at",
      "Head SHA",
      "Review cycle",
      "Date",
    ]);
    const link = /^\[([^\]]+)\]\((studio:\/\/thread\/[^)\s]+)\)$/.exec(parts[0]!.markdown);
    expect(link?.[1]).toBe("Review PR 877 suggestion clipboard");
    expect(parseStudioThreadHref(link![2]!)).toContain(
      "thread:delegated-task:command%3Amcp%3Aa1%3Areview-pr877",
    );
    expect(parts[1]!.markdown).toBe("November 24, 2026 at 4:16 PM");
    expect(parts[4]!.markdown).toBe("November 24, 2026");
  });

  it("links a thread continued on another machine", () => {
    const [part] = frontmatterProperties([
      { label: "Thread", value: "handoff:9f2c41d07ab3" },
      { label: "Thread title", value: "Ship build 57" },
    ]);
    const link = /^\[([^\]]+)\]\((studio:\/\/thread\/[^)\s]+)\)$/.exec(part!.markdown);
    expect(link?.[1]).toBe("Ship build 57");
    expect(parseStudioThreadHref(link![2]!)).toContain("handoff:9f2c41d07ab3");
  });

  it("links a thread with no title and leaves a sentence called thread alone", () => {
    const uuid = "0f9c2b9e-5a51-4c55-9d1e-7b2f1d1e2a3b";
    const [bare] = frontmatterProperties([{ label: "Thread", value: uuid }]);
    expect(bare!.markdown).toBe(`[Open thread](studio://thread/${uuid})`);
    for (const value of [
      "the review one",
      "general-discussion",
      "1498-iphone-rendering",
      "https://example.com/t/1",
    ]) {
      expect(frontmatterProperties([{ label: "Thread", value }])[0]!.markdown).toBe(value);
    }
  });
});

describe("report and stored shell verdicts", () => {
  it("settles a prior decision only with an explicit closing paragraph", () => {
    expect(reportBlockerVerdict("Done.")).toBeNull();
    expect(reportBlockerVerdict("Done.\n\nAll decisions resolved.")).toEqual({ kind: "none" });
    expect(reportBlockerVerdict("Blockers:\nNone for this check.")).toEqual({ kind: "none" });
    expect(reportBlockerVerdict("Blockers:\n\nApprove Y?")?.kind).toBe("open");
    expect(isNoBlockerText("- None for X\n- Sign in")).toBe(false);
  });
  it.each([
    "none for the requested raw walkthrough capture.",
    "**None** for the requested\nraw walkthrough capture.",
    "`None` remaining.",
    "none (everything passed)",
    "none right now!",
    "no current blockers",
    "no user action needed",
    "n/a",
    "nothing blocking",
  ])("clears %s", (value) => {
    const report = "**Blockers:** " + value;
    expect(reportBlockerVerdict(report)).toEqual({ kind: "none" });
    expect(reportBlockerMarkdown(report)).toBeNull();
    expect(isNoBlockerText(value)).toBe(true);
  });
  it.each([
    "none for the walkthrough and sign in on M5.",
    "none for the build and connect the iPhone.",
    "none for the fix after you sign in on M5.",
    "none for recording and cut selection remains with Anton.",
    "none for recording so pick option A or B.",
    "none on our side.",
    "none for me.",
    "No user action needed. Unlock M5.",
    "none for X, except Y needs your approval",
    "none for X but need your approval for Y",
    "none for X. Approve Y.",
    "none.\nPlease unlock M5.",
    "none (except the token)",
    "Choose one or none.",
  ])("retains %s", (value) => {
    const report = "Blockers: " + value;
    expect(reportBlockerVerdict(report)?.kind).toBe("open");
    expect(reportBlockerMarkdown(report)).not.toBeNull();
    expect(isNoBlockerText(value)).toBe(false);
  });
});

it("keeps each stored list item subject to the same stale-shell checks", () => {
  expect(isNoBlockerText("- None for now. Apple notarization key expired.\n- None yet.")).toBe(
    false,
  );
  expect(isNoBlockerText("- None for now.\n- None yet.")).toBe(true);
  expect(reportBlockerVerdict("Done.\n\n**All decisions resolved.**")).toEqual({ kind: "none" });
  expect(reportBlockerVerdict("Done.\n\nAll decisions resolved")).toEqual({ kind: "none" });
  expect(reportBlockerVerdict("blockers: Approve Y?")?.kind).toBe("open");
});
it.each([
  "none for now. Checked PR #2088: reply banner cleared.",
  "none. Fix: connect timeout increased.",
  "none (reply banner verified).",
  "none, confirm button renders cleanly.",
])("ignores technical status nouns in %s", (value) => {
  expect(reportBlockerVerdict("Blockers: " + value)).toEqual({ kind: "none" });
});

it("keeps login requests open and ignores fenced resolution examples", () => {
  for (const value of [
    "No user action needed. Log in on M5.",
    "none for now. Sign-in on M5.",
    "none for the build and share the secret.",
  ]) {
    expect(reportBlockerVerdict("Blockers: " + value)?.kind).toBe("open");
    expect(isNoBlockerText(value)).toBe(false);
  }
  expect(reportBlockerVerdict("Done.\n\n```\nAll decisions resolved.\n```")).toBeNull();
});
