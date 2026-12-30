/**
 * What workers on other machines ask the person, as the app's always-mounted
 * reader (appRemoteWorkerLaunchers) last read it from every checkout's
 * followers. The alerts for them read it here, without a poll of their own.
 *
 * @module remoteAskAlerts
 */
import {
  remoteAskAlerts,
  type AttentionMember,
  type RemoteAskAlert,
} from "@specweave-studio/client-runtime/state/projectAttention";
import { useEffect, useSyncExternalStore } from "react";

const NONE: readonly RemoteAskAlert[] = [];
let current: readonly RemoteAskAlert[] = NONE;
const listeners = new Set<() => void>();

const keyOf = (ask: RemoteAskAlert) => `${ask.environmentId}\u0000${ask.threadId}`;

/**
 * The asks after a new reading. One that its followers no longer report is
 * over; one whose project cannot be read just now stays, and raises nothing new.
 */
export function nextRemoteAskAlerts(
  previous: readonly RemoteAskAlert[],
  members: readonly AttentionMember[],
): readonly RemoteAskAlert[] {
  const before = new Map(previous.map((ask) => [keyOf(ask), ask]));
  // An unnamed ask is told apart by since when it waits. Its row can be written
  // again while it waits, so it keeps the time it was first seen with.
  const next = remoteAskAlerts(members).map((ask) => {
    const prior = before.get(keyOf(ask));
    return ask.action === null && prior?.action === null ? { ...ask, since: prior.since } : ask;
  });
  const reported = new Set(next.map(keyOf));
  const unread = new Set(
    members
      .filter((member) => member.freshness !== "live" || member.remoteWorkersComplete === false)
      .map((member) => `${member.environmentId}\u0000${member.projectId}`),
  );
  for (const ask of previous)
    if (
      !reported.has(keyOf(ask)) &&
      unread.has(`${ask.launchedIn.environmentId}\u0000${ask.launchedIn.projectId}`)
    )
      next.push({ ...ask, certain: false });
  return next.length === 0 ? NONE : next;
}

export function publishRemoteAskAlerts(members: readonly AttentionMember[]): void {
  const next = nextRemoteAskAlerts(current, members);
  if (JSON.stringify(next) === JSON.stringify(current)) return;
  current = next;
  for (const listener of listeners) listener();
}

/** Publishes these members' remote asks whenever their reading changes. */
export function usePublishRemoteAskAlerts(members: readonly AttentionMember[]): void {
  useEffect(() => publishRemoteAskAlerts(members), [members]);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useRemoteAskAlerts(): readonly RemoteAskAlert[] {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => NONE,
  );
}

export function __resetRemoteAskAlertsForTests(): void {
  current = NONE;
}
