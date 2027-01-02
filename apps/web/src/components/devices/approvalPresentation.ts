import { isThisMachineTarget } from "../../connection/desktopLocal";
import { readPrimaryEnvironmentTarget } from "../../environments/primary/target";
import type { EnvironmentPresentation } from "../../state/environments";
import { isNotificationOwner } from "../../threadNotifications";

// A browser can open a remote server as its primary, even through a loopback
// tunnel. Only the desktop shell can identify its own managed backend. The
// host's election for thread alerts can name a completely different computer.
export function isLocalApprovalHost(primary: EnvironmentPresentation | null) {
  if (
    !primary ||
    primary.entry.target._tag !== "PrimaryConnectionTarget" ||
    primary.entry.target.environmentId !== primary.environmentId ||
    !isThisMachineTarget(primary.entry) ||
    primary.connection.phase !== "connected" ||
    primary.connection.deviceApprovalCode !== undefined
  )
    return false;
  try {
    const local = readPrimaryEnvironmentTarget();
    return (
      local?.source === "desktop-managed" &&
      local.target.httpBaseUrl === primary.entry.target.httpBaseUrl
    );
  } catch {
    // Incomplete or unavailable desktop bootstrap. Settings is still usable.
    return false;
  }
}

export function shouldPromptHere() {
  return document.visibilityState === "visible" && document.hasFocus() && isNotificationOwner();
}
