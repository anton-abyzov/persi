import {
  AuthAccessWriteScope,
  AuthFilesystemReadScope,
  type ComputerUsePermissions,
  type EnvironmentId,
  type ProjectId,
  type RuntimeMode,
} from "@specweave-studio/contracts";
import { resolveProjectSettings } from "@specweave-studio/shared/projectSettings";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { BROWSER_EXTENSION_POLL_MS } from "../settings/BrowserExtensionSetup";
import { chromeRowState } from "../../onboarding/chromeRowState.logic";
import { useConnectedEnvironmentIds, useEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { projectWorkspace } from "../../studio/projectWorkspace";
import { teamRulesToolLock } from "../../teamRules/teamRulesView";
import {
  computerUsePermissionsAvailable,
  useComputerUsePermissionsAreLocal,
} from "../computerUse/ComputerUsePermissions";
import type { ComposerControlSize } from "./ComposerControl";
import type { useComposerMenuProps } from "./composerEventScope";

type ComposerMenuProps = ReturnType<typeof useComposerMenuProps>;
import {
  ToolReadinessControl,
  ToolReadinessPanel,
  ToolReadinessPlaceholder,
} from "./ToolReadinessView";
import { useComposerMenuState } from "./useComposerMenuState";
import {
  chromePeerFor,
  toolReadiness,
  type ToolReadiness,
  type ToolReadinessChromePeer,
  type ToolReadinessInput,
} from "./toolReadiness.logic";

const NO_PROFILES: readonly string[] = [];
const PERMISSIONS_POLL_MS = 1_500;
/** The server shares one desktop probe for 3 s; reading every 5 s keeps it cheap. */
const SERVER_POLL_MS = 5_000;
/** Gentle refresh while closed so remote Mac lock/permission changes surface without opening. */
const CLOSED_POLL_MS = 30_000;

/**
 * Re-reads a query when the window regains focus or becomes visible, on a
 * gentle background cadence while closed, and on an interval while the popover
 * stays open.
 */
function useRefreshWhileOpen(refresh: () => void, open: boolean, enabled: boolean, ms: number) {
  // Held in a ref: a new refresh function must not restart the timer or read again.
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    if (!enabled) return;
    const onFocus = () => latest.current();
    const onVisible = () => {
      if (document.visibilityState === "visible") latest.current();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    if (open) latest.current();
    const timer = window.setInterval(
      () => {
        if (open || document.visibilityState !== "hidden") latest.current();
      },
      open ? ms : Math.max(ms, CLOSED_POLL_MS),
    );
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(timer);
    };
  }, [open, enabled, ms]);
}

/**
 * Persi's macOS permissions read by this desktop app on its own Mac:
 * the fallback when the execution machine's server cannot report them.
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

/**
 * One other connected machine's Chrome, as it answers the execution machine.
 * Reads that machine's own status (no request is recorded there) and reports
 * the result up; renders nothing.
 */
function ChromePeerProbe({
  peerEnvironmentId,
  executionEnvironmentId,
  open,
  onFact,
}: {
  readonly peerEnvironmentId: EnvironmentId;
  readonly executionEnvironmentId: EnvironmentId;
  readonly open: boolean;
  readonly onFact: (id: EnvironmentId, fact: ToolReadinessChromePeer | null) => void;
}) {
  const environment = useEnvironment(peerEnvironmentId);
  const connected = environment?.connection.phase === "connected";
  const canRead = useEnvironmentScope(peerEnvironmentId, AuthFilesystemReadScope);
  const reading = connected && canRead;
  const query = useEnvironmentQuery(
    reading
      ? projectWorkspace.browserExtensionStatus({ environmentId: peerEnvironmentId, input: {} })
      : null,
  );
  useRefreshWhileOpen(query.refresh, open, reading, BROWSER_EXTENSION_POLL_MS);
  const label = environment?.label ?? "another machine";
  const fact = query.data ? chromePeerFor(query.data, executionEnvironmentId, label) : null;
  const key = fact === null ? "" : JSON.stringify(fact);
  useEffect(() => {
    onFact(peerEnvironmentId, key === "" ? null : (JSON.parse(key) as ToolReadinessChromePeer));
  }, [key, onFact, peerEnvironmentId]);
  useEffect(() => () => onFact(peerEnvironmentId, null), [onFact, peerEnvironmentId]);
  return null;
}

/** What the thread's execution machine reports, as the pure function's input. */
function useToolReadinessInput(
  environmentId: EnvironmentId,
  runtimeMode: RuntimeMode,
  planMode: boolean,
  open: boolean,
  peers: readonly ToolReadinessChromePeer[],
  projectId?: ProjectId | null | undefined,
): ToolReadinessInput {
  const environment = useEnvironment(environmentId);
  const online = environment?.connection.phase === "connected";
  const config = environment?.serverConfig;
  const owner = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const local = useComputerUsePermissionsAreLocal(environmentId);
  const permissions = useLocalPermissions(local, open);
  const chromeLocked = teamRulesToolLock(config?.teamRules, "chrome") !== null;
  const computerLocked = teamRulesToolLock(config?.teamRules, "computerUse") !== null;
  const effectiveSettings =
    config?.settings !== undefined && config.settings.projectSettingsOverrides !== undefined
      ? resolveProjectSettings(config.settings, projectId ?? null).settings
      : config?.settings;
  const browserEnabled = effectiveSettings?.enableAgentBrowserAccess;
  const reading = online && canRead && !chromeLocked && browserEnabled !== false;
  const query = useEnvironmentQuery(
    reading ? projectWorkspace.browserExtensionStatus({ environmentId, input: {} }) : null,
  );
  useRefreshWhileOpen(query.refresh, open, reading, BROWSER_EXTENSION_POLL_MS);
  // Only a Mac with agent computer access on has a desktop worth probing.
  const readingComputer =
    online &&
    canRead &&
    !computerLocked &&
    config?.environment.platform.os === "darwin" &&
    config.settings.enableAgentComputerAccess === true;
  const computer = useEnvironmentQuery(
    readingComputer ? projectWorkspace.computerUseReadiness({ environmentId, input: {} }) : null,
  );
  useRefreshWhileOpen(computer.refresh, open, readingComputer, SERVER_POLL_MS);
  const status = query.data ?? null;
  const chrome = chromeRowState({
    online,
    teamRulesLocked: chromeLocked,
    // Reading the status is enough to know whether a profile is connected.
    allowed: canRead,
    status,
    codeHandedOut: false,
  });
  return {
    online,
    os: config?.environment.platform.os,
    runtimeMode,
    planMode,
    owner,
    computer: {
      enabled: config?.settings.enableAgentComputerAccess,
      teamRulesLocked: computerLocked,
      server: computer.data ?? (computer.error ? "failed" : null),
      permissions,
      local,
    },
    chrome: {
      enabled: browserEnabled,
      kind: chrome.kind,
      profiles: status?.profiles.map((p) => p.label) ?? NO_PROFILES,
      peers,
    },
  };
}

/**
 * The readiness of computer use and the signed-in Chrome on the thread's
 * execution machine, with the peer probes it needs. Shared by the composer
 * chip and the overflow menu entry; only one instance mounts at a time.
 */
export function useComposerToolReadiness(
  environmentId: EnvironmentId,
  runtimeMode: RuntimeMode,
  planMode: boolean,
  open: boolean,
  projectId?: ProjectId | null | undefined,
): {
  readonly readiness: ToolReadiness;
  readonly machine: string;
  readonly probes: ReactNode;
} {
  const [peerFacts, setPeerFacts] = useState<ReadonlyMap<EnvironmentId, ToolReadinessChromePeer>>(
    () => new Map(),
  );
  const onFact = useCallback((id: EnvironmentId, fact: ToolReadinessChromePeer | null) => {
    setPeerFacts((current) => {
      if (fact === null ? !current.has(id) : current.get(id) === fact) return current;
      const next = new Map(current);
      if (fact === null) next.delete(id);
      else next.set(id, fact);
      return next;
    });
  }, []);
  const peers = useMemo(() => [...peerFacts.values()], [peerFacts]);
  const input = useToolReadinessInput(environmentId, runtimeMode, planMode, open, peers, projectId);
  const machine = useEnvironment(environmentId)?.label ?? "this machine";
  const others = useConnectedEnvironmentIds().filter((id) => id !== environmentId);
  const probes = others.map((id) => (
    <ChromePeerProbe
      key={id}
      peerEnvironmentId={id}
      executionEnvironmentId={environmentId}
      open={open}
      onFact={onFact}
    />
  ));
  return { readiness: toolReadiness(input), machine, probes };
}

/**
 * The composer's readiness chip for the thread's execution machine: whether
 * agents can use computer use and the signed-in Chrome there, and why not.
 */
export function ComposerToolReadiness({
  environmentId,
  projectId,
  runtimeMode,
  planMode,
  size,
  hidden = false,
  popupProps,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly planMode: boolean;
  readonly size?: ComposerControlSize | undefined;
  /** The composer hid this block; the popover closes with it and stops reading. */
  readonly hidden?: boolean | undefined;
  readonly popupProps?: ComposerMenuProps;
}) {
  const [open, setOpen] = useComposerMenuState(hidden);
  // A hidden block keeps its width for the resting strip's measurement, but
  // reads nothing: the overflow menu's section reads instead.
  if (hidden) return <ToolReadinessPlaceholder size={size} />;
  return (
    <ComposerToolReadinessVisible
      environmentId={environmentId}
      projectId={projectId}
      runtimeMode={runtimeMode}
      planMode={planMode}
      size={size}
      open={open}
      onOpenChange={setOpen}
      popupProps={popupProps}
    />
  );
}

function ComposerToolReadinessVisible(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly planMode: boolean;
  readonly size?: ComposerControlSize | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly popupProps?: ComposerMenuProps | undefined;
}) {
  const { readiness, machine, probes } = useComposerToolReadiness(
    props.environmentId,
    props.runtimeMode,
    props.planMode,
    props.open,
    props.projectId,
  );
  return (
    <>
      {probes}
      <ToolReadinessControl
        readiness={readiness}
        machine={machine}
        environmentId={props.environmentId}
        size={props.size}
        open={props.open}
        onOpenChange={props.onOpenChange}
        {...(props.popupProps ? { popupProps: props.popupProps } : {})}
      />
    </>
  );
}

/**
 * The same readiness inside the overflow menu, when the access block no
 * longer fits inline. It mounts only while the menu is open.
 */
export function ComposerToolReadinessSection(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly planMode: boolean;
}) {
  const { readiness, machine, probes } = useComposerToolReadiness(
    props.environmentId,
    props.runtimeMode,
    props.planMode,
    true,
    props.projectId,
  );
  return (
    <div className="px-2 py-1.5" data-testid="tool-readiness-menu-section">
      {probes}
      <ToolReadinessPanel
        readiness={readiness}
        machine={machine}
        environmentId={props.environmentId}
        inMenu
      />
    </div>
  );
}
