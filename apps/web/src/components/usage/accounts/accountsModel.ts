/**
 * Usage > Accounts (2007): every provider account across all machines, once.
 *
 * A sign-in is one provider instance on one machine. Sign-ins become accounts
 * by what the provider reports: the email, else the login. A credential or
 * subscription digest names nobody, so it only ties sign-ins together, and a
 * sign-in with nothing to go by stands alone: it is never merged with another
 * machine's and never added to the account count. Identities are resolved over
 * every machine before any filter, so hiding one cannot make a doubtful login
 * look certain.
 *
 * Limits come from the views' own pooling (`collectLimitAccounts`), run on one
 * subscription's sign-ins at a time, and use from the merged machine reports.
 * Pure, so it is testable without a page.
 */
import type {
  EnvironmentId,
  ServerProvider,
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshots,
} from "@specweave-studio/contracts";
import { maskedAccountText } from "@specweave-studio/shared/accountIdentity";
import { accountMaskNumbers, EMAIL_MASK, maskEmail } from "@specweave-studio/shared/maskEmail";
import { openModelPresetById } from "@specweave-studio/shared/openModelPresets";
import { isPerTokenProvider } from "@specweave-studio/shared/providerFallback";
import {
  usageAccountKey,
  usageAccountKeyDriver,
  usageAccountKeyName,
} from "@specweave-studio/shared/usageAccountKey";
import {
  collectLimitAccounts,
  collectUnreportedLimitAccounts,
  limitsNotice,
  remainingPercent,
} from "@specweave-studio/shared/usageLimits";
import type {
  MachineShare,
  ShareReport,
  ShareTotals,
} from "@specweave-studio/shared/usageMachineShare";

import type { MachineReadState } from "../machines/machineReadState";
import { useFromLastReport } from "../machines/machineUseWords";
import {
  isOpenModelGroup,
  type ProviderGroupSource,
  providerGroupOf,
} from "../subscriptions/providerGroups";
import {
  isAtLimit,
  refusesUse,
  type SubscriptionRow,
  subscriptionRows,
} from "../subscriptions/subscriptionRows";
import {
  accountProviderKeyResolver,
  driverOfProviderKey,
  keepsProviderKey,
  providerKeyLabel,
  providerSourceLabel,
  sortProviderKeys,
} from "../usageProviderFilter";

/** A limit reading older than this is called old, as quota alerts do. */
export const OLD_READING_MS = 60 * 60_000;
/** Two readings of one weekly limit report its reset this close together. */
const SAME_RESET_MS = 5 * 60_000;
/** Sources round one limit's use differently by this much. */
const ROUNDING_PERCENT = 1;

/**
 * - `account`: the provider named it. Only these are counted as accounts.
 * - `unnamed`: signed in, but nothing says as whom, or it could be one of several.
 * - `apiKey`: billed per token, so it has no plan to share.
 * - `local`: a model on the machine itself.
 * - `past`: used in the period, signed in nowhere now.
 * - `unattributed`: use no record names an account for.
 */
export type AccountKind = "account" | "unnamed" | "apiKey" | "local" | "past" | "unattributed";

/** `lastSeen`: the machine is out of reach. `lastKnown`: it could not check the sign-in now. */
export type SignInStatus = "in" | "lastSeen" | "lastKnown" | "reported";

export interface AccountMachineSource {
  readonly machineId: string;
  readonly name: string;
  readonly connected: boolean;
  /** The providers as this device last knew them; empty when it never saw the machine. */
  readonly providers: readonly ServerProvider[];
  readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
  readonly report: ShareReport | null;
  readonly state: MachineReadState | undefined;
}

export interface AccountMachine {
  readonly machineId: string;
  readonly name: string;
  /** Null when the account was only used here and is not signed in now. */
  readonly signIn: SignInStatus | null;
  /** The provider is off here or its sign-in could not be checked, so "not signed in" is not known. */
  readonly signInUnknown: boolean;
  /** When a sign-in that is not live was last checked. */
  readonly checkedAt: number | null;
  /** Sign-ins to this one account on the machine. */
  readonly signIns: number;
  /** The instances' own names, when the machine has several of this provider. */
  readonly instances: readonly string[];
  /**
   * The machine files this sign-in's use under another account at the same address,
   * so it is counted there and nothing says how much was this one's.
   */
  readonly useCountedElsewhere: boolean;
  /** The machine has use of this provider that no record names an account for, maybe this one's. */
  readonly useUnnamed: boolean;
  /** Null when no report says what the machine used. */
  readonly use: ShareTotals | null;
  readonly state: MachineReadState | undefined;
}

export interface AccountLimits {
  readonly row: SubscriptionRow;
  /** The machines signed in to this subscription. */
  readonly machines: readonly string[];
  /** The machine or hub whose reading is shown. */
  readonly readOn: string | null;
  /** Where the last read of it failed, so the reading shown is another machine's. */
  readonly failedOn: readonly string[];
  /** Where the account is at a limit that the reading shown says nothing about. */
  readonly refusedOn: readonly string[];
  readonly old: boolean;
}

/** A subscription the address holds whose limits no machine could read. */
export interface UnreadLimits {
  readonly plan: string | null;
  readonly machines: readonly string[];
  readonly message: string;
  readonly refusedOn: readonly string[];
}

export type AttentionReason = "atLimit" | "oldReading" | "noReading" | "outOfReach" | "notNamed";

export interface UsageAccount {
  /** Safe to print in markup: it holds no address, login or key. */
  readonly id: string;
  readonly kind: AccountKind;
  readonly providerKey: string;
  readonly provider: string;
  readonly driver: string;
  readonly openModelPreset: string | null;
  readonly iconUrl: string | null;
  /** The masked address or login; null when nothing names the account. */
  readonly name: string | null;
  /** The login or credential fits several accounts, so it is not guessed. */
  readonly ambiguous: boolean;
  readonly plans: readonly string[];
  readonly machines: readonly AccountMachine[];
  /** Machines signed in to it. */
  readonly signedInOn: number;
  readonly hubs: readonly string[];
  /** The machines whose hubs report it; they are not signed in to it. */
  readonly hubMachineIds: readonly string[];
  /** One per subscription with a reading. */
  readonly limits: readonly AccountLimits[];
  /** The other subscriptions, when some have a reading and these have none. */
  readonly unread: readonly UnreadLimits[];
  /** Distinct subscriptions reported for the address; 1 when nothing tells them apart. */
  readonly subscriptions: number;
  /** Why no limits show; null when some do or none are expected. */
  readonly noLimits: {
    readonly message: string;
    readonly failed: boolean;
    readonly refusedOn: readonly string[];
  } | null;
  /** Null when no machine that holds it sent a report. */
  readonly use: ShareTotals | null;
  /** Some machine that holds it sent no report, an old one or use without a name: a minimum. */
  readonly usePartial: boolean;
  /** Some use was matched by who is signed in now, not by a record from the time. */
  readonly useInferred: boolean;
  /** Holds use of an API key or another model at the same address, which the records do not tell apart. */
  readonly useIncludesApiKey: boolean;
  /** Use of it by other Persi accounts on these machines, not in `use`. */
  readonly otherPersiUse: ShareTotals | null;
  readonly attention: readonly AttentionReason[];
  /** Lowercase words the search looks in. Never rendered. */
  readonly search: string;
}

export interface MachineRef {
  readonly machineId: string;
  readonly name: string;
}

export interface AccountProviderGroup {
  readonly key: string;
  readonly label: string;
  readonly driver: string;
  readonly openModelPreset: string | null;
  readonly iconUrl: string | null;
  readonly rows: readonly UsageAccount[];
  /** Distinct named accounts signed in somewhere. */
  readonly accounts: number;
  /** Of those, signed in on two machines or more. */
  readonly shared: number;
  /** At least `accounts`; more when one address holds several subscriptions. */
  readonly subscriptions: number;
  /** Of `accounts`, those seen only on machines out of reach or not checked now. */
  readonly lastSeen: number;
  readonly unnamed: number;
  readonly apiKeys: number;
  readonly local: number;
  /** Machines with any sign-in to the provider. */
  readonly machines: number;
  readonly signedOutOn: readonly MachineRef[];
  readonly notCheckedOn: readonly MachineRef[];
}

export interface AccountsOverview {
  /** Providers with an account, a sign-in or use. */
  readonly providers: readonly AccountProviderGroup[];
  /** Providers set up somewhere, with no sign-in seen and no use. */
  readonly quiet: readonly AccountProviderGroup[];
  readonly accounts: number;
  /** Machines whose sign-ins this device never saw. */
  readonly unseenMachines: readonly string[];
}

interface Mark {
  readonly key: string;
  readonly label: string;
  readonly driver: string;
  readonly openModelPreset: string | null;
  readonly iconUrl: string | null;
}

interface SignIn {
  readonly mark: Mark;
  /** Null for an account a hub reports, which is signed in on no machine. */
  readonly machine: AccountMachineSource | null;
  readonly hub: string | null;
  /** The machine whose hub reports it. */
  readonly hubMachineId: string | null;
  readonly instanceId: string;
  readonly instance: string | null;
  readonly status: SignInStatus;
  readonly kind: "account" | "apiKey" | "local";
  readonly email: string | null;
  readonly login: string | null;
  /** Digests that prove two unnamed sign-ins are the same one. */
  readonly tokens: readonly string[];
  readonly plan: string | null;
  readonly checkedAt: number | null;
  readonly limits: ServerProviderUsageLimits | undefined;
  /** The keys this machine's report files its use under. */
  readonly useKeys: readonly string[];
  /** Another account's key that the machine files this sign-in's use under. */
  readonly filedUnder: string | null;
  /** The machine or hub with only this sign-in, for the limit views' own pooling. */
  readonly presentation: Presentation;
  readonly presentationId: string;
}

type LimitDriver = ServerProvider["driver"];
type LimitPresentationMap = Parameters<typeof collectLimitAccounts>[0];
type Presentation = LimitPresentationMap extends ReadonlyMap<EnvironmentId, infer P> ? P : never;

interface Draft {
  readonly identity: string;
  readonly mark: Mark;
  kind: AccountKind;
  ambiguous: boolean;
  /** The address or login as reported, before masking. */
  rawName: string | null;
  readonly signIns: SignIn[];
  readonly use: Map<string, ShareTotals>;
  otherPersiUse: ShareTotals | null;
  inferred: boolean;
  includesApiKey: boolean;
  /** Machines whose use of this sign-in is filed under another account. */
  readonly countedElsewhere: Set<string>;
}

/** The same rule as `collectLimitAccounts`. */
const LOOPBACK_HUB = /^cliproxy-(?:127\.0\.0\.1|localhost|1)(?:-\d+)?$/;

const ZERO: ShareTotals = { costUsd: 0, tokens: 0, requests: 0, unpricedRequests: 0 };
const plus = (a: ShareTotals, b: ShareTotals): ShareTotals => ({
  costUsd: a.costUsd + b.costUsd,
  tokens: a.tokens + b.tokens,
  requests: a.requests + b.requests,
  unpricedRequests: a.unpricedRequests + b.unpricedRequests,
});
const isUsed = (totals: ShareTotals) =>
  totals.tokens > 0 || totals.requests > 0 || totals.costUsd > 0;

const clean = (value: string | null | undefined) => value?.trim().toLowerCase() || null;
const timeOf = (value: string | null | undefined) => {
  const at = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? at : null;
};

/** A registry agent can carry the name a person gave it, which may hold an address. */
const safeLabel = (label: string) => maskedAccountText(label) ?? "Other registry agents";

/**
 * Machine names safe to print, by id. A nickname is free text and may hold an
 * address, also inside other words; two that mask alike get a number.
 */
export function safeMachineNames(
  machines: readonly { readonly machineId: string; readonly name: string }[],
): ReadonlyMap<string, string> {
  const mask = (name: string) => name.replace(/\S+@\S*/g, (word) => maskEmail(word) ?? EMAIL_MASK);
  const lookalikes = new Map<string, Set<string>>();
  for (const { name } of machines) if (mask(name) !== name) addTo(lookalikes, mask(name), name);
  return new Map(
    machines.map(({ machineId, name }) => {
      const masked = mask(name);
      const alike = [...(lookalikes.get(masked) ?? [])].toSorted();
      return [machineId, alike.length > 1 ? `${masked} #${alike.indexOf(name) + 1}` : masked];
    }),
  );
}

function markOf(source: ProviderGroupSource): Mark {
  const group = providerGroupOf(source);
  return {
    key: group.key,
    label: safeLabel(providerSourceLabel(source)),
    driver: String(source.driver),
    openModelPreset: source.openModelPreset ?? null,
    iconUrl: group.iconUrl,
  };
}

/**
 * Codex's pool digest is a workspace, which several people can share, so it
 * tells subscriptions apart but never proves two sign-ins are one account.
 */
function identityTokens(limits: ServerProviderUsageLimits | undefined): string[] {
  return [
    limits?.credentialFingerprint && `credential:${limits.credentialFingerprint}`,
    limits?.subscriptionKey && `subscription:${limits.subscriptionKey}`,
  ].filter((token): token is string => Boolean(token));
}

const subscriptionOf = (limits: ServerProviderUsageLimits | undefined) =>
  limits?.subscriptionKey ?? limits?.quotaPoolId ?? null;

/** An address reported as a login is an address. */
function whoOf(auth: { readonly email?: string | undefined; readonly login?: string | undefined }) {
  const login = clean(auth.login);
  const email = clean(auth.email) ?? (login?.includes("@") ? login : null);
  return { email, login: login?.includes("@") ? null : login };
}

/** Only these put a plan in the sign-in's label; the others name the way of signing in. */
const PLAN_IN_LABEL: ReadonlySet<string> = new Set(["claudeAgent", "codex", "muse"]);
/** Claude's label is a status message beside these. */
const STATUS_LABEL: ReadonlySet<string> = new Set([
  "subscription-auth-unverified",
  "status-check-failed",
]);
const labelIsPlan = ({ driver, auth }: Pick<ServerProvider, "driver" | "auth">) =>
  PLAN_IN_LABEL.has(String(driver)) && !STATUS_LABEL.has(auth.type ?? "");

type Seen =
  | { readonly kind: "signIn"; readonly signIn: SignIn }
  | { readonly kind: "signedOut" | "notChecked" | "off"; readonly mark: Mark };

function seeProvider(machine: AccountMachineSource, provider: ServerProvider): Seen | null {
  if (provider.installed === false) return null;
  const mark = markOf(provider);
  if (!provider.enabled) return { kind: "off", mark };
  const live = provider.auth.status !== "unknown";
  const auth = live ? provider.auth : (provider.lastKnownAuth ?? provider.auth);
  if (auth.status === "unauthenticated") return { kind: "signedOut", mark };
  const openModel = isOpenModelGroup(providerGroupOf(provider));
  const local = openModel && openModelPresetById(provider.openModelPreset)?.kind === "local";
  const known = { ...provider, auth };
  const perToken =
    !local && (openModel || isPerTokenProvider(known) || auth.type === "amazonBedrock");
  // An open model runs from a home that may name a Claude account; the key is the vendor's.
  const who = openModel ? { email: null, login: null } : whoOf(auth);
  const tokens = openModel ? [] : identityTokens(provider.usageLimits);
  if (auth.status === "unknown" && who.email === null && who.login === null && !tokens.length) {
    return { kind: "notChecked", mark };
  }
  // Several registry agents never confirm a sign-in: "unknown" beside a name from a
  // check that worked is their normal state. `lastKnownAuth` marks one that failed.
  const confirmed = live
    ? auth.status === "authenticated"
    : provider.lastKnownAuth === undefined && provider.status !== "error";
  const recorded = usageAccountKey(known);
  const byInstance = `${provider.driver}:instance:${provider.instanceId}`;
  const account = !local && !perToken;
  // Without a plan in it, the label would read as a second subscription.
  const { label, ...unlabelled } = auth;
  const shown: typeof auth = account && !labelIsPlan(known) ? unlabelled : auth;
  return {
    kind: "signIn",
    signIn: {
      mark,
      machine,
      hub: null,
      hubMachineId: null,
      instanceId: String(provider.instanceId),
      instance: maskedAccountText(provider.displayName) ?? mark.label,
      status: !machine.connected ? "lastSeen" : confirmed ? "in" : "lastKnown",
      kind: local ? "local" : perToken ? "apiKey" : "account",
      ...who,
      tokens,
      plan: provider.usageLimits?.planLabel?.trim() || shown.label?.trim() || null,
      checkedAt: timeOf(provider.checkedAt),
      limits: provider.usageLimits,
      useKeys: openModel
        ? [
            `${mark.key}:instance:${provider.instanceId}`,
            // Under a Claude address the use is Claude's to claim, not the vendor's.
            ...(recorded.includes(":instance:") ? [recorded] : []),
          ]
        : // The machine names no account in its records until a sign-in is confirmed.
          auth.status === "unknown" && who.login !== null
          ? unique([recorded, byInstance])
          : [recorded],
      filedUnder: openModel && !recorded.includes(":instance:") ? recorded : null,
      presentationId: machine.machineId,
      presentation: {
        entry: { target: { label: machine.name } },
        connection: { phase: machine.connected ? "connected" : "disconnected" },
        // Without its own name: the limit notices print it, and it may hold an address.
        serverConfig: { providers: [{ ...known, auth: shown, displayName: undefined }] },
      },
    },
  };
}

/** What a kept report says was signed in, for a machine this device has no snapshot of. */
function signInsOfReport(
  machine: AccountMachineSource,
  report: ShareReport,
  markOfKey: (accountKey: string, label: string | null) => Mark,
): SignIn[] {
  return report.accounts.flatMap((account): SignIn[] => {
    if (!account.signedIn) return [];
    const name = clean(usageAccountKeyName(account.accountKey));
    const rest = account.accountKey.slice(usageAccountKeyDriver(account.accountKey).length + 1);
    // The label is the instance's own name; the key says which agent it is.
    const mark = markOfKey(account.accountKey, account.label ?? null);
    return [
      {
        mark,
        machine,
        hub: null,
        hubMachineId: null,
        instanceId: account.accountKey,
        instance: maskedAccountText(account.label) ?? mark.label,
        status: "reported",
        kind: mark.key === "deepseek" ? "apiKey" : "account",
        email: name?.includes("@") ? name : null,
        login: name?.includes("@") ? null : name,
        tokens: /^(?:credential|subscription):/.test(rest) ? [rest] : [],
        plan: null,
        checkedAt: timeOf(report.readAt),
        limits: undefined,
        useKeys: [account.accountKey],
        filedUnder: null,
        presentationId: machine.machineId,
        presentation: {
          entry: { target: { label: machine.name } },
          connection: { phase: "disconnected" },
          serverConfig: { providers: [] },
        },
      },
    ];
  });
}

/** Accounts a usage hub reads. They have limits, but no machine is signed in to them. */
function signInsOfHubs(machine: AccountMachineSource): SignIn[] {
  return (machine.usageLimitSources ?? []).flatMap((source) =>
    source.accounts.map((account): SignIn => ({
      mark: markOf({ driver: account.driver }),
      machine: null,
      hub: maskedAccountText(source.label) ?? "a usage hub",
      hubMachineId: machine.machineId,
      // A loopback address names a different hub on each machine; any other is one shared hub.
      instanceId: LOOPBACK_HUB.test(source.id)
        ? `${machine.machineId}:${source.id}:${account.id}`
        : `${source.id}:${account.id}`,
      instance: maskedAccountText(account.id.replace(/\.json$/i, "")),
      status: machine.connected ? "in" : "lastSeen",
      kind: "account",
      ...whoOf(account),
      tokens: identityTokens(account.usageLimits),
      plan: account.usageLimits.planLabel?.trim() || account.plan?.trim() || null,
      checkedAt: timeOf(account.usageLimits.checkedAt),
      limits: account.usageLimits,
      useKeys: [],
      filedUnder: null,
      presentationId: `${machine.machineId}:hub`,
      presentation: {
        entry: { target: { label: machine.name } },
        connection: { phase: machine.connected ? "connected" : "disconnected" },
        serverConfig: {
          providers: [],
          usageLimitSources: [{ ...source, accounts: [account] }],
        },
      },
    })),
  );
}

const addTo = <K, V>(map: Map<K, Set<V>>, key: K, value: V) => {
  map.set(key, (map.get(key) ?? new Set<V>()).add(value));
};
const only = <V>(set: ReadonlySet<V> | undefined): V | null =>
  set?.size === 1 ? [...set][0]! : null;

/** One provider's sign-ins to accounts. The rules are in the module comment. */
function resolveIdentities(signIns: readonly SignIn[]) {
  const emailsOfLogin = new Map<string, Set<string>>();
  for (const { email, login, kind } of signIns) {
    if (kind === "account" && email && login) addTo(emailsOfLogin, login, `email:${email}`);
  }
  const named = (email: string | null, login: string | null) => {
    if (email) return { identity: `email:${email}`, ambiguous: false };
    if (!login) return null;
    const emails = emailsOfLogin.get(login);
    return {
      identity: only(emails) ?? `login:${login}`,
      ambiguous: (emails?.size ?? 0) > 1,
    };
  };
  const namesOfToken = new Map<string, Set<string>>();
  for (const signIn of signIns) {
    const who = signIn.kind === "account" ? named(signIn.email, signIn.login) : null;
    if (who && !who.ambiguous)
      for (const token of signIn.tokens) addTo(namesOfToken, token, who.identity);
  }
  const identify = (signIn: SignIn): { identity: string; ambiguous: boolean; named: boolean } => {
    const alone = `alone:${signIn.machine?.machineId ?? "hub"}:${signIn.instanceId}`;
    if (signIn.kind !== "account") {
      // A Console sign-in under a subscription's address is its own bill.
      const who = signIn.email ?? signIn.login ?? signIn.tokens[0];
      return { identity: who ? `api:${who}` : alone, ambiguous: false, named: false };
    }
    const who = named(signIn.email, signIn.login);
    if (who && !who.ambiguous) return { ...who, named: true };
    // A login that fits several accounts may be a different one on each machine.
    for (const token of signIn.tokens) {
      const names = namesOfToken.get(token);
      const name = only(names);
      if (name) return { identity: name, ambiguous: false, named: true };
      if (names) return { identity: alone, ambiguous: true, named: false };
    }
    return { identity: signIn.tokens[0] ?? alone, ambiguous: who !== null, named: false };
  };
  return { identify, named };
}

/** "ChatGPT Pro Subscription" and "Pro 5x" name one plan; "Max" and "Team" are two. */
const PLAN_NOISE = new Set(["claude", "chatgpt", "codex", "subscription", "plan", "account"]);
const planWords = (plan: string) =>
  new Set(
    plan
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word !== "" && !PLAN_NOISE.has(word)),
  );
const oneInOther = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  [...a].every((word) => b.has(word)) || [...b].every((word) => a.has(word));

type LimitWindow = ServerProviderUsageLimits["windows"][number];

const isRead = (signIn: SignIn) =>
  signIn.limits !== undefined && limitsNotice(signIn.limits) === null;

/**
 * Whether two readings can be of one quota. Use only grows until a limit resets, so
 * a later reading with less use, or with another reset while the earlier one still
 * runs, is of another quota or follows an early reset. Either way both must show:
 * the newer one would hide what is spent. `same` needs a shared reset with nothing
 * against it; `unknown` is all a reading without a comparable limit can say.
 */
function compareReadings(
  a: ServerProviderUsageLimits,
  b: ServerProviderUsageLimits,
  now: number,
): "same" | "conflict" | "unknown" {
  const [aAt, bAt] = [timeOf(a.checkedAt) ?? 0, timeOf(b.checkedAt) ?? 0];
  if (aAt === bAt) {
    const [one, other] = [compareInOrder(a, b, now), compareInOrder(b, a, now)];
    return one === "conflict" ? one : other;
  }
  return aAt < bAt ? compareInOrder(a, b, now) : compareInOrder(b, a, now);
}

function compareInOrder(
  older: ServerProviderUsageLimits,
  newer: ServerProviderUsageLimits,
  now: number,
): "same" | "conflict" | "unknown" {
  const resetOf = (window: LimitWindow) => timeOf(window.resetsAt);
  const live = (window: LimitWindow) => (resetOf(window) ?? Infinity) > now;
  // A hub sends no spending status, so its silence does not lift a block.
  if (refusesUse(older, now) && !refusesUse(newer, now)) return "conflict";
  let same = false;
  for (const before of older.windows.filter(live)) {
    const spent = before.usedPercent >= 100;
    const after = newer.windows.find((window) => window.id === before.id && live(window));
    if (after === undefined) {
      if (spent) return "conflict";
      continue;
    }
    const fell =
      after.usedPercent < before.usedPercent - ROUNDING_PERCENT ||
      (spent && after.usedPercent < 100);
    const [from, to] = [resetOf(before), resetOf(after)];
    if (from === null || to === null) {
      if (spent && fell) return "conflict";
      continue;
    }
    if (fell) return "conflict";
    if (Math.abs(from - to) <= SAME_RESET_MS) {
      // Two unused limits can share a reset by moving with the clock.
      if (before.usedPercent > 0 || after.usedPercent > 0) same = true;
      continue;
    }
    // Only an unused limit's reset moves, and only later.
    if (before.usedPercent > 0 || to < from) return "conflict";
  }
  return same ? "same" : "unknown";
}

/** Sign-ins read as one subscription so far. */
interface SubscriptionGroup {
  readonly signIns: readonly SignIn[];
  /** The keys the provider sent; none for a usage hub or a failed first read. */
  readonly keys: ReadonlySet<string>;
  /** The freshest reading of each key, hub account or sign-in in the group. */
  readonly readings: readonly ServerProviderUsageLimits[];
}

/**
 * Groups an account's sign-ins by subscription, so two quotas are never read as one.
 * Doubt keeps readings apart, and no step depends on the order of the machines.
 */
function splitSubscriptions(input: readonly SignIn[], now: number) {
  const orderOf = (signIn: SignIn) => `${signIn.presentationId}\u0000${signIn.instanceId}`;
  const signIns = input.toSorted((a, b) => (orderOf(a) < orderOf(b) ? -1 : 1));

  // A machine out of reach with no reading may only remember an earlier plan.
  const plansOf = (group: SubscriptionGroup) =>
    group.signIns.flatMap((signIn) => {
      const known = signIn.status === "in" || isRead(signIn);
      const words = planWords((known && signIn.plan) || "");
      return words.size > 0 ? [words] : [];
    });
  const samePlan = (a: SubscriptionGroup, b: SubscriptionGroup) =>
    plansOf(a).some((x) => plansOf(b).some((y) => oneInOther(x, y)));
  // A Codex pool is the workspace itself, so two of them are never one subscription.
  const poolsOf = (group: SubscriptionGroup) =>
    new Set(group.signIns.flatMap((signIn) => signIn.limits?.quotaPoolId ?? []));
  const otherPool = (a: SubscriptionGroup, b: SubscriptionGroup) => {
    const [left, right] = [poolsOf(a), poolsOf(b)];
    return left.size > 0 && right.size > 0 && ![...left].some((pool) => right.has(pool));
  };
  const otherSubscription = (a: SubscriptionGroup, b: SubscriptionGroup) =>
    otherPool(a, b) || (plansOf(a).length > 0 && plansOf(b).length > 0 && !samePlan(a, b));
  const compared = (a: SubscriptionGroup, b: SubscriptionGroup) =>
    a.readings.flatMap((x) => b.readings.map((y) => compareReadings(x, y, now)));

  type Rule = (a: SubscriptionGroup, b: SubscriptionGroup) => boolean;
  const apart: Rule = (a, b) => otherSubscription(a, b) || compared(a, b).includes("conflict");
  // Two versions of a CLI can key one subscription differently, so two keys may be
  // one, but only when the readings themselves say so.
  const sameReading: Rule = (a, b) => compared(a, b).includes("same");
  const twoKeys: Rule = (a, b) => a.keys.size > 0 && b.keys.size > 0;

  /** Joins linked groups, unless two of them cannot be one: then none of them is guessed. */
  const join = (groups: readonly SubscriptionGroup[], linked: Rule): SubscriptionGroup[] => {
    const left = new Set(groups);
    const joined: SubscriptionGroup[] = [];
    for (const first of groups) {
      if (!left.delete(first)) continue;
      const cluster = [first];
      for (const member of cluster)
        for (const other of left)
          if (!apart(member, other) && linked(member, other)) {
            left.delete(other);
            cluster.push(other);
          }
      const fits = cluster.every((a, index) =>
        cluster
          .slice(index + 1)
          .every((b) => !apart(a, b) && (!twoKeys(a, b) || sameReading(a, b))),
      );
      if (!fits) joined.push(...cluster);
      else
        joined.push({
          signIns: cluster.flatMap((group) => group.signIns),
          keys: new Set(cluster.flatMap((group) => [...group.keys])),
          readings: cluster.flatMap((group) => group.readings),
        });
    }
    return joined;
  };

  // One key, or one file of one hub, is one subscription whatever its readings say.
  const known = new Map<string, SignIn[]>();
  for (const signIn of signIns) {
    const key = subscriptionOf(signIn.limits);
    const id = key ? `key:${key}` : signIn.hub ? `hub:${signIn.instanceId}` : orderOf(signIn);
    known.set(id, [...(known.get(id) ?? []), signIn]);
  }
  let groups = [...known.values()].map((members): SubscriptionGroup => {
    const freshest = members
      .filter(isRead)
      .toSorted((a, b) => (timeOf(b.limits?.checkedAt) ?? 0) - (timeOf(a.limits?.checkedAt) ?? 0));
    const key = subscriptionOf(members[0]!.limits);
    return {
      signIns: members,
      keys: new Set(key ? [key] : []),
      readings: freshest.slice(0, 1).flatMap((signIn) => signIn.limits ?? []),
    };
  });
  // The strongest evidence first: the reading, then the plan, then nothing against it.
  groups = join(groups, sameReading);
  groups = join(groups, (a, b) => !twoKeys(a, b) && samePlan(a, b));
  groups = join(groups, (a, b) => !twoKeys(a, b));
  // What fits several subscriptions and was never read says so once.
  const unread: Rule = (a, b) =>
    [a, b].every((group) => group.keys.size === 0 && group.readings.length === 0);
  groups = join(groups, unread);

  // Readings that disagree do not prove a second subscription: a limit can be reset early.
  const rank = (group: SubscriptionGroup) =>
    group.keys.size > 0 ? 0 : group.readings.length > 0 ? 1 : 2;
  const ranked = groups.toSorted((a, b) => rank(a) - rank(b));
  // The most groups that all differ from each other: one that fits two known plans
  // must not stand in for both.
  const differs = ranked.map((a) => ranked.map((b) => twoKeys(a, b) || otherSubscription(a, b)));
  let most = 1;
  const count = (counted: number, left: readonly number[]) => {
    most = Math.max(most, counted);
    left.forEach((group, index) => {
      if (counted + left.length - index <= most) return;
      count(
        counted + 1,
        left.slice(index + 1).filter((other) => differs[group]![other]),
      );
    });
  };
  count(0, [...ranked.keys()]);
  return {
    groups: ranked.map((group) => group.signIns),
    subscriptions: most,
  };
}

function presentationsOf(signIns: readonly SignIn[]): LimitPresentationMap {
  const map = new Map<EnvironmentId, Presentation>();
  for (const { presentationId, presentation } of signIns) {
    const id = presentationId as EnvironmentId;
    const seen = map.get(id);
    map.set(
      id,
      seen === undefined
        ? presentation
        : {
            ...seen,
            serverConfig: {
              providers: [
                ...(seen.serverConfig?.providers ?? []),
                ...(presentation.serverConfig?.providers ?? []),
              ],
              usageLimitSources: [
                ...(seen.serverConfig?.usageLimitSources ?? []),
                ...(presentation.serverConfig?.usageLimitSources ?? []),
              ],
            },
          },
    );
  }
  return map;
}

const placeOf = (signIn: SignIn) => signIn.machine?.name ?? signIn.hub;
const unique = <T>(values: readonly (T | null | undefined)[]): T[] => [
  ...new Set(values.filter((value): value is T => value !== null && value !== undefined)),
];

const isFailed = (signIn: SignIn) => signIn.limits?.unavailable?.reason === "probeFailed";
/** The last lookup gave nothing, but an earlier reading is kept beside it. */
const isKept = ({ limits }: SignIn) =>
  limits?.unavailable !== undefined &&
  (limits.windows.length > 0 || limits.ordinaryUsageAllowed === false);

/**
 * When the refusal in force was last seen. Running out of credits has its own time,
 * which counts only when the provider names a limit reached.
 */
function refusedAt(limits: ServerProviderUsageLimits | undefined): number {
  const denied = limits?.ordinaryUsageAllowed === false || limits?.spendControlReached === true;
  const seen = [
    denied ? timeOf(limits?.nativeDenialObservedAt) : null,
    limits?.rateLimitReachedType ? timeOf(limits.nativeCreditDenialObservedAt) : null,
  ].flatMap((at) => at ?? []);
  return seen.length > 0 ? Math.max(...seen) : (timeOf(limits?.checkedAt) ?? 0);
}

/**
 * Where these sign-ins are at a limit that no reading shows: a refusal can come
 * without percentages, and a lookup that gives nothing leaves the last state. Only
 * a later reading of the same subscription by a machine lifts it.
 */
function refusedOn(signIns: readonly SignIn[], now: number): string[] {
  const lifted = ({ limits }: SignIn) => {
    const key = subscriptionOf(limits);
    const since = refusedAt(limits);
    return signIns.some(
      (other) =>
        key !== null &&
        other.hub === null &&
        isRead(other) &&
        subscriptionOf(other.limits) === key &&
        (timeOf(other.limits?.checkedAt) ?? 0) > since,
    );
  };
  return unique(
    signIns
      .filter(
        (signIn) =>
          signIn.limits !== undefined &&
          !isRead(signIn) &&
          isAtLimit({ driver: signIn.mark.driver as LimitDriver, limits: signIn.limits }, now) &&
          !lifted(signIn),
      )
      .map(placeOf),
  );
}

function limitsOf(signIns: readonly SignIn[], now: number): AccountLimits | null {
  // One subscription can still pool under two keys (an email here, only a login there).
  const row = subscriptionRows(
    collectLimitAccounts(presentationsOf(signIns)),
    [],
    {},
    now,
  ).toSorted(
    (a, b) => (b.checkedAt ?? 0) - (a.checkedAt ?? 0) || Number(a.offline) - Number(b.offline),
  )[0];
  if (row === undefined) return null;
  // Only a sign-in that was read can be the source; several may share its time.
  const sources = signIns.filter(
    (signIn) =>
      isRead(signIn) &&
      row.checkedAt !== null &&
      timeOf(signIn.limits?.checkedAt) === row.checkedAt,
  );
  const source =
    sources.find((signIn) =>
      row.windows.every((shown) =>
        signIn.limits?.windows.some(
          (window) => window.id === shown.id && remainingPercent(window) === shown.leftPercent,
        ),
      ),
    ) ?? sources[0];
  const readOn = source ? placeOf(source) : null;
  return {
    // The plan that came with the reading: an earlier one may be from before an upgrade.
    row: { ...row, plan: source?.plan ?? row.plan },
    machines: unique(signIns.map((signIn) => signIn.machine?.name)),
    readOn,
    // On the machine that was read, the sign-in that failed is named too.
    failedOn: unique(
      signIns
        .filter((signIn) => isFailed(signIn) || isKept(signIn))
        .map((signIn) => {
          const place = placeOf(signIn);
          return place === readOn && signIn.instance ? `${place} (${signIn.instance})` : place;
        }),
    ),
    refusedOn: refusedOn(signIns, now),
    old: row.checkedAt === null || now - row.checkedAt > OLD_READING_MS,
  };
}

/** Why these sign-ins show no limits. */
function noLimitsOf(signIns: readonly SignIn[], provider: string, now: number) {
  const message = collectUnreportedLimitAccounts(presentationsOf(signIns), [], {
    drivers: "all",
    driverLabel: () => provider,
  })[0]?.message;
  return {
    // A provider's own words can name the account.
    message: maskedAccountText(message) ?? "No limit reading from any machine.",
    failed: signIns.some((signIn) => isFailed(signIn) || isKept(signIn)),
    refusedOn: refusedOn(signIns, now),
  };
}

/**
 * Whether a machine's report would hold this driver's use if there were any. A
 * usage summary, all an older version sends, leaves Cursor out and names an
 * account only when the machine has one of that driver.
 */
function reportCovers(machine: AccountMachineSource, driver: string): boolean {
  if (machine.report === null) return false;
  if (machine.state?.kind !== "summary") return true;
  const held = machine.providers.filter(
    (provider) =>
      provider.auth.status === "authenticated" &&
      usageAccountKeyDriver(usageAccountKey(provider)) === driver,
  );
  return (driver === "claudeAgent" || driver === "codex") && held.length === 1;
}

const STATUS_ORDER: Record<SignInStatus, number> = {
  in: 0,
  lastKnown: 1,
  lastSeen: 2,
  reported: 3,
};
const KIND_ORDER: Record<AccountKind, number> = {
  account: 0,
  unnamed: 1,
  apiKey: 2,
  local: 3,
  past: 4,
  unattributed: 5,
};

export function buildAccountsOverview(input: {
  /** Every machine, whatever the page selects: `filterAccounts` narrows afterwards. */
  readonly machines: readonly AccountMachineSource[];
  /** The machines' reports merged for the period, with shared folders counted once. */
  readonly share: MachineShare;
  readonly now: number;
}): AccountsOverview {
  const { share, now } = input;
  const names = safeMachineNames(input.machines);
  const machines = input.machines.map((machine) => ({
    ...machine,
    name: names.get(machine.machineId) ?? machine.name,
  }));
  const givenNames = new Map(input.machines.map(({ machineId, name }) => [machineId, name]));
  const machineById = new Map(machines.map((machine) => [machine.machineId, machine]));
  const marks = new Map<string, Mark>();
  const signIns = new Map<string, SignIn[]>();
  const signedOut = new Map<string, Set<string>>();
  const notChecked = new Map<string, Set<string>>();
  /** Machine and provider pairs where who is signed in is not known. */
  const signInUnknown = new Set<string>();
  /** How many instances of a provider a machine has, so their names show only when needed. */
  const instances = new Map<string, number>();
  const noteMark = (mark: Mark) => {
    const seen = marks.get(mark.key);
    if (!seen) marks.set(mark.key, mark);
    // An icon comes from a live provider, which also names the agent best.
    else if (!seen.iconUrl && mark.iconUrl) marks.set(mark.key, mark);
  };
  const providerKeyOf = accountProviderKeyResolver(machines.flatMap((entry) => entry.providers));
  const markOfKey = (accountKey: string, label: string | null): Mark => {
    const key = providerKeyOf(accountKey, label);
    const preset = openModelPresetById(key) ? key : null;
    return (
      marks.get(key) ?? {
        key,
        label: safeLabel(providerKeyLabel(key)),
        driver: preset ? "claudeAgent" : driverOfProviderKey(key),
        openModelPreset: preset,
        iconUrl: null,
      }
    );
  };
  const addSignIn = (signIn: SignIn) => {
    noteMark(signIn.mark);
    signIns.set(signIn.mark.key, [...(signIns.get(signIn.mark.key) ?? []), signIn]);
    if (signIn.machine) {
      const key = `${signIn.machine.machineId}\u0000${signIn.mark.key}`;
      instances.set(key, (instances.get(key) ?? 0) + 1);
    }
  };
  const unseenMachines: string[] = [];
  for (const machine of machines) {
    if (machine.providers.length === 0) {
      if (machine.report) signInsOfReport(machine, machine.report, markOfKey).forEach(addSignIn);
      else unseenMachines.push(machine.name);
    }
    for (const provider of machine.providers) {
      const seen = seeProvider(machine, provider);
      if (seen === null) continue;
      if (seen.kind === "signIn") {
        addSignIn(seen.signIn);
        continue;
      }
      if (seen.kind !== "signedOut")
        signInUnknown.add(`${machine.machineId}\u0000${seen.mark.key}`);
      if (seen.kind === "off") continue;
      noteMark(seen.mark);
      addTo(seen.kind === "signedOut" ? signedOut : notChecked, seen.mark.key, machine.machineId);
    }
    signInsOfHubs(machine).forEach(addSignIn);
  }

  const drafts = new Map<string, Draft>();
  const draftOf = (mark: Mark, identity: string, kind: AccountKind): Draft => {
    const key = `${mark.key}\u0000${identity}`;
    let draft = drafts.get(key);
    if (draft === undefined) {
      draft = {
        identity,
        mark,
        kind,
        ambiguous: false,
        rawName: null,
        signIns: [],
        use: new Map(),
        otherPersiUse: null,
        inferred: false,
        includesApiKey: false,
        countedElsewhere: new Set(),
      };
      drafts.set(key, draft);
    }
    return draft;
  };
  const resolvers = new Map<string, ReturnType<typeof resolveIdentities>>();
  const byMachineKey = new Map<string, Draft>();
  /** Keys on a machine that also hold the use of a sign-in listed elsewhere. */
  const sharedKeys = new Set<string>();
  for (const [key, list] of signIns) {
    const resolver = resolveIdentities(list);
    resolvers.set(key, resolver);
    for (const signIn of list) {
      const { identity, ambiguous, named } = resolver.identify(signIn);
      const kind = signIn.kind === "account" ? (named ? "account" : "unnamed") : signIn.kind;
      const draft = draftOf(signIn.mark, identity, kind);
      draft.ambiguous ||= ambiguous;
      draft.rawName ??= signIn.email ?? signIn.login;
      if (signIn.email) draft.rawName = signIn.email;
      draft.signIns.push(signIn);
      if (!signIn.machine) continue;
      // It may be any account the machine used, so none of those is signed out for certain.
      if (kind === "unnamed") signInUnknown.add(`${signIn.machine.machineId}\u0000${key}`);
      if (signIn.filedUnder) {
        draft.countedElsewhere.add(signIn.machine.machineId);
        sharedKeys.add(`${signIn.machine.machineId}\u0000${signIn.filedUnder}`);
      }
      for (const useKey of signIn.useKeys) {
        const at = `${signIn.machine.machineId}\u0000${useKey}`;
        const holder = byMachineKey.get(at);
        // A subscription and a Console sign-in can share an address, and so a key.
        const wins = !holder || KIND_ORDER[draft.kind] < KIND_ORDER[holder.kind];
        if (wins) byMachineKey.set(at, draft);
        if (!holder || holder === draft) continue;
        (wins ? holder : draft).countedElsewhere.add(signIn.machine.machineId);
        (wins ? draft : holder).includesApiKey = true;
      }
    }
  }

  // Use, filed under the account that ran it. A key that only names an instance means
  // that instance on that machine: the same id elsewhere can be anyone's.
  const holderOf = (accountKey: string, machineId: string | null, label: string | null): Draft => {
    const here = machineId && byMachineKey.get(`${machineId}\u0000${accountKey}`);
    if (here) return here;
    const mark = markOfKey(accountKey, label);
    const providerKey = mark.key;
    noteMark(mark);
    const find = (identity: string) => drafts.get(`${providerKey}\u0000${identity}`);
    const name = clean(usageAccountKeyName(accountKey));
    if (name) {
      const email = name.includes("@") ? name : null;
      const who = resolvers.get(providerKey)?.named(email, email ? null : name);
      if (who?.ambiguous) return draftOf(mark, "unattributed", "unattributed");
      const identity = who?.identity ?? (email ? `email:${name}` : `login:${name}`);
      const known = find(identity) ?? find(`api:${name}`);
      if (known) return known;
      const past = draftOf(mark, identity, "past");
      past.rawName = name;
      return past;
    }
    const token = accountKey.slice(usageAccountKeyDriver(accountKey).length + 1);
    const holders = [...drafts.values()].filter(
      (draft) =>
        draft.mark.key === providerKey &&
        draft.signIns.some((signIn) => signIn.tokens.includes(token)),
    );
    return holders.length === 1 ? holders[0]! : draftOf(mark, "unattributed", "unattributed");
  };
  for (const subscription of share.subscriptions) {
    for (const machine of subscription.machines) {
      if (!isUsed(machine.total)) continue;
      const draft = holderOf(subscription.accountKey, machine.machineId, subscription.label);
      draft.use.set(
        machine.machineId,
        plus(draft.use.get(machine.machineId) ?? ZERO, machine.total),
      );
      if (
        subscription.identity === "current" ||
        // The instance may have had another sign-in at the time.
        (draft.kind === "account" && subscription.accountKey.includes(":instance:"))
      )
        draft.inferred = true;
      if (sharedKeys.has(`${machine.machineId}\u0000${subscription.accountKey}`))
        draft.includesApiKey = true;
    }
    if (isUsed(subscription.otherAccounts)) {
      const draft = holderOf(subscription.accountKey, null, subscription.label);
      draft.otherPersiUse = plus(draft.otherPersiUse ?? ZERO, subscription.otherAccounts);
    }
  }

  const useUnnamed = new Set(
    [...drafts.values()]
      .filter((draft) => draft.kind === "unattributed")
      .flatMap(({ mark, use }) => [...use.keys()].map((id) => `${id}\u0000${mark.key}`)),
  );
  const numbers = accountMaskNumbers([...drafts.values()].map((draft) => draft.rawName));
  const finish = (draft: Draft, index: number): UsageAccount => {
    const { kind, mark } = draft;
    const holding = kind === "account" || kind === "unnamed";
    const machineIds = unique([
      ...draft.signIns.map((signIn) => signIn.machine?.machineId),
      ...draft.use.keys(),
    ]);
    const rows = machineIds.map((machineId): AccountMachine => {
      const machine = machineById.get(machineId);
      const here = draft.signIns
        .filter((signIn) => signIn.machine?.machineId === machineId)
        .toSorted((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]);
      const best = here[0];
      const pair = `${machineId}\u0000${mark.key}`;
      const unnamed = best !== undefined && useUnnamed.has(pair);
      return {
        machineId,
        name: machine?.name ?? machineId,
        signIn: best?.status ?? null,
        signInUnknown:
          !best && (signInUnknown.has(pair) || (kind === "unattributed" && instances.has(pair))),
        checkedAt: best && best.status !== "in" ? best.checkedAt : null,
        signIns: here.length,
        instances:
          (instances.get(pair) ?? 0) > 1 ? unique(here.map((signIn) => signIn.instance)) : [],
        useCountedElsewhere: draft.countedElsewhere.has(machineId) && !draft.use.has(machineId),
        useUnnamed: unnamed,
        use:
          draft.use.get(machineId) ??
          (!unnamed &&
          machine &&
          reportCovers(machine, mark.driver) &&
          !draft.countedElsewhere.has(machineId)
            ? ZERO
            : null),
        state: machine?.state,
      };
    });
    const totals = rows.flatMap((row) => (row.use ? [row.use] : []));
    const use = totals.length > 0 ? totals.reduce(plus, ZERO) : null;
    const split = splitSubscriptions(draft.signIns, now);
    const read = holding
      ? split.groups.map((group) => ({ group, limits: limitsOf(group, now) }))
      : [];
    const limits = read.flatMap((entry) => entry.limits ?? []);
    const missing =
      limits.length === 0
        ? []
        : read
            .filter((entry) => entry.limits === null)
            .map(({ group }) => ({
              plan: maskedAccountText(unique(group.map((signIn) => signIn.plan))[0]),
              machines: unique(group.map(placeOf)),
              ...noLimitsOf(group, mark.label, now),
            }));
    const usePartial = rows.some(
      (row) =>
        row.use === null ||
        row.useUnnamed ||
        (row.state !== undefined && useFromLastReport(row.state)),
    );
    const noLimits =
      holding && limits.length === 0 ? noLimitsOf(draft.signIns, mark.label, now) : null;
    const signedIn = rows.filter((row) => row.signIn !== null);
    const reachable =
      signedIn.some((row) => row.signIn === "in") ||
      draft.signIns.some((signIn) => signIn.hub !== null && signIn.status === "in");
    const attention: AttentionReason[] = [];
    if (
      limits.some((entry) => entry.row.atLimit) ||
      [...limits, ...missing, ...(noLimits ? [noLimits] : [])].some(
        (entry) => entry.refusedOn.length > 0,
      )
    )
      attention.push("atLimit");
    if (limits.some((entry) => entry.old)) attention.push("oldReading");
    if (
      noLimits?.failed ||
      missing.some((entry) => entry.failed) ||
      limits.some((entry) => entry.failedOn.length > 0)
    )
      attention.push("noReading");
    if (draft.signIns.length > 0 && !reachable) attention.push("outOfReach");
    if (kind === "unnamed") attention.push("notNamed");
    const plans = unique([
      ...limits.map((entry) => entry.row.plan),
      ...missing.map((entry) => entry.plan),
      // A plan only an unread sign-in names still shows, unless a reading already names one.
      ...(limits.some((entry) => entry.row.plan) ? [] : draft.signIns.map((signIn) => signIn.plan)),
    ]).flatMap((plan) => maskedAccountText(plan) ?? []);
    const name = maskedAccountText(draft.rawName, numbers.get(draft.rawName ?? ""));
    const hubs = unique(draft.signIns.map((signIn) => signIn.hub));
    return {
      id: `account-${index + 1}`,
      kind,
      providerKey: mark.key,
      provider: marks.get(mark.key)?.label ?? mark.label,
      driver: mark.driver,
      openModelPreset: mark.openModelPreset,
      iconUrl: marks.get(mark.key)?.iconUrl ?? mark.iconUrl,
      name,
      ambiguous: draft.ambiguous,
      plans,
      machines: rows.toSorted(
        (a, b) =>
          Number(a.signIn === null) - Number(b.signIn === null) ||
          (b.use?.tokens ?? 0) - (a.use?.tokens ?? 0) ||
          a.name.localeCompare(b.name),
      ),
      signedInOn: signedIn.length,
      hubs,
      hubMachineIds: unique(draft.signIns.map((signIn) => signIn.hubMachineId)),
      limits,
      unread: missing.map(({ plan, machines: on, message, refusedOn: refused }) => ({
        plan,
        machines: on,
        message,
        refusedOn: refused,
      })),
      subscriptions: holding ? split.subscriptions : 1,
      noLimits,
      use,
      usePartial,
      useInferred: draft.inferred,
      useIncludesApiKey: draft.includesApiKey,
      otherPersiUse: draft.otherPersiUse,
      attention,
      search: [
        draft.rawName,
        name,
        mark.label,
        ...plans,
        ...hubs,
        ...rows.flatMap((row) => [row.name, givenNames.get(row.machineId), ...row.instances]),
      ]
        .filter(Boolean)
        .join("\n")
        .toLowerCase(),
    };
  };
  const finished = [...drafts.values()].map(finish);

  const refsOf = (ids: ReadonlySet<string> | undefined): MachineRef[] =>
    [...(ids ?? [])].map((machineId) => ({
      machineId,
      name: machineById.get(machineId)?.name ?? machineId,
    }));
  const labelOf = (key: string) => marks.get(key)?.label ?? providerKeyLabel(key);
  const groups = sortProviderKeys(marks.keys(), labelOf).map((key): AccountProviderGroup => {
    const mark = marks.get(key)!;
    const rows = finished
      .filter((account) => account.providerKey === key)
      .toSorted(
        (a, b) =>
          KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
          (b.use?.costUsd ?? 0) - (a.use?.costUsd ?? 0) ||
          (b.use?.tokens ?? 0) - (a.use?.tokens ?? 0) ||
          (a.name ?? "").localeCompare(b.name ?? ""),
      );
    return {
      key,
      label: mark.label,
      driver: mark.driver,
      openModelPreset: mark.openModelPreset,
      iconUrl: mark.iconUrl,
      ...countsOf(rows),
      signedOutOn: refsOf(signedOut.get(key)),
      notCheckedOn: refsOf(notChecked.get(key)),
    };
  });
  return {
    providers: groups.filter((group) => group.rows.length > 0),
    quiet: groups.filter((group) => group.rows.length === 0),
    accounts: groups.reduce((sum, group) => sum + group.accounts, 0),
    unseenMachines,
  };
}

function countsOf(rows: readonly UsageAccount[]) {
  const accounts = rows.filter((account) => account.kind === "account");
  return {
    rows,
    accounts: accounts.length,
    shared: accounts.filter((account) => account.signedInOn > 1).length,
    subscriptions: accounts.reduce((sum, account) => sum + account.subscriptions, 0),
    lastSeen: accounts.filter((account) => account.attention.includes("outOfReach")).length,
    unnamed: rows.filter((account) => account.kind === "unnamed").length,
    apiKeys: rows.filter((account) => account.kind === "apiKey").length,
    local: rows.filter((account) => account.kind === "local").length,
    machines: new Set(
      rows.flatMap((account) =>
        account.machines.flatMap((machine) => (machine.signIn ? [machine.machineId] : [])),
      ),
    ).size,
  };
}

export type AccountSharing = "all" | "shared" | "single" | "attention";

export interface AccountFilter {
  readonly text: string;
  readonly show: AccountSharing;
  /** The page's Providers filter keys; empty keeps every provider. */
  readonly drivers: ReadonlySet<string>;
  /** The page's machines; null keeps every machine. An account kept still shows all of its own. */
  readonly machineIds: ReadonlySet<string> | null;
}

/** The page's own filters, which narrow the counts too. */
export function scopeAccounts(
  providers: readonly AccountProviderGroup[],
  filter: Pick<AccountFilter, "drivers" | "machineIds">,
): readonly AccountProviderGroup[] {
  return providers.flatMap((group) => {
    if (!keepsProviderKey(filter.drivers, group.key)) return [];
    const machineIds = filter.machineIds;
    if (machineIds === null) return [group];
    const rows = group.rows.filter(
      (account) =>
        account.machines.some((machine) => machineIds.has(machine.machineId)) ||
        account.hubMachineIds.some((id) => machineIds.has(id)),
    );
    if (rows.length === 0) return [];
    const selected = (machine: MachineRef) => machineIds.has(machine.machineId);
    return [
      {
        ...group,
        ...countsOf(rows),
        signedOutOn: group.signedOutOn.filter(selected),
        notCheckedOn: group.notCheckedOn.filter(selected),
      },
    ];
  });
}

/** The tab's own search and view, which narrow the list but not the counts. */
export function filterAccounts(
  providers: readonly AccountProviderGroup[],
  filter: Pick<AccountFilter, "text" | "show">,
): readonly AccountProviderGroup[] {
  const words = filter.text.toLowerCase().split(/\s+/).filter(Boolean);
  return providers.flatMap((group) => {
    const rows = group.rows.filter(
      (account) =>
        words.every((word) => account.search.includes(word)) &&
        (filter.show === "all" ||
          (filter.show === "attention"
            ? account.attention.length > 0
            : filter.show === "shared"
              ? account.signedInOn > 1
              : account.signedInOn === 1)),
    );
    return rows.length > 0 ? [{ ...group, rows }] : [];
  });
}
