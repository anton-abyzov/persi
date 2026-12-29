import { useClerk } from "@clerk/react";
import {
  type ConnectSignInOrigin,
  forgetConnectSignInStarted,
  markConnectSignInStarted,
  readConnectSignInStartedNote,
} from "../../cloud/connectSignInStarted";
import { isElectron } from "../../env";
import { accountSignInProps, resolveClerkSignInProps } from "./authRedirect";
import { settleStaleSignIn } from "./settleStaleSignIn";

// One open at a time in this window, whichever button asked: a second press
// while the first settles would read the note the first is about to write and
// count an old attempt as recent.
let opening = false;

export function useStudioConnectAuthPrompt() {
  const clerk = useClerk();
  const open = async (
    origin: ConnectSignInOrigin,
    renewing?: string,
    account: { readonly email?: string | null; readonly chooseAccount?: boolean } = {},
  ) => {
    if (opening) return;
    opening = true;
    try {
      // A sign-in this window began in the last 15 minutes, whose return from
      // the browser may have been lost. Never for a renew: renewing one account
      // must not create another.
      const prior = readConnectSignInStartedNote();
      const recent = prior !== null && prior.origin !== "renew" && origin !== "renew";
      // Signing in through another site reloads this window; the note says a sign-in was under way.
      const mark = () => markConnectSignInStarted(origin, Date.now(), renewing);
      const outcome = await settleStaleSignIn(clerk, { recent, beforeSignIn: mark });
      // A finished sign-up is signed in already; the modal would refuse to open.
      if (outcome === "signed-up") return;
      if (outcome === "stuck") {
        // The old attempt is still there: no note at all (neither the earlier
        // one nor one written before a failed finish), so the next press never
        // counts it as recent.
        forgetConnectSignInStarted(origin);
        if (prior !== null) forgetConnectSignInStarted(prior.origin);
      } else {
        mark();
      }
      clerk.openSignIn(
        accountSignInProps(resolveClerkSignInProps(window.location.href, isElectron), account),
      );
    } finally {
      opening = false;
    }
  };
  return {
    authPrompt: null,
    // Takes no argument: it is passed to buttons as their click handler.
    openAuthPrompt: () => void open("app"),
    /** For the first-run setup, which links this machine in its own step. */
    openSetupAuthPrompt: () => void open("setup"),
    /** For Sign in again now, after its sign-out (1417): the account being renewed. */
    openRenewAuthPrompt: (accountId: string) => void open("renew", accountId),
    /**
     * For another Persi account (2005): a switch fills in its address, "Add
     * account" asks the provider to show its account chooser.
     */
    openAccountAuthPrompt: (account: {
      readonly email?: string | null;
      readonly chooseAccount?: boolean;
    }) => void open("app", undefined, account),
  };
}
