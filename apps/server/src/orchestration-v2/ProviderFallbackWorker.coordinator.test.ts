/**
 * The December 23, 2026 moves (1997), through the sweep's pure rules: a
 * project coordinator saved on Opus 5.5 reached its limit and the sweep put
 * it on Claude Fable 5.2, the next Complex model, because Opus is on both
 * tracks. The coordinator's rule now sends it down Daily instead.
 */
import {
  DEFAULT_SERVER_SETTINGS,
  type ModelSelection,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  ThreadId,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { threadLimitRule } from "../project/ProjectDelegation.ts";
import { provider } from "../studio/fixtures.ts";
import { providerFallbackCommand } from "./ProviderFallbackWorker.ts";

const now = Date.parse("2026-12-23T03:08:00.000Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const claudeId = ProviderInstanceId.make("claudeAgent");
const codexId = ProviderInstanceId.make("codex");
const secondId = ProviderInstanceId.make("second");
const FABLE = "claude-fable-5-2";
const OPUS = "claude-opus-5-5";
const ASTRA = "gpt-6.3-astra";

const session = (usedPercent: number): ServerProviderUsageWindow => ({
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent,
  resetsAt: iso(now + 3 * 60 * 60_000),
});

function source(
  id: ProviderInstanceId,
  models: ReadonlyArray<string>,
  used: number,
): ServerProvider {
  const base = provider(id, String(id), now);
  return {
    ...base,
    models: models.map((slug, index) => ({
      slug,
      name: slug,
      isCustom: false,
      isDefault: index === 0,
      capabilities: null,
    })),
    usageLimits: { ...base.usageLimits!, checkedAt: iso(now), windows: [session(used)] },
  } as ServerProvider;
}

const opus: ModelSelection = { instanceId: claudeId, model: OPUS };
const fable: ModelSelection = { instanceId: claudeId, model: FABLE };
const astra: ModelSelection = { instanceId: codexId, model: ASTRA };
const rule = {
  threadModelMode: "tracks" as const,
  providerLimitAction: "switch" as const,
  providerLimitFallbackModelSelection: null,
  providerLimitFallbackModels: [],
  providerLimitSwitchAtPercent: 99,
  defaultModelSelection: opus,
  modelLanes: { complex: [astra, fable, opus], routine: [opus, astra] },
  adversarialReview: { reviewers: [] },
};
const coordinatorRule = { ...rule, coordinatorThread: true };

const thread = (status: "completed" | "failed", selection: ModelSelection) => ({
  id: ThreadId.make("project-coordinator:p1"),
  providerInstanceId: selection.instanceId,
  modelSelection: selection,
  status,
  lastErrorClass: status === "failed" ? ("usage_limit" as const) : null,
  latestRunId: RunId.make("r1"),
  activeRunId: null,
  pendingRuntimeRequest: null,
  settledOverride: null,
  latestRunCompletedAt: DateTime.makeUnsafe(now),
});

const target = (
  status: "completed" | "failed",
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  withRule: typeof rule,
) => {
  const command = providerFallbackCommand(
    thread(status, selection) as never,
    providers,
    withRule as never,
    now,
  );
  if (command === null) return null;
  const moved = (command as { modelSelection: ModelSelection }).modelSelection;
  return { type: command.type, instanceId: moved.instanceId, model: moved.model };
};

describe("a coordinator at its limit on a Tracks project (1997)", () => {
  // Opus has no room anywhere; Fable does on a second account, Astra on Codex.
  const providers = [
    source(claudeId, [OPUS, FABLE], 100),
    source(codexId, [ASTRA], 100),
    source(secondId, [FABLE], 10),
  ];
  const withAstra = [providers[0]!, source(codexId, [ASTRA], 10), providers[2]!];

  it("a worker's idle move still follows Complex onto Fable", () => {
    expect(target("completed", opus, providers, rule)).toEqual({
      type: "thread.model-selection.set",
      instanceId: secondId,
      model: FABLE,
    });
  });

  it("the coordinator's idle move waits instead of taking Fable", () => {
    expect(target("completed", opus, providers, coordinatorRule)).toBeNull();
  });

  it("the coordinator's idle move and limit stop go down Daily", () => {
    expect(target("completed", opus, withAstra, coordinatorRule)).toEqual({
      type: "thread.model-selection.set",
      instanceId: codexId,
      model: ASTRA,
    });
    expect(target("failed", opus, withAstra, coordinatorRule)).toEqual({
      type: "message.dispatch",
      instanceId: codexId,
      model: ASTRA,
    });
  });

  it("a coordinator stopped on Fable is not moved to Fable elsewhere", () => {
    expect(target("failed", fable, providers, rule)?.model).toBe(FABLE);
    expect(target("failed", fable, providers, coordinatorRule)).toBeNull();
  });
});

describe("threadLimitRule", () => {
  const project = {
    id: ProjectId.make("p1"),
    defaultModelSelection: null,
    workspaceSettings: { coordinatorThreadId: ThreadId.make("thread-coordinator") },
  } as never;

  it("marks only the project's coordinator thread", () => {
    const of = (id: string) => threadLimitRule(DEFAULT_SERVER_SETTINGS, project, id);
    expect(of("thread-coordinator").coordinatorThread).toBe(true);
    expect(of("project-coordinator:p1").coordinatorThread).toBe(true);
    expect(of("thread-worker").coordinatorThread).toBeUndefined();
  });
});
