import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from 'node:sqlite';

/**
 * Executes a read-only SQLite query using Node's built-in `node:sqlite`
 * module, always closing the handle and returning `[]` on any failure.
 */
export async function querySqliteReadOnly<T extends Record<string, unknown>>(
  dbPath: string,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  let db: DatabaseSyncType | undefined;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    const stmt = db.prepare(sql);
    const rows = stmt.all(...(params as SQLInputValue[]));
    return rows as T[];
  } catch {
    return [];
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors on read-only handles
      }
    }
  }
}
