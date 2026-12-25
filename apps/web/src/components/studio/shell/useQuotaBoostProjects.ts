import { useMemo } from "react";

import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../../sidebarProjectGrouping";
import type { QuotaBoostProject } from "../../usage/alerts/QuotaAlertBanner";
import { displayNameOf } from "./SidebarProjectList";

/**
 * What "use it until it resets" can cover: each listed project, on every machine. The
 * alerts rank every account's models for a new list, so this one is new only by content.
 */
export function useQuotaBoostProjects(
  groups: readonly SidebarProjectSnapshot[],
  displayedCheckouts: ReadonlyMap<string, SidebarProjectGroupMember>,
): readonly QuotaBoostProject[] {
  const content = JSON.stringify(
    groups.map((group) => ({
      name: displayNameOf(group, displayedCheckouts.get(group.projectKey)),
      ids: [...new Set([group.id, ...(group.memberProjectRefs ?? []).map((ref) => ref.projectId)])],
      modelSelection: group.defaultModelSelection ?? null,
    })),
  );
  return useMemo(() => JSON.parse(content) as QuotaBoostProject[], [content]);
}
