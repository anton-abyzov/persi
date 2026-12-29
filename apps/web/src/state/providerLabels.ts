/**
 * What names each machine's providers and models on screen. Every model badge
 * reads this, and it keeps the same objects while only usage, sign-ins or check
 * times move, so a provider check does not render every thread row.
 *
 * @module providerLabels
 */
import type { EnvironmentId } from "@specweave-studio/contracts";
import * as Equal from "effect/Equal";
import { Atom } from "effect/reactivity";

import {
  deriveProviderEntriesByEnvironment,
  type ProviderInstanceEntry,
  type ProviderLabel,
} from "../providerInstances";
import { environmentServerConfigsAtom } from "./server";

type ProviderLabels = ReadonlyMap<string, ProviderLabel>;
const NO_ENTRIES: ReadonlyMap<string, ProviderInstanceEntry> = new Map();

const labelOf = (entry: ProviderInstanceEntry): ProviderLabel => ({
  instanceId: entry.instanceId,
  driverKind: entry.driverKind,
  displayName: entry.displayName,
  accentColor: entry.accentColor,
  acpRegistryAgentId: entry.acpRegistryAgentId,
  acpRegistryIconUrl: entry.acpRegistryIconUrl,
  openModelPreset: entry.openModelPreset,
  enabled: entry.enabled,
  models: entry.models.map(({ slug, name }) => ({ slug, name })),
});

/** Read through the map of known machines, so an unknown id opens no subscription. */
const machineConfigAtom = Atom.family((environmentId: string) =>
  Atom.make((get) => get(environmentServerConfigsAtom).get(environmentId as EnvironmentId) ?? null),
);

/** One machine's providers with their live status: changes with every check of that machine. */
export const providerEntriesAtom = Atom.family((environmentId: string) =>
  Atom.make((get): ReadonlyMap<string, ProviderInstanceEntry> => {
    const config = get(machineConfigAtom(environmentId));
    if (config === null) return NO_ENTRIES;
    const entries = deriveProviderEntriesByEnvironment([
      [environmentId, config.providers, config.settings],
    ]);
    return entries.get(environmentId) ?? NO_ENTRIES;
  }).pipe(Atom.withLabel(`web-provider-entries:${environmentId}`)),
);

/** One machine's labels: the same map until a name, a mark or a model list changes. */
export const machineLabelsAtom = Atom.family((environmentId: string) =>
  Atom.make(
    (get): ProviderLabels =>
      new Map(
        [...get(providerEntriesAtom(environmentId))].map(([id, entry]) => [id, labelOf(entry)]),
      ),
  ).pipe(
    // As lists: the order is the one the person sees.
    Atom.withEquality<ProviderLabels>((kept, next) => Equal.equals([...kept], [...next])),
    Atom.withLabel(`web-provider-labels:${environmentId}`),
  ),
);

export const providerLabelsAtom = Atom.make(
  (get): ReadonlyMap<string, ProviderLabels> =>
    new Map(
      [...get(environmentServerConfigsAtom).keys()].map((id) => [id, get(machineLabelsAtom(id))]),
    ),
).pipe(
  Atom.withEquality<ReadonlyMap<string, ProviderLabels>>(
    (kept, next) =>
      kept.size === next.size && [...next].every(([id, labels]) => kept.get(id) === labels),
  ),
  Atom.withLabel("web-provider-labels"),
);
