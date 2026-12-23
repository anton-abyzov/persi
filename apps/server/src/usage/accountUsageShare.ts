/**
 * Usage by Persi account on one computer (2005).
 *
 * Every account's home reads the same Claude, Codex and Grok transcripts, so
 * each home, once another account has a home here, publishes the provider
 * sessions its threads own in `<root>/accounts/usage-owned/<id>.json`, with
 * the hourly use of turns it recorded for providers that keep no transcript.
 * No titles, projects or thread ids. A home then counts its own sessions and
 * names the others' as another account's use. A session no home owns (the
 * CLI in a terminal) stays with the first account; an extra account never
 * counts it as its own.
 *
 * Homes read each other's files only, never another home's database.
 *
 * @module usage/accountUsageShare
 */
import {
  ACCOUNT_HOMES_DIRECTORY,
  ACCOUNT_USAGE_OWNED_DIRECTORY,
  MAIN_ACCOUNT_ID,
  accountListPath,
  accountOfHome,
  isAccountHomeId,
  readAccountList,
} from "@specweave-studio/shared/accountHomes";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { accountsOnComputer } from "../accountHome.ts";
import { writeFileStringAtomically } from "../atomicWrite.ts";

const FILE_VERSION = 1;

/** One hour of recorded turns of one provider account and model. */
export interface OwnedUsageHour {
  readonly hourStartMs: number;
  readonly accountKey: string;
  readonly model: string;
  readonly tokens: number;
  readonly costUsd: number;
  readonly requests: number;
}

export interface OwnedUsage {
  readonly accountId: string;
  readonly updatedAtMs: number;
  /** Provider session ids this home's threads own. */
  readonly sessions: readonly string[];
  readonly hours: readonly OwnedUsageHour[];
}

export function encodeOwnedUsage(owned: OwnedUsage): string {
  return JSON.stringify({ version: FILE_VERSION, ...owned });
}

/** Null for content that is not a file of this version. */
export function decodeOwnedUsage(json: string): OwnedUsage | null {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (raw.version !== FILE_VERSION || typeof raw.accountId !== "string") return null;
  const number = (field: unknown) =>
    typeof field === "number" && Number.isFinite(field) && field >= 0 ? field : null;
  const sessions = Array.isArray(raw.sessions)
    ? raw.sessions.filter((id): id is string => typeof id === "string" && id !== "")
    : [];
  const hours = (Array.isArray(raw.hours) ? (raw.hours as unknown[]) : []).flatMap(
    (entry): OwnedUsageHour[] => {
      if (typeof entry !== "object" || entry === null) return [];
      const hour = entry as Record<string, unknown>;
      const hourStartMs = number(hour.hourStartMs);
      const tokens = number(hour.tokens);
      const costUsd = number(hour.costUsd);
      const requests = number(hour.requests);
      if (
        hourStartMs === null ||
        tokens === null ||
        costUsd === null ||
        requests === null ||
        typeof hour.accountKey !== "string" ||
        hour.accountKey === "" ||
        typeof hour.model !== "string" ||
        hour.model === ""
      )
        return [];
      return [
        { hourStartMs, accountKey: hour.accountKey, model: hour.model, tokens, costUsd, requests },
      ];
    },
  );
  return {
    accountId: raw.accountId,
    updatedAtMs: number(raw.updatedAtMs) ?? 0,
    sessions,
    hours,
  };
}

export interface OtherAccountUsage {
  /** As the desktop app's account list names it; null when it does not. */
  readonly name: string | null;
  readonly hours: readonly OwnedUsageHour[];
}

export interface AccountUsageSplit {
  /** This home's account. */
  readonly accountId: string;
  /** The other account a provider session belongs to; null when it is this account's. */
  readonly otherOf: (sessionId: string) => string | null;
  readonly others: ReadonlyMap<string, OtherAccountUsage>;
}

/**
 * Who each session belongs to, seen from one home. Null when nothing changes:
 * the first account with no other account's file to read.
 */
export function makeAccountUsageSplit(input: {
  readonly accountId: string;
  readonly own: ReadonlySet<string>;
  readonly published: readonly OwnedUsage[];
  readonly names: ReadonlyMap<string, string | null>;
}): AccountUsageSplit | null {
  const published = input.published
    .filter((file) => file.accountId !== input.accountId)
    .toSorted((a, b) => a.accountId.localeCompare(b.accountId));
  const isMain = input.accountId === MAIN_ACCOUNT_ID;
  if (isMain && published.length === 0) return null;
  const ownerOf = new Map<string, string>();
  for (const file of published) {
    for (const session of file.sessions)
      if (!ownerOf.has(session)) ownerOf.set(session, file.accountId);
  }
  const others = new Map<string, OtherAccountUsage>();
  for (const file of published) {
    others.set(file.accountId, {
      name: input.names.get(file.accountId) ?? null,
      hours: file.hours,
    });
  }
  if (!isMain && !others.has(MAIN_ACCOUNT_ID)) {
    others.set(MAIN_ACCOUNT_ID, { name: input.names.get(MAIN_ACCOUNT_ID) ?? null, hours: [] });
  }
  return {
    accountId: input.accountId,
    otherOf: (sessionId) => {
      if (input.own.has(sessionId)) return null;
      return ownerOf.get(sessionId) ?? (isMain ? null : MAIN_ACCOUNT_ID);
    },
    others,
  };
}

/** Provider session ids this home's threads own, from its own database. */
export const readOwnedSessionIds = (sql: SqlClient.SqlClient) =>
  sql<{ readonly native_id: string | null }>`
    SELECT json_extract(payload_json, '$.nativeThreadRef.nativeId') AS native_id
    FROM orchestration_v2_projection_provider_threads
    UNION
    SELECT json_extract(payload_json, '$.nativeThreadId') AS native_id
    FROM orchestration_v2_projection_run_attempts
  `.pipe(
    Effect.map(
      (rows) =>
        new Set(
          rows.flatMap((row) =>
            typeof row.native_id === "string" && row.native_id !== "" ? [row.native_id] : [],
          ),
        ) as ReadonlySet<string>,
    ),
  );

/** The account files of the home at `baseDir`. Every read tolerates a missing or bad file. */
export const makeAccountUsageFiles = Effect.fn("accountUsageFiles.make")(function* (
  baseDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { id: accountId } = accountOfHome(baseDir);
  // Looked up on every use: the first extra account may be added while this server runs.
  const paths = Effect.sync(() => {
    const { root } = accountsOnComputer(baseDir);
    const homesDir = path.join(root, ACCOUNT_HOMES_DIRECTORY);
    const ownedDir = path.join(homesDir, ACCOUNT_USAGE_OWNED_DIRECTORY);
    return { root, homesDir, ownedDir, ownPath: path.join(ownedDir, `${accountId}.json`) };
  });
  const isAccountId = (id: string) => id === MAIN_ACCOUNT_ID || isAccountHomeId(id);

  /** The first account writes nothing until another account has a home here. */
  const othersExist =
    accountId !== MAIN_ACCOUNT_ID
      ? Effect.succeed(true)
      : paths.pipe(
          Effect.flatMap(({ homesDir }) => fs.readDirectory(homesDir)),
          Effect.map((names) => names.some(isAccountHomeId)),
          Effect.orElseSucceed(() => false),
        );

  const readPublished = Effect.gen(function* () {
    const { ownedDir } = yield* paths;
    const names = yield* fs.readDirectory(ownedDir).pipe(Effect.orElseSucceed(() => []));
    const files: OwnedUsage[] = [];
    for (const name of names) {
      const id = name.endsWith(".json") ? name.slice(0, -".json".length) : "";
      // This home's own file never changes its split.
      if (!isAccountId(id) || id === accountId) continue;
      const decoded = decodeOwnedUsage(
        yield* fs.readFileString(path.join(ownedDir, name)).pipe(Effect.orElseSucceed(() => "")),
      );
      // A file names the account it is for; a copied or renamed one is not trusted.
      if (decoded !== null && decoded.accountId === id) files.push(decoded);
    }
    return files as readonly OwnedUsage[];
  });

  // Names only: a report travels to this account's other devices, another account's address must not.
  const readNames = paths.pipe(
    Effect.flatMap(({ root }) => fs.readFileString(accountListPath(root))),
    Effect.map((json) => new Map(readAccountList(json).map((entry) => [entry.id, entry.name]))),
    Effect.orElseSucceed(() => new Map<string, string | null>()),
  );

  return {
    accountId,
    othersExist,
    /** What this home wrote last, to keep its hours across a restart. */
    readOwn: paths.pipe(
      Effect.flatMap(({ ownPath }) => fs.readFileString(ownPath)),
      Effect.map(decodeOwnedUsage),
      Effect.orElseSucceed(() => null),
    ),
    /** Writes this home's file when another account has a home here. Whether it wrote. */
    publish: (owned: Omit<OwnedUsage, "accountId">) =>
      Effect.gen(function* () {
        if (!(yield* othersExist)) return false;
        yield* writeFileStringAtomically({
          filePath: (yield* paths).ownPath,
          contents: encodeOwnedUsage({ accountId, ...owned }),
        });
        return true;
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.catchCause((cause) =>
          Effect.logWarning("could not publish this account's usage", { cause }).pipe(
            Effect.as(false),
          ),
        ),
      ),
    /**
     * The split from the other homes' files. `readOwn` runs only when another
     * account has published, so one account costs one folder read.
     */
    split: <E, R>(readOwn: Effect.Effect<ReadonlySet<string>, E, R>) =>
      Effect.gen(function* () {
        const published = yield* readPublished;
        if (accountId === MAIN_ACCOUNT_ID && published.length === 0) return null;
        const own = yield* readOwn;
        return makeAccountUsageSplit({ accountId, own, published, names: yield* readNames });
      }),
  };
});
