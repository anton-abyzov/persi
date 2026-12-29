import { LIVE_AGENT_WINDOWS } from "@specweave-studio/shared/liveAgent/protocol";

import { isThisMachineTarget } from "../../connection/desktopLocal";
import { usePrimaryEnvironment } from "../../state/environments";
import { readLiveAgentBridge } from "../settings/liveAgentBridge";

/**
 * Only the desktop app showing its own machine can start a session: a Mac always, a PC only with
 * the Windows build switch (`windows`, `LIVE_AGENT_WINDOWS` unless a test injects it).
 */
export function useHandsOnThisMac(windows: boolean = LIVE_AGENT_WINDOWS): boolean {
  const primary = usePrimaryEnvironment({ providers: false });
  return (
    !!readLiveAgentBridge(windows) &&
    primary?.entry?.target._tag === "PrimaryConnectionTarget" &&
    isThisMachineTarget(primary.entry)
  );
}
