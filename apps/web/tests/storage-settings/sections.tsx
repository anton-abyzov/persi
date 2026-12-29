// Page sections that are not about cleanup settings or the freed total: a heading and one row
// each, so the screenshot shows where they sit without reading any machine.
import { SettingsRow, SettingsSection } from "../../src/components/settings/settingsLayout";

export const ActiveThreadCapSetting = () => (
  <SettingsRow title="Active chat limit" description="(stand-in)" />
);
export const InactiveThreadArchiveSetting = () => (
  <SettingsRow title="Archive inactive chats" description="(stand-in)" />
);
export const StorageReclaimSection = () => (
  <SettingsSection id="storage-reclaim" title="Reclaim space">
    <SettingsRow title="Reclaim space" description="(stand-in: the Reclaim section)" />
  </SettingsSection>
);
export const StorageCleanupPlanSection = () => (
  <SettingsSection id="storage-cleanup-plan" title="What cleanup would remove">
    <SettingsRow title="Check now" description="(stand-in: the cleanup plan section)" />
  </SettingsSection>
);
