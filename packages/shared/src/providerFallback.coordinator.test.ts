/**
 * A project coordinator routes and tracks work. Out of room on its saved
 * Daily model it used to follow the Complex track, because its model is on
 * both tracks and Complex is read first, and ended on Claude Fable 5.2. It
 * now falls back along Daily from the top and never onto a model only the
 * Complex track lists (1997).
 */
import * as DateTime from "effect/DateTime";
import {
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  describeFallbackOrder,
  type ProviderFallbackRule,
  resolveCoordinatorTurnSelection,
  resolveProviderFallback,
} from "./providerFallback.ts";
import { complexOnlyModel } from "./regularTrack.ts";

const now = Date.parse("2026-12-23T03:08:00.000Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const id = ProviderInstanceId.make;

const session = (used: number): ServerProviderUsageWindow => ({
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: used,
  resetsAt: iso(now + 3 * 60 * 60_000),
});

function provider(
  instance: string,
  models: ReadonlyArray<string>,
  used: number | null,
  driver = instance,
): ServerProvider {
  return {
    instanceId: id(instance),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: iso(now),
    version: null,
    models: models.map((slug, index) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
      ...(index === 0 ? { isDefault: true } : {}),
    })),
    slashCommands: [],
    skills: [],
    ...(used === null ? {} : { usageLimits: { checkedAt: iso(now), windows: [session(used)] } }),
  } as ServerProvider;
}

const OPUS = "claude-opus-5-5";
const FABLE = "claude-fable-5-2";
const ASTRA = "gpt-6.3-astra";
const NEON = "gemini-4-neon";

const opus: ModelSelection = { instanceId: id("claudeAgent"), model: OPUS };
const fable: ModelSelection = { instanceId: id("claudeAgent"), model: FABLE };
const astra: ModelSelection = { instanceId: id("codex"), model: ASTRA };
const neon: ModelSelection = { instanceId: id("copilot"), model: NEON };
const otherFable: ModelSelection = { instanceId: id("second"), model: FABLE };

const claude = (used: number) => provider("claudeAgent", [FABLE, OPUS], used);
const codex = (used: number) => provider("codex", [ASTRA], used);
const copilot = provider("copilot", [NEON], null);
// A second harness that serves the Claude models on its own account.
const second = (used: number) => provider("second", [FABLE, OPUS, ASTRA], used);

const rule = (overrides: Partial<ProviderFallbackRule> = {}) =>
  ({
    threadModelMode: "tracks",
    providerLimitAction: "switch",
    providerLimitFallbackModelSelection: null,
    providerLimitFallbackModels: [],
    providerLimitSwitchAtPercent: null,
    defaultModelSelection: opus,
    modelLanes: { complex: [astra, fable, neon, opus], routine: [opus, astra, neon] },
    adversarialReview: { reviewers: [] },
    ...overrides,
  }) as ProviderFallbackRule;

const pick = (selection: ModelSelection | null) =>
  selection === null ? null : { instanceId: selection.instanceId, model: selection.model };

const resolve = (input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly current: ModelSelection;
  readonly coordinator?: boolean;
  readonly rule?: ProviderFallbackRule;
}) =>
  pick(
    resolveProviderFallback({
      providers: input.providers,
      currentInstanceId: input.current.instanceId,
      currentModel: input.current.model,
      rule: input.rule ?? rule(),
      nowMs: now,
      belowPercent: 100,
      anyReady: true,
      ...(input.coordinator === undefined ? {} : { coordinator: input.coordinator }),
    }),
  );

describe("complexOnlyModel", () => {
  it("names a model on Complex that Daily does not list", () => {
    const heavy = complexOnlyModel(rule());
    expect(heavy(fable)).toBe(true);
    expect(heavy(opus)).toBe(false);
    expect(heavy(astra)).toBe(false);
  });

  it("names none when the Complex track was emptied", () => {
    // Without the flag an empty list is the built-in order, which holds Fable.
    expect(complexOnlyModel({ modelLanes: { complex: [], routine: [opus] } })(fable)).toBe(true);
    expect(
      complexOnlyModel({ modelLanes: { complex: [], complexEmpty: true, routine: [opus] } })(fable),
    ).toBe(false);
  });

  it("names a newer release of a Complex entry, unless Daily covers it", () => {
    const newer = { instanceId: id("claudeAgent"), model: "claude-fable-5-3" };
    expect(complexOnlyModel(rule())(newer)).toBe(true);
    const dailyFable = rule({
      modelLanes: { complex: [fable], routine: [{ ...fable, model: "claude-fable-5-1" }] },
    });
    expect(complexOnlyModel(dailyFable)(newer)).toBe(false);
  });
});

describe("a coordinator out of room on its Daily model (1997)", () => {
  const spent = [claude(100), codex(10), copilot, second(10)];

  it("a worker on the same model follows Complex and reaches Fable", () => {
    expect(resolve({ providers: [claude(100), codex(100), copilot, second(10)], current: opus }))
      // The worker keeps Opus on the other account first; with the model held
      // out it would reach Fable. Shown here as the contrast to the coordinator.
      .toEqual({ instanceId: id("second"), model: OPUS });
    expect(
      describeFallbackOrder({
        providers: spent,
        currentInstanceId: opus.instanceId,
        currentModel: OPUS,
        rule: rule(),
        nowMs: now,
      }).some((entry) => entry.selection.model === FABLE && entry.unavailable === null),
    ).toBe(true);
  });

  it("offers a coordinator no Complex-only model", () => {
    const order = describeFallbackOrder({
      providers: spent,
      currentInstanceId: opus.instanceId,
      currentModel: OPUS,
      rule: rule(),
      nowMs: now,
      coordinator: true,
    });
    expect(
      order.filter((entry) => entry.unavailable === null).map((e) => e.selection.model),
    ).toEqual([OPUS, ASTRA, ASTRA, NEON]);
    expect(order.some((entry) => entry.selection.model === FABLE)).toBe(false);
  });

  it("goes down Daily: the next Daily model when Opus has no room anywhere", () => {
    expect(
      resolve({ providers: [claude(100), codex(10), copilot], current: opus, coordinator: true }),
    ).toEqual(astra);
  });

  it("waits rather than take Fable when no Daily model has room", () => {
    const providers = [
      provider("claudeAgent", [FABLE, OPUS], 100),
      codex(100),
      provider("second", [FABLE], 10),
    ];
    expect(resolve({ providers, current: opus, coordinator: true })).toBeNull();
    // The same stop sends a worker to Fable on the account with room.
    expect(resolve({ providers, current: opus })).toEqual(otherFable);
  });

  it("steps back up to Opus from a lower Daily model", () => {
    expect(
      resolve({ providers: [claude(10), codex(100), copilot], current: astra, coordinator: true }),
    ).toEqual(opus);
  });

  it("does not keep a coordinator on Fable by moving it to another account", () => {
    const providers = [claude(100), codex(10), copilot, second(10)];
    expect(resolve({ providers, current: fable })).toEqual(otherFable);
    expect(resolve({ providers, current: fable, coordinator: true })).toEqual({
      instanceId: id("second"),
      model: OPUS,
    });
  });

  it("leaves a project outside Tracks on the order its person wrote", () => {
    const providers = [claude(100), provider("second", [FABLE], 10), codex(100)];
    const model = rule({ threadModelMode: "model" });
    expect(resolve({ providers, current: opus, rule: model, coordinator: true })).toEqual(
      resolve({ providers, current: opus, rule: model }),
    );
  });
});

describe("the coordinator's next turn (1997)", () => {
  const turn = (thread: ModelSelection | null, providers: ReadonlyArray<ServerProvider>) => {
    const next = resolveCoordinatorTurnSelection({
      saved: opus,
      thread,
      providers,
      rule: rule(),
      nowMs: now,
    });
    return { selection: pick(next.selection), reason: next.reason };
  };

  it("never picks Fable for a full saved model", () => {
    expect(turn(null, [claude(100), codex(10), copilot, second(10)])).toEqual({
      selection: { instanceId: id("second"), model: OPUS },
      reason: "fallback",
    });
  });

  it("leaves Fable on another account once a Daily model has room", () => {
    expect(turn(otherFable, [claude(100), codex(10), copilot, second(10)])).toEqual({
      selection: { instanceId: id("second"), model: OPUS },
      reason: "fallback",
    });
  });

  it("stays on Fable only while nothing on Daily can take it", () => {
    const providers = [claude(100), codex(100), provider("second", [FABLE], 10)];
    expect(turn(otherFable, providers)).toEqual({
      selection: otherFable,
      reason: "staying-on-fallback",
    });
  });

  it("a person's own pick of Fable runs while it has room, then leaves along Daily", () => {
    const saved = (providers: ReadonlyArray<ServerProvider>) => {
      const next = resolveCoordinatorTurnSelection({
        saved: fable,
        thread: fable,
        providers,
        rule: rule(),
        nowMs: now,
      });
      return { selection: pick(next.selection), reason: next.reason };
    };
    expect(saved([claude(10), codex(10), copilot])).toEqual({ selection: fable, reason: "saved" });
    expect(saved([claude(100), codex(10), copilot, second(10)])).toEqual({
      selection: { instanceId: id("second"), model: OPUS },
      reason: "fallback",
    });
  });

  it("still stays on a Daily fallback", () => {
    expect(turn(astra, [claude(100), codex(10), copilot])).toEqual({
      selection: astra,
      reason: "staying-on-fallback",
    });
  });
});
