import type { D1Client } from "@effect/sql-d1/D1Client";
import * as Cloudflare from "alchemy/Cloudflare";
import * as Drizzle from "alchemy/Drizzle";
import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import { getColumns, is, SQL, sql } from "drizzle-orm";
import type { EffectSQLiteD1Database } from "drizzle-orm/effect-d1";
import { SQLiteDialect, type SQLiteInsertValue, type SQLiteTable } from "drizzle-orm/sqlite-core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { SqlError } from "effect/sql/SqlError";

export type RelayDatabase = EffectSQLiteD1Database & {
  readonly $client: D1Client;
};

export class RelayDb extends Context.Service<RelayDb, RelayDatabase>()("studio-relay/db/RelayDb") {}

/** A drizzle query that can be compiled without running it. */
export interface BatchableQuery {
  readonly toSQL: () => { readonly sql: string; readonly params: ReadonlyArray<unknown> };
}

const dialect = new SQLiteDialect();

/**
 * A hand-written statement (for example `INSERT ... SELECT ... WHERE` with a
 * capacity condition) that `batch` can run. Use it only where the drizzle
 * builders cannot express the statement.
 */
export const rawQuery = (query: SQL): BatchableQuery => ({
  toSQL: () => dialect.sqlToQuery(query),
});

/**
 * One row for `insert(table).select(...)`, written only while `condition`
 * holds. The insert statement checks it, so nothing can commit in between.
 * Values are encoded as `values()` encodes them. Pass it as is: a builder made
 * from the Worker's `db` proxy renders as nothing inside another query.
 */
export const rowWhere = <T extends SQLiteTable>(
  table: T,
  row: SQLiteInsertValue<T>,
  condition: SQL,
): SQL => {
  const values = row as unknown as Record<string, unknown>;
  // Drizzle names every column of the table, in this order, for a raw select.
  const columns = Object.entries(getColumns<SQLiteTable>(table)).map(([key, column]) => {
    const value = values[key] === undefined ? (column.default ?? null) : values[key];
    return is(value, SQL) ? value : sql.param(value, column);
  });
  return sql`select ${sql.join(columns, sql`, `)} where ${condition}`;
};

/**
 * Runs the queries as one D1 batch: a single implicit transaction that
 * commits or rolls back as a whole. D1 has no interactive transactions, so
 * this replaces `withTransaction` for fixed sets of writes. Each result is the
 * raw row list (database column names) of the matching statement.
 */
export const batch = (
  db: RelayDatabase,
  queries: ReadonlyArray<BatchableQuery>,
): Effect.Effect<ReadonlyArray<ReadonlyArray<Record<string, unknown>>>, SqlError> =>
  db.$client.batch(
    queries.map((query) => {
      const compiled = query.toSQL();
      return db.$client.unsafe<Record<string, unknown>>(
        compiled.sql,
        compiled.params as Array<unknown>,
      );
    }),
  );

export const RelayD1Database = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const schema = yield* Drizzle.Schema("RelaySchema", {
    schema: "./src/persistence/schema.ts",
    out: "./migrations/d1",
    dialect: "sqlite",
  });
  return yield* Cloudflare.D1.Database("RelayDatabase", {
    primaryLocationHint: "wnam",
    migrations: schema,
  }).pipe(RemovalPolicy.retain(stage === "prod"));
});
