/**
 * Folds one machine's usage into `(day, account, model, origin, project,
 * source)` cells and an hourly series per account.
 *
 * Two feeds: transcript records, each named by the folder it came from, and
 * turns Persi recorded for providers that keep no transcript. A record
 * whose session a thread owns is `app` and takes that thread's project; any
 * other is `native`. Another Persi account's records on this computer (2005)
 * fold into cells of their own, and their hours are tagged with the account.
 *
 * Pure, so the grouping rules are testable without files or a database.
 *
 * @module usage/usageMachineReportCore
 */
import type {
  UsageAccountIdentityRule,
  UsageMachineCell,
  UsageMachineHour,
  UsageMachineOrigin,
  UsageMachineSource,
  UsageTokenTotals,
} from "@specweave-studio/contracts";
import {
  isUnknownUsageAccountKey,
  usageAccountKeyDriver,
} from "@specweave-studio/shared/usageAccountKey";

import type { ResolvedAccount } from "./usageAccountSpans.ts";
import { makeDayFormatter } from "./usageAggregation.ts";
import { totalTokens } from "./usageTranscripts.ts";

const HOUR_MS = 60 * 60 * 1000;

/** Strongest first; an account's identity is the weakest rule any of its cells used. */
const RULE_ORDER: readonly UsageAccountIdentityRule[] = [
  "recorded",
  "history",
  "current",
  "unknown",
];

export function weakerRule(
  a: UsageAccountIdentityRule,
  b: UsageAccountIdentityRule,
): UsageAccountIdentityRule {
  return RULE_ORDER.indexOf(a) >= RULE_ORDER.indexOf(b) ? a : b;
}

export interface MachineReportOptions {
  readonly timeZone: string;
  /** Cells are kept for days in this range; the hourly series has its own start. */
  readonly sinceDay: string;
  readonly untilDay: string;
  readonly hourlySinceMs: number;
  /**
   * Native session id to the project of the thread that owns it; null for a
   * thread without a project. A session missing here is not Persi's.
   */
  readonly ownedSessions: ReadonlyMap<string, string | null>;
}

export interface MachineReportSource {
  /** Fingerprint key shared by every environment that reads this folder. */
  readonly key: string;
  readonly provider: string;
  /** Names the account of a record written at the given time. */
  readonly resolve: (atMs: number) => ResolvedAccount;
  /**
   * The folder's session files name their owner (Claude), so a session's
   * account is settled in `finish` once owners are read, and `resolve` only
   * stands in for a session whose owner is not known.
   */
  readonly ownedBySession?: boolean;
}

/** The account a session's owner is, or null when nothing names it. */
export type SessionOwnerLookup = (sourceIndex: number, sessionId: string) => string | null;

/** Requests of one session that a sign-in or a nearby reading named. */
export interface SessionVote {
  readonly source: number;
  readonly sessionId: string;
  readonly accountKey: string;
  readonly requests: number;
}

/** The fields of a transcript record the report reads. */
export interface MachineReportRecord {
  readonly timestampMs: number;
  readonly sessionId: string;
  readonly totals: UsageTokenTotals;
}

export interface MachineReportTurn {
  readonly atMs: number;
  readonly account: ResolvedAccount;
  readonly model: string;
  readonly tokens: number;
  /** Null when the turn's tokens have no known price. */
  readonly costUsd: number | null;
  readonly projectId: string | null;
  /** Groups turns of one conversation, for the session count. */
  readonly sessionKey: string;
}

/**
 * The key another account's recorded hour travels under. A provider login this home knows (a
 * span, a reading or a sign-in here) keeps its key; any other is that account's own and folds
 * into `<driver>:other-account:<accountId>`, so its name never reaches this account's devices.
 */
export function otherAccountUsageKey(
  accountKey: string,
  accountId: string,
  known: ReadonlySet<string>,
): string {
  if (known.has(accountKey) || isUnknownUsageAccountKey(accountKey)) return accountKey;
  return `${usageAccountKeyDriver(accountKey)}:other-account:${accountId}`;
}

export interface MachineReportResult {
  readonly cells: readonly UsageMachineCell[];
  /** Other Persi accounts' cells, by account id; `native` and without a project. */
  readonly otherAccounts: ReadonlyMap<string, readonly UsageMachineCell[]>;
  readonly hourly: readonly UsageMachineHour[];
  /** Only folders that contributed, re-indexed; cells and hours point into it. */
  readonly sources: readonly UsageMachineSource[];
  readonly identities: ReadonlyMap<string, UsageAccountIdentityRule>;
}

interface MutableCell {
  readonly day: string;
  readonly accountKey: string;
  rule: UsageAccountIdentityRule;
  /** The session, for a folder whose sessions name their owner; else null. */
  readonly session: string | null;
  /** A sign-in seen at the time named the account: it outranks the session's owner. */
  readonly held: boolean;
  /** Requests whose account a sign-in or a nearby reading named. */
  strongRequests: number;
  readonly model: string;
  readonly origin: UsageMachineOrigin;
  readonly projectId: string | null;
  readonly source: number | null;
  readonly otherAccount: string | null;
  tokens: number;
  costUsd: number;
  requests: number;
  unpricedRequests: number;
  readonly sessions: Set<string>;
}

interface MutableHour {
  readonly hourStartMs: number;
  readonly accountKey: string;
  rule: UsageAccountIdentityRule;
  readonly session: string | null;
  readonly held: boolean;
  readonly origin: UsageMachineOrigin;
  readonly source: number | null;
  readonly otherAccount: string | null;
  tokens: number;
  costUsd: number;
  requests: number;
}

/** Micro-dollars are enough, and shorter numbers are cheaper on the wire. */
function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

export class MachineReportBuilder {
  readonly #options: MachineReportOptions;
  readonly #toDay: (timestampMs: number) => string;
  readonly #sources = new Map<number, MachineReportSource>();
  readonly #cells = new Map<string, MutableCell>();
  readonly #hours = new Map<string, MutableHour>();
  #lastCell: { readonly key: string; readonly cell: MutableCell } | null = null;

  constructor(options: MachineReportOptions) {
    this.#options = options;
    this.#toDay = makeDayFormatter(options.timeZone);
  }

  /** Describes a transcript folder before its records arrive. Folders never described are skipped. */
  setSource(index: number, source: MachineReportSource): void {
    this.#sources.set(index, source);
  }

  addRecord(
    record: MachineReportRecord,
    sourceIndex: number,
    model: string,
    costUsd: number,
    unpriced: boolean,
  ): void {
    const source = this.#sources.get(sourceIndex);
    if (source === undefined) return;
    const owner = this.#options.ownedSessions.get(record.sessionId);
    this.#add({
      session: source.ownedBySession === true && record.sessionId !== "" ? record.sessionId : null,
      atMs: record.timestampMs,
      account: source.resolve(record.timestampMs),
      model,
      origin: owner === undefined ? "native" : "app",
      projectId: owner ?? null,
      source: sourceIndex,
      tokens: totalTokens(record.totals),
      costUsd,
      unpriced,
      sessionKey: record.sessionId,
      otherAccount: null,
    });
  }

  /** A record of a session another Persi account on this computer owns. */
  addOtherAccountRecord(
    record: MachineReportRecord,
    sourceIndex: number,
    accountId: string,
    model: string,
    costUsd: number,
    unpriced: boolean,
  ): void {
    const source = this.#sources.get(sourceIndex);
    if (source === undefined) return;
    // This home's sign-ins never name another home's session: its owner line does, and it
    // teaches nothing about which account an owner is.
    const { accountKey, rule } = source.resolve(record.timestampMs);
    this.#add({
      session: source.ownedBySession === true && record.sessionId !== "" ? record.sessionId : null,
      atMs: record.timestampMs,
      account: { accountKey, rule },
      model,
      origin: "native",
      projectId: null,
      source: sourceIndex,
      tokens: totalTokens(record.totals),
      costUsd,
      unpriced,
      sessionKey: record.sessionId,
      otherAccount: accountId,
    });
  }

  /** An hour of turns another account recorded for a provider that keeps no transcript. */
  addOtherAccountHour(
    accountId: string,
    hour: {
      readonly hourStartMs: number;
      readonly accountKey: string;
      readonly model: string;
      readonly tokens: number;
      readonly costUsd: number;
      readonly requests: number;
    },
  ): void {
    if (hour.requests < 1) return;
    this.#add({
      session: null,
      atMs: hour.hourStartMs,
      account: { accountKey: hour.accountKey, rule: "recorded" },
      model: hour.model,
      origin: "native",
      projectId: null,
      source: null,
      tokens: hour.tokens,
      costUsd: hour.costUsd,
      unpriced: false,
      sessionKey: "",
      otherAccount: accountId,
      requests: Math.round(hour.requests),
    });
  }

  addTurn(turn: MachineReportTurn): void {
    this.#add({
      session: null,
      atMs: turn.atMs,
      account: turn.account,
      model: turn.model,
      origin: "app",
      projectId: turn.projectId,
      source: null,
      tokens: turn.tokens,
      costUsd: turn.costUsd ?? 0,
      unpriced: turn.costUsd === null,
      sessionKey: turn.sessionKey,
      otherAccount: null,
    });
  }

  #add(input: {
    readonly session: string | null;
    readonly atMs: number;
    readonly account: ResolvedAccount;
    readonly model: string;
    readonly origin: UsageMachineOrigin;
    readonly projectId: string | null;
    readonly source: number | null;
    readonly tokens: number;
    readonly costUsd: number;
    readonly unpriced: boolean;
    readonly sessionKey: string;
    readonly otherAccount: string | null;
    /** Requests this input stands for; one record or turn unless an hour is folded in. */
    readonly requests?: number;
  }): void {
    const requests = input.requests ?? 1;
    const { accountKey, rule } = input.account;
    // Only deferred sessions need it; elsewhere the account is already final.
    const held = input.session !== null && rule === "recorded" && input.account.strong === true;
    const day = this.#toDay(input.atMs);
    const inDays = day >= this.#options.sinceDay && day <= this.#options.untilDay;
    const inHours = input.atMs >= this.#options.hourlySinceMs;
    if (!inDays && !inHours) return;
    const tokens = Math.max(0, Math.round(input.tokens));

    if (inDays) {
      const key = [
        day,
        accountKey,
        input.model,
        input.origin,
        input.projectId ?? "",
        input.source ?? "",
        input.session ?? "",
        held ? "held" : "",
        input.otherAccount ?? "",
      ].join("\u0000");
      let cell = this.#lastCell?.key === key ? this.#lastCell.cell : this.#cells.get(key);
      if (cell === undefined) {
        cell = {
          day,
          accountKey,
          rule,
          session: input.session,
          held,
          strongRequests: 0,
          model: input.model,
          origin: input.origin,
          projectId: input.projectId,
          source: input.source,
          otherAccount: input.otherAccount,
          tokens: 0,
          costUsd: 0,
          requests: 0,
          unpricedRequests: 0,
          sessions: new Set<string>(),
        };
        this.#cells.set(key, cell);
      }
      this.#lastCell = { key, cell };
      cell.rule = weakerRule(cell.rule, rule);
      if (input.account.strong === true) cell.strongRequests += requests;
      cell.tokens += tokens;
      cell.costUsd += input.costUsd;
      cell.requests += requests;
      if (input.unpriced) cell.unpricedRequests += requests;
      if (input.sessionKey.length > 0) cell.sessions.add(input.sessionKey);
    }

    if (inHours) {
      const hourStartMs = Math.floor(input.atMs / HOUR_MS) * HOUR_MS;
      const key = [
        hourStartMs,
        accountKey,
        input.origin,
        input.source ?? "",
        input.session ?? "",
        held ? "held" : "",
        input.otherAccount ?? "",
      ].join("\u0000");
      let hour = this.#hours.get(key);
      if (hour === undefined) {
        hour = {
          hourStartMs,
          accountKey,
          rule,
          session: input.session,
          held,
          origin: input.origin,
          source: input.source,
          otherAccount: input.otherAccount,
          tokens: 0,
          costUsd: 0,
          requests: 0,
        };
        this.#hours.set(key, hour);
      }
      hour.rule = weakerRule(hour.rule, rule);
      hour.tokens += tokens;
      hour.costUsd += input.costUsd;
      hour.requests += requests;
    }
  }

  /** Sessions of folders whose sessions name their owner, by folder index. */
  ownedSessions(): ReadonlyMap<number, ReadonlySet<string>> {
    const sessions = new Map<number, Set<string>>();
    const add = (source: number | null, session: string | null) => {
      if (source === null || session === null) return;
      let set = sessions.get(source);
      if (set === undefined) sessions.set(source, (set = new Set()));
      set.add(session);
    };
    for (const cell of this.#cells.values()) add(cell.source, cell.session);
    for (const hour of this.#hours.values()) add(hour.source, hour.session);
    return sessions;
  }

  /** What sign-ins and nearby readings said about each owner-named session. */
  sessionVotes(): readonly SessionVote[] {
    const votes = new Map<string, SessionVote>();
    for (const cell of this.#cells.values()) {
      if (cell.session === null || cell.source === null || cell.strongRequests === 0) continue;
      const key = `${cell.source}\u0000${cell.session}\u0000${cell.accountKey}`;
      const known = votes.get(key);
      votes.set(key, {
        source: cell.source,
        sessionId: cell.session,
        accountKey: cell.accountKey,
        requests: (known?.requests ?? 0) + cell.strongRequests,
      });
    }
    return [...votes.values()];
  }

  /**
   * The report. A record a sign-in seen at its time names keeps that account;
   * any other record of a session whose owner `ownerOf` names is charged to
   * that account by the `recorded` rule; the rest keep what `resolve` said.
   */
  finish(ownerOf: SessionOwnerLookup = () => null): MachineReportResult {
    const identities = new Map<string, UsageAccountIdentityRule>();
    const settle = (
      accountKey: string,
      rule: UsageAccountIdentityRule,
      source: number | null,
      session: string | null,
      held: boolean,
    ) => {
      // A sign-in seen at the time wins: a session resumed after a switch runs on the new account.
      const owned = source === null || session === null || held ? null : ownerOf(source, session);
      const settled =
        owned === null ? { accountKey, rule } : { accountKey: owned, rule: "recorded" as const };
      const known = identities.get(settled.accountKey);
      identities.set(
        settled.accountKey,
        known === undefined ? settled.rule : weakerRule(known, settled.rule),
      );
      return settled.accountKey;
    };

    // Sessions are folded away once their account is settled.
    const cellsByKey = new Map<string, MutableCell>();
    const sessionsByKey = new Map<string, Set<string>>();
    for (const cell of this.#cells.values()) {
      const accountKey = settle(cell.accountKey, cell.rule, cell.source, cell.session, cell.held);
      const key = [
        cell.day,
        accountKey,
        cell.model,
        cell.origin,
        cell.projectId ?? "",
        cell.source ?? "",
        cell.otherAccount ?? "",
      ].join("\u0000");
      const merged = cellsByKey.get(key);
      if (merged === undefined) {
        cellsByKey.set(key, { ...cell, accountKey, session: null, held: false });
        sessionsByKey.set(key, new Set(cell.sessions));
        continue;
      }
      merged.tokens += cell.tokens;
      merged.costUsd += cell.costUsd;
      merged.requests += cell.requests;
      merged.unpricedRequests += cell.unpricedRequests;
      const sessions = sessionsByKey.get(key)!;
      for (const session of cell.sessions) sessions.add(session);
    }
    const hoursByKey = new Map<string, MutableHour>();
    for (const hour of this.#hours.values()) {
      const accountKey = settle(hour.accountKey, hour.rule, hour.source, hour.session, hour.held);
      const key = [
        hour.hourStartMs,
        accountKey,
        hour.origin,
        hour.source ?? "",
        hour.otherAccount ?? "",
      ].join("\u0000");
      const merged = hoursByKey.get(key);
      if (merged === undefined) {
        hoursByKey.set(key, { ...hour, accountKey, session: null, held: false });
        continue;
      }
      merged.tokens += hour.tokens;
      merged.costUsd += hour.costUsd;
      merged.requests += hour.requests;
    }

    // Only folders something came from travel, so their indexes are remapped.
    const used = new Set<number>();
    for (const cell of cellsByKey.values()) if (cell.source !== null) used.add(cell.source);
    for (const hour of hoursByKey.values()) if (hour.source !== null) used.add(hour.source);
    const order = [...used].sort((a, b) => a - b);
    const remap = new Map(order.map((index, position) => [index, position]));
    const sources = order.map((index): UsageMachineSource => {
      const source = this.#sources.get(index)!;
      return { key: source.key, provider: source.provider };
    });

    const allCells = [...cellsByKey]
      .map(([key, cell]): UsageMachineCell & { readonly otherAccount: string | null } => ({
        day: cell.day as UsageMachineCell["day"],
        accountKey: cell.accountKey,
        model: cell.model,
        origin: cell.origin,
        ...(cell.projectId === null ? {} : { projectId: cell.projectId }),
        ...(cell.source === null ? {} : { source: remap.get(cell.source)! }),
        tokens: cell.tokens,
        costUsd: roundUsd(cell.costUsd),
        requests: cell.requests,
        unpricedRequests: cell.unpricedRequests,
        sessions: sessionsByKey.get(key)!.size,
        otherAccount: cell.otherAccount,
      }))
      // Stable ordering keeps payloads diffable and snapshot tests meaningful.
      .sort(
        (a, b) =>
          a.day.localeCompare(b.day) ||
          a.accountKey.localeCompare(b.accountKey) ||
          a.model.localeCompare(b.model) ||
          a.origin.localeCompare(b.origin) ||
          (a.projectId ?? "").localeCompare(b.projectId ?? "") ||
          (a.source ?? -1) - (b.source ?? -1),
      );
    const cells: UsageMachineCell[] = [];
    const otherAccounts = new Map<string, UsageMachineCell[]>();
    for (const { otherAccount, ...cell } of allCells) {
      if (otherAccount === null) cells.push(cell);
      else otherAccounts.set(otherAccount, [...(otherAccounts.get(otherAccount) ?? []), cell]);
    }

    const hourly = [...hoursByKey.values()]
      .map((hour): UsageMachineHour => ({
        hourStartMs: hour.hourStartMs,
        accountKey: hour.accountKey,
        origin: hour.origin,
        ...(hour.source === null ? {} : { source: remap.get(hour.source)! }),
        tokens: hour.tokens,
        costUsd: roundUsd(hour.costUsd),
        requests: hour.requests,
        ...(hour.otherAccount === null ? {} : { otherAccount: hour.otherAccount }),
      }))
      .sort(
        (a, b) =>
          a.hourStartMs - b.hourStartMs ||
          a.accountKey.localeCompare(b.accountKey) ||
          (a.origin ?? "").localeCompare(b.origin ?? "") ||
          (a.source ?? -1) - (b.source ?? -1) ||
          (a.otherAccount ?? "").localeCompare(b.otherAccount ?? ""),
      );

    return { cells, otherAccounts, hourly, sources, identities };
  }
}
