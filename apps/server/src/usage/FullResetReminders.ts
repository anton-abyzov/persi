/**
 * FullResetReminders — reminds the owner's phones before a banked full reset
 * expires unused: two days before and one day before, each once.
 *
 * Runs on the server so it needs no open window: it follows this machine's
 * provider snapshots and checks once a minute. Usage is otherwise read on a
 * schedule only while a window is in use, so when a reminder is due and the
 * reading is too old to trust, the check reads usage again first. What was sent is kept in
 * `<stateDir>/full-reset-reminders.json`, so a restart never repeats a
 * reminder. The relay sends each reminder once per phone, so machines that
 * share an account buzz the phone once. The desktop notification comes from
 * the app (`apps/web/.../alerts/resetExpiry.ts`) with the same wording.
 * Nothing here redeems a reset.
 *
 * @module usage/FullResetReminders
 */
import type { ProviderInstanceId, ServerProvider } from "@specweave-studio/contracts";
import type { RelayNotice } from "@specweave-studio/contracts/relay";
import {
  dueFullResetReminders,
  fullResetReminderKey,
  fullResetReminderText,
  fullResetWeekly,
} from "@specweave-studio/shared/fullResetReminders";
import { creditsReadAt, limitAccountKey } from "@specweave-studio/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as RelayNoticePublisher from "../relay/RelayNoticePublisher.ts";
import * as ServerSettings from "../serverSettings.ts";

export const FULL_RESET_REMINDERS_FILE = "full-reset-reminders.json";
const DAY = 24 * 60 * 60_000;
/** A reading older than this may miss a reset used elsewhere, so it waits for a fresh one. */
export const FULL_RESET_READING_MAX_AGE_MS = 6 * 60 * 60_000;
/** A failed send is tried again after this long. */
const RETRY_AFTER_MS = 15 * 60_000;
/** How long one pass waits for a usage read before it goes on without it. */
const READ_LIMIT = "60 seconds";
/** Sent records outlive their credit: a reset expires 30 days after it is granted. */
const KEEP_MS = 40 * DAY;

export interface PlannedFullResetReminder {
  readonly key: string;
  readonly title: string;
  readonly body: string;
}

const safeLabel = (provider: ServerProvider) => {
  const name = provider.displayName?.trim();
  if (name && !name.includes("@")) return name;
  return provider.driver.charAt(0).toUpperCase() + provider.driver.slice(1);
};

interface AccountReading {
  readonly accountKey: string;
  readonly provider: ServerProvider;
  /** When the reset balance was read: a turn's usage update carries it over unread. */
  readonly readAt: number;
  /** The enabled rows that can read this account again, in list order. */
  readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
}

/** Each account's newest reset balance, so an older row never speaks over it. */
function accountReadings(providers: ReadonlyArray<ServerProvider>): AccountReading[] {
  const readings = new Map<string, AccountReading>();
  for (const provider of providers) {
    const limits = provider.usageLimits;
    if (!limits?.resetCredits || limits.unavailable) continue;
    const accountKey = limitAccountKey(provider.driver, provider.auth.email, limits);
    if (accountKey === null) continue;
    const parsed = Date.parse(creditsReadAt(limits));
    const readAt = Number.isFinite(parsed) ? parsed : -Infinity;
    const known = readings.get(accountKey);
    const instanceIds = [
      ...(known?.instanceIds ?? []),
      ...(provider.enabled ? [provider.instanceId] : []),
    ];
    readings.set(
      accountKey,
      known && known.readAt >= readAt
        ? { ...known, instanceIds }
        : { accountKey, provider, readAt, instanceIds },
    );
  }
  return [...readings.values()];
}

const isFresh = (reading: AccountReading, now: number) =>
  now - reading.readAt <= FULL_RESET_READING_MAX_AGE_MS;

/**
 * The reminders due now, one per account, credit and stage, never naming the
 * account's email. An account whose reset balance is too old says nothing.
 */
export function planFullResetReminders(
  providers: ReadonlyArray<ServerProvider>,
  now: number,
  timeZone?: string,
): PlannedFullResetReminder[] {
  return accountReadings(providers)
    .filter((reading) => isFresh(reading, now))
    .flatMap(({ accountKey, provider }) => {
      const weekly = fullResetWeekly(provider.usageLimits?.windows, now);
      return dueFullResetReminders(provider.usageLimits?.resetCredits, now).map((reminder) => ({
        key: fullResetReminderKey(accountKey, reminder),
        ...fullResetReminderText(reminder, weekly, {
          label: safeLabel(provider),
          ...(timeZone ? { timeZone } : {}),
        }),
      }));
    });
}

/**
 * The accounts whose newest reset balance is too old to remind from although
 * it shows a reset due now: the keys of those reminders and the rows that can
 * read the account again.
 */
function staleFullResetReadings(providers: ReadonlyArray<ServerProvider>, now: number) {
  return accountReadings(providers)
    .filter((reading) => !isFresh(reading, now))
    .map(({ accountKey, provider, instanceIds }) => ({
      instanceIds,
      keys: dueFullResetReminders(provider.usageLimits?.resetCredits, now).map((reminder) =>
        fullResetReminderKey(accountKey, reminder),
      ),
    }))
    .filter(({ keys }) => keys.length > 0);
}

export function decodeSentFile(text: string): Map<string, number> {
  try {
    const parsed: unknown = JSON.parse(text);
    const sent = (parsed as { sent?: unknown })?.sent;
    if (sent === null || typeof sent !== "object" || Array.isArray(sent)) return new Map();
    return new Map(
      Object.entries(sent).filter(
        (entry): entry is [string, number] =>
          typeof entry[1] === "number" && Number.isFinite(entry[1]),
      ),
    );
  } catch {
    return new Map();
  }
}

export function encodeSentFile(sent: ReadonlyMap<string, number>, now: number): string {
  const kept = [...sent].filter(([, at]) => now - at < KEEP_MS);
  return `${JSON.stringify({ version: 1, sent: Object.fromEntries(kept) }, null, 2)}\n`;
}

export class FullResetReminders extends Context.Service<
  FullResetReminders,
  { readonly runOnce: Effect.Effect<void> }
>()("specweave-studio/usage/FullResetReminders") {}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* Crypto.Crypto;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const publisher = yield* RelayNoticePublisher.RelayNoticePublisher;
  const filePath = path.join(config.stateDir, FULL_RESET_REMINDERS_FILE);

  const sent = decodeSentFile(
    yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => "")),
  );
  const failedAt = new Map<string, number>();

  const save = (now: number) =>
    writeFileStringAtomically({ filePath, contents: encodeSentFile(sent, now) }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catchCause((cause) =>
        Effect.logWarning("could not save full-reset reminders", { cause }),
      ),
    );

  const noticeId = (key: string) =>
    crypto.digest("SHA-256", new TextEncoder().encode(key)).pipe(
      Effect.map((digest) =>
        [...digest]
          .slice(0, 20)
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join(""),
      ),
    );

  // The record and the relay see only a hash: the account key holds an email.
  const reminderId = (key: string) => noticeId(key).pipe(Effect.map((id) => `full-reset-${id}`));

  const triedAt = new Map<ProviderInstanceId, number>();
  /** Reads usage again for accounts with an unsent reminder due and a balance too old to send from. */
  const readStale = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const { instanceIds, keys } of staleFullResetReadings(
      yield* providers.getProviders,
      now,
    )) {
      // A row that just failed or hung lets the account's next row try on the next pass.
      const instanceId = instanceIds.find(
        (id) => now - (triedAt.get(id) ?? -Infinity) >= RETRY_AFTER_MS,
      );
      if (instanceId === undefined) continue;
      const ids = yield* Effect.forEach(keys, reminderId);
      if (ids.every((id) => sent.has(id))) continue;
      triedAt.set(instanceId, now);
      yield* providers.refreshInstance(instanceId).pipe(
        Effect.timeoutOption(READ_LIMIT),
        Effect.flatMap((answer) =>
          Option.isNone(answer)
            ? Effect.logWarning("a usage read for a full-reset reminder did not answer in time", {
                instanceId,
              })
            : Effect.void,
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("could not read usage for a full-reset reminder", { cause }),
        ),
      );
    }
  });

  const run = Effect.gen(function* () {
    const enabled = yield* settings.getSettings.pipe(
      Effect.map((value) => value.quotaAlertsEnabled),
      Effect.orElseSucceed(() => true),
    );
    if (!enabled) return;
    yield* readStale;
    const current = yield* providers.getProviders;
    const now = yield* Clock.currentTimeMillis;
    let changed = false;
    for (const reminder of planFullResetReminders(current, now)) {
      const id = yield* reminderId(reminder.key);
      if (sent.has(id) || now - (failedAt.get(id) ?? -Infinity) < RETRY_AFTER_MS) continue;
      const notice: RelayNotice = {
        noticeId: id,
        kind: "full_reset_expiry",
        title: reminder.title,
        body: reminder.body.slice(0, 240),
      };
      const outcome = yield* publisher.publish(notice);
      // Off (no Connect link, or phone alerts off) costs no request, so the stage stays
      // open and a phone paired or Connect restored later in the window still gets it.
      if (outcome === "off") continue;
      if (outcome === "failed") {
        failedAt.set(id, now);
        continue;
      }
      failedAt.delete(id);
      sent.set(id, now);
      changed = true;
    }
    if (changed) yield* save(now);
  });

  // One pass at a time: a snapshot change and the minute tick never send twice. Each pass
  // reads the providers after its wait, so it never sends from a list that has moved on.
  const lock = yield* Semaphore.make(1);
  const runOnce = lock.withPermits(1)(
    run.pipe(
      Effect.catchCause((cause) => Effect.logWarning("full-reset reminder pass failed", { cause })),
    ),
  );

  yield* providers.streamChanges.pipe(
    Stream.runForEach(() => runOnce),
    Effect.ignoreCause({ log: true }),
    Effect.forkScoped,
  );
  yield* Effect.forever(runOnce.pipe(Effect.andThen(Effect.sleep("60 seconds")))).pipe(
    Effect.ignoreCause({ log: true }),
    Effect.forkScoped,
  );

  return FullResetReminders.of({ runOnce });
});

export const layer = Layer.effect(FullResetReminders, make).pipe(
  Layer.provideMerge(RelayNoticePublisher.layer),
);
