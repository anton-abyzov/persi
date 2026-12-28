import type { DesktopJarvis2Bridge } from "@specweave-studio/contracts";
import type { ReactNode } from "react";

import { Jarvis2PreviewCard } from "./Jarvis2PreviewCard";

/** Only a local Mac shows both versions. Never read the other controller remotely. */
function desktopClientPlatform(): string | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const read = window.desktopBridge?.getClientPlatform;
    return typeof read === "function" ? read() : undefined;
  } catch {
    return undefined;
  }
}

export function JarvisSettingsSections({
  onThisMac,
  renderClassic,
  bridgeOverride,
  clientPlatformOverride,
}: {
  readonly onThisMac: boolean;
  readonly renderClassic: (alongsideJarvis2: boolean) => ReactNode;
  readonly bridgeOverride?: DesktopJarvis2Bridge;
  readonly clientPlatformOverride?: string;
}) {
  const platform = clientPlatformOverride ?? desktopClientPlatform();
  const showBoth = onThisMac && platform === "darwin";
  return (
    <>
      {showBoth ? (
        <Jarvis2PreviewCard onThisMac {...(bridgeOverride ? { bridgeOverride } : {})} />
      ) : null}
      {renderClassic(showBoth)}
    </>
  );
}
