/**
 * A Codex MCP tool approval asked as a question is the person's to accept
 * (2026 round 3), so a worker's card must not read as its lead's (round 4).
 */
import { describe, expect, it } from "@effect/vitest";

import * as Provenance from "./cardAnswerProvenance.ts";

const question = (id: string) => ({
  id,
  header: "Approve app tool call?",
  question: "Allow the docs server to run search?",
  options: [
    { label: "Allow", description: "Run the tool and continue." },
    { label: "Cancel", description: "Cancel this tool call." },
  ],
  multiSelect: false,
  allowCustomAnswer: false,
});

describe("a Codex MCP tool approval asked as a question", () => {
  it("is person-only when the shell marks it so", () => {
    expect(
      Provenance.isPersonOnlyPendingUserInput({ id: "codex-question-1", personOnly: true }),
    ).toBe(true);
    expect(Provenance.isPersonOnlyPendingUserInput({ id: "codex-question-1" })).toBe(false);
  });

  it("is person-only when read from its questions, for both Codex question ids", () => {
    for (const id of [
      "mcp_tool_call_approval_call-1",
      "codex-mcp-conversation-grant-7f3a",
      "skill_mcp_dependency_install",
    ])
      expect(Provenance.isPersonOnlyPendingQuestion("codex-question-1", [question(id)])).toBe(true);
  });

  it("leaves an ordinary question and an unreadable-page card to the lead, as before", () => {
    expect(Provenance.isPersonOnlyPendingQuestion("ask-user:1", [question("q1")])).toBe(false);
    expect(
      Provenance.isPersonOnlyPendingQuestion(`payment:v1:${"a".repeat(64)}:1`, [
        {
          id: "allow",
          header: "Page unavailable",
          question: "The page could not be read.",
          options: [{ label: "Stop", description: "Stop and try another approach." }],
          multiSelect: false,
          allowCustomAnswer: false,
        },
      ]),
    ).toBe(false);
    expect(
      Provenance.isPersonOnlyPendingQuestion(`payment:v1:${"b".repeat(64)}:1`, [question("q1")]),
    ).toBe(true);
  });
});
