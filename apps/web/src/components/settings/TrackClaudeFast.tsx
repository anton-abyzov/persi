import type { ModelSelection, ServerProvider } from "@specweave-studio/contracts";
import {
  claudeFastDescriptor,
  claudeFastOn,
  withClaudeFast,
} from "@specweave-studio/shared/claudeFastMode";
import { useTx } from "../../i18n";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

/**
 * The speed of a Claude track row: Standard, or Fast with what pays for it.
 * Shown only where the row's own source lists Fast mode for its model.
 */
export function TrackClaudeFast({
  selection,
  providers,
  sources,
  name,
  disabled,
  onChange,
}: {
  selection: ModelSelection | null;
  providers: ReadonlyArray<ServerProvider>;
  sources: ReadonlyArray<{ provider: ServerProvider; slug: string }>;
  name: string;
  disabled: boolean;
  onChange: (selection: ModelSelection) => void;
}) {
  const tx = useTx();
  if (selection === null) return null;
  const provider = providers.find(({ instanceId }) => instanceId === selection.instanceId);
  if (provider?.driver !== "claudeAgent") return null;
  const served = sources.find((source) => source.provider.instanceId === selection.instanceId);
  const model = provider.models.find(({ slug }) => slug === (served?.slug ?? selection.model));
  const fast = claudeFastDescriptor(model?.capabilities?.optionDescriptors);
  if (!fast) return null;
  const on = claudeFastOn(selection);
  return (
    <Select
      value={on ? "fast" : "standard"}
      disabled={disabled}
      onValueChange={(next) => {
        if (next === "fast" || next === "standard")
          onChange(withClaudeFast(selection, next === "fast"));
      }}
    >
      <SelectTrigger
        size="xs"
        className="w-auto min-w-0"
        aria-label={`${tx("Speed for")} ${name}`}
        data-track-claude-fast={on ? "on" : "off"}
      >
        <SelectValue>{on ? tx("Fast") : tx("Standard")}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {fast.description ? (
          <p className="max-w-64 px-2 py-1 text-xs text-muted-foreground">
            {tx("Fast")}: {fast.description}
          </p>
        ) : null}
        <SelectItem value="standard">{tx("Standard")}</SelectItem>
        <SelectItem value="fast">{tx("Fast")}</SelectItem>
      </SelectPopup>
    </Select>
  );
}
