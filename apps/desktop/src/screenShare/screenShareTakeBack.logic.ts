/**
 * 2101: what this machine's host answers another approved device of the owner about access to its
 * screen: which devices are let in without asking, and taking one's access back. It uses the same
 * removal as the Remove button here, and has no way to give anything.
 */
import type {
  ScreenShareAccessDevice,
  ScreenShareGrant,
  ScreenShareTakenBackBy,
} from "@specweave-studio/contracts";

import { viewerName } from "./screenShareViewerName.logic.ts";
import type { ScreenShareStore } from "./ScreenShareStore.ts";

export interface ScreenShareHostAccess {
  readonly list: () => ReadonlyArray<ScreenShareAccessDevice>;
  /** True once the grants are gone from this machine's file. */
  readonly takeBack: (thumbprint: string, by: ScreenShareTakenBackBy) => boolean;
}

export const screenShareHostAccess = (
  store: Pick<
    ScreenShareStore,
    "grants" | "controlGrants" | "hasGrant" | "hasControlGrant" | "hasUnlockGrant" | "hasLoginGrant"
  >,
  takeBack: ScreenShareHostAccess["takeBack"],
): ScreenShareHostAccess => ({
  takeBack,
  list: () => {
    const devices = new Map<string, ScreenShareGrant>();
    for (const grant of [...store.grants, ...store.controlGrants])
      devices.set(grant.thumbprint, grant);
    return [...devices.values()].map((grant) => ({
      thumbprint: grant.thumbprint,
      label: viewerName(grant).slice(0, 512),
      shortId: grant.shortId,
      grants: {
        view: store.hasGrant(grant.thumbprint),
        control: store.hasControlGrant(grant.thumbprint),
        unlock: store.hasUnlockGrant(grant.thumbprint),
        login: store.hasLoginGrant(grant.thumbprint),
      },
    }));
  },
});
