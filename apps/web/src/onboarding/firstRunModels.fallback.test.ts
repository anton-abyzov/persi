/**
 * The Models block says, under its three lines: "A thread on Daily stays on
 * Daily when its model runs out." This holds the sentence to the rule the
 * runtime follows at a limit (`resolveProviderFallback`, with `modelLine` and
 * `reviewOnlyModel` of the Regular track rule), on a new install's settings
 * and for every set of ready agents. The block promises no order: the runtime
 * tries the same model on another agent first and then ranks the list from the
 * top. A list entry stands for every release of its model, so the newer
 * release an agent lists is on Daily too.
 */
import {
  DEFAULT_SERVER_SETTINGS,
  type ModelLane,
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@specweave-studio/contracts";
import { describeModel } from "@specweave-studio/shared/modelIdentity";
import { followNewestReleases, tierOfModel } from "@specweave-studio/shared/modelTiers";
import { launchTrackLanes } from "@specweave-studio/shared/modelTracks";
import {
  describeFallbackOrder,
  resolveProviderFallback,
} from "@specweave-studio/shared/providerFallback";
import { modelLine, reviewOnlyModel } from "@specweave-studio/shared/regularTrack";
import { describe, expect, it } from "vite-plus/test";

import { firstRunModels, modelTrackLists, readyAgents, SHOWN_MODELS } from "./firstRunModels.logic";

const now = Date.parse("2026-11-18T18:00:00.000Z");
const checkedAt = "2026-11-18T17:59:00.000Z";
const tomorrow = "2026-11-19T18:00:00.000Z";

function agent(
  id: string,
  driver: string,
  models: ReadonlyArray<readonly [slug: string, name: string]>,
  over: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    version: null,
    models: models.map(([slug, name]) => ({ slug, name, isCustom: false, capabilities: null })),
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 20 }],
    },
    ...over,
  };
}

const CLAUDE_MODELS = [
  ["claude-opus-5-5", "Claude Opus 5.5"],
  ["claude-sonnet-5-5", "Claude Sonnet 5.5"],
  ["claude-fable-5-2", "Claude Fable 5.2"],
] as const;
const claude = agent("claudeAgent", "claudeAgent", CLAUDE_MODELS);
const codex = agent("codex", "codex", [
  ["gpt-6.1-sol", "GPT-6.1 Sol"],
  ["gpt-6-astra", "GPT-6 Astra"],
  ["gpt-6-luna", "GPT-6 Luna"],
]);
const muse = agent("muse", "muse", [["muse-wonder-1.0", "Muse Wonder 1.0"]]);
const gemini = agent("gemini", "acpRegistry", [["gemini-4-carbon", "Gemini 4 Carbon"]]);
const copilot = agent(
  "copilot",
  "acpRegistry",
  [
    ["claude-opus-5.5", "Claude Opus 5.5"],
    ["gpt-6.1-sol", "GPT-6.1 Sol"],
    ["gpt-6-luna", "GPT-6 Luna"],
  ],
  { iconUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/github-copilot-cli.svg" },
);
/**
 * A sixth account, always ready and never out, that runs a Complex model and
 * no Daily one: where a Daily thread would land if the rule let it leave Daily.
 */
const spare = agent("codexSpare", "codex", [["gpt-6-astra", "GPT-6 Astra"]]);

/** An agent that reports no usage, as Muse Code and Copilot do. */
function unreported(provider: ServerProvider): ServerProvider {
  const { usageLimits: _, ...rest } = provider;
  return rest;
}

const FLEETS: ReadonlyArray<readonly [string, ReadonlyArray<ServerProvider>]> = [
  ["every agent reports usage", [claude, codex, muse, gemini, copilot]],
  [
    "Muse Code and Copilot report no usage",
    [claude, codex, unreported(muse), gemini, unreported(copilot)],
  ],
  [
    "Claude Code lists a newer Opus",
    [
      agent("claudeAgent", "claudeAgent", [
        ...CLAUDE_MODELS,
        ["claude-opus-5-6", "Claude Opus 5.6"],
      ]),
      codex,
      muse,
      gemini,
      copilot,
    ],
  ],
];

const signedOut = (provider: ServerProvider): ServerProvider => ({
  ...provider,
  status: "error",
  auth: { status: "unauthenticated" },
});

/** The agent with its weekly limit reached; one that reports no usage is named as limited. */
const spent = (provider: ServerProvider): ServerProvider =>
  provider.usageLimits === undefined
    ? provider
    : {
        ...provider,
        usageLimits: {
          checkedAt,
          windows: [
            { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 100, resetsAt: tomorrow },
          ],
        },
      };

function subsets<T>(items: ReadonlyArray<T>): ReadonlyArray<ReadonlyArray<T>> {
  return Array.from({ length: 2 ** items.length }, (_, mask) =>
    items.filter((_, index) => (mask & (1 << index)) !== 0),
  );
}

/** A new install: no saved track, the built-in order, threads on tracks. */
const settings = DEFAULT_SERVER_SETTINGS;
const reviewOnly = reviewOnlyModel(settings);

/** Where the runtime moves a thread on `current` once the agents in `out` have reached their limit. */
function moveAtLimit(
  providers: ReadonlyArray<ServerProvider>,
  out: ReadonlyArray<ServerProvider>,
  current: ModelSelection,
  lane: ModelLane | undefined,
): ModelSelection | null {
  return resolveProviderFallback({
    providers: providers.map((provider) => (out.includes(provider) ? spent(provider) : provider)),
    currentInstanceId: current.instanceId,
    currentModel: current.model,
    lane,
    rule: settings,
    nowMs: now,
    belowPercent: settings.providerLimitSwitchAtPercent ?? 100,
    anyReady: true,
    limitedInstanceIds: new Set(
      out.filter((provider) => provider.usageLimits === undefined).map((p) => p.instanceId),
    ),
  });
}

describe("the Models block's sentence about a limit", () => {
  it.each(FLEETS)("a Daily thread at a limit only moves to a Daily model (%s)", (_label, fleet) => {
    let moves = 0;
    for (const ready of subsets(fleet)) {
      const providers = [...fleet.map((p) => (ready.includes(p) ? p : signedOut(p))), spare];
      const at = ready.map((provider) => provider.instanceId).join("+") || "none";
      const isReady = (selection: ModelSelection) =>
        selection.instanceId === spare.instanceId ||
        ready.some((provider) => provider.instanceId === selection.instanceId);
      const nameOf = (selection: ModelSelection) =>
        describeModel(
          providers.find((provider) => provider.instanceId === selection.instanceId),
          selection.model,
        ).name;

      // The first line: the Daily list, its first three by name and a count of the rest.
      const daily = modelTrackLists(settings, readyAgents(providers)).daily;
      const block = firstRunModels({ settings, providers });
      const line =
        block.kind === "lines" ? block.lines.find((entry) => entry.track === "daily") : undefined;
      if (daily.length === 0) expect(line?.kind, at).toBe("empty");
      else
        expect(line, at).toMatchObject({
          kind: "models",
          shown: daily.slice(0, SHOWN_MODELS).map((entry) => ({ name: nameOf(entry) })),
          more: Math.max(0, daily.length - SHOWN_MODELS),
        });
      // On Daily: a release of a model the line names, which the runtime reads as Daily work.
      const lines = new Set(daily.map((entry) => modelLine(entry.model)));
      const onDaily = (selection: ModelSelection) =>
        lines.has(modelLine(selection.model)) &&
        tierOfModel(settings.modelLanes, selection.model) === "routine";

      // Where a Daily thread can be: each Daily model, and the newer release the runtime
      // starts on where an agent lists one, on each ready agent that runs it.
      const starts = followNewestReleases(
        launchTrackLanes(settings.modelLanes, providers, settings.defaultModelProviders, now)
          .routine,
        providers,
      ).filter(isReady);
      for (const start of starts) {
        const from = `${at}: ${start.instanceId} ${start.model}`;
        expect(onDaily(start), from).toBe(true);

        // Whatever the usage readings say, the runtime chooses among these.
        for (const { selection } of describeFallbackOrder({
          providers,
          currentInstanceId: start.instanceId,
          currentModel: start.model,
          lane: "routine",
          rule: settings,
          nowMs: now,
          includeCurrent: true,
        }))
          if (isReady(selection))
            expect(onDaily(selection), `${from} > ${selection.model}`).toBe(true);

        // Its own agent has run out, with every set of the other ready agents out too. A
        // thread a person started by hand has no lane; the runtime reads it from its model.
        const own = ready.find((provider) => provider.instanceId === start.instanceId)!;
        for (const others of subsets(ready.filter((provider) => provider !== own)))
          for (const lane of ["routine", undefined] as const) {
            const next = moveAtLimit(providers, [own, ...others], start, lane);
            if (next === null) continue;
            moves += 1;
            const to = `${from} > ${next.instanceId} ${next.model}`;
            expect(onDaily(next), to).toBe(true);
            expect(isReady(next), to).toBe(true);
            expect(reviewOnly(next), to).toBe(false);
          }
      }
    }
    // The walk is not empty: threads do move.
    expect(moves).toBeGreaterThan(100);
  });

  it("waits while only Complex and Review models have room, and takes a Daily one that does", () => {
    const opus: ModelSelection = { instanceId: claude.instanceId, model: "claude-opus-5-5" };
    const fable: ModelSelection = { instanceId: claude.instanceId, model: "claude-fable-5-2" };
    // November 16 and 17, 2026: regular work fell back to Muse Wonder. Now it waits.
    expect(reviewOnly({ model: "muse-wonder-1.0" })).toBe(true);
    expect(moveAtLimit([claude, muse, spare], [claude], opus, "routine")).toBeNull();
    // The spare account has room: the same stop moves a Complex thread onto it.
    expect(moveAtLimit([claude, muse, spare], [claude], fable, "complex")).toMatchObject({
      instanceId: spare.instanceId,
      model: "gpt-6-astra",
    });
    // Sonnet shares the Claude account that ran out, so the thread goes on to Codex.
    expect(moveAtLimit([claude, codex, spare], [claude], opus, "routine")).toMatchObject({
      instanceId: codex.instanceId,
      model: "gpt-6.1-sol",
    });
  });
});
