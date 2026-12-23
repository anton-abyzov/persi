/**
 * Usage by provider account (2005): the email address, or the CLI login, the
 * Claude, Codex or Copilot work was done with, across providers. One address
 * used with two providers is one group. Every account key lands in exactly
 * one group, so grouping never changes a total: keys that name nobody
 * (credentials, instances, unknown) share the unattributed group.
 *
 * @module usageProviderAccounts
 */
import { usageAccountKeyName } from "./usageAccountKey.ts";

/** The provider account a usage account key names; null when it names none. */
export function providerAccountOf(accountKey: string): string | null {
  return usageAccountKeyName(accountKey)?.trim().toLowerCase() || null;
}

/**
 * A filter on provider accounts: null keeps everything, a string keeps that
 * account, and `unattributed` keeps the keys that name no account.
 */
export type ProviderAccountFilter = null | { readonly account: string | null };

export function keepsProviderAccount(filter: ProviderAccountFilter, accountKey: string): boolean {
  return filter === null || filter.account === providerAccountOf(accountKey);
}

export interface ProviderAccountGroup<T> {
  /** Null for the unattributed group, which sorts last. */
  readonly account: string | null;
  readonly items: readonly T[];
}

/** Items grouped by the provider account their key names, in the order first seen. */
export function groupByProviderAccount<T>(
  items: readonly T[],
  accountKeyOf: (item: T) => string,
): readonly ProviderAccountGroup<T>[] {
  const groups = new Map<string | null, T[]>();
  for (const item of items) {
    const account = providerAccountOf(accountKeyOf(item));
    const list = groups.get(account) ?? [];
    list.push(item);
    groups.set(account, list);
  }
  return [...groups]
    .map(([account, list]) => ({ account, items: list }))
    .sort((a, b) => (a.account === null ? 1 : 0) - (b.account === null ? 1 : 0));
}
