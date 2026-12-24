import type {
  DesktopOpenAtLoginAction,
  DesktopOpenAtLoginState,
} from "@specweave-studio/contracts";
import { useCallback, useEffect, useState } from "react";

import { useTx } from "../../i18n";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { isMacPlatform } from "../../lib/utils";
import { FirstAccountNote, useIsExtraAccount } from "./extraAccountSettings";
import { SettingsRow } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";

const DESCRIPTION =
  "Persi starts when you sign in to this Mac, so threads, routines and remote access come back after a restart.";
const STATUS: Partial<Record<DesktopOpenAtLoginState, string>> = {
  "needs-approval": "macOS is blocking this. Allow Persi in Login Items.",
  failed: "macOS did not add Persi to Login Items. Try again, or add Persi there yourself.",
  "not-installed": "Move Persi to the Applications folder first.",
};

/** Opens Persi at sign-in on this Mac. Shows what macOS reports, not what was last asked. */
export function OpenAtLoginRow() {
  const tx = useTx();
  const extraAccount = useIsExtraAccount();
  const [state, setState] = useState<DesktopOpenAtLoginState | null>(null);
  const [pending, setPending] = useState(false);
  const run = useCallback(async (action: DesktopOpenAtLoginAction) => {
    try {
      setState((await window.desktopBridge?.openAtLogin?.(action)) ?? null);
    } catch {
      setState((current) => (action === "read" ? current : "failed"));
    }
  }, []);
  useEffect(() => {
    if (extraAccount) return;
    const read = () => void run("read");
    read();
    // Back from System Settings, where the answer may have changed.
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, [run, extraAccount]);
  // One login item opens the app for every account; the first account owns it.
  if (extraAccount) {
    return isMacPlatform(navigator.platform) ? (
      <SettingsRow
        {...searchableSetting("open-at-login")}
        description={DESCRIPTION}
        control={<FirstAccountNote />}
      />
    ) : null;
  }
  if (state === null) return null;
  const status = STATUS[state];
  return (
    <SettingsRow
      {...searchableSetting("open-at-login")}
      description={DESCRIPTION}
      status={status === undefined ? undefined : tx(status)}
      control={
        <div className="flex items-center gap-2">
          {state === "needs-approval" || state === "failed" ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => void window.desktopBridge?.openSystemSettings?.("login-items")}
            >
              {tx("Open Login Items")}
            </Button>
          ) : null}
          <Switch
            checked={state === "on"}
            disabled={pending || state === "not-installed"}
            onCheckedChange={(checked) => {
              setPending(true);
              void run(checked ? "on" : "off").finally(() => setPending(false));
            }}
            aria-label={tx("Open Persi when you sign in")}
          />
        </div>
      }
    />
  );
}
