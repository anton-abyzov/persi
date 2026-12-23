import { useAuth, useClerk, useSession, useUser } from "@clerk/react";
import { ManagedRelay, setManagedRelaySession } from "@specweave-studio/client-runtime/relay";
import {
  reportAtomCommandResult,
  settleAsyncResult,
  settlePromise,
} from "@specweave-studio/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { RelayManagedTunnelPolicy } from "@specweave-studio/contracts/relay";

import { resolveClerkSignOutRedirectUrl } from "../components/clerk/authRedirect";
import { tabAccountIsCurrent } from "../connection/accountNamespace";
import { environmentCatalog } from "../connection/catalog";
import { isElectron } from "../env";
import { runtime } from "../lib/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useAtomCommand } from "../state/use-atom-command";
import { getAccountSwitcher, setAccountSession } from "./accountSwitcher";
import { setConnectAccountState } from "./connectAccountState";
import {
  readClaimedConnectAccount,
  setClaimedConnectAccount,
  setClaimRefusal,
  useClaimedConnectAccount,
} from "./connectAccountClaim";
import {
  clearConnectSessionRecord,
  keepsConnectMachinesAtSignOut,
  keptConnectMachinesBelongToAnother,
  readConnectSessionRecord,
  writeConnectSessionRecord,
} from "./connectSessionRecord";
import { ConnectRenewResume } from "./ConnectRenewResume";
import { useHomeLinkOwner } from "./homeLinkOwner";
import { LegacyMachineOwnersUpgrade } from "./LegacyMachineOwnersUpgrade";
import { legacyDataOwner } from "./legacyMachineOwners";
import { ConnectRouteReconciler } from "./ConnectRouteReconciler";
import { ConnectSessionGuard } from "./ConnectSessionGuard";
import { CloudEnvironmentLinkDriver } from "./CloudEnvironmentLinkDriver";
import { resolveRelayClerkTokenOptions } from "./publicConfig";
import { ManagedTunnelPolicyContext } from "./managedTunnelPolicy";

export function deactivateManagedRelayAuthentication(): void {
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateManagedRelayAuthentication(
  accountId: string,
  readClerkToken: () => Promise<string | null>,
): void {
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken,
  });
}

/** Signs this window's Clerk session out. Account cleanup runs only for a claimed account. */
function signOutHere(clerk: ReturnType<typeof useClerk>): Promise<void> {
  return clerk.signOut({
    redirectUrl: resolveClerkSignOutRedirectUrl(window.location.href, isElectron),
  });
}

/**
 * Claim before use (2005, AC-05): the signed-in user is offered to this
 * window's account entry, and only an `ok` for that same user lets anything
 * use the Clerk token. Any other answer signs the window out again; the
 * window's own data is left alone.
 */
function useAccountClaim(signedInUser: string | null) {
  const { user } = useUser();
  const clerk = useClerk();
  const loaded = user != null && user.id === signedInUser;
  const name = loaded ? (user.fullName ?? null) : null;
  const email = loaded ? (user.primaryEmailAddress?.emailAddress ?? null) : null;
  const imageUrl = loaded && user.hasImage ? user.imageUrl : null;
  const linkOwner = useHomeLinkOwner();
  useEffect(() => {
    if (signedInUser === null) {
      setClaimedConnectAccount(null);
      return;
    }
    if (readClaimedConnectAccount() === signedInUser) return;
    setClaimedConnectAccount(null);
    const switcher = getAccountSwitcher();
    // An older desktop build holds one account: nothing to ask.
    if (switcher === null) {
      setClaimedConnectAccount(signedInUser);
      return;
    }
    if (!loaded) return;
    // `main`'s older data: 1434's record, else the session record, else the
    // home's Connect link, which the claim waits for. A browser decides alone.
    const previousOwner = switcher.kind === "browser" ? null : (legacyDataOwner() ?? linkOwner);
    if (previousOwner === undefined) return;
    let cancelled = false;
    const profile = { userId: signedInUser, name, email, imageUrl };
    void switcher.claim(profile, previousOwner).then(
      (claim) => {
        if (cancelled) return;
        if (claim.status === "ok") {
          setClaimRefusal(null);
          setClaimedConnectAccount(signedInUser);
          return;
        }
        if (claim.status === "moving") return;
        if (claim.status === "elsewhere") {
          const known = switcher.getState().accounts.find((item) => item.id === claim.accountId);
          setClaimRefusal({
            kind: "elsewhere",
            accountId: claim.accountId,
            name: known?.name ?? profile.name,
            email: known?.email ?? profile.email,
          });
        } else if (claim.status === "separate") {
          setClaimRefusal({ kind: "separate", email: profile.email });
        }
        void signOutHere(clerk).catch(() => undefined);
      },
      () => {
        // Unanswered: the window stays unclaimed, so nothing uses the token.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [clerk, email, imageUrl, linkOwner, loaded, name, signedInUser]);

  // The Clerk half of the switcher, and sign-outs other windows ask for.
  useEffect(() => {
    setAccountSession({ signOut: () => signOutHere(clerk) });
    const unsubscribe = getAccountSwitcher()?.onSignOut(
      () => void signOutHere(clerk).catch(() => undefined),
    );
    return () => {
      unsubscribe?.();
      setAccountSession(null);
    };
  }, [clerk]);
}

export function ManagedRelayAuthProvider({ children }: { readonly children: ReactNode }) {
  const {
    getToken,
    isLoaded,
    isSignedIn,
    userId: clerkUserId,
  } = useAuth({
    treatPendingAsSignedOut: false,
  });
  const { session } = useSession();
  const signedInUser = isLoaded && isSignedIn && clerkUserId ? clerkUserId : null;
  useAccountClaim(signedInUser);
  const claimed = useClaimedConnectAccount();
  // Until this window accepted the account, it is neither signed in nor out.
  const pendingClaim = signedInUser !== null && claimed !== signedInUser;
  const userId = pendingClaim ? null : clerkUserId;
  const sessionExpireAt = session?.expireAt?.getTime() ?? null;
  const [accountPolicy, setAccountPolicy] = useState<{
    accountId: string;
    policy: RelayManagedTunnelPolicy | null;
  } | null>(null);
  // Clerk replaces getToken as the session refreshes; the policy belongs to the
  // account, so a new function must not refetch it.
  const getTokenRef = useRef(getToken);
  useEffect(() => {
    getTokenRef.current = getToken;
  }, [getToken]);
  useEffect(() => {
    let cancelled = false;
    setAccountPolicy(null);
    if (isLoaded && isSignedIn && userId && !pendingClaim) {
      void (async () => {
        try {
          const clerkToken = await getTokenRef.current(resolveRelayClerkTokenOptions());
          if (!clerkToken || cancelled) return;
          const policy = await runtime.runPromise(
            ManagedRelay.ManagedRelayClient.pipe(
              Effect.flatMap((client) => client.getManagedTunnelPolicy({ clerkToken })),
            ),
          );
          if (!cancelled) setAccountPolicy({ accountId: userId, policy });
        } catch {
          // Unknown policy is not a finite cap or an unlimited entitlement.
        }
      })();
    }
    return () => {
      cancelled = true;
    };
  }, [isLoaded, isSignedIn, pendingClaim, userId]);
  const removeRelayEnvironments = useAtomCommand(environmentCatalog.removeRelayEnvironments, {
    reportFailure: false,
    reportDefect: false,
  });
  const observedAccountRef = useRef<string | null | undefined>(undefined);
  const accountTransitionRef = useRef<Promise<void> | null>(null);

  useEffect(() => {
    if (!isLoaded) {
      // Not settled yet: a refusal now is never read as a sign-out (1417).
      setConnectAccountState("unknown");
      return;
    }
    if (pendingClaim) {
      // Settled, not signed out: a sign-out of an account never accepted here
      // runs no cleanup (findings 10 and 15).
      setConnectAccountState("unknown");
      deactivateManagedRelayAuthentication();
      observedAccountRef.current = null;
      return;
    }

    let cancelled = false;
    const previousAccount = observedAccountRef.current;
    const nextAccount = isSignedIn && userId ? userId : null;
    observedAccountRef.current = nextAccount;

    // `keepMachines` after an expiry or a renew (AC-16): the token cache still
    // resets, but the machines reached through Connect stay, to say "Needs sign-in".
    const queueAccountCleanup = (options?: { readonly keepMachines?: boolean }) => {
      const keepMachines = options?.keepMachines === true;
      if (!keepMachines) clearConnectSessionRecord();
      const previousTransition = accountTransitionRef.current ?? Promise.resolve();
      accountTransitionRef.current = previousTransition.then(async () => {
        const results = await Promise.all([
          keepMachines ? Promise.resolve(null) : removeRelayEnvironments(),
          settleAsyncResult(() =>
            runtime.runPromiseExit(
              ManagedRelay.ManagedRelayClient.pipe(
                Effect.flatMap((client) => client.resetTokenCache),
              ),
            ),
          ),
        ]);
        for (const result of results) {
          if (result !== null) reportAtomCommandResult(result, { label: "cloud account cleanup" });
        }
      });
      return accountTransitionRef.current;
    };

    if (!isSignedIn || !userId) {
      setConnectAccountState("signed-out");
      deactivateManagedRelayAuthentication();
      if (typeof previousAccount === "string") getAccountSwitcher()?.signedOut();
      // A tab about to reload into another account leaves this one's data alone.
      if (previousAccount !== null && tabAccountIsCurrent()) {
        void queueAccountCleanup({
          keepMachines: keepsConnectMachinesAtSignOut(
            readConnectSessionRecord(),
            Date.now(),
            previousAccount !== undefined,
          ),
        });
      }
    } else {
      setConnectAccountState("signed-in");
      const tokenProvider = () => getToken(resolveRelayClerkTokenOptions());
      const activateSession = () => {
        if (!cancelled) {
          activateManagedRelayAuthentication(userId, tokenProvider);
        }
      };
      const activateAfterTransition = (transition: Promise<void>) => {
        void (async () => {
          const result = await settlePromise(async () => {
            await transition;
            activateSession();
          });
          reportAtomCommandResult(result, { label: "cloud account activation" });
        })();
      };
      const switchedAccount =
        previousAccount !== undefined && previousAccount !== null && previousAccount !== userId;
      // Machines kept after another account's sign-in ran out go before this one starts.
      if (
        switchedAccount ||
        keptConnectMachinesBelongToAnother(readConnectSessionRecord(), userId)
      ) {
        deactivateManagedRelayAuthentication();
        activateAfterTransition(queueAccountCleanup());
      } else {
        activateAfterTransition(accountTransitionRef.current ?? Promise.resolve());
      }
    }
    return () => {
      cancelled = true;
    };
  }, [getToken, isLoaded, isSignedIn, pendingClaim, removeRelayEnvironments, userId]);

  // After the account effect, which reads the previous record first.
  useEffect(() => {
    if (!isLoaded || !isSignedIn || !userId || sessionExpireAt === null) return;
    if (!tabAccountIsCurrent()) return;
    const record = readConnectSessionRecord();
    if (
      record?.accountId === userId &&
      record.expireAt === sessionExpireAt &&
      record.renewStartedAt === undefined
    )
      return;
    writeConnectSessionRecord({ accountId: userId, expireAt: sessionExpireAt });
  }, [isLoaded, isSignedIn, sessionExpireAt, userId]);

  useEffect(
    () => () => {
      deactivateManagedRelayAuthentication();
      // A remounted provider settles again before anything says "Needs sign-in".
      setConnectAccountState("unknown");
    },
    [],
  );

  return (
    <ManagedTunnelPolicyContext
      value={
        isSignedIn && userId && accountPolicy?.accountId === userId ? accountPolicy.policy : null
      }
    >
      {children}
      {isLoaded && isSignedIn && userId ? <LegacyMachineOwnersUpgrade account={userId} /> : null}
      {isLoaded && isSignedIn && userId ? <ConnectRouteReconciler key={userId} /> : null}
      {isLoaded && isSignedIn && userId ? <ConnectSessionGuard key={`guard-${userId}`} /> : null}
      {isLoaded && isSignedIn && userId ? (
        <CloudEnvironmentLinkDriver key={`cloud-${userId}`} />
      ) : null}
      {isLoaded && !isSignedIn ? <ConnectRenewResume /> : null}
    </ManagedTunnelPolicyContext>
  );
}
