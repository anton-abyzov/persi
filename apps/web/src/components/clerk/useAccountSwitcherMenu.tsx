import { useAtomValue } from "@effect/atom-react";
import { ACCOUNT_SWITCH_KEYBINDING_COMMANDS } from "@specweave-studio/contracts";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import {
  getAccountSwitcher,
  type SwitcherAccount,
  useAccountSwitcherState,
} from "../../cloud/accountSwitcher";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../../keybindings";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { type AccountMenuSwitcher, RemoveAccountDialog } from "../account/AccountSwitcherMenu";
import {
  addAccount,
  reportFailure,
  switchToAccount,
  useAccountSwitchPending,
} from "../account/accountSwitchActions";

/**
 * The account menu's switcher (2005): the rows, Cmd/Ctrl+Alt+1 to 5, and the
 * question before an account leaves the list. Null without a switcher, as in
 * a desktop build that holds one account.
 */
export function useAccountSwitcherMenu(): {
  readonly switcher: AccountMenuSwitcher | null;
  readonly dialogs: ReactNode;
} {
  const accountSwitcher = getAccountSwitcher();
  const state = useAccountSwitcherState();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const [removing, setRemoving] = useState<SwitcherAccount | null>(null);
  const pending = useAccountSwitchPending();

  useEffect(() => {
    if (accountSwitcher === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const command = resolveShortcutCommand(event, keybindings);
      const index = ACCOUNT_SWITCH_KEYBINDING_COMMANDS.indexOf(
        command as (typeof ACCOUNT_SWITCH_KEYBINDING_COMMANDS)[number],
      );
      // With one account the keys stay free for whatever else uses them.
      if (index < 0 || accountSwitcher.getState().accounts.length < 2) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      const target = accountSwitcher.getState().accounts[index];
      if (target !== undefined && !target.current) switchToAccount(target.id);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [accountSwitcher, keybindings]);

  const shortcuts = useMemo(
    () =>
      ACCOUNT_SWITCH_KEYBINDING_COMMANDS.map((command) =>
        shortcutLabelForCommand(keybindings, command),
      ),
    [keybindings],
  );
  const confirmRemove = useCallback(
    (account: SwitcherAccount) => {
      setRemoving(null);
      void accountSwitcher?.remove(account.id).catch(reportFailure);
    },
    [accountSwitcher],
  );

  if (accountSwitcher === null) return { switcher: null, dialogs: null };
  return {
    switcher: {
      state,
      shortcuts,
      onSwitch: switchToAccount,
      onAdd: addAccount,
      onRemove: setRemoving,
      onSignOutAll: () => void accountSwitcher.signOutAll().catch(reportFailure),
      pending,
    },
    dialogs: (
      <RemoveAccountDialog
        account={removing}
        browser={accountSwitcher.kind === "browser"}
        onCancel={() => setRemoving(null)}
        onConfirm={confirmRemove}
      />
    ),
  };
}
