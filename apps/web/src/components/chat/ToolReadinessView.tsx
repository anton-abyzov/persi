import type { EnvironmentId } from "@specweave-studio/contracts";
import { SYSTEM_SETTINGS_PANE_DESCRIPTORS } from "@specweave-studio/shared/systemSettingsLinks";
import { Link } from "@tanstack/react-router";
import { ChromeIcon, MonitorIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useTx } from "../../i18n";
import { renderRich } from "../../i18n/rich";
import { readLocalApi } from "../../localApi";
import { cn } from "~/lib/utils";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ComposerControl, ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";
import type { useComposerMenuProps } from "./composerEventScope";
import type { ToolReadiness, ToolReadinessItem, ToolReadinessLevel } from "./toolReadiness.logic";

const LEVEL_LABEL: Record<ToolReadinessLevel, string> = {
  ready: "Ready",
  restricted: "Needs setup",
  unavailable: "Unavailable",
  unknown: "Unknown",
};

const LEVEL_CLASS: Record<ToolReadinessLevel, string> = {
  ready: "bg-success/12 text-success-foreground",
  restricted: "bg-warning/12 text-warning-foreground",
  unavailable: "bg-muted text-muted-foreground",
  unknown: "bg-muted text-muted-foreground",
};

const TOOL_NAME = { "computer-use": "Computer use", chrome: "Chrome" } as const;

function PaneStep({
  step,
  machine,
}: {
  readonly step: ToolReadinessItem["panes"][number];
  readonly machine: string;
}) {
  const tx = useTx();
  const descriptor = SYSTEM_SETTINGS_PANE_DESCRIPTORS[step.pane];
  const api = step.opensHere ? readLocalApi() : undefined;
  if (api !== undefined) {
    return (
      <button
        type="button"
        data-system-settings-pane={step.pane}
        className="text-start text-xs font-medium text-primary underline underline-offset-2 hover:text-primary/80"
        onClick={() => void api.shell.openSystemSettings(step.pane)}
      >
        {renderRich(tx("Open {pane} settings"), { pane: tx(descriptor.title) })}
      </button>
    );
  }
  return (
    <span
      data-system-settings-pane={step.pane}
      data-system-settings-unavailable="true"
      className="text-xs text-muted-foreground"
    >
      {renderRich(tx("On {machine}: {path}"), { machine, path: descriptor.macPath })}
    </span>
  );
}

function ReadinessRow({
  item,
  machine,
  environmentId,
}: {
  readonly item: ToolReadinessItem;
  readonly machine: string;
  readonly environmentId: EnvironmentId;
}) {
  const tx = useTx();
  const Icon = item.tool === "chrome" ? ChromeIcon : MonitorIcon;
  return (
    <li className="flex gap-2.5 py-2" data-tool-readiness={item.tool} data-level={item.level}>
      <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-1">
        <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
          {tx(TOOL_NAME[item.tool])}
          <span
            className={cn(
              "rounded-full px-1.5 py-px text-2xs/4 font-medium",
              LEVEL_CLASS[item.level],
            )}
          >
            {tx(LEVEL_LABEL[item.level])}
          </span>
        </p>
        <p className="text-xs text-muted-foreground">{renderRich(tx(item.summary), { machine })}</p>
        {item.detail ? (
          <p className="text-xs text-muted-foreground">
            {renderRich(tx(item.detail), { machine })}
          </p>
        ) : null}
        {item.panes.length > 0 ? (
          <div className="flex flex-col items-start gap-0.5">
            {item.panes.map((step) => (
              <PaneStep key={step.pane} step={step} machine={machine} />
            ))}
          </div>
        ) : null}
        {item.settings === "chrome" ? (
          <Link
            to="/settings/chrome"
            search={{ machine: environmentId }}
            className="text-xs font-medium text-primary underline underline-offset-2"
          >
            {renderRich(tx("Pair Chrome on {machine}"), { machine })}
          </Link>
        ) : item.settings === "computer-access" ? (
          <Link
            to="/settings/integrations/access"
            search={{ machine: environmentId }}
            hash="agent-computer-access"
            className="text-xs font-medium text-primary underline underline-offset-2"
          >
            {tx("Open Agent access")}
          </Link>
        ) : item.settings === "browser-access" ? (
          <Link
            to="/settings/integrations/access"
            search={{ machine: environmentId }}
            hash="agent-browser-access"
            className="text-xs font-medium text-primary underline underline-offset-2"
          >
            {tx("Open Agent access")}
          </Link>
        ) : null}
      </div>
    </li>
  );
}

/** The popover body, apart from where its facts come from. */
export function ToolReadinessPanel({
  readiness,
  machine,
  environmentId,
  inMenu = false,
}: {
  readonly readiness: ToolReadiness;
  readonly machine: string;
  readonly environmentId: EnvironmentId;
  /** Inside the overflow menu, whose own padding leaves less room. */
  readonly inMenu?: boolean;
}): ReactNode {
  const tx = useTx();
  return (
    <div
      className={cn(
        "space-y-1",
        inMenu ? "w-[min(17rem,calc(100vw-7rem))]" : "w-[min(22rem,calc(100vw-5rem))]",
      )}
      data-testid="tool-readiness-panel"
    >
      <p className="text-sm font-semibold">
        {renderRich(tx("Computer use and Chrome on {machine}"), { machine })}
      </p>
      <p className="text-xs text-muted-foreground">
        {renderRich(tx(readiness.modeNote), { machine })}
      </p>
      <ul className="divide-y divide-border/60">
        {readiness.items.map((item) => (
          <ReadinessRow
            key={item.tool}
            item={item}
            machine={machine}
            environmentId={environmentId}
          />
        ))}
      </ul>
    </div>
  );
}

/** The chip's size and look while its block is hidden; inert. */
export function ToolReadinessPlaceholder({
  size = "sm",
}: {
  readonly size?: ComposerControlSize | undefined;
}) {
  return (
    <ComposerControl size={size} aria-hidden="true" tabIndex={-1} className="shrink-0">
      <ComposerControlIcon icon={MonitorIcon} size={size} />
    </ComposerControl>
  );
}

/** The chip and popover, over a given readiness. Fixtures render this directly. */
export function ToolReadinessControl({
  readiness,
  machine,
  environmentId,
  size = "sm",
  open,
  onOpenChange,
  popupProps,
}: {
  readonly readiness: ToolReadiness;
  readonly machine: string;
  readonly environmentId: EnvironmentId;
  readonly size?: ComposerControlSize | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The composer's floating-layer props, so focus returns to the composer. */
  readonly popupProps?: ReturnType<typeof useComposerMenuProps>;
}) {
  const tx = useTx();
  const label = `${tx("Computer use and Chrome")}: ${tx(LEVEL_LABEL[readiness.level])}`;
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={
          <ComposerControl
            size={size}
            aria-label={label}
            data-testid="tool-readiness-chip"
            data-level={readiness.level}
            className="relative shrink-0"
          />
        }
      >
        <ComposerControlIcon icon={MonitorIcon} size={size} />
        {readiness.level === "restricted" ? (
          <span
            aria-hidden="true"
            className="absolute top-1 right-1 size-1.5 rounded-full bg-warning"
          />
        ) : null}
      </PopoverTrigger>
      <PopoverPopup side="top" aria-label={tx("Computer use and Chrome")} {...popupProps}>
        <ToolReadinessPanel readiness={readiness} machine={machine} environmentId={environmentId} />
      </PopoverPopup>
    </Popover>
  );
}
