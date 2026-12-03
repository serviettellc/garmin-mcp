import type { Env } from "../env";

/**
 * The only database surface the rest of the code sees.
 *
 * SQL is written once, in the subset SQLite (D1) and PostgreSQL share, with
 * PostgreSQL-style `$1, $2…` placeholders. Moving to PostgreSQL means adding
 * one more implementation of `Database` in this file and returning it from
 * `database()`; the queries and their callers stay as they are.
 */
export type Param = string | number | null;

export interface Statement {
  sql: string;
  params?: readonly Param[];
}

export interface Database {
  /** Rows as plain objects keyed by column name. */
  query<T = Record<string, unknown>>(sql: string, params?: readonly Param[]): Promise<T[]>;
  /** Run one statement. Resolves to the number of rows it changed. */
  execute(sql: string, params?: readonly Param[]): Promise<number>;
  /** Run several statements in order, as one transaction. Resolves to the rows each one changed. */
  batch(statements: readonly Statement[]): Promise<number[]>;
}

class D1 implements Database {
  constructor(private readonly db: D1Database) {}

  private prepare(sql: string, params: readonly Param[] = []): D1PreparedStatement {
    // The one dialect difference in the queries: D1 writes $1 as ?1.
    return this.db.prepare(sql.replace(/\$(\d+)/g, "?$1")).bind(...params);
  }

  async query<T = Record<string, unknown>>(sql: string, params?: readonly Param[]): Promise<T[]> {
    return (await this.prepare(sql, params).all<T>()).results;
  }

  async execute(sql: string, params?: readonly Param[]): Promise<number> {
    return (await this.prepare(sql, params).run()).meta.changes;
  }

  async batch(statements: readonly Statement[]): Promise<number[]> {
    const results = await this.db.batch(statements.map((statement) => this.prepare(statement.sql, statement.params)));
    return results.map((result) => result.meta.changes);
  }
}

/** The configured database, or null when the operator runs without one. */
export function database(env: Env): Database | null {
  return env.DB ? new D1(env.DB) : null;
}
