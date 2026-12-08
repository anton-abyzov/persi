import {
  AuthAccessWriteScope,
  AuthFilesystemReadScope,
  AuthTerminalOperateScope,
  type ComputerUsePermissions,
  type EnvironmentId,
  type RuntimeMode,
} from "@specweave-studio/contracts";
import { SYSTEM_SETTINGS_PANE_DESCRIPTORS } from "@specweave-studio/shared/systemSettingsLinks";
import { Link } from "@tanstack/react-router";
import { ChromeIcon, MonitorIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { useTx } from "../../i18n";
import { renderRich } from "../../i18n/rich";
import { readLocalApi } from "../../localApi";
import { chromeRowState } from "../../onboarding/chromeRowState.logic";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { projectWorkspace } from "../../studio/projectWorkspace";
import { teamRulesToolLock } from "../../teamRules/teamRulesView";
import { cn } from "~/lib/utils";
import {
  computerUsePermissionsAvailable,
  useComputerUsePermissionsAreLocal,
} from "../computerUse/ComputerUsePermissions";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ComposerControl, ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";
import {
  toolReadiness,
  type ToolReadiness,
  type ToolReadinessInput,
  type ToolReadinessItem,
  type ToolReadinessLevel,
} from "./toolReadiness.logic";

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

const NO_PROFILES: readonly string[] = [];
const PERMISSIONS_POLL_MS = 1_500;

/**
 * SpecWithCode's macOS permissions, read only when this window is the desktop
 * app on the thread's machine: once on mount and focus, and every 1.5 s while
 * the popover is open. Null until the first read answers.
 */
function useLocalPermissions(local: boolean, open: boolean): ComputerUsePermissions | null {
  const [permissions, setPermissions] = useState<ComputerUsePermissions | null>(null);
  useEffect(() => {
    if (!local || !computerUsePermissionsAvailable()) return;
    let alive = true;
    const read = () => {
      void window.desktopBridge
        ?.getComputerUsePermissions?.()
        .then((next) => {
          if (alive) setPermissions(next);
        })
        .catch(() => undefined);
    };
    read();
    window.addEventListener("focus", read);
    const timer = open ? window.setInterval(read, PERMISSIONS_POLL_MS) : undefined;
    return () => {
      alive = false;
      window.removeEventListener("focus", read);
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [local, open]);
  return local ? permissions : null;
}

/** What the thread's execution machine reports, as the pure function's input. */
function useToolReadinessInput(
  environmentId: EnvironmentId,
  runtimeMode: RuntimeMode,
  open: boolean,
): ToolReadinessInput {
  const environment = useEnvironment(environmentId);
  const online = environment?.connection.phase === "connected";
  const config = environment?.serverConfig;
  const owner = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const canPair = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const local = useComputerUsePermissionsAreLocal(environmentId);
  const permissions = useLocalPermissions(local, open);
  const chromeLocked = teamRulesToolLock(config?.teamRules, "chrome") !== null;
  const computerLocked = teamRulesToolLock(config?.teamRules, "computerUse") !== null;
  const reading = online && canRead && !chromeLocked;
  const query = useEnvironmentQuery(
    reading ? projectWorkspace.browserExtensionStatus({ environmentId, input: {} }) : null,
  );
  const status = query.data ?? null;
  const chrome = chromeRowState({
    online,
    teamRulesLocked: chromeLocked,
    allowed: canRead && canPair,
    status,
    codeHandedOut: false,
  });
  return {
    online,
    os: config?.environment.platform.os,
    runtimeMode,
    owner,
    computer: {
      enabled: config?.settings.enableAgentComputerAccess,
      teamRulesLocked: computerLocked,
      permissions,
      local,
    },
    chrome: { kind: chrome.kind, profiles: status?.profiles.map((p) => p.label) ?? NO_PROFILES },
  };
}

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
            hash="agent-computer-access"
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
}: {
  readonly readiness: ToolReadiness;
  readonly machine: string;
  readonly environmentId: EnvironmentId;
}): ReactNode {
  const tx = useTx();
  return (
    <div className="w-[min(22rem,calc(100vw-2rem))] space-y-1" data-testid="tool-readiness-panel">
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

/** The chip and popover, over a given readiness. Fixtures render this directly. */
export function ToolReadinessControl({
  readiness,
  machine,
  environmentId,
  size = "sm",
  open,
  onOpenChange,
}: {
  readonly readiness: ToolReadiness;
  readonly machine: string;
  readonly environmentId: EnvironmentId;
  readonly size?: ComposerControlSize | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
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
      <PopoverPopup side="top" aria-label={tx("Computer use and Chrome")}>
        <ToolReadinessPanel readiness={readiness} machine={machine} environmentId={environmentId} />
      </PopoverPopup>
    </Popover>
  );
}

/**
 * The composer's readiness chip for the thread's execution machine: whether
 * agents can use computer use and the signed-in Chrome there, and why not.
 */
export function ComposerToolReadiness({
  environmentId,
  runtimeMode,
  size,
}: {
  readonly environmentId: EnvironmentId;
  readonly runtimeMode: RuntimeMode;
  readonly size?: ComposerControlSize | undefined;
}) {
  const [open, setOpen] = useState(false);
  const input = useToolReadinessInput(environmentId, runtimeMode, open);
  const machine = useEnvironment(environmentId)?.label ?? "this machine";
  return (
    <ToolReadinessControl
      readiness={toolReadiness(input)}
      machine={machine}
      environmentId={environmentId}
      size={size}
      open={open}
      onOpenChange={setOpen}
    />
  );
}
