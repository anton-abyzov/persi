import { getAccountSwitcher, useAccountSwitcherState } from "../../cloud/accountSwitcher";
import { useTx } from "../../i18n";
import { addAccount, switchToAccount } from "./accountSwitchActions";
import { Button } from "../ui/button";
import { accountLabel } from "./AccountSwitcherMenu";

/**
 * Under "This machine belongs to another Persi account" (1736, 2005): the
 * account the machine is linked to, when it is on the list, opens with one
 * click; otherwise it can be added beside this one. A browser knows each
 * remembered account's user id; the desktop list does not, and adding an
 * account that is already there opens it instead.
 */
export function AnotherAccountActions({
  linkedUserId,
}: {
  /** The account the machine is linked to, from its link state. */
  readonly linkedUserId: string | null;
}) {
  const tx = useTx();
  const state = useAccountSwitcherState();
  const switcher = getAccountSwitcher();
  if (switcher === null) return null;
  const linked =
    switcher.kind === "browser" && linkedUserId
      ? state.accounts.find((account) => account.id === linkedUserId && !account.current)
      : undefined;
  if (linked === undefined && !state.canAdd) return null;
  return (
    <div className="flex flex-wrap gap-2 pt-1" data-another-account-actions>
      {linked !== undefined ? (
        <Button size="sm" onClick={() => switchToAccount(linked.id)}>
          {tx("Switch to {name}", { name: accountLabel(linked) })}
        </Button>
      ) : (
        <Button size="sm" variant="outline" onClick={addAccount}>
          {tx("Add that account")}
        </Button>
      )}
    </div>
  );
}
