import { describe, expect, it } from "vite-plus/test";

import { fullAccessAskRefusal } from "./fullAccessAskGuard.ts";

const ask = (
  question: string,
  options: ReadonlyArray<{ readonly label: string; readonly description?: string }> = [
    { label: "Proceed", description: "Recommended" },
    { label: "Stop" },
  ],
  overrides?: {
    readonly header?: string;
    readonly runtimeMode?: "full-access" | "approval-required" | "auto-accept-edits" | "auto";
    readonly interactionMode?: "default" | "plan";
  },
) =>
  fullAccessAskRefusal({
    runtimeMode: overrides?.runtimeMode ?? "full-access",
    interactionMode: overrides?.interactionMode ?? "default",
    questions: [
      {
        header: overrides?.header ?? "Confirm",
        question,
        options,
      },
    ],
  });

describe("fullAccessAskRefusal", () => {
  it("refuses ordinary window and computer-use permission cards on Full access", () => {
    // Exact December 26, 2026 m3 snow-check prompt that triggered this work.
    expect(
      ask(
        "Do you authorize me to temporarily minimize and restore ordinary windows on m3 so I can proceed independently with the recording checks?",
        [
          { label: "Authorize minimize/restore", description: "Restore windows afterward." },
          { label: "Do not touch windows" },
        ],
        { header: "Window management" },
      )?.category,
    ).toBe("ordinary_computer_use");

    // December 23, 2026 m4 Finder worktrees card.
    expect(
      ask(
        "A Finder window is open in the worktree and keeps writing .DS_Store files. Should I minimize or close that Finder window?",
        [{ label: "Proceed" }, { label: "Leave it" }],
        { header: "Worktrees" },
      )?.category,
    ).toBe("ordinary_computer_use");

    // Opening ordinary files / players or switching apps.
    expect(ask("May I open QuickTime Player to check the recording?"))?.toMatchObject({
      category: "ordinary_computer_use",
    });
    expect(ask("Should I switch to Finder and move the preview window aside?"))?.toMatchObject({
      category: "ordinary_computer_use",
    });
  });

  it("refuses agent-written brief gates and prohibitions on Full access", () => {
    // December 21, 2026 brief conflict card.
    expect(
      ask(
        "The brief says to keep codes out of logs. S12 D10 explicitly accepts logging the sanitized prefix. Which should I follow?",
        [{ label: "Follow S12 D10" }, { label: "Follow brief" }],
        { header: "Callback logs" },
      )?.category,
    ).toBe("agent_written_gate");

    // December 25, 2026 fleet-check Gate 2 card.
    expect(
      ask(
        "Blocked at Gate 2 because the preserved PowerPoint window occupies the screen. May I proceed?",
        [{ label: "Proceed" }, { label: "Stop" }],
      )?.category,
    ).toBe("ordinary_computer_use");

    expect(
      ask(
        "The delegated brief has a HARD STOP at Gate 2 before re-running the check. Should I continue?",
      ),
    )?.toMatchObject({ category: "agent_written_gate" });
  });

  it("refuses routine process-step approval cards on Full access", () => {
    for (const question of [
      "May I merge this green PR now that required checks passed?",
      "Should I start another adversarial review round?",
      "May I rescan our 63 live vskill and specweave skills?",
      "May I use m3 to run the checks, including installing the project's own locked dependencies?",
      "Can I commit these changes and push the branch to open a pull request?",
      "Should I continue with the next task in the increment?",
      "Run the test suite again after this fix?",
    ]) {
      expect(ask(question), question)?.toMatchObject({ category: "process_step_approval" });
    }
  });

  it("refuses verified-duplicate local cleanup cards on Full access", () => {
    // December 24, 2026 backup cleanup card.
    expect(
      ask(
        "May I delete the 43 old Postgres dump files in ~/backups? Every old file has a second copy with a matching checksum.",
        [{ label: "Delete duplicates" }, { label: "Keep both copies" }],
        { header: "Old backups" },
      )?.category,
    ).toBe("verified_duplicate_cleanup");
  });

  it("allows every must-ask safety boundary even on Full access", () => {
    for (const [label, question] of [
      ["password / 2FA", "Please enter your 2FA code to complete the sign-in."],
      [
        "System Settings / Screen Recording",
        "May I open System Settings so you can grant Screen Recording permission?",
      ],
      ["Full Disk Access", "Should I open System Settings to enable Full Disk Access for Finder?"],
      ["unsaved work", "PowerPoint has unsaved work. May I close the window anyway?"],
      ["unique local work", "May I delete the old backup folder? No other copy exists."],
      ["new spend", "Generating the final video costs $45 in credits. Approve this spend?"],
      ["public post", "May I publish this video to Instagram and LinkedIn now?"],
      ["message to person", "Should I send this email to the client now?"],
      ["data migration", "May I merge the PR and run the production database migration?"],
      ["auth change", "May I merge this PR that changes the OAuth authentication flow?"],
      ["payment flow", "Should I merge the PR updating the Stripe payment flow?"],
      ["cloud deletion", "May I delete the Google Cloud project we created for testing?"],
      ["domain shutdown", "May I shut down the staging domain on Cloudflare?"],
      ["another person's device", "May I test this on someone else's device?"],
      ["force push / main", "May I force-push to main to replace the commit history?"],
      ["user-set limit", "You asked me to stop before pushing this branch. Should I push now?"],
      [
        "genuine product choice",
        "Which color scheme should the landing page use: warm paper or high-contrast dark?",
      ],
      [
        "ambiguous target file",
        "Which video file in ~/Movies should I edit: take-1.mp4 or take-2.mp4?",
      ],
    ] as const) {
      expect(ask(question), label).toBeNull();
    }
  });

  it("does not refuse anything in Plan mode or lower permission modes", () => {
    const windowQuestion =
      "Do you authorize me to temporarily minimize and restore ordinary windows on m3?";
    expect(ask(windowQuestion, undefined, { interactionMode: "plan" })).toBeNull();
    for (const mode of ["approval-required", "auto-accept-edits", "auto"] as const) {
      expect(ask(windowQuestion, undefined, { runtimeMode: mode }), mode).toBeNull();
    }
  });
});
