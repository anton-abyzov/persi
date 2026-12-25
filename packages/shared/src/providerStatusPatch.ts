/**
 * A provider list said as its difference from the last one sent.
 *
 * A busy machine's list carries megabytes of skills, commands and models, and
 * most updates only move one check time. The server sends what changed; the
 * session that holds the last list puts the whole one back together, keeping
 * every unchanged provider and catalog as the same object.
 *
 * @module providerStatusPatch
 */
import {
  type ProviderInstanceId,
  type ServerConfigProviderStatusesPatchedPayload,
  type ServerConfigProviderStatusesPayload,
  type ServerProvider,
  ServerProviderCatalog,
  type ServerProviderChange,
} from "@specweave-studio/contracts";
import * as Equal from "effect/Equal";
import * as Struct from "effect/Struct";

const byInstance = (providers: readonly ServerProvider[]) =>
  new Map(providers.map((provider) => [provider.instanceId, provider]));

/** Leaves the named catalogs out; `models`, `skills` and `slashCommands` are required, so empty. */
function withoutCatalogs(
  provider: ServerProvider,
  kept: readonly ServerProviderCatalog[],
): ServerProvider {
  if (kept.length === 0) return provider;
  const { workspaceSnapshots, ...rest } = provider;
  return {
    ...rest,
    ...(kept.includes("models") ? { models: [] } : {}),
    ...(kept.includes("slashCommands") ? { slashCommands: [] } : {}),
    ...(kept.includes("skills") ? { skills: [] } : {}),
    ...(workspaceSnapshots === undefined || kept.includes("workspaceSnapshots")
      ? {}
      : { workspaceSnapshots }),
  };
}

/** What `next` changes in `sent`, or null when it cannot be said by instance. */
export function providerStatusesPatch(
  sent: readonly ServerProvider[],
  next: ServerConfigProviderStatusesPayload,
): ServerConfigProviderStatusesPatchedPayload | null {
  const previous = byInstance(sent);
  const order = next.providers.map((provider) => provider.instanceId);
  if (new Set(order).size !== order.length) return null;
  const unchanged: ProviderInstanceId[] = [];
  const changed: ServerProviderChange[] = [];
  for (const provider of next.providers) {
    const prior = previous.get(provider.instanceId);
    if (prior !== undefined && Equal.equals(prior, provider)) {
      unchanged.push(provider.instanceId);
      continue;
    }
    const kept =
      prior === undefined
        ? []
        : ServerProviderCatalog.literals.filter(
            (catalog) =>
              provider[catalog] !== undefined && Equal.equals(prior[catalog], provider[catalog]),
          );
    changed.push({ provider: withoutCatalogs(provider, kept), kept });
  }
  return {
    order,
    unchanged,
    changed,
    ...(next.teamRules === undefined ? {} : { teamRules: next.teamRules }),
  };
}

/**
 * Providers whose change keeps catalogs `current` never got. A client drops a
 * provider it cannot read, and the change that makes it readable again still
 * leaves out every catalog the server sent before.
 */
export function providersMissingCatalogs(
  current: readonly ServerProvider[],
  patch: ServerConfigProviderStatusesPatchedPayload,
): readonly ProviderInstanceId[] {
  const held = new Set(current.map((provider) => provider.instanceId));
  return patch.changed.flatMap(({ provider: { instanceId }, kept }) =>
    kept.length > 0 && !held.has(instanceId) ? [instanceId] : [],
  );
}

/** The whole list `patch` stands for, on the list it was made against. */
export function applyProviderStatusesPatch(
  current: readonly ServerProvider[],
  patch: ServerConfigProviderStatusesPatchedPayload,
): ServerConfigProviderStatusesPayload {
  const previous = byInstance(current);
  const unchanged = new Set(patch.unchanged);
  const changed = new Map(patch.changed.map((change) => [change.provider.instanceId, change]));
  const providers = patch.order.flatMap((instanceId): ServerProvider[] => {
    const prior = previous.get(instanceId);
    const change = changed.get(instanceId);
    if (change === undefined)
      return prior !== undefined && unchanged.has(instanceId) ? [prior] : [];
    if (change.kept.length === 0) return [change.provider];
    if (prior === undefined) return [];
    return [{ ...change.provider, ...Struct.pick(prior, change.kept) }];
  });
  return { providers, ...(patch.teamRules === undefined ? {} : { teamRules: patch.teamRules }) };
}
