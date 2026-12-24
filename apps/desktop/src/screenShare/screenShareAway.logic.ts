// @effect-diagnostics globalDate:off -- Parse stored timestamps only.
import {
  SCREEN_SHARE_GRANT_IDLE_MS,
  type ScreenShareViewerDevice,
  type ScreenShareControlWhy,
} from "@specweave-studio/contracts";
import type { ScreenShareStore } from "./ScreenShareStore.ts";

type Grants = Pick<ScreenShareStore, "grants" | "controlGrants" | "unlockGrants">;
type Viewer = Pick<ScreenShareViewerDevice, "thumbprint" | "kind" | "linked">;

export function awayFields(store: Grants, device: Viewer, available: boolean) {
  const expiry = (list: readonly { thumbprint: string; lastUsedAt: string }[]) => {
    const grant = list.find((g) => g.thumbprint === device.thumbprint);
    return grant ? Date.parse(grant.lastUsedAt) + SCREEN_SHARE_GRANT_IDLE_MS : undefined;
  };
  const viewEndsAt = expiry(store.grants);
  const controlEndsAt = expiry(store.controlGrants);
  const unlockEndsAt = expiry(store.unlockGrants);
  const lockScreenWhy: "not_app" | "not_linked" | "no_control_grant" | "no_unlock_grant" =
    device.kind !== "connect"
      ? "not_app"
      : !device.linked
        ? "not_linked"
        : !controlEndsAt
          ? "no_control_grant"
          : "no_unlock_grant";
  return {
    ...(available ? { lockScreenWhy } : {}),
    ...(viewEndsAt !== undefined ? { viewEndsAt } : {}),
    ...(controlEndsAt !== undefined ? { controlEndsAt } : {}),
    ...(unlockEndsAt !== undefined ? { unlockEndsAt } : {}),
  } as const;
}

export function lockedRefusal(
  relocking: boolean,
  mode: "off" | "on" | "available",
  hard: boolean,
): ScreenShareControlWhy {
  if (relocking) return "relock_pending";
  if (hard) return "hard_lock";
  if (mode === "off") return "helper_blocked";
  return mode === "available" ? "locked_no_grant" : "not_opted_in";
}

/** Only the host's authenticated device record can vouch for a linked app. */
export function renewOnView(
  store: ScreenShareStore,
  device: Viewer,
  viewedAt: number,
  after: (ms: number, task: () => void) => unknown,
  changed: () => void,
) {
  if (
    device.kind !== "connect" ||
    device.linked !== true ||
    !store.hasControlGrant(device.thumbprint)
  )
    return;
  after(0, () => {
    if (store.touchDeviceGrants(device.thumbprint, viewedAt)) changed();
  });
}
