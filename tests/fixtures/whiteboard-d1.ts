import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { D1Database, D1PreparedStatement } from '../../functions/_lib/reviews';

export function createWhiteboardD1(beforeWhiteboardMigration?: (sqlite: DatabaseSync) => void) {
  const sqlite = new DatabaseSync(':memory:');
  beforeWhiteboardMigration?.(sqlite);
  sqlite.exec(readFileSync(new URL('../../migrations/0003_whiteboards.sql', import.meta.url), 'utf8'));
  const bound = new WeakMap<D1PreparedStatement, () => { meta: { changes: number } }>();

  function prepare(sql: string, parameters: SQLInputValue[] = []): D1PreparedStatement {
    const statement = sqlite.prepare(sql);
    const run = () => ({ meta: { changes: Number(statement.run(...parameters).changes) } });
    const prepared: D1PreparedStatement = {
      bind: (...values) => prepare(sql, values as SQLInputValue[]),
      async first<T>() { return (statement.get(...parameters) as T | undefined) ?? null; },
      async all<T>() { return { results: statement.all(...parameters) as T[] }; },
      async run() { return run(); },
    };
    bound.set(prepared, run);
    return prepared;
  }

  const db: D1Database = {
    prepare: (sql) => prepare(sql),
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => bound.get(statement)!());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return { db, sqlite };
}
