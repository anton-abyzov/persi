import { ACCOUNT_SWITCH_KEYBINDING_COMMANDS } from "@specweave-studio/contracts";
import { UserRoundPlusIcon } from "lucide-react";

import { getAccountSwitcher, useAccountSwitcherState } from "../../cloud/accountSwitcher";
import { useTx } from "../../i18n";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "../CommandPalette.logic";
import { addAccount, switchToAccount } from "./accountSwitchActions";
import { AccountAvatar, accountLabel } from "./AccountSwitcherMenu";

/** "Switch to <name>" for each other account, and "Add account" (2005, AC-07). */
export function useAccountPaletteItems(): ReadonlyArray<CommandPaletteActionItem> {
  const tx = useTx();
  const state = useAccountSwitcherState();
  if (getAccountSwitcher() === null) return [];
  const items: Array<CommandPaletteActionItem> = state.accounts.flatMap((account, index) => {
    if (account.current) return [];
    const name = accountLabel(account);
    const shortcutCommand = ACCOUNT_SWITCH_KEYBINDING_COMMANDS[index];
    return [
      {
        kind: "action" as const,
        value: `action:account-switch:${account.id}`,
        searchTerms: ["switch account", "account", name, ...(account.email ? [account.email] : [])],
        title: tx("Switch to {name}", { name }),
        icon: <AccountAvatar name={name} imageUrl={account.imageUrl} className="size-4" />,
        ...(shortcutCommand === undefined ? {} : { shortcutCommand }),
        run: async () => switchToAccount(account.id),
      },
    ];
  });
  if (state.canAdd) {
    items.push({
      kind: "action",
      value: "action:account-add",
      searchTerms: ["add account", "account", "sign in", "another account", "switch account"],
      title: tx("Add account"),
      icon: <UserRoundPlusIcon className={ITEM_ICON_CLASS} />,
      run: async () => addAccount(),
    });
  }
  return items;
}
