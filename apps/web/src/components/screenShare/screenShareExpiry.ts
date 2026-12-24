import type { ScreenViewerModel } from "./screenViewer.logic";
import { screenViewerUnlockExpiry } from "./screenViewerLock.logic";

// A dated observation for this device only, never an authorization decision.
const key = (environment: string, device: string) =>
  "screenShare.expiry." + JSON.stringify([environment, device]);

export function expiryObserver(environment: string) {
  let device: string | undefined;
  let previous: number | null | undefined;
  return {
    identify(thumbprint: string) {
      device = thumbprint;
    },
    observe(model: ScreenViewerModel, now: number) {
      if (!device || !model.installedApp) return;
      const phase = model.phase;
      const removed =
        phase.kind === "ended" &&
        phase.end.kind === "reason" &&
        ["grant_removed", "device_removed", "denied", "off"].includes(phase.end.reason);
      if (!removed && phase.kind !== "live") return;
      const until = screenViewerUnlockExpiry(model, now)?.until ?? null;
      if (until === previous) return;
      previous = until;
      try {
        if (until === null) localStorage.removeItem(key(environment, device));
        else
          localStorage.setItem(key(environment, device), JSON.stringify({ until, checked: now }));
      } catch {
        /* Private storage may be unavailable. The view still works. */
      }
    },
  };
}

export function readExpiry(environment: string, device: string, now: number) {
  try {
    const raw = localStorage.getItem(key(environment, device));
    if (!raw) return null;
    const { until, checked } = JSON.parse(raw);
    if (
      !Number.isSafeInteger(checked) ||
      !Number.isSafeInteger(until) ||
      checked <= 0 ||
      checked > now ||
      until <= now ||
      until > 8.64e15
    )
      return null;
    return { until: Number(until), checked: Number(checked), warn: until - now < 7 * 86_400_000 };
  } catch {
    return null;
  }
}
