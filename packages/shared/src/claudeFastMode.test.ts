import {
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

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
