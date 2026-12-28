import type { DesktopJarvis2Bridge } from "@specweave-studio/contracts";
import type { ReactNode } from "react";

import { useTx } from "../../i18n";
import { Jarvis2PreviewCard } from "./Jarvis2PreviewCard";

/**
 * Settings > Persi Jarvis layout. On this Mac, Persi Jarvis (new) comes first and the classic
 * settings follow under a "Classic Persi Jarvis" heading (labels only; the classic component is
 * passed in untouched). Elsewhere, including a PC with the Windows build switch, the page shows
 * only the classic settings, exactly as before.
 */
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
  classic,
  bridgeOverride,
  clientPlatformOverride,
}: {
  readonly onThisMac: boolean;
  readonly classic: ReactNode;
  readonly bridgeOverride?: DesktopJarvis2Bridge;
  readonly clientPlatformOverride?: string;
}) {
  const tx = useTx();
  const platform = clientPlatformOverride ?? desktopClientPlatform();
  if (!onThisMac || platform !== "darwin") {
    // Off this Mac (Windows, Linux, the web client, a remote machine) the page renders exactly
    // what it rendered before Persi Jarvis (new): only the classic settings.
    return <>{classic}</>;
  }
  return (
    <>
      <Jarvis2PreviewCard onThisMac {...(bridgeOverride ? { bridgeOverride } : {})} />
      <div role="group" aria-label={tx("Classic Persi Jarvis")} className="flex min-w-0 flex-col gap-8">
        <h2 className="px-3 text-base font-semibold text-foreground sm:px-4">
          {tx("Classic Persi Jarvis")}
        </h2>
        {classic}
      </div>
    </>
  );
}
