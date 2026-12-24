/**
 * UsageAccountResolution - names the subscription account a usage record ran on.
 *
 * Keeps which account every provider instance was signed in to, and when, in
 * `<stateDir>/usage-account-spans.json` (written at most once a minute and on
 * shutdown) with the limit readings that name the time before the spans. A
 * {@link AccountResolution} snapshot turns that into one resolver per
 * transcript folder or recorded instance, called with a record's time.
 *
 * Shared by the machine report and the usage summary (2005), so Usage >
 * Machines and the Cost and Tokens tabs name accounts the same way. The usage
 * service is built below this one in the server's layers, so this service
 * hands it the snapshot through {@link UsageService.attributeAccounts}. Only
 * this home's spans, readings and sign-ins name accounts: another Persi
 * account's provider logins never come out of a resolver here.
 *
 * @module usage/UsageAccountResolution
 */
import { USAGE_MACHINE_REPORT_HOURLY_DAYS, type ServerProvider } from "@specweave-studio/contracts";
import {
  isDeepSeekUsageSource,
  unknownUsageAccountKey,
  usageAccountKey,
} from "@specweave-studio/shared/usageAccountKey";
import { providerAccountOf } from "@specweave-studio/shared/usageProviderAccounts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import {
  type AccountReading,
  type AccountSpan,
  type ResolvedAccount,
  USAGE_ACCOUNT_SPANS_FILE,
  decodeReadingsFile,
  decodeSpansFile,
  encodeSpansFile,
  keepReadings,
  makeAccountResolver,
  pruneSpans,
  recordSighting,
} from "./usageAccountSpans.ts";
import { UsageLimitHistory } from "./UsageLimitHistory.ts";
import * as UsageService from "./UsageService.ts";

/** Names the account of a record written at a time. */
export type AccountResolver = (atMs: number) => ResolvedAccount;

/** What this home knows about its accounts at one moment, for one report or scan. */
export interface AccountResolution {
  readonly providers: ReadonlyArray<ServerProvider>;
  /** The account a signed-in instance is on now; null when it is signed out. */
  readonly signedInKey: (provider: ServerProvider | undefined) => string | null;
  /**
   * The resolver for a transcript folder of `driver` that these instances use
   * as their home; a folder no instance owns belongs to all of the driver's.
   */
  readonly forFolder: (
    driver: string,
    instanceIds: readonly string[],
    unknownAccountKey?: string,
  ) => AccountResolver;
  /** The resolver for turns Persi recorded on one instance; the same one each call. */
  readonly forInstance: (driver: string, instanceId: string) => AccountResolver;
  /** Every account key a span, a limit reading or a sign-in here names. */
  readonly knownKeys: ReadonlySet<string>;
  /** The provider account (email or login) a key names, memoised; null when none. */
  readonly providerAccount: (accountKey: string) => string | null;
}

export class UsageAccountResolution extends Context.Service<
  UsageAccountResolution,
  {
    /** Records the current sign-ins, then names accounts from everything kept. */
    readonly snapshot: Effect.Effect<AccountResolution>;
    /** Records which account each signed-in instance is on now. */
    readonly sight: (current: ReadonlyArray<ServerProvider>) => Effect.Effect<void>;
    /** Keeps the limit history's readings past its 14 days. */
    readonly keepHistoryReadings: Effect.Effect<void>;
    /** Writes the spans when they changed since the last write. */
    readonly flush: Effect.Effect<void>;
  }
>()("specweave-studio/usage/UsageAccountResolution") {}

/** Whether a provider names an account now: signed in, or a Copilot plan reading. */
function namesAccount(provider: ServerProvider): boolean {
  return (
    provider.auth.status === "authenticated" ||
    (provider.auth.status !== "unauthenticated" &&
      provider.usageLimits?.subscriptionKey?.startsWith("copilot:sha256:") === true)
  );
}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const history = yield* UsageLimitHistory;
  const usage = yield* UsageService.UsageService;
  const filePath = path.join(config.stateDir, USAGE_ACCOUNT_SPANS_FILE);

  const spansRaw = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
  const spans = decodeSpansFile(spansRaw);
  const keptReadings = decodeReadingsFile(spansRaw);
  // Bumped on every stored change; a save marks the version it wrote, so a
  // change during a write, or a failed write, is saved by the next flush.
  let version = 0;
  let savedVersion = 0;

  const sight = (current: ReadonlyArray<ServerProvider>) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      for (const provider of current) {
        // Only a signed-in instance names an account; a signed-out one keeps its last span.
        if (!namesAccount(provider)) continue;
        if (recordSighting(spans, provider.instanceId, usageAccountKey(provider), now)) {
          version += 1;
        }
      }
    });

  const flush = Effect.gen(function* () {
    if (version === savedVersion) return;
    const writing = version;
    pruneSpans(spans, yield* Clock.currentTimeMillis);
    yield* writeFileStringAtomically({
      filePath,
      contents: encodeSpansFile(spans, keptReadings),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.andThen(
        Effect.sync(() => {
          savedVersion = writing;
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("could not save usage account spans", { cause }),
      ),
    );
  });

  /** Limit readings of each driver from the history (14 days), kept past it. */
  const historyReadings = Effect.gen(function* () {
    const byDriver = new Map<string, AccountReading[]>();
    const limitHistory = yield* history.read({ sinceHours: USAGE_MACHINE_REPORT_HOURLY_DAYS * 24 });
    for (const series of limitHistory.series) {
      const list = byDriver.get(series.driver) ?? [];
      for (const sample of series.samples) {
        const at = Date.parse(sample.at);
        if (!Number.isNaN(at)) list.push({ at, accountKey: series.accountKey });
      }
      byDriver.set(series.driver, list);
    }
    const now = yield* Clock.currentTimeMillis;
    for (const [driver, list] of byDriver) {
      if (keepReadings(keptReadings, driver, list, now)) version += 1;
    }
    return byDriver;
  });

  const snapshot = Effect.gen(function* () {
    const current = yield* providers.getProviders;
    yield* sight(current);
    const instances = new Map(current.map((provider) => [provider.instanceId as string, provider]));
    const instancesByDriver = new Map<string, ServerProvider[]>();
    for (const provider of current) {
      const driver = isDeepSeekUsageSource(provider) ? "deepseek" : provider.driver;
      const list = instancesByDriver.get(driver) ?? [];
      list.push(provider);
      instancesByDriver.set(driver, list);
    }
    const signedInKey = (provider: ServerProvider | undefined): string | null =>
      provider !== undefined && namesAccount(provider) ? usageAccountKey(provider) : null;

    // Limit readings stand in for the time before spans were recorded. Kept
    // readings outlive the history, so a session they named keeps its account.
    const readingsByDriver = yield* historyReadings;
    // Every live reading counts; kept ones, thinned to one an hour, only reach back before them.
    for (const [driver, kept] of keptReadings) {
      const live = readingsByDriver.get(driver) ?? [];
      const firstLive = live.reduce((first, reading) => Math.min(first, reading.at), Infinity);
      readingsByDriver.set(driver, [...kept.filter((reading) => reading.at < firstLive), ...live]);
    }
    for (const list of readingsByDriver.values()) list.sort((a, b) => a.at - b.at);

    const forFolder = (
      driver: string,
      instanceIds: readonly string[],
      unknownAccountKey = unknownUsageAccountKey(driver),
    ): AccountResolver => {
      const driverInstances = instancesByDriver.get(driver) ?? [];
      // A folder no instance owns (OpenCode, Antigravity) belongs to the driver's instances.
      const owners =
        instanceIds.length > 0 ? instanceIds : driverInstances.map((p) => p.instanceId);
      const signedIn = owners.flatMap((id) => {
        const key = signedInKey(instances.get(id));
        return key === null ? [] : [key];
      });
      return makeAccountResolver({
        spans: owners.map((id): readonly AccountSpan[] => spans.get(id) ?? []),
        readings: driverInstances.length <= 1 ? (readingsByDriver.get(driver) ?? []) : null,
        currentAccountKey:
          driver !== "acpRegistry" && new Set(signedIn).size === 1 ? signedIn[0]! : null,
        unknownAccountKey,
      });
    };

    const byInstance = new Map<string, AccountResolver>();
    const forInstance = (driver: string, instanceId: string): AccountResolver => {
      let resolve = byInstance.get(instanceId);
      if (resolve === undefined) {
        // With nobody signed in, the instance itself is what the turns share.
        resolve =
          driver === "deepseek"
            ? () => ({ accountKey: `deepseek:instance:${instanceId}`, rule: "unknown" as const })
            : forFolder(driver, [instanceId], `${driver}:instance:${instanceId}`);
        byInstance.set(instanceId, resolve);
      }
      return resolve;
    };

    const knownKeys = new Set<string>();
    for (const list of spans.values()) for (const span of list) knownKeys.add(span.accountKey);
    for (const list of readingsByDriver.values()) {
      for (const reading of list) knownKeys.add(reading.accountKey);
    }
    for (const provider of current) {
      const key = signedInKey(provider);
      if (key !== null) knownKeys.add(key);
    }

    // A scan asks once per record; the keys are few.
    const accounts = new Map<string, string | null>();
    const providerAccount = (accountKey: string): string | null => {
      let account = accounts.get(accountKey);
      if (account === undefined) {
        account = providerAccountOf(accountKey);
        accounts.set(accountKey, account);
      }
      return account;
    };

    return {
      providers: current,
      signedInKey,
      forFolder,
      forInstance,
      knownKeys,
      providerAccount,
    } satisfies AccountResolution;
  });

  yield* usage.attributeAccounts(snapshot);
  yield* Effect.addFinalizer(() => usage.attributeAccounts(null).pipe(Effect.andThen(flush)));

  return {
    snapshot,
    sight,
    keepHistoryReadings: Effect.asVoid(historyReadings),
    flush,
  } satisfies UsageAccountResolution["Service"];
});

export const layer = Layer.effect(UsageAccountResolution, make);
