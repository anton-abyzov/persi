/**
 * UsageMachineReport - what this machine recorded per subscription account.
 *
 * Reads the same transcripts as the usage summary, names each record's account
 * through {@link UsageAccountResolution} (which account every provider instance
 * was signed in to, and when), and marks a session as Persi's when a thread
 * owns its native id. Providers that keep no transcript are read from the turns
 * Persi recorded. Clients merge the reports of every machine they reach.
 *
 * This service drives the account spans: it records sign-ins as the registry
 * changes and once a minute, and has them written. Claude sessions name their
 * owner in the session file; which account each owner is lives in
 * `<stateDir>/usage-claude-session-owners.json`.
 * With several Persi accounts on the computer, this home also publishes its
 * own sessions and recorded hours (see accountUsageShare.ts).
 *
 * @module usage/UsageMachineReport
 */
import {
  ClaudeSettings,
  ModelSelection,
  ProviderDriverKind,
  TurnTokenUsage,
  USAGE_MACHINE_REPORT_HOURLY_DAYS,
  USAGE_MACHINE_REPORT_MAX_DAYS,
  USAGE_MACHINE_REPORT_VERSION,
  UsageReadError,
  WS_METHODS,
  WsUsageMachineReportRpcGroup,
  type ServerProvider,
  type ServerSettings as ServerSettingsValue,
  type UsageDay,
  type UsageMachineAccount,
  type UsageMachineReport as UsageMachineReportResult,
  type UsageMachineReportInput,
} from "@specweave-studio/contracts";
import {
  isDeepSeekUsageSource,
  usageAccountKey,
  usageAccountKeyDriver,
} from "@specweave-studio/shared/usageAccountKey";
import { fingerprintKey } from "@specweave-studio/shared/usageMerge";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { withReadSnapshot } from "@specweave-studio/shared/nodeSqliteClient";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import * as ServerConfig from "../config.ts";
import { RpcInstrumentation } from "../observability/RpcInstrumentation.ts";
import { HostProcessEnvironment } from "@specweave-studio/shared/hostProcess";
import { claudeAccountConfigPath } from "../provider/loginWatch.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { mergeProviderInstanceEnvironment } from "../provider/ProviderInstanceEnvironment.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  type RecordedTurn,
  deepSeekNativeIds,
  reportingDriver,
  readRecordedTurns,
  uniqueTurns,
} from "./recordedUsage.ts";
import { totalsForTurn } from "./projectUsageAggregation.ts";
import {
  CLAUDE_SESSION_OWNERS_FILE,
  SESSION_HEAD_BYTES,
  decodeSessionOwnersFile,
  encodeSessionOwnersFile,
  learnOwnersFromVotes,
  observeSignedInOwner,
  parseSessionOwner,
  signedInOwnerOf,
} from "./claudeSessionOwners.ts";
import {
  CLAUDE_SHARED_OWNERS_FILE,
  decodeSharedOwnersFile,
  resolveOwnerAccount,
} from "./claudeSharedOwners.ts";
import { makeDayFormatter, resolveModelAliases } from "./usageAggregation.ts";
import * as UsageAccountResolution from "./UsageAccountResolution.ts";
import { MachineReportBuilder, otherAccountUsageKey } from "./usageMachineReportCore.ts";
import {
  type OwnedUsageHour,
  makeAccountUsageFiles,
  makeOwnedUsagePublisher,
  readOwnedSessionIds,
} from "./accountUsageShare.ts";
import type { AccountResolution } from "./usageAccountSpans.ts";
import { createOverrideRateTable, parseRateTable, type RateTable } from "./usagePricing.ts";
import * as UsageService from "./UsageService.ts";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Drivers whose usage the transcript scan already covers. Their recorded turns
 * are left out, or every in-app turn would count twice. Cursor is not here:
 * its scan source is the account's history from the vendor, the same on every
 * machine, so only recorded turns say which machine used it.
 */
export const TRANSCRIPT_DRIVERS = [
  "claudeAgent",
  "codex",
  "grok",
  "opencode",
  "antigravity",
] as const;

/** The driver behind a transcript provider kind. */
export function driverOfProvider(provider: string): string {
  return provider === "claude" ? "claudeAgent" : provider;
}

export const decodeRates = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ fetchedAtMs: Schema.Number, document: Schema.Unknown })),
);
const decodeTurnUsage = Schema.decodeUnknownOption(Schema.fromJsonString(TurnTokenUsage));
const decodeSelection = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));
const decodeDriver = Schema.decodeUnknownOption(ProviderDriverKind);

interface Pricing {
  readonly rates: RateTable;
  readonly priceOverrides: RateTable;
  readonly modelAliases: ReadonlyMap<string, string>;
}
type MutableHour = { -readonly [K in keyof OwnedUsageHour]: OwnedUsageHour[K] };

export class UsageMachineReport extends Context.Service<
  UsageMachineReport,
  {
    readonly read: (
      input: UsageMachineReportInput,
    ) => Effect.Effect<UsageMachineReportResult, UsageReadError>;
  }
>()("specweave-studio/usage/UsageMachineReport") {}

/** Days between two `YYYY-MM-DD` days, inclusive of both. Null when either is not a date. */
function daySpan(sinceDay: string, untilDay: string): number | null {
  const since = Date.parse(`${sinceDay}T00:00:00Z`);
  const until = Date.parse(`${untilDay}T00:00:00Z`);
  if (Number.isNaN(since) || Number.isNaN(until)) return null;
  return Math.round((until - since) / DAY_MS) + 1;
}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const resolution = yield* UsageAccountResolution.UsageAccountResolution;
  const usage = yield* UsageService.UsageService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const accountFiles = yield* makeAccountUsageFiles(config.baseDir);

  /** The cached rate table with this home's overrides and aliases. */
  const pricingFor = (current: ServerSettingsValue): Effect.Effect<Pricing> =>
    fs.readFileString(path.join(config.stateDir, "usage-model-rates.json")).pipe(
      Effect.flatMap(decodeRates),
      Effect.map((cached) => parseRateTable(cached.document)),
      Effect.orElseSucceed((): RateTable => new Map()),
      Effect.map((rates) => ({
        rates,
        priceOverrides: createOverrideRateTable(current.usagePriceOverrides),
        modelAliases: resolveModelAliases(current.usageModelAliases),
      })),
    );

  /**
   * A recorded turn of a provider that keeps no transcript, as the report counts it; null for
   * one the transcript scan covers or that names no instance or time.
   */
  const turnUse = (
    row: RecordedTurn,
    current: ServerSettingsValue,
    driverOf: (instanceId: string) => string | undefined,
    named: AccountResolution,
    pricing: Pricing,
  ) => {
    const instanceId = row.instance;
    const at = Date.parse(row.at);
    if (instanceId === null || Number.isNaN(at)) return null;
    const driver = reportingDriver(
      current.providerInstances,
      instanceId,
      row.driver ?? driverOf(instanceId),
    );
    // A second instance of a transcript provider is scanned from its folder.
    if ((TRANSCRIPT_DRIVERS as readonly string[]).includes(driver)) return null;
    const turnUsage = Option.getOrUndefined(decodeTurnUsage(row.usage ?? ""));
    const selected = Option.getOrUndefined(decodeSelection(row.selection ?? ""));
    const selection = selected?.instanceId === instanceId ? selected : undefined;
    const { rates, priceOverrides, modelAliases } = pricing;
    return {
      at,
      account: named.forInstance(driver, instanceId)(at),
      model:
        selection === undefined
          ? "unknown"
          : (modelAliases.get(selection.model) ?? selection.model),
      totals: totalsForTurn(turnUsage, selection, rates, priceOverrides, modelAliases),
    };
  };
  type TurnUse = NonNullable<ReturnType<typeof turnUse>>;
  const addHour = (hours: Map<string, MutableHour>, use: TurnUse) => {
    const hourStartMs = Math.floor(use.at / HOUR_MS) * HOUR_MS;
    const key = `${hourStartMs}\u0000${use.account.accountKey}\u0000${use.model}`;
    const hour = hours.get(key) ?? {
      hourStartMs,
      accountKey: use.account.accountKey,
      model: use.model,
      tokens: 0,
      costUsd: 0,
      requests: 0,
    };
    hour.tokens += use.totals.totalTokens;
    hour.costUsd += use.totals.equivalentCostUsd ?? 0;
    hour.requests += 1;
    hours.set(key, hour);
  };

  /** Provider sessions this home's threads own, and which of them count by recorded turns. */
  const ownedSessionIds = Effect.gen(function* () {
    const current = yield* settings.getSettings;
    const sessions = yield* readOwnedSessionIds(sql);
    const recorded = yield* deepSeekNativeIds(sql, current.providerInstances);
    return {
      sessions,
      recordedSessions: recorded.flatMap(({ native }) => (native ? [native] : [])),
    };
  });

  const publisher = makeOwnedUsagePublisher({
    files: accountFiles,
    last: yield* accountFiles.readOwn,
    hourlyDays: USAGE_MACHINE_REPORT_HOURLY_DAYS,
    // Recorded hours change with every turn; reading them costs a query and the spans.
    hoursEvery: 5,
    readSessions: ownedSessionIds,
    readHours: (sinceMs) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const current = yield* settings.getSettings;
        const named = yield* resolution.snapshot;
        const pricing = yield* pricingFor(current);
        const turns = yield* readRecordedTurns(
          sql,
          DateTime.formatIso(DateTime.makeUnsafe(sinceMs)),
          DateTime.formatIso(DateTime.makeUnsafe(now + DAY_MS)),
        );
        const drivers = new Map(
          named.providers.map((provider) => [provider.instanceId as string, provider.driver]),
        );
        const hours = new Map<string, MutableHour>();
        for (const row of uniqueTurns(turns)) {
          const use = turnUse(row, current, (id) => drivers.get(id), named, pricing);
          if (use !== null && use.at >= sinceMs) addHour(hours, use);
        }
        return [...hours.values()] as readonly OwnedUsageHour[];
      }),
  });

  const ownersPath = path.join(config.stateDir, CLAUDE_SESSION_OWNERS_FILE);
  const sessionOwners = decodeSessionOwnersFile(
    yield* fs.readFileString(ownersPath).pipe(Effect.orElseSucceed(() => "")),
  );
  const ownerLock = yield* Semaphore.make(1);
  let ownerVersion = 0;
  let savedOwnerVersion = 0;
  const saveOwners = ownerLock.withPermit(
    Effect.gen(function* () {
      if (ownerVersion === savedOwnerVersion) return;
      const writing = ownerVersion;
      yield* writeFileStringAtomically({
        filePath: ownersPath,
        contents: encodeSessionOwnersFile(sessionOwners),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.tap(() =>
          Effect.sync(() => {
            savedOwnerVersion = writing;
          }),
        ),
        Effect.catchCause((cause) => {
          return Effect.logWarning("could not save Claude session owners", { cause });
        }),
      );
    }),
  );

  const hostEnvironment = yield* HostProcessEnvironment;
  const decodeClaude = Schema.decodeOption(ClaudeSettings);
  // Observe sign-ins even when this machine has no transcripts and never opens Usage.
  const observeOwners = (current: ReadonlyArray<ServerProvider>) =>
    Effect.gen(function* () {
      const signedIn = current.filter(
        (provider) =>
          provider.driver === "claudeAgent" &&
          !isDeepSeekUsageSource(provider) &&
          provider.auth.status === "authenticated" &&
          provider.auth.email,
      );
      if (!signedIn.length) return;
      const config = yield* settings.getSettings;
      for (const provider of signedIn) {
        const explicit = config.providerInstances[provider.instanceId];
        if (explicit ? explicit.driver !== "claudeAgent" : provider.instanceId !== "claudeAgent")
          continue;
        const decoded = decodeClaude(
          explicit ? (explicit.config ?? {}) : config.providers.claudeAgent,
        );
        if (Option.isNone(decoded)) continue;
        const environment = mergeProviderInstanceEnvironment(
          explicit?.environment,
          hostEnvironment,
        );
        const home = yield* resolveClaudeHomePath(decoded.value, environment).pipe(
          Effect.provideService(Path.Path, path),
        );
        // Match ClaudeDriver. An old file inside the default .claude directory
        // must never shadow the active account in the user's home.
        const accountPath = yield* claudeAccountConfigPath(
          decoded.value.homePath.trim() || environment.CLAUDE_CONFIG_DIR?.trim() ? home : undefined,
        ).pipe(Effect.provideService(Path.Path, path));
        const account = signedInOwnerOf(
          yield* fs.readFileString(accountPath).pipe(Effect.orElseSucceed(() => "")),
        );
        if (
          observeSignedInOwner(
            sessionOwners,
            account,
            provider.auth.email,
            usageAccountKey(provider),
          )
        )
          ownerVersion += 1;
      }
    }).pipe(Effect.ignoreCause({ log: true }));

  const sight = (current: ReadonlyArray<ServerProvider>) =>
    resolution
      .sight(current)
      .pipe(Effect.andThen(observeOwners(current)), Effect.andThen(saveOwners));

  // The registry stream carries changes only, so seed it with what is there now.
  const sightings = yield* Stream.concat(
    Stream.fromEffect(providers.getProviders),
    providers.streamChanges,
  ).pipe(Stream.runForEach(sight), Effect.ignoreCause({ log: true }), Effect.forkScoped);
  let ticks = 0;
  const ticker = yield* Effect.forever(
    // A quiet registry still means the same accounts are signed in.
    Effect.sleep("60 seconds").pipe(
      Effect.andThen(providers.getProviders),
      Effect.flatMap(sight),
      // Hourly, so a machine nobody asks for a report still keeps its readings.
      Effect.andThen(
        Effect.suspend(() =>
          (ticks += 1) % 60 === 1
            ? resolution.keepHistoryReadings.pipe(Effect.ignoreCause({ log: true }))
            : Effect.void,
        ),
      ),
      // Every minute, so another account's figures leave a new session within a minute.
      Effect.andThen(publisher.tick),
      Effect.andThen(resolution.flush),
    ),
  ).pipe(Effect.forkScoped);
  // Stop both writers before retrying outstanding writes, including after sign-out.
  yield* Effect.addFinalizer(() =>
    Fiber.interrupt(sightings).pipe(
      Effect.andThen(Fiber.interrupt(ticker)),
      Effect.andThen(saveOwners),
      Effect.andThen(resolution.flush),
    ),
  );

  const failed = (detail: string) => (cause: unknown) =>
    new UsageReadError({ reason: "scanFailed", detail, cause });

  /** The first bytes of a file, or "" when it cannot be read. */
  const readHead = (file: string) =>
    fs.open(file, { flag: "r" }).pipe(
      Effect.flatMap((handle) => handle.readAlloc(SESSION_HEAD_BYTES)),
      Effect.map((bytes) => (Option.isSome(bytes) ? new TextDecoder().decode(bytes.value) : "")),
      Effect.scoped,
      Effect.orElseSucceed(() => ""),
    );

  /**
   * The owner of each wanted session in a Claude `projects` folder. A file's
   * owner line never changes, so each file is read once.
   */
  const ownersIn = (dir: string, wanted: ReadonlySet<string>) =>
    Effect.gen(function* () {
      const found = new Map<string, string>();
      let changed = false;
      const seen = new Set<string>();
      const projects = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
      for (const project of projects) {
        const folder = path.join(dir, project);
        const names = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed(() => []));
        for (const name of names) {
          if (!name.endsWith(".jsonl")) continue;
          const sessionId = name.slice(0, -".jsonl".length);
          const file = path.join(folder, name);
          seen.add(file);
          if (!wanted.has(sessionId)) continue;
          let owner = sessionOwners.files.get(file);
          if (owner === undefined) {
            const parsed = parseSessionOwner(yield* readHead(file));
            // A head too short to say is read again next time.
            if (parsed === undefined) continue;
            owner = parsed === null ? null : parsed.owner;
            sessionOwners.files.set(file, owner);
            changed = true;
          }
          if (owner !== null) found.set(sessionId, owner);
        }
      }
      // Files that are gone are forgotten, so the file stays as small as the folder.
      const prefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
      for (const file of [...sessionOwners.files.keys()]) {
        if (file.startsWith(prefix) && !seen.has(file)) {
          sessionOwners.files.delete(file);
          changed = true;
        }
      }
      return { found, changed };
    });

  const read = Effect.fn("UsageMachineReport.read")(function* (input: UsageMachineReportInput) {
    const days = daySpan(input.sinceDay, input.untilDay);
    if (days === null || days < 1) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
      });
    }
    if (days > USAGE_MACHINE_REPORT_MAX_DAYS) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `A machine report covers at most ${USAGE_MACHINE_REPORT_MAX_DAYS} days`,
      });
    }

    const now = yield* Clock.currentTimeMillis;
    const hourlySinceMs =
      Math.floor((now - USAGE_MACHINE_REPORT_HOURLY_DAYS * DAY_MS) / HOUR_MS) * HOUR_MS;
    // The scan reaches back far enough for the hourly series whatever range was asked.
    const hourlySinceDay = makeDayFormatter(input.timeZone)(hourlySinceMs);
    const scanSinceDay = (
      hourlySinceDay < input.sinceDay ? hourlySinceDay : input.sinceDay
    ) as UsageDay;

    const named = yield* resolution.snapshot;
    const current = named.providers;
    yield* observeOwners(current);
    yield* saveOwners;
    const instances = new Map(current.map((provider) => [provider.instanceId as string, provider]));
    const currentSettings = yield* settings.getSettings.pipe(
      Effect.mapError(failed("Server settings could not be read.")),
    );
    const configured = currentSettings.providerInstances as Readonly<
      Record<string, { readonly driver: string; readonly displayName?: string | undefined }>
    >;
    const { signedInKey } = named;

    // One snapshot for session ownership, project names and recorded turns.
    const scanSinceIso = `${scanSinceDay}T00:00:00.000Z`;
    // A day starts up to 14 hours before its UTC date, so read a day of slack.
    const turnsSinceIso = DateTime.formatIso(
      DateTime.makeUnsafe(Date.parse(scanSinceIso) - DAY_MS),
    );
    // A read snapshot on a WAL reader: the report never takes the write lock.
    const snapshot = yield* withReadSnapshot(
      sql,
      Effect.gen(function* () {
        const owned = yield* sql<{
          readonly native_id: string | null;
          readonly project_id: string | null;
        }>`
            SELECT json_extract(p.payload_json, '$.nativeThreadRef.nativeId') AS native_id,
                   t.project_id AS project_id
            FROM orchestration_v2_projection_provider_threads p
            LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = p.thread_id
            UNION
            SELECT json_extract(a.payload_json, '$.nativeThreadId') AS native_id,
                   t.project_id AS project_id
            FROM orchestration_v2_projection_run_attempts a
            LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = a.thread_id
          `;
        const projects = yield* sql<{ readonly project_id: string; readonly title: string }>`
            SELECT project_id, title FROM projection_projects
          `;
        const turns = yield* readRecordedTurns(
          sql,
          turnsSinceIso,
          DateTime.formatIso(
            DateTime.makeUnsafe(Date.parse(input.untilDay + "T00:00:00Z") + 2 * DAY_MS),
          ),
        );
        return { owned, projects, turns };
      }),
    ).pipe(Effect.mapError(failed("Persi's own records could not be read.")));

    const ownedSessions = new Map<string, string | null>();
    for (const row of snapshot.owned) {
      if (typeof row.native_id !== "string" || row.native_id.length === 0) continue;
      // A session two rows name keeps the row that knows its project.
      if (ownedSessions.get(row.native_id) == null) {
        ownedSessions.set(row.native_id, row.project_id ?? null);
      }
    }

    const builder = new MachineReportBuilder({
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      hourlySinceMs,
      ownedSessions,
    });

    // Read once: the scan and the other accounts' hours see the same files.
    const split = yield* accountFiles.split(Effect.succeed(new Set(ownedSessions.keys())));
    const claudeSources = new Map<number, string>();
    yield* usage.visitRecords(
      { sinceDay: scanSinceDay, untilDay: input.untilDay, timeZone: input.timeZone },
      {
        recordedTurns: snapshot.turns,
        split,
        accounts: named,
        onSource: (index, source) => {
          // Cursor's source is the vendor's account history, the same on every machine.
          if (source.provider === "cursor") return;
          const ownedBySession = source.provider === "claude";
          if (ownedBySession) {
            claudeSources.set(index, source.dir);
          }
          builder.setSource(index, {
            ownedBySession,
            key: fingerprintKey({
              hostId: source.hostId,
              provider: source.provider,
              resolvedHomePath: source.dir,
              volumeId: source.volumeId,
            }),
            provider: source.provider,
            resolve: named.forFolder(driverOfProvider(source.provider), source.instanceIds),
          });
        },
        onRecord: (record, sourceIndex, model, costUsd, unpriced) =>
          builder.addRecord(record, sourceIndex, model, costUsd, unpriced),
        onOtherAccountRecord: (record, sourceIndex, accountId, model, costUsd, unpriced) =>
          builder.addOtherAccountRecord(record, sourceIndex, accountId, model, costUsd, unpriced),
      },
    );
    // Another account's provider logins are its own: only those this home knows keep their keys.
    const knownKeys = named.knownKeys;
    for (const [accountId, other] of split?.others ?? []) {
      for (const hour of other.hours) {
        builder.addOtherAccountHour(accountId, {
          ...hour,
          accountKey: otherAccountUsageKey(hour.accountKey, accountId, knownKeys),
        });
      }
    }

    // Recorded turns of providers without transcripts, priced from the cached table.
    const pricing = yield* pricingFor(currentSettings);
    const ownHours = new Map<string, MutableHour>();
    for (const row of uniqueTurns(snapshot.turns)) {
      const use = turnUse(row, currentSettings, (id) => instances.get(id)?.driver, named, pricing);
      if (use === null) continue;
      builder.addTurn({
        atMs: use.at,
        account: use.account,
        model: use.model,
        tokens: use.totals.totalTokens,
        costUsd: use.totals.equivalentCostUsd,
        projectId: row.project ?? null,
        sessionKey: row.thread,
      });
      if (use.at >= hourlySinceMs) addHour(ownHours, use);
    }

    // Claude sessions name their owner; learn which account each owner is.
    let ownersChanged = false;
    const ownerBySession = new Map<number, ReadonlyMap<string, string>>();
    for (const [index, sessions] of builder.ownedSessions()) {
      const source = claudeSources.get(index);
      if (source === undefined) continue;
      const { found, changed } = yield* ownersIn(source, sessions);
      ownerBySession.set(index, found);
      if (changed) ownersChanged = true;
    }
    const votes = new Map<string, Map<string, number>>();
    for (const vote of builder.sessionVotes()) {
      const owner = ownerBySession.get(vote.source)?.get(vote.sessionId);
      if (owner === undefined) continue;
      const byAccount = votes.get(owner) ?? new Map<string, number>();
      byAccount.set(vote.accountKey, (byAccount.get(vote.accountKey) ?? 0) + vote.requests);
      votes.set(owner, byAccount);
    }
    if (learnOwnersFromVotes(sessionOwners, votes)) ownersChanged = true;
    if (ownersChanged) ownerVersion += 1;
    yield* saveOwners;

    // What the owner's other machines saw signed in (ClaudeOwnerSync keeps it).
    const sharedOwners = decodeSharedOwnersFile(
      yield* fs
        .readFileString(path.join(config.stateDir, CLAUDE_SHARED_OWNERS_FILE))
        .pipe(Effect.orElseSucceed(() => "")),
    );
    const built = builder.finish((index, sessionId) =>
      resolveOwnerAccount(sessionOwners, sharedOwners, ownerBySession.get(index)?.get(sessionId)),
    );

    const accounts = new Map<string, UsageMachineAccount>();
    const account = (accountKey: string): UsageMachineAccount | null => {
      const existing = accounts.get(accountKey);
      if (existing !== undefined) return existing;
      const driver = Option.getOrUndefined(decodeDriver(usageAccountKeyDriver(accountKey)));
      if (driver === undefined) return null;
      const created: UsageMachineAccount = {
        accountKey,
        driver,
        identity: built.identities.get(accountKey) ?? "current",
        signedIn: false,
      };
      accounts.set(accountKey, created);
      return created;
    };
    for (const accountKey of built.identities.keys()) {
      const entry = account(accountKey);
      // An instance's key carries no name a person knows; its configured name does.
      const instanceId = accountKey.split(":instance:")[1];
      const label =
        instanceId === undefined ? undefined : configured[instanceId]?.displayName?.trim();
      if (entry !== null && label) {
        accounts.set(accountKey, { ...entry, label: label as NonNullable<typeof entry.label> });
      }
    }
    // An account signed in here is listed even with no usage, so a client knows
    // this machine holds it and was heard from.
    for (const provider of current) {
      const accountKey = signedInKey(provider);
      if (accountKey === null) continue;
      const entry = account(accountKey);
      if (entry === null) continue;
      accounts.set(accountKey, {
        ...entry,
        signedIn: true,
        ...(provider.displayName === undefined ? {} : { label: provider.displayName }),
      });
    }

    // Hours past the turns this report read (a past range) are kept from the last write.
    const turnsUntilMs = Date.parse(input.untilDay + "T00:00:00Z") + 2 * DAY_MS;
    yield* deepSeekNativeIds(sql, currentSettings.providerInstances).pipe(
      Effect.flatMap((recorded) =>
        publisher.publish({
          sessions: ownedSessions.keys(),
          recordedSessions: recorded.flatMap(({ native }) => (native ? [native] : [])),
          hours: [
            ...ownHours.values(),
            ...publisher.hours().filter((hour) => hour.hourStartMs >= turnsUntilMs),
          ],
        }),
      ),
      Effect.ignoreCause({ log: true }),
    );

    const usedProjects = new Set(built.cells.flatMap((cell) => cell.projectId ?? []));
    const readAt = yield* DateTime.now;
    return {
      version: USAGE_MACHINE_REPORT_VERSION,
      readAt: DateTime.formatIso(readAt),
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      accounts: [...accounts.values()].sort((a, b) => a.accountKey.localeCompare(b.accountKey)),
      sources: built.sources,
      projects: snapshot.projects
        .filter((project) => usedProjects.has(project.project_id) && project.title.trim() !== "")
        .map((project) => ({ projectId: project.project_id, title: project.title.trim() })),
      cells: built.cells,
      hourly: built.hourly,
      hourlySinceMs,
      ...(built.otherAccounts.size === 0
        ? {}
        : {
            otherAccounts: [...built.otherAccounts].map(([accountId, cells]) => {
              const name = split?.others.get(accountId)?.name?.trim();
              return { accountId, ...(name ? { name } : {}), cells };
            }),
          }),
    } satisfies UsageMachineReportResult;
  });

  return {
    read: (input) =>
      read(input).pipe(
        Effect.catchDefect((defect) =>
          Effect.fail(
            failed("The machine report could not be built.")(Cause.squash(Cause.die(defect))),
          ),
        ),
      ),
  } satisfies UsageMachineReport["Service"];
});

export const layer = Layer.effect(UsageMachineReport, make).pipe(
  Layer.provide(UsageAccountResolution.layer),
);

export const layerRpcHandlers = WsUsageMachineReportRpcGroup.middleware(RpcInstrumentation).toLayer(
  Effect.gen(function* () {
    const report = yield* UsageMachineReport;
    return {
      [WS_METHODS.usageMachineReport]: (input) => report.read(input),
    };
  }),
);
