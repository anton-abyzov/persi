import {
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import { claudeFastElsewhere, fitClaudeFast } from "./claudeFastMode.ts";
import { fitModelSpeed, withTrackEntrySpeed } from "./codexSpeed.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const fastModel = (slug: string, fast: boolean) => ({
  slug,
  name: slug,
  isCustom: false,
  capabilities: {
    optionDescriptors: fast
      ? [{ id: "fastMode", label: "Fast Mode", type: "boolean" as const }]
      : [],
  },
});
const providers = [
  {
    instanceId: claude,
    driver: ProviderDriverKind.make("claudeAgent"),
    models: [fastModel("claude-opus-5-5", true), fastModel("claude-opus-5-6", false)],
  },
] satisfies ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver" | "models">>;
const fast = { id: "fastMode", value: true };
const on = (model: string, options?: ModelSelection["options"]): ModelSelection => ({
  instanceId: claude,
  model,
  ...(options ? { options } : {}),
});

describe("Claude Fast on a track row", () => {
  it("reaches a launch only from a row that turned it on", () => {
    const row = on("claude-opus-5-5", [fast]);
    expect(withTrackEntrySpeed(on("claude-opus-5-5"), row, providers).options).toEqual([fast]);
    const plain = on("claude-opus-5-5");
    expect(withTrackEntrySpeed(plain, on("claude-opus-5-5"), providers)).toBe(plain);
    const named = on("claude-opus-5-5", [{ id: "fastMode", value: false }]);
    expect(withTrackEntrySpeed(named, row, providers)).toBe(named);
  });

  it("stays behind when the row runs on a release without it", () => {
    const row = on("claude-opus-5-6", [{ id: "effort", value: "high" }, fast]);
    expect(fitModelSpeed(row, providers).options).toEqual([{ id: "effort", value: "high" }]);
    const plain = on("claude-opus-5-6");
    expect(withTrackEntrySpeed(plain, row, providers)).toBe(plain);
  });
});

describe("a Claude model without Fast", () => {
  const models = [
    fastModel("claude-opus-5-6", false),
    { ...fastModel("claude-fable-5-2", true), name: "Claude Fable 5.2" },
    { ...fastModel("claude-opus-5-5", true), name: "Claude Opus 5.5", aliases: ["opus-5-5"] },
    fastModel("claude-haiku-5-5", false),
  ];

  it("names the models that offer it", () => {
    expect(claudeFastElsewhere(models, "claude-opus-5-6")).toEqual([
      "Claude Fable 5.2",
      "Claude Opus 5.5",
    ]);
    expect(claudeFastElsewhere(models, "claude-haiku-5-5")).toHaveLength(2);
  });

  it("says nothing for a model that offers it, an unknown model or no model", () => {
    expect(claudeFastElsewhere(models, "claude-opus-5-5")).toBeUndefined();
    expect(claudeFastElsewhere(models, "opus-5-5")).toBeUndefined();
    expect(claudeFastElsewhere(models, "claude-opus-9")).toBeUndefined();
    expect(claudeFastElsewhere(models, null)).toBeUndefined();
  });

  it("says nothing when no model of the provider offers it", () => {
    const none = [fastModel("deepseek-flash", false), fastModel("deepseek-v4-pro", false)];
    expect(claudeFastElsewhere(none, "deepseek-flash")).toBeUndefined();
  });

  it("says nothing about a custom model and never names a custom or retired one", () => {
    const custom = { ...fastModel("my-gateway", false), isCustom: true };
    expect(claudeFastElsewhere([...models, custom], "my-gateway")).toBeUndefined();
    const listed = [
      fastModel("claude-opus-5-6", false),
      { ...fastModel("my-fast", true), isCustom: true },
      { ...fastModel("claude-opus-4-8", true), isLegacy: true },
    ];
    expect(claudeFastElsewhere(listed, "claude-opus-5-6")).toBeUndefined();
  });

  it("offers nothing: a saved Fast is still dropped from that model", () => {
    const saved = on("claude-opus-5-6", [fast]);
    expect(claudeFastElsewhere(providers[0]!.models, "claude-opus-5-6")).toEqual(["claude-opus-5-5"]);
    expect(fitClaudeFast(saved, providers).options).toBeUndefined();
  });
});
