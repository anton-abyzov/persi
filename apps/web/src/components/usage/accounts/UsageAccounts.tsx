import type { ProviderDriverKind } from "@specweave-studio/contracts";
import { machineList, maskedAccountText } from "@specweave-studio/shared/accountIdentity";
import { formatDateTimeShort, formatTokens } from "@specweave-studio/shared/usageFormat";
import { formatDuration } from "@specweave-studio/shared/usageLimits";
import {
  type ShareMeasure,
  type ShareTotals,
  measureOf,
} from "@specweave-studio/shared/usageMachineShare";
import { useMemo, useState } from "react";

import { ProviderInstanceIcon } from "../../chat/ProviderInstanceIcon";
import { Badge } from "../../ui/badge";
import { Button, InlineButton } from "../../ui/button";
import { Toggle, ToggleGroup } from "../../ui/toggle-group";
import { barColor } from "../UsageLimits";
import { SHARE_MEASURE_OPTIONS } from "../machines/machineShareView";
import { unpricedNote, unpricedOnly, unpricedUseWords } from "../machines/machineUseWords";
import { type ShareIdentityOf, ShareSwatch, formatMeasure } from "../machines/UsageMachinesCharts";
import { WindowLine } from "../subscriptions/SubscriptionRow";
import { toggleUsageGroup } from "../usageFilters";
import {
  type AccountLimits,
  type AccountMachine,
  type AccountProviderGroup,
  type AccountSharing,
  type AccountsOverview,
  type AttentionReason,
  type MachineRef,
  type SignInStatus,
  type UnreadLimits,
  type UsageAccount,
  filterAccounts,
  scopeAccounts,
} from "./accountsModel";
import "../machines/usage-machines.css";
import "./usage-accounts.css";
import { SearchClearButton } from "~/components/ui/search-clear";

const NO_DRIVERS: ReadonlySet<string> = new Set();

const SHOW_OPTIONS = [
  { value: "all", label: "All" },
  { value: "shared", label: "Shared" },
  { value: "single", label: "One machine" },
  { value: "attention", label: "Needs attention" },
] as const satisfies readonly { value: AccountSharing; label: string }[];

const ATTENTION_WORDS: Record<AttentionReason, string> = {
  atLimit: "At a limit",
  oldReading: "Old reading",
  noReading: "Limits not read",
  outOfReach: "Last seen",
  notNamed: "Not named",
};

const MEASURE_NOUN: Record<ShareMeasure, string> = {
  cost: "API-equivalent cost",
  tokens: "tokens",
  requests: "requests",
};

const count = (value: number, one: string, many = `${one}s`) =>
  `${value} ${value === 1 ? one : many}`;

function accountTitle(account: UsageAccount): string {
  if (account.kind === "unattributed") return "No account named";
  if (account.name !== null) return account.name;
  if (account.kind === "apiKey") return "API key";
  if (account.kind === "local") return "Runs on the machine";
  return "Account not named";
}

/** What the title alone would leave open. */
function accountNote(account: UsageAccount): string | null {
  switch (account.kind) {
    case "unattributed":
      return "Use that no record names an account for. It may belong to one listed here.";
    case "past":
      return account.machines.some((machine) => machine.signInUnknown)
        ? "Used in this period. Whether it is still signed in is not known."
        : "Used in this period. Not signed in on any machine now.";
    case "apiKey":
      return "Billed per token, so it has no plan limits.";
    case "local":
      return "No account and no plan limits.";
    case "unnamed":
      return account.ambiguous
        ? "Its sign-in fits more than one account here, so it is not counted."
        : "The provider does not say who is signed in. It may be an account listed here, so it is not counted.";
    case "account":
      return null;
  }
}

function amountText(use: ShareTotals, measure: ShareMeasure): string {
  const value = measureOf(use, measure);
  if (value > 0) return formatMeasure(value, measure);
  if (!unpricedOnly(measure, use)) return "No use";
  return use.tokens > 0 ? `${formatTokens(use.tokens)} tokens` : unpricedUseWords(use);
}

/** The account's total. Zero from some machines is not zero from all of them. */
function totalText(account: UsageAccount, measure: ShareMeasure): string {
  if (account.use === null) return "Use not known";
  const words = amountText(account.use, measure);
  if (!account.usePartial) return words;
  return words === "No use" ? "No use reported" : `At least ${words}`;
}

/** What the total is in, beside the number that starts the line. */
function amountUnit(account: UsageAccount, measure: ShareMeasure, rangeLabel: string): string {
  const { use } = account;
  if (use === null) return "";
  if (measureOf(use, measure) > 0) return `${MEASURE_NOUN[measure]}, ${rangeLabel}`;
  return unpricedOnly(measure, use) ? `no price known, ${rangeLabel}` : `in ${rangeLabel}`;
}

function signInWords(status: SignInStatus, checkedAt: number | null): string {
  if (status === "in") return "Signed in";
  const at = checkedAt === null ? "" : ` ${formatDateTimeShort(new Date(checkedAt).toISOString())}`;
  if (status === "lastKnown") return `Sign-in not confirmed now, last checked${at || " earlier"}`;
  return status === "reported"
    ? `Out of reach, from its report${at && ` of${at}`}`
    : `Out of reach, last seen${at || " earlier"}`;
}

function MachineLine({
  machine,
  measure,
  max,
  bar,
  identityOf,
}: {
  readonly machine: AccountMachine;
  readonly measure: ShareMeasure;
  readonly max: number;
  /** Bars compare machines, so one machine alone has none. */
  readonly bar: boolean;
  readonly identityOf: ShareIdentityOf;
}) {
  const { state, use } = machine;
  const value = use === null ? 0 : measureOf(use, measure);
  const fromKept = state?.hasReport && (state.kind === "outOfReach" || state.kind === "failed");
  const details = [
    machine.signIn === null
      ? machine.signInUnknown
        ? "Used here, sign-in not known now"
        : "Used here, not signed in now"
      : signInWords(machine.signIn, machine.checkedAt),
    machine.signIns > 1 ? count(machine.signIns, "sign-in") : null,
    machine.instances.length > 0 ? machine.instances.join(", ") : null,
    machine.useCountedElsewhere ? "its use is counted with the account at this address" : null,
    machine.useUnnamed ? "some use here names no account" : null,
    use === null &&
    !machine.useCountedElsewhere &&
    !machine.useUnnamed &&
    state &&
    state.kind !== "reading" &&
    state.kind !== "outOfReach"
      ? state.words
      : null,
    fromKept ? "use from its last report" : null,
  ].filter(Boolean);
  return (
    <li
      className="usage-account-machine"
      data-account-machine={machine.machineId}
      data-sign-in={machine.signIn ?? "none"}
    >
      <span className="translate-y-px">
        <ShareSwatch kind="app" machineId={machine.machineId} identityOf={identityOf} />
      </span>
      <span className="font-medium text-foreground [overflow-wrap:anywhere]">{machine.name}</span>
      <span
        className={value > 0 ? "text-foreground tabular-nums" : "text-muted-foreground"}
        data-use-tokens={use?.tokens}
      >
        {use !== null
          ? amountText(use, measure)
          : machine.useCountedElsewhere
            ? "Not told apart"
            : state?.kind === "reading"
              ? "Reading…"
              : "Use not known"}
      </span>
      <span className="usage-account-machine-detail text-muted-foreground [overflow-wrap:anywhere]">
        {details.join(" · ")}
      </span>
      {bar && value > 0 ? (
        <span aria-hidden className="usage-account-machine-detail usage-accounts-track mt-1">
          <span
            className="usage-accounts-fill"
            data-machine-color={identityOf(machine.machineId).color}
            style={{ width: `${Math.max((value / max) * 100, 1.5)}%` }}
          />
        </span>
      ) : null}
    </li>
  );
}

/** Which of an address's subscriptions a block is about. */
function SubscriptionTitle({
  plan,
  machines,
}: {
  readonly plan: string | null;
  readonly machines: readonly string[];
}) {
  return (
    <span className="font-medium text-foreground [overflow-wrap:anywhere]">
      {[maskedAccountText(plan) ?? "Plan not named", machineList(machines) || null]
        .filter(Boolean)
        .join(" on ")}
    </span>
  );
}

/** A limit reached that no percentage shows. */
function RefusedLine({ places }: { readonly places: readonly string[] }) {
  return places.length > 0 ? (
    <span className="text-destructive-foreground [overflow-wrap:anywhere]" data-reading="refused">
      At a limit, reported by {machineList(places)}
    </span>
  ) : null;
}

function UnreadBlock({ unread }: { readonly unread: UnreadLimits }) {
  return (
    <div className="flex min-w-0 flex-col gap-1" data-account-unread>
      <SubscriptionTitle plan={unread.plan} machines={unread.machines} />
      <span className="text-muted-foreground [overflow-wrap:anywhere]">{unread.message}</span>
      <RefusedLine places={unread.refusedOn} />
    </div>
  );
}

function LimitsBlock({
  limits,
  account,
  now,
}: {
  readonly limits: AccountLimits;
  readonly account: UsageAccount;
  readonly now: number;
}) {
  const { row } = limits;
  const several = account.limits.length + account.unread.length > 1;
  return (
    <div className="flex min-w-0 flex-col gap-1" data-account-limits>
      {several ? <SubscriptionTitle plan={row.plan} machines={limits.machines} /> : null}
      {row.windows.length === 0 ? (
        <span className="text-muted-foreground">No limit reported since its reset</span>
      ) : (
        row.windows.map((window) => (
          <WindowLine
            key={window.id}
            window={window}
            color={barColor(row.driver, row.openModelPreset)}
            now={now}
          />
        ))
      )}
      <span
        className={limits.old ? "text-warning-foreground" : "text-muted-foreground"}
        data-reading={limits.old ? "old" : "fresh"}
      >
        {row.checkedAt === null
          ? "Reading time not known"
          : now - row.checkedAt < 60_000
            ? "Read just now"
            : `${limits.old ? "Old reading, from" : "Read"} ${formatDuration(now - row.checkedAt)} ago`}
        {limits.readOn ? ` on ${limits.readOn}` : ""}
        {row.offline ? ", now out of reach" : ""}
      </span>
      {limits.failedOn.length > 0 ? (
        <span className="text-warning-foreground [overflow-wrap:anywhere]" data-reading="failed">
          Limits not read on {machineList(limits.failedOn)}
        </span>
      ) : null}
      <RefusedLine places={limits.refusedOn} />
    </div>
  );
}

function AccountRow({
  account,
  measure,
  rangeLabel,
  now,
  identityOf,
}: {
  readonly account: UsageAccount;
  readonly measure: ShareMeasure;
  readonly rangeLabel: string;
  readonly now: number;
  readonly identityOf: ShareIdentityOf;
}) {
  const note = accountNote(account);
  const max = Math.max(
    0,
    ...account.machines.map((machine) => (machine.use ? measureOf(machine.use, measure) : 0)),
  );
  const unpriced = measure === "cost" && account.use ? account.use.unpricedRequests : 0;
  return (
    <li className="usage-account-row" data-account={account.id} data-account-kind={account.kind}>
      <div className="flex min-w-0 flex-col items-start gap-1">
        <span className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
          {accountTitle(account)}
        </span>
        {account.plans.length > 0 ? (
          <span className="text-muted-foreground [overflow-wrap:anywhere]">
            {account.plans.join(", ")}
          </span>
        ) : null}
        <span className="flex flex-wrap gap-1">
          {account.signedInOn > 1 ? (
            <Badge variant="outline" size="sm" data-account-shared>
              Shared by {account.signedInOn} machines
            </Badge>
          ) : null}
          {account.attention.map((reason) => (
            <Badge
              key={reason}
              variant={reason === "atLimit" ? "error" : "warning"}
              size="sm"
              data-attention={reason}
            >
              {ATTENTION_WORDS[reason]}
            </Badge>
          ))}
        </span>
        {account.subscriptions > 1 ? (
          <span className="text-muted-foreground" data-account-subscriptions>
            {account.subscriptions} subscriptions are reported under this address, each with its own
            limits. One last read long ago may be an earlier plan.
          </span>
        ) : null}
        {note ? <span className="text-muted-foreground">{note}</span> : null}
        {account.hubs.length > 0 ? (
          <span className="text-muted-foreground [overflow-wrap:anywhere]">
            {account.signedInOn === 0 ? "Known only from" : "Also read by"}{" "}
            {account.hubs.join(", ")}
          </span>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-col gap-2.5">
        {account.limits.map((limits, index) => (
          <LimitsBlock
            key={`${index} ${limits.row.key}`}
            limits={limits}
            account={account}
            now={now}
          />
        ))}
        {account.unread.map((unread, index) => (
          <UnreadBlock key={`${index} ${unread.machines.join(" ")}`} unread={unread} />
        ))}
        {account.noLimits ? (
          <span className="text-muted-foreground [overflow-wrap:anywhere]" data-no-limits>
            {account.noLimits.message}
          </span>
        ) : null}
        <RefusedLine places={account.noLimits?.refusedOn ?? []} />
      </div>
      <div className="flex min-w-0 flex-col gap-2">
        <span className="text-foreground" data-account-use data-use-tokens={account.use?.tokens}>
          <span className="font-medium tabular-nums">{totalText(account, measure)}</span>{" "}
          <span className="text-muted-foreground">{amountUnit(account, measure, rangeLabel)}</span>
        </span>
        <ul className="flex flex-col gap-2" aria-label="Machines">
          {account.machines.map((machine) => (
            <MachineLine
              key={machine.machineId}
              machine={machine}
              measure={measure}
              max={max}
              bar={account.machines.length > 1}
              identityOf={identityOf}
            />
          ))}
        </ul>
        {account.usePartial && account.use !== null ? (
          <span className="text-muted-foreground">
            The use of some machines here is not known or not current, so the total may be higher.
          </span>
        ) : null}
        {account.useIncludesApiKey ? (
          <span className="text-muted-foreground">
            Includes use of an API key or another model set up under the same address, which the
            records do not tell apart.
          </span>
        ) : null}
        {account.useInferred ? (
          <span className="text-muted-foreground">
            Some use was matched by who is signed in now, not by a record from the time.
          </span>
        ) : null}
        {unpricedNote(unpriced) && !unpricedOnly(measure, account.use ?? ZERO_USE) ? (
          <span className="text-muted-foreground">{unpricedNote(unpriced)}</span>
        ) : null}
        {account.otherPersiUse ? (
          <span className="text-muted-foreground">
            Not included: {amountText(account.otherPersiUse, measure)} by other Persi accounts on
            these machines.
          </span>
        ) : null}
      </div>
    </li>
  );
}

const ZERO_USE: ShareTotals = { costUsd: 0, tokens: 0, requests: 0, unpricedRequests: 0 };

function ProviderMark({ group }: { readonly group: AccountProviderGroup }) {
  return (
    <ProviderInstanceIcon
      driverKind={group.driver as ProviderDriverKind}
      openModelPreset={group.openModelPreset}
      displayName={group.label}
      {...(group.iconUrl ? { acpRegistryIconUrl: group.iconUrl } : {})}
      showBadge={false}
      className="size-4 shrink-0"
      iconClassName="size-4"
    />
  );
}

/** "3 accounts · 4 subscriptions · 2 shared · on 5 machines", then what is not counted. */
function countWords(group: AccountProviderGroup): readonly string[] {
  return [
    group.subscriptions > group.accounts ? count(group.subscriptions, "subscription") : null,
    group.shared > 0 ? `${group.shared} shared` : null,
    group.machines > 0 ? `on ${count(group.machines, "machine")}` : null,
    group.lastSeen > 0 ? `${group.lastSeen} only last seen` : null,
    group.unnamed > 0 ? `${count(group.unnamed, "sign-in")} not named` : null,
    group.apiKeys > 0 ? count(group.apiKeys, "API key") : null,
    group.local > 0 ? count(group.local, "local setup") : null,
  ].filter((part): part is string => part !== null);
}

const namesOf = (machines: readonly MachineRef[]) => machines.map((machine) => machine.name);

/** A registry agent's key can hold the name a person gave it, so it is masked in markup. */
const markupKey = (key: string) => maskedAccountText(key) ?? "acpRegistry:named";

/** The provider key as the page's filter saves it. */
const filterKeyOf = (key: string) => (key === "acpRegistry" ? "acpRegistry:other" : key);

export interface UsageAccountsProps {
  readonly overview: AccountsOverview;
  readonly identityOf: ShareIdentityOf;
  readonly now: number;
  /** The page range in words, such as "30 days". */
  readonly rangeLabel: string;
  /** The page's Providers filter. */
  readonly drivers: ReadonlySet<string>;
  readonly onDriversChange: (drivers: ReadonlySet<string>) => void;
  /** The page's machines; null for all. */
  readonly machineIds: ReadonlySet<string> | null;
  /** Machines whose reports are still being read, by name. */
  readonly reading: readonly string[];
  /** Machines whose reports could not be read, by name. */
  readonly failed: readonly string[];
  readonly onRetry: () => void;
}

/**
 * Usage > Accounts: how many accounts each provider has, then each account
 * once, with the machines that share it, what is left of its limits and what
 * was used. What is not known is said, never shown as zero or as an account.
 */
export function UsageAccounts({
  overview,
  identityOf,
  now,
  rangeLabel,
  drivers,
  onDriversChange,
  machineIds,
  reading,
  failed,
  onRetry,
}: UsageAccountsProps) {
  const [text, setText] = useState("");
  const [show, setShow] = useState<AccountSharing>("all");
  const [measure, setMeasure] = useState<ShareMeasure>("cost");
  const tiles = useMemo(
    () => scopeAccounts(overview.providers, { drivers: NO_DRIVERS, machineIds }),
    [overview, machineIds],
  );
  const scoped = useMemo(
    () => scopeAccounts(tiles, { drivers, machineIds }),
    [tiles, drivers, machineIds],
  );
  const shown = useMemo(() => filterAccounts(scoped, { text, show }), [scoped, text, show]);
  const sum = (
    groups: readonly AccountProviderGroup[],
    of: (group: AccountProviderGroup) => number,
  ) => groups.reduce((total, group) => total + of(group), 0);
  const accounts = sum(scoped, (group) => group.accounts);
  const shared = sum(scoped, (group) => group.shared);
  const total = sum(scoped, (group) => group.rows.length);
  const listed = sum(shown, (group) => group.rows.length);
  const narrowed = text.trim() !== "" || show !== "all";
  const quiet = drivers.size === 0 && machineIds === null ? overview.quiet : [];
  return (
    <div className="flex min-w-0 flex-col gap-5" data-usage-accounts>
      <div className="flex flex-col gap-1">
        <p className="text-sm text-foreground" data-accounts-summary>
          <span className="font-medium">{count(accounts, "account")}</span> across{" "}
          {count(scoped.filter((group) => group.accounts > 0).length, "provider")}
          {accounts > 0 ? `, ${shared} shared by two or more machines` : ""}.
        </p>
        <p className="text-xs text-muted-foreground">
          Each account is counted once per provider, however many machines use it. API keys and
          sign-ins that name nobody are not counted.
          {machineIds !== null
            ? " Shown: accounts on the selected machines, with every machine each one is on."
            : ""}
        </p>
        {overview.unseenMachines.length > 0 ? (
          <p className="text-xs text-warning-foreground" data-accounts-unseen>
            Sign-ins not known on {machineList(overview.unseenMachines, 6)}, so there may be more
            accounts.
          </p>
        ) : null}
      </div>

      {tiles.length > 0 ? (
        <ul className="usage-account-tiles" aria-label="Accounts by provider">
          {tiles.map((group) => {
            const key = filterKeyOf(group.key);
            const pressed = drivers.has(key);
            return (
              <li key={group.key} className="min-w-0">
                <button
                  type="button"
                  aria-pressed={pressed}
                  data-account-tile={markupKey(group.key)}
                  className={`flex h-full w-full min-w-0 flex-col gap-1 rounded-lg border p-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    pressed ? "border-gold bg-gold-surface" : "border-border hover:bg-muted/50"
                  }`}
                  onClick={() =>
                    onDriversChange(
                      toggleUsageGroup(
                        drivers,
                        [key],
                        tiles.map((tile) => filterKeyOf(tile.key)),
                      ),
                    )
                  }
                >
                  <span className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
                    <ProviderMark group={group} />
                    <span className="min-w-0 [overflow-wrap:anywhere]">{group.label}</span>
                  </span>
                  <span className="text-sm text-foreground tabular-nums" data-tile-count>
                    {count(group.accounts, "account")}
                  </span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {countWords(group).join(" · ")}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <span className="relative flex w-44">
          <input
            aria-label="Search accounts"
            placeholder="Search accounts…"
            type="search"
            autoComplete="off"
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              // Escape clears the search; it must not leave the page.
              if (event.key !== "Escape" || text === "") return;
              event.preventDefault();
              event.stopPropagation();
              setText("");
            }}
            className="h-7 w-full rounded-md border border-input bg-background ps-2.5 pe-8 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <SearchClearButton overlay value={text} />
        </span>
        <ToggleGroup
          aria-label="Accounts shown"
          variant="segmented"
          className="max-w-full flex-wrap"
          value={[show]}
          onValueChange={(next) => {
            const option = SHOW_OPTIONS.find((entry) => entry.value === next[0]);
            if (option) setShow(option.value);
          }}
        >
          {SHOW_OPTIONS.map((option) => (
            <Toggle key={option.value} value={option.value}>
              {option.label}
            </Toggle>
          ))}
        </ToggleGroup>
        <ToggleGroup
          aria-label="Measure"
          variant="segmented"
          className="max-w-full flex-wrap sm:ms-auto"
          value={[measure]}
          onValueChange={(next) => {
            const option = SHARE_MEASURE_OPTIONS.find((entry) => entry.value === next[0]);
            if (option) setMeasure(option.value);
          }}
        >
          {SHARE_MEASURE_OPTIONS.map((option) => (
            <Toggle key={option.value} value={option.value}>
              {option.label}
            </Toggle>
          ))}
        </ToggleGroup>
      </div>
      <div className="-mt-3 flex flex-col gap-1 text-xs text-muted-foreground">
        <p role="status" data-accounts-listed>
          {narrowed ? (
            <>
              Showing {listed} of {count(total, "row")}.{" "}
              <InlineButton
                onClick={() => {
                  setText("");
                  setShow("all");
                }}
              >
                Clear search and view
              </InlineButton>
            </>
          ) : measure === "cost" ? (
            "API-equivalent cost is what the tokens would cost at API list prices. It is not what you were charged."
          ) : (
            "Use is added up over every machine that sent a report."
          )}
        </p>
        {reading.length > 0 ? (
          <p role="status" data-accounts-reading>
            Reading use from {machineList(reading)}.
          </p>
        ) : null}
        {failed.length > 0 ? (
          <p className="flex flex-wrap items-center gap-2" data-accounts-failed>
            <span role="status">Could not read use from {machineList(failed)}.</span>
            <Button size="xs" variant="outline" onClick={onRetry}>
              Try again
            </Button>
          </p>
        ) : null}
      </div>

      {shown.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground" data-accounts-empty>
          {narrowed && total > 0
            ? "No account matches."
            : "No account seen on these machines. Sign in to a provider on a connected machine."}
        </p>
      ) : (
        shown.map((group) => (
          <section
            key={group.key}
            className="usage-account-list rounded-lg border border-border"
            aria-label={`${group.label} accounts`}
            data-account-group={markupKey(group.key)}
          >
            <header className="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-border/70 px-3 py-2">
              <ProviderMark group={group} />
              <h3 className="min-w-0 text-sm font-medium text-foreground">{group.label}</h3>
              <span className="text-xs text-muted-foreground tabular-nums">
                {[count(group.accounts, "account"), ...countWords(group)].join(" · ")}
              </span>
            </header>
            <ul>
              {group.rows.map((account) => (
                <AccountRow
                  key={account.id}
                  account={account}
                  measure={measure}
                  rangeLabel={rangeLabel}
                  now={now}
                  identityOf={identityOf}
                />
              ))}
            </ul>
            {group.signedOutOn.length + group.notCheckedOn.length > 0 ? (
              <p className="border-t border-border/70 px-3 py-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {[
                  group.signedOutOn.length > 0
                    ? `Signed out on ${machineList(namesOf(group.signedOutOn), 6)}.`
                    : null,
                  group.notCheckedOn.length > 0
                    ? `Sign-in not reported on ${machineList(namesOf(group.notCheckedOn), 6)}.`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" ")}
              </p>
            ) : null}
          </section>
        ))
      )}
      {quiet.length > 0 ? (
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]" data-accounts-quiet>
          Set up with no account seen:{" "}
          {quiet
            .map((group) => {
              const where = [
                group.signedOutOn.length > 0
                  ? `signed out on ${machineList(namesOf(group.signedOutOn))}`
                  : null,
                group.notCheckedOn.length > 0
                  ? `sign-in not reported on ${machineList(namesOf(group.notCheckedOn))}`
                  : null,
              ].filter(Boolean);
              return `${group.label} (${where.join(", ")})`;
            })
            .join("; ")}
          .
        </p>
      ) : null}
    </div>
  );
}
