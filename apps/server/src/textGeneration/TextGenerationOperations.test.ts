import { it } from "@effect/vitest";
import { ProviderInstanceId } from "@specweave-studio/contracts";
import { createModelSelection } from "@specweave-studio/shared/model";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";

import { fromRunner, type Operation, type Runner } from "./TextGenerationOperations.ts";

const modelSelection = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4");

const CREDITS = [
  "Co-Authored-By: Claude <noreply@anthropic.com>",
  "Claude-Session: https://claude.ai/code/session_01ExampleSessionId",
  "",
  "\u{1F916} Generated with [Claude Code](https://claude.com/claude-code)",
].join("\n");

function serviceReplying(replies: Partial<Record<Operation, unknown>>) {
  // A fake provider that answers each operation with a fixed, already decoded reply.
  const run: Runner = (request) => Effect.succeed(replies[request.operation] as never);
  return fromRunner("TestTextGeneration", run);
}

describe("fromRunner output cleanup", () => {
  it.effect("strips agent credits and normalises dashes in commit messages", () =>
    Effect.gen(function* () {
      const service = serviceReplying({
        generateCommitMessage: {
          subject: "Stop the login loop — retry at most 3 times.",
          body: `- Keep the “retry” counter per session\n\n${CREDITS}`,
        },
      });
      expect(
        yield* service.generateCommitMessage({
          cwd: "/repo",
          branch: "main",
          stagedSummary: "M login.ts",
          stagedPatch: "diff",
          modelSelection,
        }),
      ).toEqual({
        subject: "Stop the login loop, retry at most 3 times",
        body: '- Keep the "retry" counter per session',
      });
    }),
  );

  it.effect("strips agent credits from pull request titles and bodies", () =>
    Effect.gen(function* () {
      const service = serviceReplying({
        generatePrContent: {
          title: "\u{1F916} Stop the login loop – retry limit",
          body: `## Summary\n- Retry at most 3 times.\n\n## Testing\n- \`pnpm test\`\n\nI hope this helps!\n\n${CREDITS}`,
        },
      });
      expect(
        yield* service.generatePrContent({
          cwd: "/repo",
          baseBranch: "main",
          headBranch: "fix/login-loop",
          commitSummary: "Stop the login loop",
          diffSummary: "1 file changed",
          diffPatch: "diff",
          modelSelection,
        }),
      ).toEqual({
        title: "Stop the login loop, retry limit",
        body: "## Summary\n- Retry at most 3 times.\n\n## Testing\n- `pnpm test`",
      });
    }),
  );

  it.effect("normalises dashes and quotes in thread titles", () =>
    Effect.gen(function* () {
      const service = serviceReplying({
        generateThreadTitle: { title: "“Login loop — Safari”" },
      });
      expect(
        yield* service.generateThreadTitle({
          cwd: "/repo",
          message: "Safari keeps looping on login",
          modelSelection,
        }),
      ).toEqual({ title: "Login loop, Safari" });
    }),
  );
});

describe("fromRunner checkout trust", () => {
  const commit = (untrustedCheckout?: boolean) => ({
    cwd: "/repo",
    branch: "main",
    stagedSummary: "M login.ts",
    stagedPatch: "diff",
    modelSelection,
    ...(untrustedCheckout === undefined ? {} : { untrustedCheckout }),
  });
  const recording = (honoursCheckoutTrust?: boolean) => {
    const seen: Array<{ cwd: string; untrustedCheckout: boolean | undefined }> = [];
    const run: Runner = (request) =>
      Effect.sync(() => {
        seen.push({ cwd: request.cwd, untrustedCheckout: request.untrustedCheckout });
        return { subject: "Fix the login loop", body: "" } as never;
      });
    return {
      seen,
      service: fromRunner(
        "TestTextGeneration",
        run,
        honoursCheckoutTrust === undefined ? undefined : { honoursCheckoutTrust },
      ),
    };
  };

  it.effect(
    "runs a provider that cannot honour it in an empty folder for an untrusted checkout",
    () =>
      Effect.gen(function* () {
        const { seen, service } = recording();
        yield* service.generateCommitMessage(commit(true));
        expect(seen[0]?.cwd).not.toBe("/repo");
        expect(seen[0]?.cwd.startsWith("/repo")).toBe(false);
        // A trusted or unset checkout runs where it is, as before.
        yield* service.generateCommitMessage(commit(false));
        yield* service.generateCommitMessage(commit());
        expect(seen[1]?.cwd).toBe("/repo");
        expect(seen[2]?.cwd).toBe("/repo");
      }),
  );

  it.effect("leaves the folder to a provider that honours the switch itself", () =>
    Effect.gen(function* () {
      const { seen, service } = recording(true);
      yield* service.generateCommitMessage(commit(true));
      expect(seen[0]).toEqual({ cwd: "/repo", untrustedCheckout: true });
    }),
  );
});
