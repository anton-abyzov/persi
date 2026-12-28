/**
 * Another machine's screen sharing readiness (1519), read once per machine however many parts of
 * its card show it (2081): the screen line of an open card and the screen button of a folded one.
 */
import type { EnvironmentId } from "@specweave-studio/contracts";
import { createContext, useCallback, useSyncExternalStore } from "react";

import { useEnvironments } from "../../state/environments";
import { readMachineReadiness } from "./screenShareBrowser";
import type { MachineReadinessAnswer } from "./screenShareReadiness.logic";

/** How often a machine is read again while the page is visible. */
const READ_EVERY_MS = 30_000;

/** Opens the card around it at its screen line. `MachineRow` provides it to its header. */
export const OpenScreenLine = createContext<() => void>(() => {});

interface Reading {
  /** Undefined while the first read is under way. */
  readonly answer: MachineReadinessAnswer | undefined;
  /** When `answer` was read, in epoch milliseconds; 0 before the first. */
  readonly readAt: number;
}
const NOT_READ: Reading = { answer: undefined, readAt: 0 };

interface Poll {
  reading: Reading;
  readonly listeners: Set<() => void>;
  /** Reads at once, also when a read is under way: that one may be from before an ask. */
  readonly readAgain: () => void;
  readonly stop: () => void;
}
/** The machines read now. One leaves with the last component that shows it. */
const polls = new Map<EnvironmentId, Poll>();

function startPoll(environmentId: EnvironmentId): Poll {
  let gone = false;
  let reading = false;
  let refused = false;
  let again = false;
  /** `timed`: the timer. A device that machine refused is read again only when the window comes back. */
  const refresh = (timed = false) => {
    // One read at a time, so a slow older answer never replaces a newer one.
    if (gone || reading || (timed && refused) || document.visibilityState !== "visible") return;
    reading = true;
    void readMachineReadiness(environmentId)
      .catch((): MachineReadinessAnswer => "unreachable")
      .then((answer) => {
        reading = false;
        if (gone) return;
        // Not on that machine's approved list: no polling, but approving it there shows on return.
        refused = answer === "refused";
        poll.reading = { answer, readAt: Date.now() };
        for (const listener of poll.listeners) listener();
        if (again) {
          again = false;
          refresh();
        }
      });
  };
  const back = () => refresh();
  const timer = setInterval(() => refresh(true), READ_EVERY_MS);
  // Back from System Settings or another app: read at once.
  window.addEventListener("focus", back);
  document.addEventListener("visibilitychange", back);
  const poll: Poll = {
    reading: NOT_READ,
    listeners: new Set(),
    readAgain: () => {
      if (reading) again = true;
      else refresh();
    },
    stop: () => {
      gone = true;
      clearInterval(timer);
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", back);
    },
  };
  refresh();
  return poll;
}

function subscribe(environmentId: EnvironmentId, listener: () => void): () => void {
  const poll = polls.get(environmentId) ?? startPoll(environmentId);
  polls.set(environmentId, poll);
  poll.listeners.add(listener);
  return () => {
    poll.listeners.delete(listener);
    if (poll.listeners.size > 0) return;
    poll.stop();
    polls.delete(environmentId);
  };
}

const ignore = () => () => {};
const notRead = () => NOT_READ;

export interface MachineReadinessRead extends Reading {
  /** Whether this window is connected to the machine. It is read only then. */
  readonly connected: boolean;
  /** Reads at once, for right after a reminder was answered. */
  readonly refresh: () => void;
}

export function useMachineReadiness(
  environmentId: EnvironmentId,
  /** `enabled`: false for a machine that does not say it can share its screen, which is not asked. */
  { enabled }: { readonly enabled: boolean },
): MachineReadinessRead {
  const { environments } = useEnvironments();
  const connected =
    environments.find((item) => item.environmentId === environmentId)?.connection?.phase ===
    "connected";
  const active = enabled && connected;
  const watch = useCallback(
    (listener: () => void) => subscribe(environmentId, listener),
    [environmentId],
  );
  const { answer, readAt } = useSyncExternalStore(
    active ? watch : ignore,
    active ? () => polls.get(environmentId)?.reading ?? NOT_READ : notRead,
    notRead,
  );
  const refresh = useCallback(() => polls.get(environmentId)?.readAgain(), [environmentId]);
  return { connected, answer, readAt, refresh };
}
