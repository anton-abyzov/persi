import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import { limitCardOrder, recommendedLimitChoice } from "./limitCardChoices";

const now = Date.parse("2026-12-20T15:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const id = ProviderInstanceId.make;
const weekly = (used: number): ServerProviderUsageWindow => ({
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: used,
  resetsAt: iso(now + 3 * 24 * 60 * 60_000),
});

function source(
  instance: string,
  driver: string,
  models: ReadonlyArray<string>,
  used: number,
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
    usageLimits: { checkedAt: iso(now), windows: [weekly(used)] },
  } as ServerProvider;
}

const FABLE = "claude-fable-5-2";
const OPUS = "claude-opus-5-5";
const LUNA = "gpt-6-luna";
// Daily is spent everywhere; a second Claude account offers only Fable, with room.
const providers = [
  source("claudeAgent", "claudeAgent", [OPUS, FABLE], 100),
  source("codex", "codex", [LUNA], 100),
  source("claudeSecond", "claudeAgent", [FABLE], 10),
];
const tracks = {
  threadModelMode: "tracks" as const,
  providerLimitFallbackModelSelection: null,
  providerLimitFallbackModels: [],
  modelLanes: {
    routine: [
      { instanceId: id("claudeAgent"), model: OPUS },
      { instanceId: id("codex"), model: LUNA },
    ],
    complex: [{ instanceId: id("claudeAgent"), model: FABLE }],
  },
};
const oneModel = () => ({ ...tracks, threadModelMode: "model" as const });
const card = (coordinator: boolean, rule: typeof tracks | ReturnType<typeof oneModel> = tracks) =>
  limitCardOrder({
    providers,
    currentInstanceId: id("codex"),
    currentModel: LUNA,
    rule,
    nowMs: now,
    belowPercent: 100,
    coordinator,
  });
const all = () => true;

describe("the usage-limit card for a coordinator on Tracks (1997)", () => {
  it("never makes a Complex-only model the main button, but lists it", () => {
    const order = card(true);
    expect(order.map((entry) => entry.selection)).toContainEqual({
      instanceId: id("claudeSecond"),
      model: FABLE,
    });
    expect(recommendedLimitChoice(order, all, { providers })).toBeNull();
  });

  it("still recommends it for a worker and outside Tracks", () => {
    const fable = { instanceId: id("claudeSecond"), model: FABLE };
    expect(recommendedLimitChoice(card(false), all, { providers })?.selection).toEqual(fable);
    expect(recommendedLimitChoice(card(true, oneModel()), all, { providers })?.selection).toEqual(
      fable,
    );
  });
});
