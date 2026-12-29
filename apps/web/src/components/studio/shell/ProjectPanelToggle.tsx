import { Maximize2Icon, Minimize2Icon } from "lucide-react";
import type { Ref } from "react";
import { useTx } from "../../../i18n";
import { cn } from "../../../lib/utils";
import { Tip } from "./Tip";

/** Keep the way back to chat visible even when the thread's other tools fold. */
export function ProjectPanelToggle({
  expanded,
  personal,
  onToggleExpanded,
  expandClassName,
  ref,
}: {
  expanded: boolean;
  personal?: boolean | undefined;
  onToggleExpanded: () => void;
  expandClassName?: string;
  ref?: Ref<HTMLButtonElement>;
}) {
  const tx = useTx();
  const label = expanded
    ? personal
      ? tx("Show Persi chat")
      : tx("Show coordinator chat")
    : tx("Expand panel");
  return (
    <Tip label={label}>
      <button
        ref={ref}
        type="button"
        className={cn("sws-icon-button", expanded ? "sws-show-chat" : expandClassName)}
        aria-label={label}
        onClick={onToggleExpanded}
      >
        {expanded ? (
          <>
            <Minimize2Icon aria-hidden />
            {tx("Chat")}
          </>
        ) : (
          <Maximize2Icon aria-hidden />
        )}
      </button>
    </Tip>
  );
}
