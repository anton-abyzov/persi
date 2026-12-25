import { useTx } from "../../i18n";
import { MenuGroup, MenuRadioGroup, MenuRadioItem, MenuSeparator } from "../ui/menu";

/** "Claude Opus 5.5" as the menu names it beside other Claude models: "Opus 5.5". */
const short = (name: string) => name.replace(/^Claude\s+/u, "");

/**
 * Fast mode on a Claude model that has none, while other models of the same
 * sign-in do: one disabled row, why, and which models to switch to (2034).
 * The row never selects, and the model gains no option: nothing here is saved
 * or sent.
 */
export function ClaudeFastUnavailableSection({
  modelName,
  offeredOn,
  separated,
}: {
  modelName: string;
  /** Names of the provider's models that offer Fast mode; never empty. */
  offeredOn: ReadonlyArray<string>;
  separated: boolean;
}) {
  const tx = useTx();
  return (
    <div data-claude-fast-unavailable="">
      {separated ? <MenuSeparator /> : null}
      <MenuGroup>
        <div className="px-2 pt-1.5 pb-1 font-medium text-muted-foreground text-xs">
          {tx("Fast Mode")}
        </div>
        <MenuRadioGroup value="">
          <MenuRadioItem value="unavailable" hideIndicator disabled>
            <span className="min-w-0 truncate text-muted-foreground">
              {tx("Not available on this model")}
            </span>
          </MenuRadioItem>
        </MenuRadioGroup>
        <div className="px-2 pt-1 pb-1.5 text-muted-foreground text-xs">
          <p>{tx("Anthropic does not offer Fast mode for {model}.", { model: short(modelName) })}</p>
          <p className="mt-1">
            {tx("To use it, switch this thread to one of: {models}.", {
              models: offeredOn.map(short).join(", "),
            })}
          </p>
        </div>
      </MenuGroup>
    </div>
  );
}
