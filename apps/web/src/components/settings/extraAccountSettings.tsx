import { useAccountSwitcherState } from "../../cloud/accountSwitcher";
import { useTx } from "../../i18n";
import { isWindowsPlatform } from "../../lib/utils";
import { SettingsRow } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";

/**
 * Settings that exist once per computer (2005). Tailscale Serve and the WSL backend belong
 * to the first account in the desktop app; an extra account's window says so instead of
 * offering controls the app ignores there.
 */
export function useIsExtraAccount(): boolean {
  return useAccountSwitcherState().extraAccount === true;
}

/** In place of a control only the first account has: Tailscale HTTPS, opening at sign-in. */
export function FirstAccountNote() {
  const tx = useTx();
  return (
    <span data-extra-account-note className="text-xs text-muted-foreground">
      {tx("Set up in the first account on this computer")}
    </span>
  );
}

/** In place of the command-line tool's Install and Remove in an extra account. */
export function ExtraAccountCommandLineNote() {
  const tx = useTx();
  return (
    <p data-extra-account-note className="text-sm text-muted-foreground">
      {tx("Set up in the first account on this computer")}
    </p>
  );
}

/** The WSL backend row of an extra account: only on Windows, where WSL exists. */
export function ExtraAccountWslRow() {
  if (typeof navigator === "undefined" || !isWindowsPlatform(navigator.platform)) return null;
  // A string description is translated by the row.
  return (
    <SettingsRow
      {...searchableSetting("wsl-backend")}
      data-extra-account-note
      description="The WSL backend runs in the first account on this computer. Switch to it to change this."
    />
  );
}
