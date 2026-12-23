import { AuthRelayReadScope } from "@specweave-studio/contracts";
import { useEffect, useState } from "react";

import { usePrimaryEnvironmentId } from "../state/environments";
import { type EnvironmentScopeAccess, useEnvironmentScopeAccess } from "../state/session";
import { usePrimaryCloudLinkState } from "./primaryCloudLinkState";

/** How long a claim waits for the home's link before it goes without it. */
export const HOME_LINK_WAIT_MS = 10_000;

/** Undefined while the home's server has not answered yet. */
export type HomeLinkOwner = string | null | undefined;

/**
 * The account the home's Connect link names, the last owner of `main`'s data
 * from before 2005 (Approach 5): after the 1434 record and the session record,
 * which a sign-out clears. Null when there is no home, no link, no access, or
 * the server does not answer.
 */
export function homeLinkOwner(input: {
  readonly hasHome: boolean;
  readonly access: EnvironmentScopeAccess;
  readonly link: { readonly linked: boolean; readonly cloudUserId?: string | null } | null;
  readonly failed: boolean;
  readonly timedOut: boolean;
}): HomeLinkOwner {
  if (!input.hasHome || input.access === "denied" || input.access === "signed-out") return null;
  if (input.link !== null) return input.link.linked ? (input.link.cloudUserId ?? null) : null;
  if (input.failed || input.timedOut) return null;
  return undefined;
}

export function useHomeLinkOwner(): HomeLinkOwner {
  const link = usePrimaryCloudLinkState();
  const access = useEnvironmentScopeAccess(usePrimaryEnvironmentId(), AuthRelayReadScope);
  const [timedOut, setTimedOut] = useState(false);
  const owner = homeLinkOwner({
    hasHome: link.target !== null,
    access,
    link: link.data,
    failed: link.error !== null,
    timedOut,
  });
  const waiting = owner === undefined;
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setTimedOut(true), HOME_LINK_WAIT_MS);
    return () => clearTimeout(timer);
  }, [waiting]);
  return owner;
}
