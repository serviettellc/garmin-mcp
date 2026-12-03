import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The database starts on D1 (SQLite) and is meant to move to PostgreSQL without
 * rewriting queries. This reads the migrations and every SQL string in src/db
 * and fails on anything only one of the two understands.
 */

const root = (path: string) => resolve(dirname(fileURLToPath(import.meta.url)), "../..", path);

const BANNED: Array<[string, RegExp]> = [
  ["AUTOINCREMENT", /\bAUTOINCREMENT\b/i],
  ["INSERT OR … / REPLACE INTO", /\bINSERT\s+OR\s+\w+|\bREPLACE\s+INTO\b/i],
  ["WITHOUT ROWID", /\bWITHOUT\s+ROWID\b/i],
  ["rowid", /\b_?rowid_?\b/i],
  ["a clock or date function (pass times as parameters)", /\b(datetime|strftime|julianday|unixepoch|now|date|time)\s*\(|\bCURRENT_(TIMESTAMP|DATE|TIME)\b/i],
  ["PRAGMA", /\bPRAGMA\b/i],
  ["a ? placeholder (write $1, $2…)", /\?/],
  ["a backtick", /`/],
  ["a double quote (strings take single quotes; identifiers need none)", /"/],
  ["a SQLite JSON function or operator", /\bjsonb?_\w+\s*\(|->/i],
  ["ON CONFLICT without its columns", /\bON\s+CONFLICT\b(?!\s*\()/i],
];

const TYPES = new Set(["TEXT", "INTEGER", "BIGINT", "TIMESTAMPTZ"]);

function problems(sql: string): string[] {
  return BANNED.filter(([, pattern]) => pattern.test(sql)).map(([what]) => what);
}

/** Every string and template literal in a TypeScript source, skipping comments. */
function literals(source: string): string[] {
  const found: string[] = [];
  let i = 0;
  while (i < source.length) {
    const two = source.slice(i, i + 2);
    if (two === "//") i = source.indexOf("\n", i) + 1 || source.length;
    else if (two === "/*") i = source.indexOf("*/", i + 2) + 2 || source.length;
    else if (source[i] === '"' || source[i] === "'" || source[i] === "`") {
      const quote = source[i];
      let end = i + 1;
      while (end < source.length && source[end] !== quote) end += source[end] === "\\" ? 2 : 1;
      found.push(source.slice(i + 1, end));
      i = end + 1;
    } else i += 1;
  }
  return found;
}

const isSql = (value: string) => /^\s*(SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|WITH)\s/i.test(value);

function filesUnder(directory: string, extension: string): string[] {
  return readdirSync(root(directory), { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(extension))
    .map((name) => `${directory}/${name}`)
    .sort();
}

const queries = filesUnder("src/db", ".ts").flatMap((file) =>
  literals(readFileSync(root(file), "utf8"))
    .filter(isSql)
    .map((sql) => ({ file, sql, label: sql.trim().replace(/\s+/g, " ").slice(0, 60) })),
);

const migrations = filesUnder("migrations", ".sql").map((file) => ({
  file,
  // Comments may name what is banned; only the statements count.
  sql: readFileSync(root(file), "utf8").replace(/--.*$/gm, ""),
}));

describe("SQL stays within what SQLite and PostgreSQL share", () => {
  it("finds the queries and the migrations", () => {
    // A scan that silently finds nothing would pass everything below.
    expect(queries.length).toBeGreaterThanOrEqual(10);
    expect(migrations.length).toBeGreaterThanOrEqual(1);
  });

  it.each(queries)("$file: $label", ({ sql }) => {
    expect(problems(sql)).toEqual([]);
    // No interpolation: every value travels as a parameter.
    expect(sql).not.toContain("${");
    // PostgreSQL cannot type a parameter that is never used, so $1…$n with no gaps.
    const used = new Set([...sql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1])));
    expect([...used].sort((a, b) => a - b)).toEqual(Array.from({ length: used.size }, (_, index) => index + 1));
  });

  it.each(migrations)("$file", ({ sql }) => {
    expect(problems(sql)).toEqual([]);
    expect(sql).not.toMatch(/\$\d/);

    const statements = sql.split(";").map((statement) => statement.trim()).filter(Boolean);
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      // Safe to run twice, and nothing here but tables and indexes.
      expect(statement).toMatch(/^CREATE (TABLE|INDEX) IF NOT EXISTS \w+ /);

      const table = /^CREATE TABLE IF NOT EXISTS \w+ \(([\s\S]*)\)$/.exec(statement);
      if (!table) continue;
      const columns = table[1]!
        .split(/,(?![^(]*\))/)
        .map((line) => line.trim())
        .filter((line) => !/^(PRIMARY KEY|UNIQUE|FOREIGN KEY|CHECK|CONSTRAINT)\b/.test(line));
      expect(columns.length).toBeGreaterThan(0);
      for (const column of columns) {
        const type = column.split(/\s+/)[1];
        expect(TYPES.has(type ?? ""), `${column}: use one of ${[...TYPES].join(", ")}`).toBe(true);
      }
    }
  });

  it("catches the constructs it exists to catch", () => {
    for (const sql of [
      "CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT)",
      "INSERT OR REPLACE INTO t (id) VALUES ($1)",
      "INSERT OR IGNORE INTO t (id) VALUES ($1)",
      "CREATE TABLE t (id TEXT PRIMARY KEY) WITHOUT ROWID",
      "SELECT rowid FROM t",
      "SELECT * FROM t WHERE at > datetime('now')",
      "SELECT strftime('%Y', at) FROM t",
      "SELECT julianday(at) FROM t",
      "UPDATE t SET at = now()",
      "UPDATE t SET at = CURRENT_TIMESTAMP",
      "PRAGMA foreign_keys = ON",
      "SELECT * FROM t WHERE id = ?",
      "SELECT * FROM t WHERE id = ?1",
      "SELECT `id` FROM t",
      'SELECT * FROM t WHERE name = "x"',
      "SELECT json_extract(detail, '$.client') FROM t",
      "SELECT detail ->> 'client' FROM t",
      "INSERT INTO t (id) VALUES ($1) ON CONFLICT DO UPDATE SET id = excluded.id",
    ]) {
      expect(problems(sql), sql).not.toEqual([]);
    }
    expect(problems("INSERT INTO t (id, at) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET at = excluded.at")).toEqual([]);
    expect(literals("// `not this`\nconst a = `SELECT 1`; /* 'nor this' */ const b = \"it's\";")).toEqual(["SELECT 1", "it's"]);
  });
});
