import { createFileRoute } from "@tanstack/react-router";

import { Jarvis2PreviewCard } from "../components/settings/Jarvis2PreviewCard";
import { LiveAgentSettings } from "../components/settings/LiveAgentSettings";
import { liveAgentSettingsOpenHere } from "../components/settings/liveAgentBridge";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { isThisMachineTarget } from "../connection/desktopLocal";
import { isElectron } from "../env";

function SettingsJarvisRoute() {
  const { environment } = useSettingsScope();
  // A remote selection must never read or configure the local desktop bridge. A PC opens it only
  // with the Windows build switch; with it off this page shows the setup note, as before.
  const onThisMac =
    isElectron &&
    liveAgentSettingsOpenHere() &&
    environment?.entry.target._tag === "PrimaryConnectionTarget" &&
    isThisMachineTarget(environment.entry);
  return (
    <SettingsPageContainer>
      <LiveAgentSettings onThisMac={onThisMac} />
      <Jarvis2PreviewCard onThisMac={onThisMac} />
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/settings/jarvis")({ component: SettingsJarvisRoute });
