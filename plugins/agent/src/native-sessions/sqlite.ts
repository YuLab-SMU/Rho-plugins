import { nodeSqlite } from '../sqlite.js';

export type SqliteRow = Record<string, unknown>;
export type SqliteQuery = (dbFile: string, sql: string, params: import('node:sqlite').SQLInputValue[]) => SqliteRow[];
export const query: SqliteQuery = (dbFile, sql, params) => {
  const db = new (nodeSqlite().DatabaseSync)(dbFile, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 500; PRAGMA trusted_schema = OFF');
    return db.prepare(sql).all(...params);
  } finally { db.close(); }
};
