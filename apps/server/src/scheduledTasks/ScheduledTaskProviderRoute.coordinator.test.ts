/**
 * A one-shot routine that fires into the project's coordinator runs on the
 * coordinator's model. When that model is out of room the routine's limit
 * fallback used to read it as Complex, since it is on both tracks, and moved
 * the coordinator onto Claude Fable 5.2. It now walks Daily like the
 * coordinator's own fallback does (1997).
 */
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ModelSelection,
  ProviderInstanceId,
  type ServerProvider,
} from "@specweave-studio/contracts";
import type { ProviderFallbackRule } from "@specweave-studio/shared/providerFallback";
import { provider } from "../studio/fixtures.ts";
import { routineRoute } from "./ScheduledTaskProviderRoute.ts";

const NOW = Date.parse("2026-12-23T03:08:00.000Z");
const OPUS = "claude-opus-5-5";
const FABLE = "claude-fable-5-2";

const opus: ModelSelection = { instanceId: ProviderInstanceId.make("claudeAgent"), model: OPUS };
const fable: ModelSelection = { instanceId: ProviderInstanceId.make("claudeAgent"), model: FABLE };

const account = (id: string, models: ReadonlyArray<string>, usedPercent: number) => {
  const base = provider(id, "claudeAgent", NOW);
  return {
    ...base,
    models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
    usageLimits: {
      ...base.usageLimits!,
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent,
          resetsAt: "2026-12-23T06:00:00.000Z",
        },
      ],
    },
  } as ServerProvider;
};

const rule = (threadModelMode: "tracks" | "model" = "tracks") =>
  ({
    ...DEFAULT_SERVER_SETTINGS,
    threadModelMode,
    providerLimitAction: "switch",
    providerLimitSwitchAtPercent: 90,
    providerLimitFallbackModelSelection: null,
    providerLimitFallbackModels: [],
    defaultModelSelection: opus,
    modelLanes: { complex: [fable, opus], routine: [opus] },
  }) as ProviderFallbackRule;

// Opus is full on the first account; the second account serves only Fable.
const spent = [account("claudeAgent", [FABLE, OPUS], 100), account("claudeAgent-2", [FABLE], 10)];

const route = (input: {
  readonly selection: ModelSelection;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly coordinator?: boolean;
  readonly rule?: ProviderFallbackRule;
}) => {
  const providers = input.providers ?? spent;
  return routineRoute({
    providers,
    candidates: providers,
    modelSelection: input.selection,
    thread: { instanceId: input.selection.instanceId, model: input.selection.model },
    threadId: "project-coordinator:project-1",
    runs: [],
    openFailures: new Map(),
    rule: input.rule ?? rule(),
    nowMs: NOW,
    ...(input.coordinator === undefined ? {} : { coordinator: input.coordinator }),
  });
};

const firedOn = (result: ReturnType<typeof routineRoute>) =>
  result.type === "fire" && result.modelSelection !== undefined
    ? { instanceId: result.modelSelection.instanceId, model: result.modelSelection.model }
    : result.type;

describe("routineRoute into the project coordinator (1997)", () => {
  it("moves a worker's untracked fire onto Fable, the contrast", () => {
    expect(firedOn(route({ selection: opus }))).toEqual({
      instanceId: "claudeAgent-2",
      model: FABLE,
    });
  });

  it("waits rather than move the coordinator onto a Complex-only model", () => {
    expect(firedOn(route({ selection: opus, coordinator: true }))).toBe("defer");
  });

  it("still runs the coordinator's own saved Fable while it has room", () => {
    const roomy = [account("claudeAgent", [FABLE, OPUS], 10)];
    expect(firedOn(route({ selection: fable, providers: roomy, coordinator: true }))).toEqual(
      fable,
    );
  });

  it("leaves a project outside Tracks as before", () => {
    const model = rule("model");
    expect(route({ selection: opus, rule: model, coordinator: true })).toEqual(
      route({ selection: opus, rule: model }),
    );
  });
});
