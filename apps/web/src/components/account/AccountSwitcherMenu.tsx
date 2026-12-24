import {
  CheckIcon,
  LogOutIcon,
  PlusIcon,
  UserRoundMinusIcon,
  UserRoundPlusIcon,
} from "lucide-react";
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
import { Spinner } from "../ui/spinner";
import { type AccountMark, accountMarks } from "./accountMenuModel";
import type { PendingAccountSwitch } from "./accountSwitchActions";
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
  /** The switch or "Add account" in flight; the menu shows it and takes no second click. */
  readonly pending?: PendingAccountSwitch | null;
}

export function accountLabel(account: Pick<SwitcherAccount, "name" | "email">): string {
  return account.name ?? account.email ?? txNow("Persi account");
}

/** Each listed account's avatar mark; empty with one account, which keeps its plain avatar. */
export function switcherMarks(state: AccountSwitcherState): ReadonlyMap<string, AccountMark> {
  return accountMarks(
    state.accounts.map((account) => ({ id: account.id, label: accountLabel(account) })),
  );
}

/** Threads with news in the other accounts, for the dot on the account button. */
export function otherAccountsUnread(state: AccountSwitcherState): number {
  return state.accounts.reduce(
    (sum, account) => (account.current ? sum : sum + Math.max(0, account.unread ?? 0)),
    0,
  );
}

/**
 * The account's picture, or its initial while there is none or it does not
 * load. With two accounts or more, `mark` gives each its own hue and, where
 * two start alike, two letters. `dot` is a gold dot for unread threads.
 */
export function AccountAvatar({
  name,
  imageUrl,
  className,
  mark,
  dot = false,
}: {
  readonly name: string;
  readonly imageUrl: string | null;
  readonly className?: string;
  readonly mark?: AccountMark | undefined;
  readonly dot?: boolean;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const showImage = imageUrl !== null && failed !== imageUrl;
  const initials = mark?.initials ?? accountInitial(name);
  const avatar = (
    <span
      aria-hidden="true"
      data-machine-color={mark?.color}
      data-account-initials={initials}
      className={cn(
        "flex size-6 shrink-0 items-center justify-center overflow-hidden rounded-full font-medium text-2xs ring-1",
        mark === undefined
          ? "bg-sidebar-control-surface text-sidebar-foreground ring-sidebar-border"
          : "bg-(--machine-surface) text-(--machine-text) ring-(--machine-edge)",
        initials.length > 1 ? "tracking-tighter" : null,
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
        initials
      )}
    </span>
  );
  if (!dot) return avatar;
  return (
    <span aria-hidden="true" className="relative inline-flex shrink-0">
      {avatar}
      <span
        data-account-unread-dot
        className="absolute -end-0.5 -top-0.5 size-2 rounded-full bg-gold ring-2 ring-sidebar"
      />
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
  const pending = switcher.pending ?? null;
  // One account needs no list: the header names it, and "Add account" waits beside Sign out.
  if (state.accounts.length < 2) return null;
  const marks = switcherMarks(state);
  return (
    <>
      <MenuGroup data-account-rows>
        <MenuGroupLabel>{tx("Accounts")}</MenuGroupLabel>
        {state.accounts.map((account, index) => {
          const label = accountLabel(account);
          const needsSignIn = !account.signedIn && !state.switchSignsIn;
          const opening = pending !== null && pending.accountId === account.id;
          const unread = account.unread !== undefined && account.unread > 0 && !account.current;
          return (
            <MenuItem
              key={account.id}
              data-account-row={account.id}
              aria-current={account.current ? "true" : undefined}
              aria-busy={opening ? "true" : undefined}
              className="min-h-10 sm:min-h-10"
              // The menu stays open on the account being opened, with its spinner, and takes
              // no second click; the window hides once the other one shows.
              closeOnClick={account.current}
              onClick={
                account.current
                  ? undefined
                  : () => (pending === null ? switcher.onSwitch(account.id) : undefined)
              }
            >
              <AccountAvatar
                name={label}
                imageUrl={account.imageUrl}
                mark={marks.get(account.id)}
                className="size-7"
              />
              <span className="flex min-w-0 flex-1 flex-col py-0.5">
                <span className="truncate font-medium" title={label}>
                  {label}
                </span>
                {account.email !== null && account.email !== label ? (
                  <span className="truncate text-muted-foreground text-xs" title={account.email}>
                    {account.email}
                  </span>
                ) : null}
                {opening ? (
                  <span className="truncate text-muted-foreground text-xs">{tx("Opening…")}</span>
                ) : needsSignIn ? (
                  <span className="truncate font-medium text-warning-foreground text-xs">
                    {tx("Needs sign-in")}
                  </span>
                ) : account.stopped === "crashed" ? (
                  <span
                    className="font-medium text-warning-foreground text-xs"
                    data-account-stopped
                  >
                    {tx("Stopped after closing unexpectedly. Choose it to try again.")}
                  </span>
                ) : null}
              </span>
              {unread ? (
                <span className="rounded-full bg-gold-fill px-1.5 font-medium text-2xs text-gold-fill-foreground">
                  <span aria-hidden="true">{account.unread}</span>
                  <span className="sr-only">{tx("{count} unread", { count: account.unread })}</span>
                </span>
              ) : null}
              {opening ? (
                <Spinner size="sm" tone="muted" />
              ) : account.current ? (
                <>
                  <CheckIcon aria-hidden="true" className="text-gold" />
                  <span className="sr-only">{tx("Current account")}</span>
                </>
              ) : switcher.shortcuts[index] ? (
                <MenuShortcut>{switcher.shortcuts[index]}</MenuShortcut>
              ) : null}
            </MenuItem>
          );
        })}
        {state.canAdd ? (
          <MenuItem
            onClick={pending === null ? switcher.onAdd : undefined}
            aria-busy={pending !== null && pending.accountId === null ? "true" : undefined}
            closeOnClick={false}
            data-account-add
          >
            {pending !== null && pending.accountId === null ? <Spinner /> : <PlusIcon />}
            {tx("Add account")}
          </MenuItem>
        ) : (
          <MenuHint>{tx("Up to five accounts. Remove one to add another.")}</MenuHint>
        )}
        {state.othersBlocked === "service-outdated" ? (
          <MenuHint data-account-service-outdated>
            {tx(
              "Other accounts open once the background service is updated: choose Update at the bottom of the sidebar.",
            )}
          </MenuHint>
        ) : null}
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
  const { accounts, canAdd } = switcher.state;
  const pending = switcher.pending ?? null;
  if (accounts.length < 2) {
    // With one account the menu looks as it did, plus this one row.
    return canAdd ? (
      <MenuItem
        onClick={pending === null ? switcher.onAdd : undefined}
        aria-busy={pending === null ? undefined : "true"}
        closeOnClick={false}
        data-account-add
      >
        {pending === null ? <UserRoundPlusIcon /> : <Spinner />}
        {tx("Add account")}
      </MenuItem>
    ) : null;
  }
  const marks = switcherMarks(switcher.state);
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
                mark={marks.get(account.id)}
                className="size-5"
              />
              <span className="truncate" title={account.email ?? undefined}>
                {accountLabel(account)}
              </span>
            </MenuItem>
          ))}
        </MenuSubPopup>
      </MenuSub>
      <MenuItem onClick={switcher.onSignOutAll} data-account-sign-out-all>
        <LogOutIcon />
        {tx("Sign out of all accounts")}
      </MenuItem>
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
                  "{name} signs out and leaves the account list. Its data stays in this browser: adding the account again brings back its saved machines and drafts.",
                  { name },
                )
              : account?.main === true
                ? tx(
                    "{name} signs out and leaves the account list. Its data stays on this computer: adding the account again brings back its chats, projects and settings.",
                    { name },
                  )
                : // Its process and server stop, and with them whatever it was doing.
                  tx(
                    "{name} signs out and leaves the account list, and work still running in it stops. Its data stays on this computer: adding the account again brings back its chats, projects and settings.",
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
