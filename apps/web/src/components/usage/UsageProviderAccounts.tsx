/**
 * Usage > Cost and Tokens by provider account (2005): the same filter and table
 * as Machines, over the summary's buckets. A bucket names the account its
 * records ran on; servers from before that count as unattributed, so the
 * groups always add up to the page's total.
 */
import { USAGE_CONTRACT_VERSION, type UsageBucket } from "@specweave-studio/contracts";
import { formatTokens } from "@specweave-studio/shared/usageFormat";
import {
  type EnvironmentUsage,
  type MergedUsage,
  mergeUsage,
} from "@specweave-studio/shared/usageMerge";
import type { ProviderAccountFilter } from "@specweave-studio/shared/usageProviderAccounts";
import { useMemo } from "react";

import type { EnvironmentUsageStatus } from "../../state/usage";
import { ProviderAccountTable } from "./machines/ProviderAccounts";
import { costText } from "./usageFilters";
import { PROVIDER_PRESENTATION } from "./usageProviders";

/**
 * The merge of every answered environment narrowed to one provider account,
 * after sources are claimed, like `mergeAnsweredUsage` with `keepBucket`.
 */
export function mergeProviderAccountUsage(
  environments: readonly EnvironmentUsageStatus[],
  keepBucket: ((bucket: UsageBucket) => boolean) | undefined,
  providerAccount: ProviderAccountFilter,
): MergedUsage {
  const answered: EnvironmentUsage[] = environments.flatMap(({ environmentId, label, summary }) =>
    summary === null
      ? []
      : [
          {
            environmentId,
            label,
            summary:
              keepBucket === undefined
                ? summary
                : { ...summary, buckets: summary.buckets.filter(keepBucket) },
          },
        ],
  );
  return mergeUsage(answered, USAGE_CONTRACT_VERSION, { providerAccount });
}

/**
 * Whether the merge names two or more provider accounts. Unattributed use does
 * not count: one login beside the use nothing named is still one account, and
 * that page stays as it was.
 */
export function namesSeveralProviderAccounts(merged: MergedUsage): boolean {
  return (merged.providerAccounts ?? []).filter((group) => group.account !== null).length >= 2;
}

/**
 * The accounts a merge names, for the filter; null is the unattributed use.
 * Empty unless it names two or more, so the filter hides for one login.
 */
export function providerAccountsOf(merged: MergedUsage): readonly (string | null)[] {
  if (!namesSeveralProviderAccounts(merged)) return [];
  return (merged.providerAccounts ?? []).map((group) => group.account);
}

/**
 * Each provider account's cost or tokens; hidden unless two or more accounts are named, and
 * under a filter: `providerAccounts` is the merge before the filter, so the table would show
 * every account under one account's figures. Machines hides it there too.
 */
export function UsageProviderAccountTable({
  merged,
  metric,
  providerAccount = null,
}: {
  readonly merged: MergedUsage;
  readonly metric: "cost" | "tokens";
  readonly providerAccount?: ProviderAccountFilter;
}) {
  const groups = useMemo(
    () =>
      (merged.providerAccounts ?? []).map((group) => ({
        account: group.account,
        providers: group.providers.map((provider) => PROVIDER_PRESENTATION[provider].label),
        value: metric === "cost" ? group.costUsd : group.totalTokens,
        text: metric === "cost" ? costText(group).text : formatTokens(group.totalTokens),
      })),
    [merged.providerAccounts, metric],
  );
  if (providerAccount !== null || !namesSeveralProviderAccounts(merged)) return null;
  return <ProviderAccountTable groups={groups} format={(value) => String(value)} />;
}
