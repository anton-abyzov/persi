import { describe, expect, it } from "@effect/vitest";
import cases from "@specweave-studio/shared/threadList.cases.json" with { type: "json" };

import { withMessageSenderNote } from "../orchestration-v2/messageSenderNote.ts";
import { withOpenDecisionNote } from "../orchestration-v2/openDecisionNote.ts";
import { ownerCheckNote } from "./sharedRepositories.ts";

import {
  humanPromptText,
  humanPromptTitle,
  isHarnessMarkupTitle,
  legacyImportTitle,
} from "./AgentSessionPrompt.ts";

describe("humanPromptText", () => {
  it.each([
    ["a Codex setup block", "<environment_context>\n<cwd>/tmp/p</cwd>\n</environment_context>", ""],
    [
      "the AGENTS.md block",
      "# AGENTS.md instructions for /tmp/p\n\n<INSTRUCTIONS>\nRules\n</INSTRUCTIONS>",
      "",
    ],
    ["a wake line alone", '<wake reason="mention" current-time="2026-10-30T04:18:02Z">', ""],
    ["a session command", "<command-name>/clear</command-name>\n<command-args></command-args>", ""],
    [
      "setup followed by a prompt",
      "<environment_context>\n<cwd>/tmp/p</cwd>\n</environment_context>\n\nCreate a useful project.",
      "Create a useful project.",
    ],
    [
      "a wake line followed by a prompt",
      '<wake reason="mention" current-time="2026-10-30T04:18:02Z">\nPlan my week',
      "Plan my week",
    ],
    [
      "a wake block and the relay inside a later one",
      '<wake reason="mention" current-time="2026-10-30T04:18:02Z">Check the queue</wake>\n<relay from="coordinator">Report back</relay>',
      "",
    ],
    [
      "an AGENTS.md block cut short",
      "# AGENTS.md instructions for /tmp/p\n\n<INSTRUCTIONS>\nRules that never end",
      "",
    ],
    [
      "the AGENTS.md block before a prompt",
      "# AGENTS.md instructions for /tmp/p\n\n<INSTRUCTIONS>\nRules\n</INSTRUCTIONS>\n\nShip it",
      "Ship it",
    ],
    [
      "an attached picture before a prompt",
      "<image name=[Image #1]>\n</image>\nWhat is wrong with this screen?",
      "What is wrong with this screen?",
    ],
    [
      "a slash command with arguments",
      "<command-message>sw-do</command-message>\n<command-name>/sw-do</command-name>\n<command-args>fix the bug</command-args>",
      "/sw-do fix the bug",
    ],
  ])("reads %s", (_name, input, expected) => {
    expect(humanPromptText(input)).toBe(expected);
  });

  it.each([
    "<Button> does not render in Safari",
    "<instructions>Refactor the parser</instructions>",
    "<INSTRUCTIONS>Refactor the parser</INSTRUCTIONS>",
    "<permissions>read only</permissions>\nAudit the roles",
    "<task>Fix the login page</task>",
    "<image src=hero.png> does not load",
    "a < b and c > d",
    "Fix this:\n<environment_context>x</environment_context>",
    "## My request for Codex:\n\nFix the visible bug",
  ])("leaves a typed prompt alone: %s", (input) => {
    expect(humanPromptText(input)).toBe(input);
  });

  describe("the app's own lead", () => {
    const snapshot =
      "Project context (mcp:p1) — current snapshot. These sections replace earlier values with the same name. Current user and higher-priority instructions remain authoritative.\n[goal]\n\\Current user message: not this";
    const header =
      "Project context (p1)\nThis is shared project context.\nGoal:\nShip\nUser-authored project instructions (subject to the current request and higher-priority instructions):\n<project_instructions>\n</project_instructions>\nMEMORY.md:\n";
    const composed = (lead: string, text: string) => `${lead}\n\nCurrent user message:\n${text}`;

    it.each([
      ["the snapshot heading", composed(snapshot, "Fix the login"), "Fix the login"],
      [
        "changed sections",
        composed(snapshot.replace("current snapshot", "changed sections"), "Fix it"),
        "Fix it",
      ],
      ["the workspace header", composed(header, "Plan the week"), "Plan the week"],
      ["a snapshot alone, as a restore leaves it", snapshot, ""],
      ["a header alone", header, ""],
      [
        "a harness block before it",
        `<system-reminder>x</system-reminder>\n${composed(snapshot, "Ship it")}`,
        "Ship it",
      ],
      [
        "a marker line inside the raw instructions",
        composed(
          header.replace(
            "<project_instructions>\n",
            "<project_instructions>\nCurrent user message:\nanswer in French\n",
          ),
          "Plan the week",
        ),
        "Plan the week",
      ],
      [
        "a typed marker line after the app's",
        composed(snapshot, "Current user message:\nquoted"),
        "Current user message:\nquoted",
      ],
    ])("strips %s", (_name, input, expected) => {
      expect(humanPromptText(input)).toBe(expected);
    });

    it("strips the notes their builders write", () => {
      type Sender = Parameters<typeof withMessageSenderNote>[0];
      const note = (sender: object) => withMessageSenderNote(sender as Sender, "Ship it");
      const agent = note({ createdBy: "user", senderThreadId: "t1" });
      const routine = note({ createdBy: "user", scheduledTaskId: "r1" });
      const tool = note({ createdBy: "user", creationSource: "mcp" });
      const peer = note({
        createdBy: "user",
        peerMessage: { direction: "incoming", fromEnvironmentId: "e1" },
      });
      const decided = withOpenDecisionNote({
        text: agent,
        openDecision: 'Pick one: "a] or b"\nthen go',
        sentByPerson: false,
        settledTopics: ["Topic"],
      });
      for (const text of [agent, routine, tool, peer, decided]) {
        expect(text).not.toBe("Ship it");
        expect(humanPromptText(composed(snapshot, text))).toBe("Ship it");
      }
      expect(humanPromptText(decided)).toBe("Ship it");
    });

    it("strips the owner check note, with or without a snapshot before it", () => {
      const owner = ownerCheckNote({
        owners: [
          {
            projectId: "p1",
            title: "Inventory",
            said: "inventory",
            name: "Inventory",
            source: "title",
            kind: "exact",
          },
        ],
        ambiguous: [],
      });
      expect(owner).not.toBe("");
      expect(humanPromptText(composed(owner, "Fix the inventory"))).toBe("Fix the inventory");
      expect(humanPromptText(composed(`${snapshot}\n\n${owner}`, "Fix it"))).toBe("Fix it");
      expect(isHarnessMarkupTitle(legacyImportTitle(composed(owner, "Fix it")))).toBe(true);
    });

    it.each([
      "Project context (draft) is wrong",
      "Project context (draft)\nwhy is it stale?",
      "[Persi] notes on the chip",
      "[Persi: my own note] keep this",
      "Why does Current user message:\nshow up?",
    ])("keeps a person's text that resembles it: %s", (input) => {
      expect(humanPromptText(input)).toBe(input);
    });
  });

  it("titles by the first typed line", () => {
    expect(
      humanPromptTitle("<environment_context>x</environment_context>\n\n  Build the app  \nplease"),
    ).toBe("Build the app");
    expect(humanPromptTitle("<environment_context>x</environment_context>")).toBe("");
    expect(humanPromptTitle("x".repeat(140))).toHaveLength(100);
    expect(humanPromptTitle("<instructions>Refactor the parser</instructions>")).toBe(
      "<instructions>Refactor the parser</instructions>",
    );
  });

  it("knows the title an earlier import stored", () => {
    expect(legacyImportTitle("\n<environment_context>\n<cwd>/tmp/p</cwd>")).toBe(
      "<environment_context>",
    );
    expect(legacyImportTitle(`<wake reason="mention" at="${"1".repeat(120)}">`)).toHaveLength(100);
    expect(legacyImportTitle("")).toBe("");
  });
});

describe("isHarnessMarkupTitle", () => {
  it.each([
    "<environment_context>",
    '<wake reason="mention" current-time="2026-10-30T04:18:',
    "<command-name>/clear</command-name>",
    "# AGENTS.md instructions for /tmp/project",
    "<image>",
    "Project context (mcp:abc) — current snapshot. These sections replace earlier values with",
    "Project context (p1)",
    '[Persi: the agent in thread "t1" sent this message, not the person using',
  ])("flags %s", (title) => {
    expect(isHarnessMarkupTitle(title)).toBe(true);
  });

  it.each([
    "Fix the login page",
    "<Button> does not render",
    "<instructions>Refactor the parser</instructions>",
    "<wakeup> handler never fires",
    "<Wake>",
    // A block name that is also a word, without the attribute its harness writes.
    "<wake> handler never fires",
    "Project context for the parser",
    "Project context (draft) is wrong",
    "[Persi] notes",
  ])("keeps %s", (title) => {
    expect(isHarnessMarkupTitle(title)).toBe(false);
  });

  // The iPhone runs the same titles in ThreadListCasesTests.
  it.each(cases.titles)("agrees with the iPhone on $title", ({ title, markup }) => {
    expect(isHarnessMarkupTitle(title)).toBe(markup);
  });
});
