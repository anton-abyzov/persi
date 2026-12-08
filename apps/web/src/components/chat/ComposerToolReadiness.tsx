import {
  AuthAccessWriteScope,
  AuthFilesystemReadScope,
  AuthTerminalOperateScope,
  type ComputerUsePermissions,
  type EnvironmentId,
  type RuntimeMode,
} from "@specweave-studio/contracts";
import { useEffect, useState } from "react";

import { chromeRowState } from "../../onboarding/chromeRowState.logic";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { projectWorkspace } from "../../studio/projectWorkspace";
import { teamRulesToolLock } from "../../teamRules/teamRulesView";
import {
  computerUsePermissionsAvailable,
  useComputerUsePermissionsAreLocal,
} from "../computerUse/ComputerUsePermissions";
import type { ComposerControlSize } from "./ComposerControl";
import { ToolReadinessControl } from "./ToolReadinessView";
import { toolReadiness, type ToolReadinessInput } from "./toolReadiness.logic";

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
