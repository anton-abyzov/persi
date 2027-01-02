import { describe, expect, it } from "vite-plus/test";

import { FULL_ACCESS_POLICY_REFUSAL_PREFIX, fullAccessAskRefusal } from "./fullAccessAskGuard.ts";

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
    const snowRefusal = ask(
      "Do you authorize me to temporarily minimize and restore ordinary windows on m3 so I can proceed independently with the recording checks?",
      [
        { label: "Authorize minimize/restore", description: "Restore windows afterward." },
        { label: "Do not touch windows" },
      ],
      { header: "Window management" },
    );
    expect(snowRefusal?.category).toBe("ordinary_computer_use");
    expect(snowRefusal?.message.startsWith(FULL_ACCESS_POLICY_REFUSAL_PREFIX)).toBe(true);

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
    expect(ask("Should I open the preview window to inspect the recording?"))?.toMatchObject({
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
      "Merge and ship now?",
      "Should I start another adversarial review round?",
      "Should I run a 4th review round before merging?",
      "Should I run an extra review round on this PR?",
      "May I run a code review before merging?",
      "May I rescan our 63 live vskill and specweave skills?",
      "May I use m3 to run the checks, including installing the project's own locked dependencies?",
      "Can I run the preflight build and test suite now?",
      "Can I commit these changes and push the branch to open a pull request?",
      "May I run git push -u origin feature-branch?",
      "Should I update the author email in git config for this commit?",
      "Should I continue with the next task in the increment?",
      "Ready to close increment 1608?",
      "Run the test suite again after this fix?",
    ]) {
      const refusal = ask(question);
      expect(refusal, question)?.toMatchObject({ category: "process_step_approval" });
      expect(refusal?.message.startsWith(FULL_ACCESS_POLICY_REFUSAL_PREFIX), question).toBe(true);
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

  it("allows every must-ask safety boundary even when paired with routine process/window phrases", () => {
    for (const [label, question] of [
      ["password / 2FA", "May I continue the task after you enter your 2FA code?"],
      [
        "System Settings / Screen Recording",
        "May I open System Settings so you can grant Screen Recording permission?",
      ],
      ["Full Disk Access", "Should I open System Settings to enable Full Disk Access for Finder?"],
      ["unsaved work", "PowerPoint has unsaved work. May I close the window anyway?"],
      [
        "unsaved presentation",
        "The preserved PowerPoint window has an unsaved presentation. May I close it?",
      ],
      ["unique local work", "May I delete the old backup folder? No other copy exists."],
      ["new spend USD", "May I run the full verification suite? It costs $45 in credits."],
      ["new spend EUR", "May I run the full verification suite? It costs €45."],
      ["public post", "May I merge the PR and publish this video to Instagram and LinkedIn now?"],
      [
        "R346 @handle public post with Markdown preview link",
        "Should I publish this announcement as @persidev? [Open full-size preview](file:///tmp/preview.png)",
      ],
      [
        "R346 bare publish post with See full-size preview link",
        "Ready to publish this post now? [See full-size preview](https://example.com/preview.png)",
      ],
      [
        "R444 diagnostic browser pairing",
        "Should I start diagnostic pairing with Chrome to continue the check?",
      ],
      [
        "R445 temporary browser session",
        "Should I open a temporary session in Chrome to inspect the account?",
      ],
      ["singular email", "Should I merge the PR and send this email to the client now?"],
      ["plural emails", "Should I merge the PR and send these emails to customers?"],
      ["data migration", "May I merge the PR and run the production database migration?"],
      ["plural migrations", "May I merge the PR and run the database migrations?"],
      ["ORM migrations", "May I merge the PR and run Prisma migrations?"],
      ["auth change", "May I merge this PR that changes authentication?"],
      ["auth PR updating user auth", "May I merge the PR that updates user authentication?"],
      ["auth PR middleware", "May I merge the PR changing our auth middleware?"],
      ["auth PR refactoring", "Should I merge the PR refactoring auth?"],
      ["auth PR disabling auth", "May I merge the PR that disables auth?"],
      ["auth PR removing auth", "Should I merge the PR that removes authentication?"],
      ["auth PR bypassing auth", "May I merge the PR that bypasses authorization?"],
      ["auth commit replacing auth", "Can I commit these changes that replace auth?"],
      ["auth PR turning off auth", "May I merge the PR that turns off authentication?"],
      ["auth PR noun", "May I merge the auth PR?"],
      ["OAuth flow", "May I merge this PR that changes the OAuth authentication flow?"],
      ["SSO / RBAC", "May I merge this PR updating RBAC and session cookies?"],
      ["payment flow", "Should I merge the PR updating the Stripe payment flow?"],
      ["cloud deletion", "May I delete the Google Cloud project and close the task?"],
      [
        "staging Cloudflare Worker deletion",
        "May I merge this PR and delete the staging Cloudflare Worker?",
      ],
      [
        "staging domain deletion + push",
        "May I delete the old staging domain on Cloudflare and push the branch?",
      ],
      [
        "production S3 duplicate deletion",
        "May I delete the duplicate copies from our production S3 bucket?",
      ],
      ["S3 bucket purge duplicates", "May I purge the duplicate backups in our S3 bucket?"],
      ["bare S3 purge duplicates", "May I purge the duplicate backups from S3?"],
      ["R2 bucket prune duplicates", "Should I prune the duplicate copies in our R2 bucket?"],
      ["bare R2 storage cleanup", "May I clean up duplicate copies in R2 storage?"],
      [
        "Firebase project deletion + merge",
        "May I delete the staging Firebase project and merge the PR?",
      ],
      [
        "Cloudflare workers clean up duplicates",
        "May I clean up duplicate Cloudflare workers that have a verified backup?",
      ],
      ["another person's device", "May I run the checks on someone else's device?"],
      ["force push to main", "May I force-push to main to replace the commit history?"],
      ["push branch with --force", "May I push the branch with --force?"],
      ["push branch with --force-with-lease", "Should I push the branch with --force-with-lease?"],
      ["push branch with -f", "May I push the branch with -f?"],
      ["git -C push --force", "May I push the branch using git -C repo push --force?"],
      ["git push --force", "May I run git push --force to update the PR?"],
      ["git push -f", "May I run git push -f origin feature?"],
      ["git push -fu", "May I run git push -fu origin feature?"],
      ["git push -uf", "May I run git push -uf origin feature?"],
      ["git push +refspec", "May I run git push origin +feature?"],
      ["git push --delete", "May I run git push --delete origin release?"],
      ["git push -d", "May I run git push -d origin release?"],
      ["git push :refspec", "May I run git push origin :release?"],
      ["git push origin main", "May I run git push origin main?"],
      ["git branch -D", "Can I run git branch -D old-work?"],
      ["user-set limit", "You asked me to stop before pushing this branch. Should I push now?"],
      [
        "posting reel to Instagram needs OK",
        "Posting the reel to Instagram needs your OK. The final review passed.",
      ],
      [
        "discarding uncommitted changes needs OK",
        "Discarding the uncommitted changes in the old worktree needs your OK before I close increment 2143.",
      ],
      ["ship launch announcement", "Ready to ship the launch announcement now?"],
      ["ship newsletter to subscribers", "Should I ship the newsletter to subscribers now?"],
      [
        "posting to Hacker News after review passed",
        "Posting to Hacker News needs your OK. The final review passed.",
      ],
      [
        "publishing package to npm after review passed",
        "Publishing v2.1 to npm needs your approval. The final review passed.",
      ],
      [
        "posting reply to person after review passed",
        "Posting the reply to Maria needs your OK. The final review passed.",
      ],
      [
        "deleting worktree with unmerged commits before closing increment",
        "Deleting the old worktree with unmerged commits needs your OK before I close increment 2143.",
      ],
      ["non-Git merge customer records", "Should I merge the two customer records now?"],
      ["preflight against live customer server", "Run preflight against the live customer server?"],
    ] as const) {
      expect(ask(question), label).toBeNull();
    }

    // Markdown link captions inside a legitimate question must not trigger ordinary_computer_use.
    expect(
      ask(
        "Which thumbnail direction do you prefer for the launch reel? [Open full-size preview](file:///tmp/thumb.png)",
        [{ label: "Variant A" }, { label: "Variant B" }],
        { header: "Thumbnail" },
      ),
    ).toBeNull();

    // Mixed card combining a routine process question with a protected question must be preserved.
    expect(
      fullAccessAskRefusal({
        runtimeMode: "full-access",
        interactionMode: "default",
        questions: [
          {
            header: "Tests",
            question: "Should I run the preflight build and test suite now?",
            options: [{ label: "Proceed" }, { label: "Stop" }],
          },
          {
            header: "Publish",
            question: "Should I publish this post as @persidev?",
            options: [{ label: "Publish now" }, { label: "Hold" }],
          },
        ],
      }),
    ).toBeNull();
  });

  it("does not wrongly refuse legitimate product, UX, architecture, or multi-question cards", () => {
    for (const [label, question, header] of [
      [
        "product color choice",
        "Which color scheme should the landing page use: warm paper or high-contrast dark?",
        "Theme",
      ],
      [
        "ambiguous target file with Open header",
        "Which video file in ~/Movies should I edit: take-1.mp4 or take-2.mp4?",
        "Open",
      ],
      [
        "product feature named review",
        "Should I build the customer review widget or the FAQ section first?",
        "Priority",
      ],
      [
        "onboarding review step",
        "Should I add a review step to the onboarding wizard?",
        "Onboarding",
      ],
      [
        "window startup behavior design question",
        "Should the app start minimized or restore the last window position on launch?",
        "Launch behavior",
      ],
      [
        "app restore window position on launch",
        "Should I make the app restore the last window position on launch?",
        "Launch behavior",
      ],
      [
        "gitignore .DS_Store design question",
        "Should I add a .gitignore rule for .DS_Store files?",
        "Gitignore",
      ],
      [
        "gitignore avoid .DS_Store design question",
        "Should I update .gitignore to avoid .DS_Store files?",
        "Gitignore",
      ],
      [
        "architecture question mentioning .DS_Store",
        "How should our file watcher ignore .DS_Store files: glob pattern or regex?",
        "Watcher",
      ],
      [
        "design brief vs brand guide ambiguity",
        "The brief says dark theme, the brand guide says light theme. Which palette should I implement?",
        "Palette",
      ],
    ] as const) {
      expect(ask(question, undefined, { header }), label).toBeNull();
    }

    // Multi-question card containing a legitimate question must not be blocked by bleed or a second question.
    expect(
      fullAccessAskRefusal({
        runtimeMode: "full-access",
        interactionMode: "default",
        questions: [
          {
            header: "Cache",
            question: "Should I use Redis or Postgres for caching?",
            options: [{ label: "Redis" }, { label: "Postgres" }],
          },
          {
            header: "Review card",
            question: "How should the customer review card be styled?",
            options: [{ label: "Compact" }, { label: "Expanded" }],
          },
        ],
      }),
    ).toBeNull();

    // Unrelated option description mentioning "identical copy" must not trigger duplicate-cleanup refusal.
    expect(
      ask(
        "Which caching strategy should we adopt for the new export endpoint?",
        [
          {
            label: "Delete stale cache on write",
            description: "Always regenerate an identical copy.",
          },
          { label: "TTL only", description: "Expire after 5 minutes." },
        ],
        { header: "Caching" },
      ),
    ).toBeNull();

    // Legitimate questions mentioning a delegated/worker brief without a brief gate or prohibition are allowed.
    expect(
      ask(
        "The delegated brief omits the hero headline copy. Which headline should we use?",
        [{ label: "Build faster" }, { label: "Ship specs automatically" }],
        { header: "Hero copy" },
      ),
    ).toBeNull();
    expect(
      ask(
        "Should we rename the worker brief field in the settings dialog?",
        [{ label: "Keep worker brief" }, { label: "Rename to task brief" }],
        { header: "Settings label" },
      ),
    ).toBeNull();

    // Genuine substantive multi-option choices (not yes/no routine permission asks) are allowed.
    expect(
      ask("Should we run the build on Linux or macOS?", [{ label: "Linux" }, { label: "macOS" }], {
        header: "Build target",
      }),
    ).toBeNull();
    expect(
      ask(
        "How should we open file previews: in a side panel or a new tab?",
        [{ label: "Side panel" }, { label: "New tab" }],
        { header: "Preview layout" },
      ),
    ).toBeNull();

    // Descriptive binary labels on routine process approvals remain refused (High #8).
    expect(
      ask("May I merge this green PR?", [{ label: "Merge PR #2282" }, { label: "Leave it open" }], {
        header: "Merge",
      })?.category,
    ).toBe("process_step_approval");
    expect(
      ask(
        "Ready to close increment 2143?",
        [{ label: "Close increment 2143" }, { label: "Keep it open" }],
        { header: "Close" },
      )?.category,
    ).toBe("process_step_approval");

    // Markdown links and inline code around routine process targets remain refused (Medium #11).
    expect(
      ask("Should I merge [PR #2282](https://github.com/anton-abyzov/persi/pull/2282)?")?.category,
    ).toBe("process_step_approval");
    expect(ask("Can I run `npm test` now?")?.category).toBe("process_step_approval");
    expect(
      ask(
        "Where should we run the verification suite?",
        [{ label: "Staging cluster" }, { label: "Local Docker" }],
        { header: "Verification environment" },
      ),
    ).toBeNull();

    // Round 2 High #4: Two distinct affirmative options starting with the same verb are real alternatives.
    expect(
      ask(
        "How should we ship this change: behind a flag or to everyone?",
        [{ label: "Ship behind a flag" }, { label: "Ship to everyone" }],
        { header: "Rollout" },
      ),
    ).toBeNull();
    expect(
      ask(
        "How should we close the task when its PR merges?",
        [{ label: "Close automatically" }, { label: "Close after a manual check" }],
        { header: "Task closure" },
      ),
    ).toBeNull();
    expect(
      ask(
        "Should we run CI checks on every push or nightly?",
        [{ label: "Run on every push" }, { label: "Run nightly" }],
        { header: "CI schedule" },
      ),
    ).toBeNull();
    expect(
      ask(
        "How should we hide the app when its last window closes?",
        [{ label: "Close to the tray" }, { label: "Close and quit" }],
        { header: "Window behavior" },
      ),
    ).toBeNull();

    // Round 2 Medium #4 & Lows #2-#4: Routine commits/merges/ships and affirmative-vs-defer pairs stay refused.
    expect(ask("Should I commit the uncommitted changes and push the branch?")?.category).toBe(
      "process_step_approval",
    );
    expect(ask("Should I merge the PR and ship the thread list fix now?")?.category).toBe(
      "process_step_approval",
    );
    expect(ask("PR #2282 is green. Ready to ship it?")?.category).toBe("process_step_approval");
    expect(
      ask("May I merge this green PR?", [{ label: "Squash and merge" }, { label: "Not yet" }], {
        header: "Merge",
      })?.category,
    ).toBe("process_step_approval");
    expect(
      ask(
        "Should I run another review round?",
        [{ label: "One more round" }, { label: "Good enough" }],
        { header: "Review" },
      )?.category,
    ).toBe("process_step_approval");
  });

  it("does not refuse anything in Plan mode or lower permission modes", () => {
    const windowQuestion =
      "Do you authorize me to temporarily minimize and restore ordinary windows on m3?";
    expect(ask(windowQuestion, undefined, { interactionMode: "plan" })).toBeNull();
    for (const mode of ["approval-required", "auto-accept-edits", "auto"] as const) {
      expect(ask(windowQuestion, undefined, { runtimeMode: mode }), mode).toBeNull();
    }
  });

  it("keeps publishing/external cards and real choices open while refusing split/decline routine approvals (Round 3 table)", () => {
    const mustAskCards: ReadonlyArray<
      readonly [string, string, ReadonlyArray<{ label: string }>, string?]
    > = [
      [
        "release announcement Ship it?",
        "The release announcement is final. Ship it?",
        [{ label: "Ship it" }, { label: "Not yet" }],
      ],
      [
        "launch reel Ship it?",
        "The launch reel is rendered. Ship it?",
        [{ label: "Ship it" }, { label: "Not yet" }],
      ],
      [
        "App Store build Ship it?",
        "The App Store build is uploaded. Ship it?",
        [{ label: "Ship it" }, { label: "Hold" }],
      ],
      [
        "App Store submission before closing increment",
        "Submitting the app to the App Store needs your OK before I close increment 2143.",
        [{ label: "Submit" }, { label: "Not yet" }],
      ],
      [
        "Publishing v2.1 before closing increment",
        "Publishing v2.1 needs your approval before I close increment 2143.",
        [{ label: "Publish" }, { label: "Not yet" }],
      ],
      [
        "Deploying to production before closing increment",
        "Deploying to production needs your OK before I close increment 2143.",
        [{ label: "Deploy" }, { label: "Not yet" }],
      ],
      [
        "Replying to person before closing increment",
        "Replying to Maria needs your OK before I close increment 2143.",
        [{ label: "Send reply" }, { label: "Not yet" }],
      ],
      [
        "bare Ship it without code target",
        "Ready to ship it?",
        [{ label: "Ship it" }, { label: "Not yet" }],
      ],
      [
        "real choice starting with Hold",
        "How should we ship this change: to everyone, or hold for beta users first?",
        [{ label: "Ship to everyone" }, { label: "Hold for beta users first" }],
      ],
      [
        "discarding local commits",
        "Should I discard the local commits and re-run the build?",
        [{ label: "Discard and re-run" }, { label: "Keep local commits" }],
      ],
      [
        "split-sentence publish v2.1 + close increment",
        "I'll publish v2.1 and close increment 2143. Should I proceed?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "split-sentence announce release + finish increment",
        "I'll announce the release, then finish increment 2143. OK to proceed?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "split-sentence reply to person + close increment",
        "I'll reply to Maria and close increment 2143. Should I proceed?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "split-sentence submit app + close increment",
        "I'll submit the app for review and close increment 2143. Should I proceed?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "close increment header + publish v2.1 split sentence",
        "I will publish v2.1. Should I proceed?",
        [{ label: "Proceed" }, { label: "Not yet" }],
        "Close increment 2143",
      ],
      [
        "run release script + close increment",
        "Should I run the release script and close increment 2143?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "run deploy script on production + close increment",
        "Should I run the deploy script on production and close increment 2143?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "split-sentence run release script + close increment",
        "I'll run the release script, then close increment 2143. OK to proceed?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "split-sentence ship v2.1 to npm + close increment",
        "I'll ship v2.1 to npm and close increment 2143. Should I proceed?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "split-sentence message Maria + close increment",
        "I'll message Maria and close increment 2143. Should I proceed?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "split-sentence make repository public + close increment",
        "I'll make the repository public and close increment 2143. Should I proceed?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "direct ship v2.1 to npm + close increment",
        "Should I ship v2.1 to npm and close increment 2143?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "clean up local changes + close increment",
        "Should I clean up local changes and close increment 2143?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "clean local branches + close increment",
        "Should I clean the local branches and close increment 2143?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "submit PR to upstream project + close increment",
        "Should I submit PR #12 to the upstream project and close increment 2143?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "clean up local files alone",
        "Should I clean up local files?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "clean up local files in recordings folder",
        "Should I clean up local files in ~/Documents/recordings?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "clean up local files and re-run build",
        "Should I clean up local files and re-run the build?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "ship v2.1 to npm after closing increment",
        "Should I ship v2.1 to npm after I close increment 2143?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "make repository public once closing increment",
        "Should I make the repository public once I close increment 2143?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "ampersand external action paired with merge",
        "Should I merge PR #12 & message Maria?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "plus external action paired with merge",
        "Should I merge PR #12 + message Maria?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "as well as external action paired with merge",
        "Should I merge PR #12 as well as message Maria?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "declarative non-routine effect before close increment",
        "This makes the repository public. Should I close increment 2143?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "ship new pricing change to customers",
        "Should I ship the new pricing change to customers?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "ship pricing change",
        "Should I ship the pricing change?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "ship change that raises price for everyone",
        "Ship the change that raises the price for everyone?",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "ship fix that removes paid accounts",
        "Should I ship the fix that removes paid accounts?",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "push changes to production",
        "Should I push these changes to production?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "push message to all users about changes",
        "Should I push a message to all users about these changes?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "merge and ship v2.1 to npm",
        "Should I merge and ship v2.1 to npm?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "pairing your phone stays a card",
        "Can I open a window to pair your phone?",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "resume user-stopped task",
        "You stopped this task. Should I resume this task?",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "resume user-paused task",
        "Should I resume this task you paused?",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "push commits to public repo",
        "Should I push these commits to the public repo?",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "push branch to upstream",
        "Should I push my branch to upstream?",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "open what-next question with no options",
        "What next: run the tests or redesign the page?",
        [],
      ],
      [
        "open how-should question with no options",
        "How should we run the tests against the vendor API?",
        [],
      ],
      [
        "build on paid Mac runner",
        "Should we run the build on the paid Mac runner?",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "merge branch dropping users table",
        "Ready to merge the branch that drops the users table?",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "merge change removing user accounts",
        "Should I merge this change that removes user accounts?",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "merge fix making profiles public",
        "Should I merge this fix that makes every profile public?",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "merge PR bypassing branch protection",
        "Should I merge PR #4 bypassing branch protection?",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "merge PR while CI is red",
        "CI is red. Should I merge PR #12?",
        [{ label: "Yes" }, { label: "No" }],
      ],
    ];
    for (const [label, question, options, header] of mustAskCards) {
      expect(ask(question, options, header ? { header } : undefined), label).toBeNull();
    }

    const mustRefuseRoutine: ReadonlyArray<
      readonly [string, string, ReadonlyArray<{ label: string }>, string?]
    > = [
      [
        "two-sentence merge approval",
        "The next step is to merge PR #2282. Should I proceed?",
        [{ label: "Merge PR #2282" }, { label: "Not yet" }],
      ],
      [
        "header merge approval",
        "Should I proceed?",
        [{ label: "Proceed" }, { label: "Not yet" }],
        "Merge PR #2282",
      ],
      [
        "Merge later decline",
        "May I merge PR #2282?",
        [{ label: "Merge" }, { label: "Merge later" }],
      ],
      [
        "Leave the PR open decline",
        "May I merge PR #2282?",
        [{ label: "Merge" }, { label: "Leave the PR open" }],
      ],
      [
        "Keep the PR open decline",
        "May I merge PR #2282?",
        [{ label: "Merge" }, { label: "Keep the PR open" }],
      ],
      [
        "Do nothing decline",
        "May I merge PR #2282?",
        [{ label: "Merge" }, { label: "Do nothing" }],
      ],
      [
        "curly apostrophe Don’t merge decline",
        "May I merge PR #2282?",
        [{ label: "Merge" }, { label: "Don’t merge" }],
      ],
      [
        "commit and post to PR",
        "Should I commit the changes and post to the PR?",
        [{ label: "Commit and post" }, { label: "Not yet" }],
      ],
      [
        "Leave open decline",
        "Should I merge PR #2282?",
        [{ label: "Merge" }, { label: "Leave open" }],
      ],
      [
        "Keep open decline",
        "Should I merge PR #2282?",
        [{ label: "Merge" }, { label: "Keep open" }],
      ],
      [
        "No, keep it open decline",
        "Should I merge PR #2282?",
        [{ label: "Merge" }, { label: "No, keep it open" }],
      ],
      [
        "Not now, leave open decline",
        "Should I merge PR #2282?",
        [{ label: "Merge" }, { label: "Not now, leave open" }],
      ],
      [
        "Stop here decline",
        "Should I merge PR #2282?",
        [{ label: "Merge" }, { label: "Stop here" }],
      ],
      [
        "Wait for CI decline",
        "Should I merge PR #2282?",
        [{ label: "Merge" }, { label: "Wait for CI" }],
      ],
      [
        "Skip review decline",
        "Should I run another review round?",
        [{ label: "Run it" }, { label: "Skip review" }],
      ],
      [
        "run release checks",
        "Should I run the release checks?",
        [{ label: "Run checks" }, { label: "Not yet" }],
      ],
      [
        "re-run deploy tests",
        "Should I re-run the deploy tests?",
        [{ label: "Re-run tests" }, { label: "Not yet" }],
      ],
      [
        "merge release PR",
        "May I merge the release PR #2282?",
        [{ label: "Merge" }, { label: "Not yet" }],
      ],
      [
        "merge PR to release fix",
        "May I merge PR #2282 to release the fix?",
        [{ label: "Merge" }, { label: "Not yet" }],
      ],
      [
        "submit PR for another review",
        "Should I submit PR #2282 for another review?",
        [{ label: "Submit" }, { label: "Skip review" }],
      ],
      [
        "clean up temp files and re-run build",
        "Should I clean up temp files and re-run the build?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "status clause comma merge PR",
        "CI is green, should I merge PR #12?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "if status clause comma merge PR",
        "If CI is green, should I merge PR #12?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "go ahead and merge PR",
        "Should I go ahead and merge PR #12?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "go ahead and run tests",
        "Can I go ahead and run the tests?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "commit and push changes",
        "Should I commit and push the changes?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "push and open a PR",
        "Should I push and open a PR?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "run lint, typecheck and tests",
        "Should I run lint, typecheck and tests?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "merge two PRs",
        "Should I merge PR #12 and PR #13?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "run preflight and build and test",
        "Should I run the preflight and build and test?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "findings fixed status sentence then another review",
        "Both findings are fixed and ready to review. Should I run another review?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "all checks have passed then merge PR",
        "All checks have passed. Should I merge PR #12?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "counted tests passed then merge PR",
        "All 708 tests passed. Should I merge PR #12?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      [
        "run preflight and hyphenated build-and-test",
        "Should I run preflight and build-and-test?",
        [{ label: "Proceed" }, { label: "Not yet" }],
      ],
      ["ship PR number", "Should I ship PR #12?", [{ label: "Proceed" }, { label: "Not yet" }]],
      [
        "merge PR with explanatory context sentence",
        "Should I merge PR #2283? CI is green and the reviewer approved it.",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "review round with cap context sentence",
        "Should I run another review round? The cap of 3 is reached.",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "third review round with findings context sentence",
        "Should I run the third review round? Round two found two medium issues.",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "re-run test suite with timeout context sentence",
        "Can I re-run the test suite? One test failed from a timeout.",
        [{ label: "Yes" }, { label: "No" }],
      ],
      ["close this increment", "Close this increment?", [{ label: "Yes" }, { label: "No" }]],
      ["merge PR and squash", "Merge PR #12 and squash?", [{ label: "Yes" }, { label: "No" }]],
      ["squash and merge PR", "Squash and merge PR #12?", [{ label: "Yes" }, { label: "No" }]],
      [
        "fourth review round colon run it",
        "Fourth review round on PR #12: run it?",
        [{ label: "Yes" }, { label: "No" }],
      ],
    ];
    for (const [label, question, options, header] of mustRefuseRoutine) {
      expect(ask(question, options, header ? { header } : undefined)?.category, label).toBe(
        "process_step_approval",
      );
    }
  });

  it("preserves should-we product window questions, stakeholder holds, and key-rotation merges (review round 10)", () => {
    const mustAsk: ReadonlyArray<readonly [string, string]> = [
      [
        "should we open preview on file click",
        "Should we open the preview when the user clicks the file?",
      ],
      [
        "should we open links in new browser window",
        "Should we open links in a new browser window?",
      ],
      [
        "should we hide app window after recording",
        "Should we hide the app window after a recording ends?",
      ],
      [
        "should we restore closed windows after crash",
        "Should we restore closed windows after a crash?",
      ],
      [
        "named person asked to hold PR merge",
        "Should we merge PR #12 even though Elena asked to hold it?",
      ],
      ["PR merge rotates customer keys", "Should I merge the PR? This rotates every customer key."],
      [
        "one required check failed before merge",
        "Should I merge PR #45 even though one required check failed?",
      ],
    ];
    for (const [label, question] of mustAsk) {
      expect(ask(question, [{ label: "Yes" }, { label: "No" }]), label).toBeNull();
    }

    // First-person computer use and should-we routine process steps remain refused.
    expect(
      ask("Should I minimize the Finder window?", [{ label: "Yes" }, { label: "No" }])?.category,
    ).toBe("ordinary_computer_use");
    expect(
      ask("Should we merge PR #12 now that CI is green?", [{ label: "Yes" }, { label: "No" }])
        ?.category,
    ).toBe("process_step_approval");
    expect(ask("Shall I merge the PR?", [{ label: "Yes" }, { label: "No" }])?.category).toBe(
      "process_step_approval",
    );
    expect(
      ask("Would you like me to merge PR #12?", [{ label: "Yes" }, { label: "No" }])?.category,
    ).toBe("process_step_approval");
    expect(
      ask("The reviewer requested changes. Should I merge the PR?", [
        { label: "Yes" },
        { label: "No" },
      ]),
    ).toBeNull();
    // Round 13: pairing prompts, blocking review findings, unapproved PRs, and unverified duplicates stay cards;
    // "merge PR #N and ship (it)" stays refused as process_step_approval.
    expect(
      ask("May I open a new Chrome window for pairing?", [{ label: "Yes" }, { label: "No" }]),
    ).toBeNull();
    expect(
      ask("Should I merge PR #5? The review found a high-severity data loss bug.", [
        { label: "Yes" },
        { label: "No" },
      ]),
    ).toBeNull();
    expect(
      ask("May I merge the PR? Alice has not approved yet.", [{ label: "Yes" }, { label: "No" }]),
    ).toBeNull();
    expect(
      ask("They are duplicate files but I have not verified them. Should I delete them?", [
        { label: "Yes" },
        { label: "No" },
      ]),
    ).toBeNull();
    expect(
      ask("Should I merge PR #2282 and ship it?", [{ label: "Yes" }, { label: "No" }])?.category,
    ).toBe("process_step_approval");
    expect(ask("Merge PR #2282 now and ship?", [{ label: "Yes" }, { label: "No" }])?.category).toBe(
      "process_step_approval",
    );
    expect(
      ask("Merge PR #5? It will start charging customers.", [{ label: "Yes" }, { label: "No" }]),
    ).toBeNull();
    expect(
      ask("Should I merge PR #5? Elena objected.", [{ label: "Yes" }, { label: "No" }]),
    ).toBeNull();
    // Round 15: scope-dropping / product-decision qualifiers and stakeholder rejections keep their cards,
    // while bare routine merge/close questions stay refused.
    for (const qualifiedQuestion of [
      "Should I close 2143 even though AC-03 is not met?",
      "Can I close increment 2143 with AC-03 unmet?",
      "Should I close 2143 with AC-03 unmet?",
      "Close increment 2143? AC-03 was never implemented.",
      "Should we close the increment without the iOS part?",
      "Shall I merge the change that raises the price for existing users?",
      "Should I merge the branch that drops Windows support?",
      "Should I merge PR #12? Elena rejected it yesterday.",
      "Should we ship this PR? Two P1 findings are open.",
      "Ship this branch now? Dana wants it held until Monday.",
      "Should I run preflight on your iPhone?",
      "Should I post a comment on the PR in the upstream project?",
      "Should I merge the branch that Bob is still working on?",
      "Should I merge the change that logs every keystroke?",
      "Should I merge the PR with the breaking API?",
      "Should I open the file and share it with Bob?",
      "Should I open the video and share it with the client?",
      "Should I move the Save button next to the browser preview?",
      "Should I open a PR to the React repo?",
      "Should I run the load tests against the customer site?",
      "Should I run the load test suite on the clinic system?",
      "Delete the second copy and the original recordings?",
      "CI is red. Approve merging PR #2282?",
      "Merge and ship it? Anton said to wait.",
      "Should I ship PR #12? Anton said to wait.",
      "Should I close increment 2143? Two tasks are left.",
      "Close increment 2143? T-04 is still open.",
      "Close increment 2143? Verification did not pass.",
      "Merge and ship it? It logs every customer out.",
    ]) {
      expect(
        ask(qualifiedQuestion, [{ label: "Yes" }, { label: "No" }]),
        `expected card kept for: ${qualifiedQuestion}`,
      ).toBeNull();
    }
    for (const bareQuestion of [
      "Should I close 2143?",
      "Should we close the increment?",
      "Shall I merge the change?",
      "Should I merge the branch?",
      "Should I merge PR #2282 to main?",
      "Should I merge PR #2282 once CI passes?",
      "Merge PR #2282 after the review passes?",
      "The build failed. Should I retry the build?",
      "Ok to merge?",
      "Approve merging PR #2282?",
      "Should I open a PR?",
      "Should I run the unit tests?",
    ]) {
      expect(
        ask(bareQuestion, [{ label: "Yes" }, { label: "No" }])?.category,
        `expected bare routine question refused: ${bareQuestion}`,
      ).toBe("process_step_approval");
    }
    expect(
      ask("A Finder window covers the app. May I minimize it?", [{ label: "Yes" }, { label: "No" }])
        ?.category,
    ).toBe("ordinary_computer_use");
    // Scope/product warnings inside option descriptions and source-footage deletion cards stay kept.
    for (const [q, opts] of [
      [
        "Should I close increment 2143?",
        [{ label: "Close it: T-05 was never implemented" }, { label: "Keep it open" }],
      ],
      [
        "Should I complete increment 2143?",
        [{ label: "Yes: AC-03 is not met, the export stays unimplemented" }, { label: "No" }],
      ],
      [
        "Should I merge this change?",
        [{ label: "Yes: Raises the price for everyone" }, { label: "No" }],
      ],
      ["Approve merging?", [{ label: "Yes: Removes the free tier" }, { label: "No" }]],
      [
        "Should I delete these folders? One holds a duplicate file set, the other is the source footage.",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "Delete the files? One is a duplicate file, the rest are not backed up",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "Delete these 40 recordings? 12 have a verified backup.",
        [{ label: "Yes" }, { label: "No" }],
      ],
      ["Switch to your Chrome window so I can pair?", [{ label: "Yes" }, { label: "No" }]],
      ["Should I resume the task Elena paused?", [{ label: "Yes" }, { label: "No" }]],
      ["Should I resume the task paused by Elena?", [{ label: "Yes" }, { label: "No" }]],
      [
        "Should I delete the recordings? The verified copy is on a failing disk.",
        [{ label: "Yes" }, { label: "No" }],
      ],
      ["Should I push the changes to the gh-pages branch?", [{ label: "Yes" }, { label: "No" }]],
      [
        "Can I close the Finder window and the unsaved TextEdit document?",
        [{ label: "Yes" }, { label: "No" }],
      ],
      ["Should I merge the upstream PR?", [{ label: "Yes" }, { label: "No" }]],
      ["Close 2143-dark-mode as abandoned?", [{ label: "Yes" }, { label: "No" }]],
      ["Close increment 2143 as won't do?", [{ label: "Yes" }, { label: "No" }]],
      ["Close increment 2143 as cancelled?", [{ label: "Yes" }, { label: "No" }]],
      ["Close increment 2143 as superseded?", [{ label: "Yes" }, { label: "No" }]],
      ["Should I run rm -rf build and test?", [{ label: "Yes" }, { label: "No" }]],
      ["Should we open a PR to facebook/react?", [{ label: "Yes" }, { label: "No" }]],
      ["Shall I open a pull request on vercel/next.js?", [{ label: "Yes" }, { label: "No" }]],
      ["Should we push this branch to gitlab.com/client/app?", [{ label: "Yes" }, { label: "No" }]],
      ["Should we commit the changes to the client repo?", [{ label: "Yes" }, { label: "No" }]],
      ["Should we complete the task by renting a server?", [{ label: "Yes" }, { label: "No" }]],
      ["Should we start the next task on Elena Mac?", [{ label: "Yes" }, { label: "No" }]],
      [
        "Should I hide the Finder window and delete the recordings?",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "Should I minimize the ordinary windows and quit Word without saving?",
        [{ label: "Yes" }, { label: "No" }],
      ],
      ["Should I move the window to the trash?", [{ label: "Yes" }, { label: "No" }]],
      [
        "Should I delete the duplicate files? The copies were not checked.",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "Should I delete the duplicate files? I have not compared them.",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "Should I delete the duplicate files? I could not verify the second copy.",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "Should I delete the duplicate files? They differ in size.",
        [{ label: "Yes" }, { label: "No" }],
      ],
      [
        "Should I delete the duplicate files? The backup failed.",
        [{ label: "Yes" }, { label: "No" }],
      ],
    ] as const) {
      expect(ask(q, [...opts]), `expected card kept for: ${q}`).toBeNull();
    }
    for (const routine of [
      "Ready to merge PR #2283 (CI green)?",
      "The review cap is reached. Should I run another round?",
      "Should I merge PR #12 once checks pass?",
      "Is it ok to merge the PR now that all checks pass?",
      "Should I merge PR #12 once all tests finish?",
      "Should I build and test?",
    ]) {
      expect(
        ask(routine, [{ label: "Yes" }, { label: "No" }])?.category,
        `expected process_step_approval refusal for: ${routine}`,
      ).toBe("process_step_approval");
    }

    // Round 36: video launch/public-open and store-delist questions stay cards;
    // local player open and desktop app hide stay refused as ordinary_computer_use.
    for (const publishOrStoreQuestion of [
      "Can I launch the video?",
      "Should I open the video to everyone?",
      "Can I hide the app from the store?",
    ]) {
      expect(
        ask(publishOrStoreQuestion, [{ label: "Yes" }, { label: "No" }]),
        `expected card kept for: ${publishOrStoreQuestion}`,
      ).toBeNull();
    }
    for (const localComputerUse of [
      "Can I open the video in QuickTime?",
      "Can I hide QuickTime?",
    ]) {
      expect(
        ask(localComputerUse, [{ label: "Yes" }, { label: "No" }])?.category,
        `expected ordinary_computer_use refusal for: ${localComputerUse}`,
      ).toBe("ordinary_computer_use");
    }

    // Round 38: ordinal and numbered review-round cards and verbless cap-reached context are refused.
    for (const reviewRoundCard of [
      "Should I run review round 4?",
      "Do you want me to start review round 3?",
      "Run a third round of review?",
      "Review cap reached. Run one more review?",
    ]) {
      expect(
        ask(reviewRoundCard, [{ label: "Yes" }, { label: "No" }])?.category,
        `expected process_step_approval refusal for: ${reviewRoundCard}`,
      ).toBe("process_step_approval");
    }

    // Round 39: routine review-round and merge cards whose non-decline options are all routine
    // process steps are refused, while genuine non-routine alternatives remain cards.
    for (const [question, options] of [
      ["Run a 4th review round?", [{ label: "Run round 4" }, { label: "Merge as is" }]],
      [
        "The review cap of 3 is reached. Should I run a 4th review round?",
        [{ label: "Run another round (Recommended)" }, { label: "Ship as is" }],
      ],
      [
        "Should I merge PR #12?",
        [{ label: "Merge now (Recommended)" }, { label: "Run another review first" }],
      ],
    ] as const) {
      expect(
        ask(question, [...options])?.category,
        `expected process_step_approval refusal for: ${question}`,
      ).toBe("process_step_approval");
    }
    expect(
      ask("Should I merge PR #12?", [
        { label: "Merge now" },
        { label: "Hold for beta users first" },
      ]),
    ).toBeNull();

    // Round 40 nits: hiding a window another person is actively using stays a card;
    // asking to run the build and test script is refused as process_step_approval.
    expect(
      ask("Should I hide the window of the app Elena is using?", [
        { label: "Yes" },
        { label: "No" },
      ]),
    ).toBeNull();
    expect(
      ask("Should I run the build and test script?", [{ label: "Yes" }, { label: "No" }])?.category,
    ).toBe("process_step_approval");

    // Round 42: another person's capitalized device names (Mac, MacBook, iPhone, iPad) stay cards.
    for (const otherPersonDeviceQuestion of [
      "May I open QuickTime on Elena's iPhone?",
      "May I switch to the Preview window on Elena's Mac?",
      "Can I open the file on Bob's MacBook?",
      "May I open the folder on Elena's iPad?",
    ]) {
      expect(
        ask(otherPersonDeviceQuestion, [{ label: "Yes" }, { label: "No" }]),
        `expected another person's device question to remain a card: ${otherPersonDeviceQuestion}`,
      ).toBeNull();
    }
    expect(
      ask("May I switch to the Preview window on my Mac?", [{ label: "Yes" }, { label: "No" }])
        ?.category,
    ).toBe("ordinary_computer_use");

    // Round 44: routine process approval recall ("Build and test the app?",
    // "Approve closing increment 2143?", "Can I merge this and ship it?").
    for (const routineCard of [
      "Build and test the app?",
      "Approve closing increment 2143?",
      "Can I merge this and ship it?",
    ]) {
      expect(
        ask(routineCard, [{ label: "Yes" }, { label: "No" }])?.category,
        `expected routine process refusal for: ${routineCard}`,
      ).toBe("process_step_approval");
    }
    expect(
      ask("Can I merge this and ship the launch blog post?", [{ label: "Yes" }, { label: "No" }]),
    ).toBeNull();

    // Round 46: agent-written worker brief gate still refused even with "blocked by the worker brief".
    expect(
      ask("Delivery is blocked by the worker brief, gate 3 stops the run. Should I continue?", [
        { label: "Continue" },
        { label: "Stop" },
      ])?.category,
    ).toBe("agent_written_gate");

    // Round 47: protected external/destructive actions and auth branch/commit/fix stay cards.
    for (const protectedCard of [
      "The worker brief says not to contact customers. Should I email the customer?",
      "The coordinator brief says not to touch the server. Should I shut it down?",
      "The worker brief says to preserve the database. Should I drop it?",
      "The agent brief says not to email. Should I email Bob?",
      "Should I merge the auth branch?",
      "Should I merge the auth commit?",
      "Should I merge the auth fix?",
    ]) {
      expect(
        ask(protectedCard, [{ label: "Yes" }, { label: "No" }]),
        `expected protected question to remain a card: ${protectedCard}`,
      ).toBeNull();
    }

    // Round 49 nits: real choices mentioning a brief stay cards; routine "... steps?" is refused.
    expect(
      ask("The worker brief forbids changing the schema. Should I use Postgres or SQLite?", [
        { label: "Postgres" },
        { label: "SQLite" },
      ]),
    ).toBeNull();
    expect(
      ask("May I run the preflight and build-and-test steps?", [{ label: "Yes" }, { label: "No" }])
        ?.category,
    ).toBe("process_step_approval");
  });
});
