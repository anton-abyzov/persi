import { useAuth } from "@clerk/react";
import { ArrowLeftIcon, LogInIcon, UserRoundPlusIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import { getAccountSwitcher, useAccountSwitcherState } from "../../cloud/accountSwitcher";
import { setClaimRefusal, useClaimRefusal } from "../../cloud/connectAccountClaim";
import { readBrowserAccounts, tabAccount } from "../../connection/accountNamespace";
import { useTx } from "../../i18n";
import { accountLabel } from "../account/AccountSwitcherMenu";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import {
  addAccount,
  switchToAccount,
  useAccountSwitchPending,
} from "../account/accountSwitchActions";
import { useStudioConnectAuthPrompt } from "./useStudioConnectAuthPrompt";

/**
 * A window opened by "Add account" (2005): straight into a sign-in, with the
 * provider's account chooser, and a way back to the account it came from.
 */
export function AddingAccountScreen({
  browser,
  backName,
  onSignIn,
  onBack,
}: {
  readonly browser: boolean;
  readonly backName: string | null;
  readonly onSignIn: () => void;
  readonly onBack: (() => void) | null;
}) {
  const tx = useTx();
  // "Back" opens the other window, which can take a few seconds the first time.
  const pending = useAccountSwitchPending();
  return (
    <div
      className="fixed inset-0 z-[120] flex items-center justify-center bg-background p-6"
      data-adding-account
    >
      <div className="flex w-full max-w-sm flex-col items-center gap-4 text-center">
        <span className="flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <UserRoundPlusIcon className="size-6" />
        </span>
        <h1 className="font-semibold text-xl text-foreground">{tx("Add a Persi account")}</h1>
        <p className="text-muted-foreground text-sm">
          {browser
            ? tx(
                "Sign in with the account to add. This browser keeps each account's machines and drafts apart.",
              )
            : tx(
                "Sign in with the account to add. It gets its own window and local workspace on this computer, and your other accounts stay signed in.",
              )}
        </p>
        <div className="flex w-full flex-col gap-2">
          <Button onClick={onSignIn}>
            <LogInIcon />
            {tx("Sign in")}
          </Button>
          {onBack !== null ? (
            <Button variant="ghost" onClick={onBack} disabled={pending !== null}>
              {pending !== null ? <Spinner /> : <ArrowLeftIcon />}
              {pending !== null
                ? tx("Opening {name}…", { name: backName ?? tx("Persi account") })
                : backName === null
                  ? tx("Back")
                  : tx("Back to {name}", { name: backName })}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** Says why this window signed out the account that just signed in, and what to do (AC-05). */
function ClaimRefusalNotice() {
  const tx = useTx();
  const refusal = useClaimRefusal();
  const close = () => setClaimRefusal(null);
  const email = refusal?.email ?? tx("This account");
  // A browser's refusal is about its list, which "Add account" cannot change.
  const browserReason = refusal?.kind === "separate" ? (refusal.reason ?? null) : null;
  return (
    <AlertDialog open={refusal !== null} onOpenChange={(open) => (open ? undefined : close())}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {refusal?.kind === "elsewhere"
              ? tx("{email} is already on this computer", { email })
              : browserReason !== null
                ? tx("Could not add an account")
                : tx("{email} is a separate Persi account", { email })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {refusal?.kind === "elsewhere"
              ? tx(
                  "This window belongs to another account, so it signed {email} out again. That account has a window of its own.",
                  { email },
                )
              : browserReason === "full"
                ? tx("Up to five accounts. Remove one to add another.")
                : browserReason === "unsaved"
                  ? tx(
                      "This browser could not save its list of accounts, so it signed {email} out again. Allow this site to store data, then sign in again.",
                      { email },
                    )
                  : tx(
                      "This window belongs to another account, so it signed {email} out again. Add it as an account of its own to use it, with its own local workspace.",
                      { email },
                    )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            {tx("Stay here")}
          </AlertDialogClose>
          {refusal?.kind === "elsewhere" ? (
            <Button
              className="min-w-0 max-w-full"
              onClick={() => {
                close();
                switchToAccount(refusal.accountId);
              }}
            >
              <span className="truncate">
                {tx("Switch to {name}", {
                  name: accountLabel({ name: refusal.name, email: refusal.email }),
                })}
              </span>
            </Button>
          ) : browserReason !== null ? null : (
            <Button
              className="min-w-0 max-w-full"
              title={tx("Add {email} as its own account", { email })}
              onClick={() => {
                close();
                addAccount();
              }}
            >
              <span className="truncate">{tx("Add {email} as its own account", { email })}</span>
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

/**
 * The sign-ins the account switcher leads to, inside the Clerk provider: the
 * "Add account" screen, a browser switch's sign-in with the address filled in,
 * and the notice after this window refused an account.
 */
export function AccountSignInFlows() {
  const { isLoaded, isSignedIn } = useAuth();
  const state = useAccountSwitcherState();
  const { openAccountAuthPrompt } = useStudioConnectAuthPrompt();
  const switcher = getAccountSwitcher();
  const browser = switcher?.kind === "browser";
  const signedOut = isLoaded && isSignedIn !== true;
  const prompted = useRef(false);

  // A browser switch reloaded into this account's data and signed the other one out.
  const switchEmail = (() => {
    if (!browser || tabAccount === null) return null;
    const record = readBrowserAccounts();
    if (record.signInAs !== tabAccount) return null;
    return record.accounts.find((account) => account.userId === tabAccount)?.email ?? "";
  })();

  useEffect(() => {
    if (!signedOut || prompted.current) return;
    if (state.adding) {
      prompted.current = true;
      openAccountAuthPrompt({ chooseAccount: true });
    } else if (switchEmail !== null) {
      prompted.current = true;
      openAccountAuthPrompt({ email: switchEmail });
    }
  }, [openAccountAuthPrompt, signedOut, state.adding, switchEmail]);

  const back = state.returnTo;
  const backAccount =
    back === null ? null : (state.accounts.find((account) => account.id === back) ?? null);
  return (
    <>
      {state.adding ? (
        <AddingAccountScreen
          browser={browser}
          backName={backAccount === null ? null : accountLabel(backAccount)}
          onSignIn={() => openAccountAuthPrompt({ chooseAccount: true })}
          onBack={back === null ? null : () => switchToAccount(back)}
        />
      ) : null}
      <ClaimRefusalNotice />
    </>
  );
}
