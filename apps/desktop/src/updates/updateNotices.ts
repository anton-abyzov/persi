import * as Context from "effect/Context";
import * as Electron from "electron";

/** A system notification about a release of the app. */
export interface DesktopUpdateNotice {
  readonly kind: "available" | "downloaded";
  readonly version: string;
  readonly title: string;
  readonly body: string;
}

/** Posts `notice`; `onClick` runs when the person clicks it. */
export type DesktopUpdateNoticePoster = (notice: DesktopUpdateNotice, onClick: () => void) => void;

// A notification Electron garbage-collects no longer reports its click, so
// each one stays referenced until it is clicked, closed or refused.
const keptNotifications = new Set<Electron.Notification>();

/**
 * Posts one system notification and keeps it until its click can no longer come.
 * `onFailed` hears why the system did not show it, when the system says so.
 */
export const postKeptNotification = (
  options: { readonly title: string; readonly body: string; readonly silent?: boolean },
  onClick: () => void,
  onFailed?: (error: string) => void,
): void => {
  if (typeof Electron.Notification?.isSupported !== "function") return;
  if (!Electron.Notification.isSupported()) return;
  const notification = new Electron.Notification(options);
  keptNotifications.add(notification);
  notification.on("click", () => {
    keptNotifications.delete(notification);
    onClick();
  });
  notification.on("close", () => keptNotifications.delete(notification));
  notification.on("failed", (_event, error) => {
    keptNotifications.delete(notification);
    onFailed?.(error);
  });
  notification.show();
};

const postNativeUpdateNotice: DesktopUpdateNoticePoster = (notice, onClick) =>
  postKeptNotification({ title: notice.title, body: notice.body }, onClick);

/** How update notices reach the system; tests replace it. */
export const DesktopUpdateNotifier = Context.Reference<DesktopUpdateNoticePoster>(
  "@specweave-studio/desktop/updates/DesktopUpdateNotifier",
  { defaultValue: () => postNativeUpdateNotice },
);

export function describeUpdateNotice(
  kind: DesktopUpdateNotice["kind"],
  version: string,
  downloadsAutomatically: boolean,
): DesktopUpdateNotice {
  if (kind === "downloaded") {
    return {
      kind,
      version,
      title: `Persi ${version} is ready to install`,
      body: "Restart the app to update. Click to open Settings.",
    };
  }
  return {
    kind,
    version,
    title: `Persi ${version} is available`,
    body: downloadsAutomatically
      ? "It is downloading in the background. Click to open Settings."
      : "Click to open Settings and download it.",
  };
}
