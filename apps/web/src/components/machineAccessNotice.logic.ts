import type {
  StudioFleetMachine,
  StudioFleetSnapshot,
  StudioFleetWorkerAskReceived,
} from "@specweave-studio/contracts/studioFleet";

import { fleetWorkersView } from "../studio/fleetWorkers";

/** The one thing about work between machines that waits on the person at this one (2089). */
export type MachineAccessNews =
  | { readonly kind: "asked"; readonly ask: StudioFleetWorkerAskReceived }
  | {
      readonly kind: "ending" | "ended";
      readonly machine: StudioFleetMachine;
      readonly expiresAt: string;
      /** This machine's own key there still works for it: Extend needs nobody else. */
      readonly canExtend: boolean;
      readonly canAsk: boolean;
      /** Not now is kept under this, so the next end is news again. */
      readonly key: string;
    };

/** Access that ran out longer ago than this is no longer news. */
const ENDED_NEWS_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A request from another machine comes first; then access of this one that ends within
 * a week, or just ended, and does not renew. Nothing for an ask already sent: the card
 * in Settings > Machines follows it.
 */
export function machineAccessNews(
  snapshot: StudioFleetSnapshot | null,
  hidden: ReadonlySet<string>,
  now: number,
): MachineAccessNews | null {
  const asks = snapshot?.workerAsks;
  if (!snapshot || !asks) return null;
  const ask = asks.received.find((entry) => !hidden.has(entry.id));
  if (ask) return { kind: "asked", ask };
  for (const machine of snapshot.machines) {
    const { workers } = machine;
    if (!workers?.expiresAt) continue;
    if (workers.status !== "expiring" && workers.status !== "expired") continue;
    // A renewal that failed is tried again by itself; only its end is news.
    if (workers.status === "expiring" && workers.renewable) continue;
    if (now - Date.parse(workers.expiresAt) > ENDED_NEWS_MS) continue;
    if (asks.sent.some((sent) => sent.environmentId === machine.environmentId)) continue;
    const key = `${machine.environmentId}:${workers.status}:${workers.expiresAt}`;
    if (hidden.has(key)) continue;
    return {
      kind: workers.status === "expired" ? "ended" : "ending",
      machine,
      expiresAt: workers.expiresAt,
      canExtend:
        workers.status === "expiring" &&
        !fleetWorkersView(workers, machine.pairingConfigured).changeCodeNeeded,
      canAsk: asks.canAsk.includes(machine.environmentId),
      key,
    };
  }
  return null;
}
