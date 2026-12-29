import type { ProviderOptionDescriptor } from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  effortLabel,
  effortRank,
  resolveEffort,
  withEffortForModel,
  withEffortSelection,
  withoutLongRunningEffort,
  withoutLongRunningEffortModels,
} from "./effortLevel.ts";

const select = (id: string, label: string, levels: ReadonlyArray<string>, currentValue?: string) =>
  ({
    id,
    label,
    type: "select",
    options: levels.map((level) => ({ id: level, label: level })),
    ...(currentValue === undefined ? {} : { currentValue }),
  }) as ProviderOptionDescriptor;

const copilot = [
  select("mode", "Mode", ["agent", "plan"]),
  select(
    "reasoning_effort",
    "Reasoning Effort",
    ["low", "medium", "high", "xhigh", "max"],
    "medium",
  ),
];
const claudeNoXhigh = [
  { id: "thinking", label: "Thinking", type: "boolean" } as ProviderOptionDescriptor,
  select("effort", "Reasoning", ["low", "medium", "high", "max", "ultrathink"]),
];
const grok = [select("reasoningEffort", "Reasoning", ["high", "medium", "low"])];

describe("resolveEffort", () => {
  it("maps 'ultracode' to Extra High plus the separate Ultracode toggle", () => {
    const claude = [
      select("effort", "Reasoning", ["low", "medium", "high", "xhigh", "max"]),
      { id: "ultracode", label: "Ultracode", type: "boolean" } as ProviderOptionDescriptor,
    ];
    const resolved = resolveEffort("ultracode", claude);
    expect(resolved).toMatchObject({ ok: true, value: "xhigh", ultracode: true });
    if (!resolved.ok) throw new Error("expected a resolution");
    expect(
      withEffortSelection(
        [
          { id: "effort", value: "low" },
          { id: "ultracode", value: false },
        ],
        resolved,
      ),
    ).toEqual([
      { id: "effort", value: "xhigh" },
      { id: "ultracode", value: true },
    ]);
    expect(resolveEffort("ultracode", claudeNoXhigh).ok).toBe(false);
  });

  it("matches the Copilot option id and phrasing like 'extra high'", () => {
    for (const phrase of ["xhigh", "extra high", "Extra-High", "EXTRA_HIGH", "very high"]) {
      expect(resolveEffort(phrase, copilot)).toEqual({
        ok: true,
        optionId: "reasoning_effort",
        value: "xhigh",
        label: "xhigh",
        exact: true,
      });
    }
  });

  it("falls back to the nearest level, preferring the higher one on a tie", () => {
    expect(resolveEffort("extra high", claudeNoXhigh)).toMatchObject({
      ok: true,
      optionId: "effort",
      value: "max",
      exact: false,
    });
    expect(resolveEffort("max", grok)).toMatchObject({ ok: true, value: "high", exact: false });
    expect(resolveEffort("minimal", grok)).toMatchObject({ ok: true, value: "low" });
  });

  it("accepts an exact provider-specific level", () => {
    expect(resolveEffort("ultrathink", claudeNoXhigh)).toMatchObject({
      ok: true,
      value: "ultrathink",
      exact: true,
    });
  });

  it("rejects unknown levels and models without an effort option", () => {
    expect(resolveEffort("turbo", copilot)).toMatchObject({ ok: false });
    expect(resolveEffort("high", [select("mode", "Mode", ["agent"])])).toMatchObject({ ok: false });
    expect(resolveEffort("high", undefined)).toMatchObject({ ok: false });
  });
});

describe("withEffortForModel", () => {
  const codex = [select("reasoningEffort", "Reasoning effort", ["low", "medium", "high"])];
  it("moves a level saved under another id to the model's own id, at the nearest level", () => {
    expect(
      withEffortForModel(
        {
          options: [
            { id: "effort", value: "xhigh" },
            { id: "fastMode", value: true },
          ],
        },
        codex,
      ).options,
    ).toEqual([
      { id: "fastMode", value: true },
      { id: "reasoningEffort", value: "high" },
    ]);
  });
  it("leaves a selection already on its model's id, one with no effort, or a model without one", () => {
    const own = { options: [{ id: "reasoningEffort", value: "low" }] };
    expect(withEffortForModel(own, codex)).toBe(own);
    const none = { options: [{ id: "fastMode", value: true }] };
    expect(withEffortForModel(none, codex)).toBe(none);
    const foreign = { options: [{ id: "effort", value: "high" }] };
    expect(withEffortForModel(foreign, null)).toBe(foreign);
  });
});

describe("the long-running level", () => {
  const astra = [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium", isDefault: true },
        { id: "ultra", label: "Ultra" },
        { id: "persistent", label: "Persistent" },
      ],
    } as ProviderOptionDescriptor,
  ];
  it("is named but has no rank, so no other level resolves to it", () => {
    expect(effortLabel("persistent")).toBe("Persistent");
    expect(effortRank("persistent")).toBeUndefined();
    expect(resolveEffort("ultra", astra)).toMatchObject({ value: "ultra", exact: true });
    expect(resolveEffort("max", astra)).toMatchObject({ value: "ultra", exact: false });
  });
  it("resolves exactly where offered, and to the model's default level elsewhere", () => {
    expect(resolveEffort("persistent", astra)).toMatchObject({ value: "persistent", exact: true });
    expect(resolveEffort("persistent", copilot)).toMatchObject({
      ok: true,
      value: "medium",
      exact: false,
    });
    expect(resolveEffort("Persistent", grok)).toMatchObject({ value: "medium", exact: false });
  });
  it("is removed from a selection handed to another thread, and only it", () => {
    const fast = { id: "fastMode", value: true };
    expect(
      withoutLongRunningEffort({
        model: "m",
        options: [{ id: "reasoningEffort", value: "persistent" }, fast],
      }),
    ).toEqual({ model: "m", options: [fast] });
    expect(
      withoutLongRunningEffort({ model: "m", options: [{ id: "effort", value: "persistent" }] }),
    ).toEqual({ model: "m" });
    const kept = { options: [{ id: "reasoningEffort", value: "ultra" }, fast] };
    expect(withoutLongRunningEffort(kept)).toBe(kept);
    // A non-effort option that happens to hold the same word is not an effort.
    const other = { options: [{ id: "mode", value: "persistent" }] };
    expect(withoutLongRunningEffort(other)).toBe(other);
  });
  it("is left out of the models a default picker offers", () => {
    const models = [{ slug: "a", capabilities: { optionDescriptors: astra } }, { slug: "b" }];
    const offered = withoutLongRunningEffortModels(models);
    expect(JSON.stringify(offered)).not.toContain("persistent");
    expect(offered[0]?.capabilities?.optionDescriptors?.[0]).toMatchObject({
      options: [{ id: "low" }, { id: "medium" }, { id: "ultra" }],
    });
    expect(offered[1]).toBe(models[1]);
    const plain = [{ slug: "c", capabilities: { optionDescriptors: copilot } }];
    expect(withoutLongRunningEffortModels(plain)).toBe(plain);
  });
});
