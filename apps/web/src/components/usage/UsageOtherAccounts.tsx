/**
 * What other Persi accounts on the same computer used (2005). Their sessions
 * are left out of this account's figures; this line says how much they were,
 * under the same filters, so a shared plan's use adds up.
 */
import type { UsageBucket, UsageSummary } from "@specweave-studio/contracts";
import { formatTokens, formatUsd } from "@specweave-studio/shared/usageFormat";

import { useTx } from "../../i18n";

export interface OtherAccountUse {
  readonly accountId: string;
  readonly name: string | null;
  readonly costUsd: number;
  readonly tokens: number;
}

const tokensOf = (bucket: UsageBucket) =>
  bucket.totals.uncachedInputTokens +
  bucket.totals.cachedInputTokens +
  bucket.totals.cacheCreationTokens +
  bucket.totals.outputTokens;

/** Other accounts' use across the given summaries, by account, most first. */
export function otherAccountUse(
  summaries: readonly (UsageSummary | null)[],
  keepBucket?: (bucket: UsageBucket) => boolean,
): readonly OtherAccountUse[] {
  const byAccount = new Map<
    string,
    { -readonly [K in keyof OtherAccountUse]: OtherAccountUse[K] }
  >();
  for (const summary of summaries) {
    for (const other of summary?.otherAccounts ?? []) {
      const entry = byAccount.get(other.accountId) ?? {
        accountId: other.accountId,
        name: null,
        costUsd: 0,
        tokens: 0,
      };
      entry.name ??= other.name ?? null;
      for (const bucket of other.buckets) {
        if (keepBucket !== undefined && !keepBucket(bucket)) continue;
        entry.costUsd += bucket.costUsd;
        entry.tokens += tokensOf(bucket);
      }
      byAccount.set(other.accountId, entry);
    }
  }
  return [...byAccount.values()]
    .filter((entry) => entry.tokens > 0)
    .sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens);
}

export function UsageOtherAccounts({
  use,
  metric,
}: {
  readonly use: readonly OtherAccountUse[];
  readonly metric: "cost" | "tokens";
}) {
  const tx = useTx();
  if (use.length === 0) return null;
  const amount = (entry: { readonly costUsd: number; readonly tokens: number }) =>
    metric === "cost" && entry.costUsd > 0 ? formatUsd(entry.costUsd) : formatTokens(entry.tokens);
  const total = use.reduce(
    (sum, entry) => ({ costUsd: sum.costUsd + entry.costUsd, tokens: sum.tokens + entry.tokens }),
    { costUsd: 0, tokens: 0 },
  );
  const parts = use.map((entry) => `${entry.name ?? tx("Another account")} ${amount(entry)}`);
  return (
    <p className="text-xs text-muted-foreground" data-usage-other-accounts>
      <span className="font-medium text-foreground">
        {tx("Other accounts on this computer used {amount}", { amount: amount(total) })}
      </span>
      {" · "}
      {parts.join(", ")}. {tx("Their sessions are not counted here.")}
    </p>
  );
}
