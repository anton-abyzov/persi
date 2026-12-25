// The options menu of a Claude thread, with the option lists both machines sent on
// December 25, 2026 (increment 2034). Query: ?model=<slug>&theme=light|dark
// verify.mjs opens the menu on Opus 5.6 (no Fast mode) and Opus 5.5 (Fast mode) and screenshots it.
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ServerProviderModel,
} from "@specweave-studio/contracts";
import { CLAUDE_FAST_MODE_DESCRIPTION } from "@specweave-studio/shared/claudeFastMode";
import { useState } from "react";
import { createRoot } from "react-dom/client";

import { TraitsPicker } from "../../src/components/chat/TraitsPicker";
import "./fixture.css";

const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");

const EFFORT: ProviderOptionDescriptor = {
  id: "effort",
  label: "Reasoning",
  type: "select",
  currentValue: "high",
  options: ["low", "medium", "high", "xhigh", "max"].map((id) => ({
    id,
    label: id === "xhigh" ? "Extra High" : id[0]!.toUpperCase() + id.slice(1),
  })),
};
const THINKING: ProviderOptionDescriptor = {
  id: "thinking",
  label: "Thinking",
  type: "boolean",
  currentValue: true,
};
const FAST: ProviderOptionDescriptor = {
  id: "fastMode",
  label: "Fast Mode",
  type: "boolean",
  description: CLAUDE_FAST_MODE_DESCRIPTION,
};
const model = (slug: string, name: string, fast: boolean): ServerProviderModel => ({
  slug,
  name,
  isCustom: false,
  capabilities: { optionDescriptors: fast ? [EFFORT, THINKING, FAST] : [EFFORT, THINKING] },
});
const MODELS = [
  model("claude-opus-5-6", "Claude Opus 5.6", false),
  model("claude-fable-5-2", "Claude Fable 5.2", true),
  model("claude-sonnet-5-6", "Claude Sonnet 5.6", false),
  model("claude-opus-5-5", "Claude Opus 5.5", true),
  model("claude-opus-5", "Claude Opus 5", true),
];

function Fixture() {
  const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>([]);
  return (
    <div className="p-6">
      <TraitsPicker
        provider={ProviderDriverKind.make("claudeAgent")}
        instanceId={ProviderInstanceId.make("claudeAgent")}
        models={MODELS}
        model={params.get("model") ?? "claude-opus-5-6"}
        prompt=""
        onPromptChange={() => {}}
        modelOptions={options}
        onModelOptionsChange={(next) => setOptions(next ?? [])}
        planModeEnabled={false}
      />
      <pre data-saved-options="">{JSON.stringify(options)}</pre>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
