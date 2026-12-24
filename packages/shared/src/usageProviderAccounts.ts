/**
 * Usage by provider account (2005): the email address, or the CLI login, the
 * Claude, Codex or Copilot work was done with, across providers. One address
 * used with two providers is one group. Every account key lands in exactly
 * one group, so grouping never changes a total: keys that name nobody
 * (credentials, instances, unknown) share the unattributed group.
 *
 * @module usageProviderAccounts
 */
import type { UsageBucket } from "@specweave-studio/contracts";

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

/** A usage bucket's own figures, without the account split. */
export type UsageBucketFigures = Omit<UsageBucket, "account" | "accounts">;

/**
 * A summary bucket's parts by provider account (null: unattributed). They add up
 * to the bucket. A bucket that carries no split, from a server that predates it
 * or with nothing named, is one unattributed part.
 */
export function bucketAccountParts(
  bucket: UsageBucket,
): readonly { readonly account: string | null; readonly bucket: UsageBucketFigures }[] {
  const { account, accounts, ...figures } = bucket;
  if (accounts !== undefined && accounts.length > 0) {
    const where = {
      day: bucket.day,
      ...(bucket.hourStart === undefined ? {} : { hourStart: bucket.hourStart }),
      provider: bucket.provider,
      model: bucket.model,
      ...(bucket.sourcePath === undefined ? {} : { sourcePath: bucket.sourcePath }),
    };
    return accounts.map(({ account: named, ...part }) => ({
      account: named ?? null,
      bucket: { ...where, ...part },
    }));
  }
  return [{ account: account ?? null, bucket: figures }];
}

/** The part of a bucket that ran on the filter's account; null when none did. */
export function narrowBucketToProviderAccount(
  bucket: UsageBucket,
  filter: ProviderAccountFilter,
): UsageBucketFigures | null {
  if (filter === null) return bucket;
  return bucketAccountParts(bucket).find((part) => part.account === filter.account)?.bucket ?? null;
}
