import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { appAtomRegistry } from "./atom-registry";
import { modelOptionMemoryAtom } from "./use-composer-drafts";
import {
  rememberModelOptions,
  rememberedModelOptions,
  withRememberedModelOptions,
} from "./use-model-option-memory";

const XHIGH = [{ id: "thinking", value: "xhigh" }] as const;
const HIGH = [{ id: "thinking", value: "high" }] as const;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  appAtomRegistry.set(modelOptionMemoryAtom, {});
});

describe("model option memory state", () => {
  it("records and looks up options per instance and model", () => {
    rememberModelOptions("codex", "gpt-5.3-codex", [...XHIGH]);
    rememberModelOptions("codex", "gpt-5.4", [...HIGH]);
    expect(rememberedModelOptions("codex", "gpt-5.3-codex")).toEqual(XHIGH);
    expect(rememberedModelOptions("codex", "gpt-5.4")).toEqual(HIGH);
    expect(rememberedModelOptions("pi", "gpt-5.3-codex")).toBeUndefined();
  });
});

describe("a long-running effort", () => {
  it("is not remembered for later threads", () => {
    const high = { id: "reasoningEffort", value: "high" };
    rememberModelOptions("codex", "gpt-5.4", [high]);
    rememberModelOptions("codex", "gpt-5.4", [{ id: "reasoningEffort", value: "persistent" }]);
    expect(rememberedModelOptions("codex", "gpt-5.4")).toEqual([high]);
    rememberModelOptions("codex", "gpt-5.4", [
      { id: "reasoningEffort", value: "persistent" },
      { id: "fastMode", value: true },
    ]);
    expect(rememberedModelOptions("codex", "gpt-5.4")).toEqual([
      { id: "fastMode", value: true },
      high,
    ]);
  });
});

describe("a long-running effort on the thread that chose it", () => {
  const PERSISTENT = { id: "reasoningEffort", value: "persistent" };
  it("is kept on the staged selection instead of being replaced by memory", () => {
    rememberModelOptions("codex", "gpt-5.4", [...HIGH]);
    const staged = { instanceId: "codex", model: "gpt-5.4", options: [PERSISTENT] };
    expect(withRememberedModelOptions(staged)).toBe(staged);
  });
  it("is not turned into an empty option set by memory that held only it", () => {
    appAtomRegistry.set(modelOptionMemoryAtom, { codex: { "gpt-5.4": [PERSISTENT] } });
    expect(rememberedModelOptions("codex", "gpt-5.4")).toBeUndefined();
    const staged = { instanceId: "codex", model: "gpt-5.4", options: [...HIGH] };
    expect(withRememberedModelOptions(staged)).toBe(staged);
  });
  it("forgets an option turned off while on it", () => {
    rememberModelOptions("codex", "gpt-5.4", [{ id: "fastMode", value: true }]);
    rememberModelOptions("codex", "gpt-5.4", [PERSISTENT]);
    expect(rememberedModelOptions("codex", "gpt-5.4")).toBeUndefined();
  });
});

describe("withRememberedModelOptions", () => {
  it("restores the remembered options over descriptor defaults", () => {
    rememberModelOptions("codex", "gpt-5.3-codex", [...XHIGH]);
    expect(
      withRememberedModelOptions({
        instanceId: "codex",
        model: "gpt-5.3-codex",
        options: [{ id: "reasoningEffort", value: "low" }],
      }),
    ).toEqual({ instanceId: "codex", model: "gpt-5.3-codex", options: XHIGH });
  });

  it("keeps incoming selections that already match memory", () => {
    rememberModelOptions("pi", "xai/grok-4.6", [...XHIGH]);
    const selection = { instanceId: "pi", model: "xai/grok-4.6", options: [...XHIGH] };
    expect(withRememberedModelOptions(selection)).toBe(selection);
  });
});
