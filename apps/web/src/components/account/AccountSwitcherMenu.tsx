import { CheckIcon, LogOutIcon, PlusIcon, UserRoundMinusIcon } from "lucide-react";
import { useState } from "react";

import type { AccountSwitcherState, SwitcherAccount } from "../../cloud/accountSwitcher";
import { txNow, useTx } from "../../i18n";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import {
  MenuGroup,
  MenuGroupLabel,
  MenuHint,
  MenuItem,
  MenuSeparator,
  MenuShortcut,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
} from "../ui/menu";
import { accountInitial } from "./signInAddress";

/** What the account menu needs to list and switch accounts (2005). */
export interface AccountMenuSwitcher {
  readonly state: AccountSwitcherState;
  /** The `account.switch.N` shortcut labels, first account first. */
  readonly shortcuts: ReadonlyArray<string | null>;
  readonly onSwitch: (accountId: string) => void;
  readonly onAdd: () => void;
  readonly onRemove: (account: SwitcherAccount) => void;
  readonly onSignOutAll: () => void;
}

export function accountLabel(account: Pick<SwitcherAccount, "name" | "email">): string {
  return account.name ?? account.email ?? txNow("Persi account");
}

/** The account's picture, or its initial while there is none or it does not load. */
export function AccountAvatar({
  name,
  imageUrl,
  className,
}: {
  readonly name: string;
  readonly imageUrl: string | null;
  readonly className?: string;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const showImage = imageUrl !== null && failed !== imageUrl;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-6 shrink-0 items-center justify-center overflow-hidden rounded-full bg-sidebar-control-surface font-medium text-2xs text-sidebar-foreground ring-1 ring-sidebar-border",
        className,
      )}
    >
      {showImage ? (
        <img
          alt=""
          className="size-full object-cover"
          draggable={false}
          referrerPolicy="no-referrer"
          src={imageUrl}
          onError={() => setFailed(imageUrl)}
        />
      ) : (
        accountInitial(name)
      )}
    </span>
  );
}

/** The other account the one-click switch opens: the next one down the list. */
export function nextAccount(state: AccountSwitcherState): SwitcherAccount | null {
  if (state.accounts.length < 2) return null;
  const index = state.accounts.findIndex((account) => account.current);
  return state.accounts[(index + 1) % state.accounts.length] ?? null;
}

/** The accounts on top of the account menu, as Instagram lists them. */
export function AccountSwitcherRows({ switcher }: { readonly switcher: AccountMenuSwitcher }) {
  const tx = useTx();
  const { state } = switcher;
  if (state.accounts.length === 0 && !state.canAdd) return null;
  return (
    <>
      <MenuGroup data-account-rows>
        <MenuGroupLabel>{tx("Accounts")}</MenuGroupLabel>
        {state.accounts.map((account, index) => {
          const label = accountLabel(account);
          const needsSignIn = !account.signedIn && !state.switchSignsIn;
          return (
            <MenuItem
              key={account.id}
              data-account-row={account.id}
              aria-current={account.current ? "true" : undefined}
              className="min-h-10 sm:min-h-10"
              onClick={account.current ? undefined : () => switcher.onSwitch(account.id)}
            >
              <AccountAvatar name={label} imageUrl={account.imageUrl} className="size-7" />
              <span className="flex min-w-0 flex-1 flex-col py-0.5">
                <span className="truncate font-medium">{label}</span>
                {account.email !== null && account.email !== label ? (
                  <span className="truncate text-muted-foreground text-xs">{account.email}</span>
                ) : null}
                {needsSignIn ? (
                  <span className="truncate font-medium text-warning-foreground text-xs">
                    {tx("Needs sign-in")}
                  </span>
                ) : null}
              </span>
              {account.unread !== undefined && account.unread > 0 && !account.current ? (
                <span
                  className="rounded-full bg-gold-fill px-1.5 font-medium text-2xs text-gold-fill-foreground"
                  aria-label={tx("{count} unread", { count: account.unread })}
                >
                  {account.unread}
                </span>
              ) : null}
              {account.current ? (
                <CheckIcon aria-label={tx("Current account")} className="text-gold" />
              ) : switcher.shortcuts[index] ? (
                <MenuShortcut>{switcher.shortcuts[index]}</MenuShortcut>
              ) : null}
            </MenuItem>
          );
        })}
        {state.canAdd ? (
          <MenuItem onClick={switcher.onAdd} data-account-add>
            <PlusIcon />
            {tx("Add account")}
          </MenuItem>
        ) : (
          <MenuHint>{tx("Up to five accounts. Remove one to add another.")}</MenuHint>
        )}
      </MenuGroup>
      <MenuSeparator />
    </>
  );
}

/** "Remove an account" and "Sign out of all accounts", beside Sign out. */
export function AccountSwitcherSignOutRows({
  switcher,
}: {
  readonly switcher: AccountMenuSwitcher;
}) {
  const tx = useTx();
  const { accounts } = switcher.state;
  if (accounts.length === 0) return null;
  return (
    <>
      <MenuSub>
        <MenuSubTrigger>
          <UserRoundMinusIcon />
          {tx("Remove an account")}
        </MenuSubTrigger>
        <MenuSubPopup>
          {accounts.map((account) => (
            <MenuItem key={account.id} onClick={() => switcher.onRemove(account)}>
              <AccountAvatar
                name={accountLabel(account)}
                imageUrl={account.imageUrl}
                className="size-5"
              />
              <span className="truncate">{accountLabel(account)}</span>
            </MenuItem>
          ))}
        </MenuSubPopup>
      </MenuSub>
      {accounts.length > 1 ? (
        <MenuItem onClick={switcher.onSignOutAll} data-account-sign-out-all>
          <LogOutIcon />
          {tx("Sign out of all accounts")}
        </MenuItem>
      ) : null}
    </>
  );
}

/** Asks before an account leaves the list, and says that its local data stays. */
export function RemoveAccountDialog({
  account,
  browser,
  onCancel,
  onConfirm,
}: {
  readonly account: SwitcherAccount | null;
  /** In a browser the data is this browser's saved machines and drafts. */
  readonly browser: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: (account: SwitcherAccount) => void;
}) {
  const tx = useTx();
  const name = account === null ? "" : accountLabel(account);
  return (
    <AlertDialog open={account !== null} onOpenChange={(open) => (open ? undefined : onCancel())}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{tx("Remove {name} from this list?", { name })}</AlertDialogTitle>
          <AlertDialogDescription>
            {browser
              ? tx(
                  "{name} signs out and leaves the account list. Its saved machines and drafts stay in this browser, and adding the account again shows them.",
                  { name },
                )
              : tx(
                  "{name} signs out and leaves the account list. Its local workspace stays on this computer, and adding the account again opens it.",
                  { name },
                )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>{tx("Cancel")}</AlertDialogClose>
          <Button
            variant="destructive"
            onClick={() => (account === null ? undefined : onConfirm(account))}
          >
            {tx("Remove")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
