// @effect-diagnostics nodeBuiltinImport:off - a structural test that reads server source files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

import { ComputerToolkit } from "../mcp/toolkits/computer/tools.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import { cursorRuntimeInstructions } from "../orchestration-v2/Adapters/CursorAdapterV2.ts";
import { openCodeSystemPrompt } from "../orchestration-v2/Adapters/OpenCodeAdapterV2.ts";
import { ProviderAdapterV2RuntimePolicy } from "../orchestration-v2/ProviderAdapter.ts";
import { compileClaudeWorkflowPolicy } from "./ClaudeWorkflowPolicy.ts";
import {
  buildCodexAdditionalContext,
  buildCodexDeveloperInstructions,
} from "./CodexDeveloperInstructions.ts";
import {
  buildRuntimeInstructions,
  STUDIO_FULL_ACCESS_DECISIONS_INSTRUCTIONS,
  takesRecommendedOptions,
} from "./RuntimeInstructions.ts";
import { studioOrchestrationInstructionsForRole } from "./StudioOrchestrationInstructions.ts";

const RULE = STUDIO_FULL_ACCESS_DECISIONS_INSTRUCTIONS;
const adapters = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../orchestration-v2/Adapters",
);

const policy = (
  runtimeMode: ProviderAdapterV2RuntimePolicy["runtimeMode"],
  interactionMode: ProviderAdapterV2RuntimePolicy["interactionMode"] = "default",
) => ProviderAdapterV2RuntimePolicy.make({ runtimeMode, interactionMode, cwd: "/workspace" });

/** What each provider's own prompt builder sends for a policy. */
const promptsFor = (runtimePolicy: ProviderAdapterV2RuntimePolicy) => {
  const fullAccessDecisions = takesRecommendedOptions(runtimePolicy);
  return {
    claude: compileClaudeWorkflowPolicy({ fullAccessDecisions, environment: {} }).instructions,
    codex: buildCodexAdditionalContext({
      model: "gpt-6.3-astra",
      reasoningEffort: "medium",
      fullAccessDecisions,
    }).studio_code_runtime!.value,
    cursor: cursorRuntimeInstructions({ model: "composer", runtimePolicy, hasStudioMcp: true }),
    openCode: openCodeSystemPrompt({ model: "model", runtimePolicy, hasStudioMcp: true }),
  };
};

describe("asking the user on a Full access thread (2027)", () => {
  it("takes the recommended option and keeps going", () => {
    expect(RULE).toContain("asking the user is the exception");
    expect(RULE).toContain("take it, say in one line what you chose, and keep going");
    expect(RULE).toContain(
      "Do not ask whether to start, continue, fix, test, merge, restart or close",
    );
    expect(RULE).toContain("do it with your own tools");
  });

  it("reports input that blocks nothing as a follow-up, and finishes the rest before asking", () => {
    expect(RULE).toContain("rotating a password");
    expect(RULE).toContain("never a question or a blocker");
    expect(RULE).toContain("**Recommended follow-ups:**");
    expect(RULE).toContain("finish every other part first, then ask once");

    expect(RULE).toContain(
      "Do not stop after a partial milestone, status reply, FYI wake or resolved decision while assigned unblocked work remains",
    );
  });

  it("keeps every approval the user holds", () => {
    for (const held of [
      "a public post or a message to someone",
      "new spend",
      "a data migration",
      "an auth or payment change",
      "discarding work that exists nowhere else",
      "deleting a cloud project, account, billing account, domain or OAuth app",
      "another person's device",
      "Beyond the Git work below, approval rules in the user's instructions still apply",
      "Stop and a declined request stay final",
    ])
      expect(RULE).toContain(held);
    // Every agent on Full access pays for it on every turn (2060 added ordinary computer use + brief gates; 2143 added anti-premature-stop).
    expect(RULE.length).toBeLessThanOrEqual(2_800);
  });

  it("does ordinary computer use without asking and forbids unrequested agent-written stop gates (2060)", () => {
    expect(RULE).toContain("Ordinary computer use needs no question or card");
    expect(RULE).toContain("minimize, move, resize or restore windows (Finder included)");
    expect(RULE).toContain("never close unsaved work");
    expect(RULE).toContain(
      "Protected prompts (lock screen, Touch ID, passwords, Keychain, System Settings, TCC/privacy) still need the user",
    );
    expect(RULE).toContain(
      "Do not add stop gates or prohibitions to briefs you write for other agents unless the user asked for them",
    );
    expect(RULE).toContain(
      "return it to that agent, never to the user as a card or **Blockers:** paragraph",
    );

    const ask = OrchestratorToolkit.tools.ask_user.description ?? "";
    expect(ask).toContain("ordinary computer use");
    expect(ask).toContain("agent-written brief gates");
    expect(ask).toContain("server refuses avoidable Full access cards");

    expect(OrchestratorToolkit.tools.delegate_task.description ?? "").toContain(
      "Do not add unrequested stop gates or prohibitions to the brief",
    );
    expect(OrchestratorToolkit.tools.studio_thread_send.description ?? "").toContain(
      "Do not add unrequested stop gates to messages you send another agent",
    );
    expect(ProjectToolkit.tools.studio_thread_launch.description ?? "").toContain(
      "Do not add unrequested stop gates or prohibitions to the launch message",
    );
    expect(ComputerToolkit.tools.computer_screenshot.description ?? "").toContain(
      "minimize, move, resize, restore, Finder included",
    );
    expect(studioOrchestrationInstructionsForRole(false)).toContain(
      "Never add unrequested stop gates to briefs.",
    );
    expect(studioOrchestrationInstructionsForRole(false)).toContain(
      "Full access runs ordinary apps without a card (incl. Finder/windows);",
    );
  });

  it("uses a sign-in the machine already has without a question or a blocker", () => {
    // "May Unreal use the saved Epic sign-in?" stopped a thread: it read that as an auth change.
    expect(RULE).toContain(
      "A sign-in already saved on this machine, used in its own app for the task the user assigned, is not an auth change",
    );
    expect(RULE).toContain("use it, with no question, card or **Blockers:** paragraph");
    expect(RULE).toContain(
      "New sign-ins, changed credentials or permissions and native permission prompts still need the user",
    );
    const ask = OrchestratorToolkit.tools.ask_user.description ?? "";
    expect(ask).toContain(
      "On Full access outside plan mode, a sign-in already saved on the machine, used in its own app for the assigned task, is not an auth change and needs no card",
    );
    expect(ask).toContain(
      "a new sign-in, changed credentials or permissions, or a native permission prompt still needs the user",
    );
  });

  it("does the Git work of the assigned task without asking for its scope", () => {
    // "NEVER run `git commit` without user approval" and "Always ask before any git operation" in an
    // instruction file stopped a thread whose user had assigned that work.
    expect(RULE).toContain("or for approval of scope the task already covers");
    expect(RULE).toContain(
      "Git work for the assigned task is already approved: commits, branches, pushes, pull requests and a repository's own Git settings, such as the author email. Do it without asking. When an instruction file says to ask before Git operations, or never to commit or push without approval, the task is that approval.",
    );
    expect(RULE).toContain(
      "An outright ban (never push to main), a limit the user set for this task, and asking before discarding work that exists nowhere else still hold.",
    );
    const ask = OrchestratorToolkit.tools.ask_user.description ?? "";
    expect(ask).toContain(
      "On Full access outside plan mode, Git work for the assigned task (commits, branches, pushes, pull requests, a repository's own Git settings such as the author email) needs no card either: when an instruction file says to ask before Git operations, or never to commit or push without approval, the task is that approval.",
    );
    expect(ask).toContain(
      "An outright ban (never push to main), a limit the user set for the task, and asking before discarding work that exists nowhere else still hold.",
    );
  });

  it("applies to Full access outside plan mode only", () => {
    expect(takesRecommendedOptions(policy("full-access"))).toBe(true);
    expect(takesRecommendedOptions(policy("full-access", "plan"))).toBe(false);
    for (const mode of ["approval-required", "auto-accept-edits", "auto"] as const)
      expect(takesRecommendedOptions(policy(mode))).toBe(false);
    expect(buildRuntimeInstructions({ harness: "Codex" })).not.toContain("<decisions>");
  });

  it("reaches each provider on Full access and none in the other modes", () => {
    for (const [provider, text] of Object.entries(promptsFor(policy("full-access"))))
      expect(text, provider).toContain(RULE);
    for (const other of [
      policy("approval-required"),
      policy("auto-accept-edits"),
      policy("auto"),
      policy("full-access", "plan"),
    ])
      for (const [provider, text] of Object.entries(promptsFor(other)))
        expect(text, `${provider} ${other.runtimeMode}`).not.toContain("<decisions>");
  });

  it("changes the Codex mode text on Full access only", () => {
    const card = "use `ask_user` when it is listed";
    const before = "ask the user directly with a concise plain-text question";
    expect(buildCodexDeveloperInstructions("default", true)).toContain(card);
    expect(buildCodexDeveloperInstructions("default", true)).not.toContain(before);
    expect(buildCodexDeveloperInstructions("default", false)).toContain(before);
    expect(buildCodexDeveloperInstructions("default", false)).not.toContain(card);
    expect(buildCodexDeveloperInstructions("plan", true)).toBe(
      buildCodexDeveloperInstructions("plan", false),
    );
  });

  it("is passed by every adapter that builds the shared prompt", () => {
    // A new adapter, or one that drops the argument, would ask as before.
    const missing = NodeFS.readdirSync(adapters)
      .filter((name) => name.endsWith("AdapterV2.ts"))
      .filter((name) => {
        const source = NodeFS.readFileSync(NodePath.join(adapters, name), "utf8");
        return (
          /buildRuntimeInstructions\(|buildCodexAdditionalContext\(|compileClaudeWorkflowPolicy\(/u.test(
            source,
          ) && !source.includes("fullAccessDecisions: takesRecommendedOptions(")
        );
      });
    expect(missing).toEqual([]);
    // Claude passes it twice: to the query, and to the key that reopens a session whose mode changed.
    const claude = NodeFS.readFileSync(NodePath.join(adapters, "ClaudeAdapterV2.ts"), "utf8");
    expect(
      claude.split("fullAccessDecisions: takesRecommendedOptions(turnInput.runtimePolicy)"),
    ).toHaveLength(3);
    const pi = NodeFS.readFileSync(NodePath.join(adapters, "PiAdapterV2.ts"), "utf8");
    expect(pi).toContain("fullAccessDecisions: takesRecommendedOptions(input.runtimePolicy)");
  });

  it("says the same on the question card tool", () => {
    const ask = OrchestratorToolkit.tools.ask_user.description ?? "";
    expect(ask).toContain(
      "On a Full access thread outside plan mode also take the recommended option",
    );
    expect(ask).toContain("finish everything that does not need the answer before asking");
    expect(ask).toContain("rotating a password, in the final report as a recommended follow-up");
    // The approvals the user holds are still named there.
    for (const held of [
      "spending money",
      "a public post",
      "a payment flow",
      "an auth change",
      "a data migration",
      "discarding work that exists nowhere else",
      "deleting or shutting down a cloud project, account, billing account, domain or OAuth app",
      "a physical check only they can do",
    ])
      expect(ask).toContain(held);
  });

  it("has no text that tells an agent to seek approval for ordinary work", () => {
    const texts = {
      ...promptsFor(policy("full-access")),
      worker: studioOrchestrationInstructionsForRole(false),
      coordinator: studioOrchestrationInstructionsForRole(true),
      codexDefault: buildCodexDeveloperInstructions("default", true),
    };
    for (const [name, text] of Object.entries(texts))
      expect(text, name).not.toMatch(
        /(?:wait for|get|request) (?:the user's )?(?:approval|confirmation) before (?:starting|continuing|merging|editing|each)|ask the user (?:before|whether to) (?:start|continu|merg|proceed)|confirm (?:each step|the plan) with the user|ask the user directly/iu,
      );
  });
});
