import { ProviderDriverKind, type ServerProviderModel } from "@specweave-studio/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { ClaudeFastUnavailableSection, claudeFastNote } from "./ClaudeFastAvailability";
import { shouldRenderTraitsControls } from "./TraitsPicker";

// The menu parts need an open menu around them; plain elements keep the words and the disabled state.
vi.mock("../ui/menu", () => ({
  MenuGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  MenuRadioGroup: ({ children }: { children: ReactNode }) => <div role="radiogroup">{children}</div>,
  MenuRadioItem: ({ children, disabled }: { children: ReactNode; disabled?: boolean }) => (
    <div role="menuitemradio" aria-disabled={disabled === true}>
      {children}
    </div>
  ),
  MenuSeparator: () => <hr />,
}));

const FAST = { id: "fastMode", label: "Fast Mode", type: "boolean" as const };
const model = (slug: string, name: string, fast: boolean): ServerProviderModel => ({
  slug,
  name,
  isCustom: false,
  capabilities: { optionDescriptors: fast ? [FAST] : [] },
});
const models = [
  model("claude-opus-5-6", "Claude Opus 5.6", false),
  model("claude-fable-5-2", "Claude Fable 5.2", true),
  model("claude-opus-5-5", "Claude Opus 5.5", true),
];
const input = {
  models,
  model: "claude-opus-5-6",
  prompt: "",
  modelOptions: [],
  planModeEnabled: false,
};

describe("Fast mode on a Claude model without it", () => {
  it("says the model has none and names the models that do, on a row that cannot be chosen", () => {
    const html = renderToStaticMarkup(
      <ClaudeFastUnavailableSection
        modelName="Claude Opus 5.6"
        offeredOn={["Claude Fable 5.2", "Claude Opus 5.5"]}
        separated
      />,
    );
    expect(html).toContain("data-claude-fast-unavailable");
    expect(html).toContain("Not available on this model");
    expect(html).toContain("Anthropic does not offer Fast mode for Opus 5.6.");
    expect(html).toContain("To use it, switch to one of: Fable 5.2, Opus 5.5.");
    expect(html).toContain('role="menuitemradio" aria-disabled="true"');
    expect(html).not.toContain("aria-checked");
  });

  it("is the menu's note only for a Claude model without Fast", () => {
    const claude = ProviderDriverKind.make("claudeAgent");
    expect(claudeFastNote(claude, models, "claude-opus-5-6")).toEqual({
      modelName: "Claude Opus 5.6",
      offeredOn: ["Claude Fable 5.2", "Claude Opus 5.5"],
    });
    expect(claudeFastNote(claude, models, "claude-opus-5-5")).toBeUndefined();
    expect(claudeFastNote(claude, [models[0]!], "claude-opus-5-6")).toBeUndefined();
    expect(claudeFastNote(claude, models, null)).toBeUndefined();
    for (const other of ["codex", "opencode", "acpRegistry", "cursor"])
      expect(
        claudeFastNote(ProviderDriverKind.make(other), models, "claude-opus-5-6"),
      ).toBeUndefined();
  });

  it("adds no control of its own: a model with no option still has no menu", () => {
    const claude = ProviderDriverKind.make("claudeAgent");
    expect(shouldRenderTraitsControls({ ...input, provider: claude })).toBe(false);
  });
});
