import { useLayoutEffect, useMemo } from "react";

import { useSettingsProjectGroups } from "../components/settings/useSettingsProjectGroups";
import {
  buildLocalProjectMembership,
  publishLocalProjectMembership,
} from "../notificationProjectScope";
import { useMachinePlaces, usePrimaryEnvironmentId } from "../state/environments";

/**
 * Publishes which projects live on this machine for "Projects on this machine" alerts,
 * from the same groups the sidebar lists. Mounted once, by the notification coordinator;
 * delivery reads it at the last moment.
 */
export function usePublishLocalProjectMembership(): void {
  const groups = useSettingsProjectGroups();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const machines = useMachinePlaces();
  const membership = useMemo(() => {
    // A sandbox on this device (desktop-local, WSL) is a copy here, as in the sidebar.
    const desktopLocal = new Set(
      machines.filter((machine) => machine.desktopLocal).map((machine) => machine.environmentId),
    );
    return buildLocalProjectMembership({
      groups,
      primaryEnvironmentId,
      isDesktopLocalEnvironment: (id) => desktopLocal.has(id),
    });
  }, [groups, machines, primaryEnvironmentId]);
  useLayoutEffect(() => {
    publishLocalProjectMembership(membership);
  }, [membership]);
  useLayoutEffect(() => () => publishLocalProjectMembership(null), []);
}
