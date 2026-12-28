import type { EnvironmentId, ScopedThreadRef } from "@specweave-studio/contracts";
import { useCallback, useEffect, useMemo, useState } from "react";

import { useEnvironments } from "../state/environments";
import {
  type ThreadRouteLookup,
  askMachineForThread,
  lookUpThreadRoute,
} from "./threadRouteLookup";
import { useUnreachableHosts } from "./unreachableHosts";

export type ThreadRouteLookupState = ThreadRouteLookup | { readonly kind: "pending" };

const PENDING: ThreadRouteLookupState = { kind: "pending" };

/**
 * Asks the route's machine, then the other connected ones, for a thread this
 * window's list has no entry for. `ref` is null while no lookup is wanted. It
 * asks again when a machine connects, and on `retry`. A thread it found stays
 * found through a reconnect, and a route machine that is still connecting is
 * waited for, never reported as silent.
 */
export function useThreadRouteLookup(
  ref: ScopedThreadRef | null,
  /** The route's machine is connected and its list is current; otherwise it is not asked. */
  routeMachineLive: boolean,
): {
  readonly lookup: ThreadRouteLookupState;
  readonly retry: () => void;
  /** Counts `retry` presses, so a page can start its wait over. */
  readonly attempt: number;
} {
  const { environments } = useEnvironments({ providers: false });
  const unreachableHosts = useUnreachableHosts();
  const routeEnvironmentId = ref?.environmentId ?? null;
  const others = useMemo(() => {
    const reachable: EnvironmentId[] = [];
    const unreachable: EnvironmentId[] = [];
    for (const environment of environments) {
      if (environment.environmentId === routeEnvironmentId) continue;
      if (
        environment.connection.phase === "connected" &&
        !unreachableHosts.has(environment.environmentId)
      )
        reachable.push(environment.environmentId);
      else unreachable.push(environment.environmentId);
    }
    return { reachable: reachable.toSorted(), unreachable: unreachable.toSorted() };
  }, [environments, routeEnvironmentId, unreachableHosts]);
  const threadKey = ref === null ? null : `${ref.environmentId}:${ref.threadId}`;
  const reachableKey = others.reachable.join("\n");
  const unreachableKey = others.unreachable.join("\n");
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    readonly threadKey: string;
    readonly lookup: ThreadRouteLookup;
  } | null>(null);

  // The page is shared by every thread route: an answer kept for a thread that was
  // left would be served, or skip the asking, when the route comes back to it.
  if (result !== null && result.threadKey !== threadKey) setResult(null);
  const found = result !== null && result.threadKey === threadKey && result.lookup.kind === "here";
  useEffect(() => {
    if (ref === null || threadKey === null || found) return;
    let cancelled = false;
    void lookUpThreadRoute({
      environmentId: ref.environmentId,
      threadId: ref.threadId,
      reachable: reachableKey === "" ? [] : (reachableKey.split("\n") as EnvironmentId[]),
      unreachable: unreachableKey === "" ? [] : (unreachableKey.split("\n") as EnvironmentId[]),
      ask: (environmentId, threadId) =>
        environmentId === ref.environmentId && !routeMachineLive
          ? Promise.resolve({ kind: "unavailable" as const })
          : askMachineForThread(environmentId, threadId),
    }).then((lookup) => {
      if (cancelled) return;
      // Its machine was not asked yet: only another machine's own answer counts.
      if (!routeMachineLive && lookup.kind !== "elsewhere" && lookup.kind !== "deleted")
        setResult(null);
      else setResult({ threadKey, lookup });
    });
    return () => {
      cancelled = true;
    };
    // `ref` is rebuilt each render; its key carries its identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadKey, reachableKey, unreachableKey, routeMachineLive, attempt, found]);

  const retry = useCallback(() => {
    setResult(null);
    setAttempt((value) => value + 1);
  }, []);
  // An answer for another thread is not this thread's; one for this thread stays while it is asked again.
  const lookup = threadKey !== null && result?.threadKey === threadKey ? result.lookup : PENDING;
  return { lookup, retry, attempt };
}
