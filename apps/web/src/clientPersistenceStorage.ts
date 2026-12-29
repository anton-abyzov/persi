import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettings,
} from "@specweave-studio/contracts";

import { accountScopedName, tabUsesTodaysNames } from "./connection/accountNamespace";
import { getLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";

const CLIENT_SETTINGS_STORAGE_KEY = "studio:client-settings:v1";

/**
 * Settings that name one account's threads, projects, machines or first run
 * (2005, AC-08). A browser keeps them per account; the look, fonts and other
 * device preferences stay shared by every account in it.
 */
const ACCOUNT_SETTING_KEYS = [
  "onboardingCompletedAt",
  "onboardingMachineRole",
  "pendingModelReplacements",
  "projectCoordinatorMachines",
  "threadTimelineDetail",
  "machinePhoneStepDismissed",
  "machineSetupSnapshots",
  "sidebarProjectGroupingOverrides",
  "pullRequestMergeMethodOverrides",
  "quickAskMachine",
] as const satisfies ReadonlyArray<keyof ClientSettings>;

type AccountSettings = Pick<ClientSettings, (typeof ACCOUNT_SETTING_KEYS)[number]>;

function accountPart(settings: ClientSettings): AccountSettings {
  return Object.fromEntries(
    ACCOUNT_SETTING_KEYS.map((key) => [key, settings[key]]),
  ) as unknown as AccountSettings;
}

function hasWindow(): boolean {
  return typeof window !== "undefined";
}

export function readBrowserClientSettings(): ClientSettings | null {
  if (!hasWindow()) {
    return null;
  }

  const shared = getLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY, ClientSettingsSchema);
  // The account that used this browser first keeps everything under today's name.
  if (tabUsesTodaysNames) return shared;
  const own = getLocalStorageItem(
    accountScopedName(CLIENT_SETTINGS_STORAGE_KEY),
    ClientSettingsSchema,
  );
  if (shared === null) return own;
  return { ...shared, ...accountPart(own ?? DEFAULT_CLIENT_SETTINGS) };
}

export function writeBrowserClientSettings(settings: ClientSettings): void {
  if (!hasWindow()) {
    return;
  }

  if (tabUsesTodaysNames) {
    setLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY, settings, ClientSettingsSchema);
    return;
  }
  setLocalStorageItem(
    accountScopedName(CLIENT_SETTINGS_STORAGE_KEY),
    settings,
    ClientSettingsSchema,
  );
  // Today's name also holds the first account's own settings, which stay its own.
  let shared: ClientSettings | null;
  try {
    shared = getLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY, ClientSettingsSchema);
  } catch {
    // Unreadable (perhaps a newer version's): left as it is, as that account's tab leaves it.
    return;
  }
  setLocalStorageItem(
    CLIENT_SETTINGS_STORAGE_KEY,
    { ...settings, ...accountPart(shared ?? DEFAULT_CLIENT_SETTINGS) },
    ClientSettingsSchema,
  );
}
