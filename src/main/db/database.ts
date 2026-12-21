import fs from 'node:fs';
import path from 'node:path';
import initSqlJs, { type Database, type SqlValue } from 'sql.js';
import { MIGRATIONS } from './migrations';

export type BindParams = Record<string, SqlValue> | SqlValue[];

/**
 * Real SQLite 3 persistence engine using sql.js (WebAssembly SQLite) with
 * atomic disk writes, versioned migrations, and zero native ABI risk on Windows 10/11 x64.
 */
export class SqliteDatabase {
  private db: Database | null = null;
  private readonly dbPath: string;
  private readonly isMemoryOnly: boolean;
  private inTransaction = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.isMemoryOnly = dbPath === ':memory:';
  }

  async open(): Promise<void> {
    if (this.db) return;

    const wasmLocate = (file: string): string => {
      const candidates = [
        path.join(process.cwd(), 'node_modules', 'sql.js', 'dist', file),
        path.join(__dirname, '..', '..', 'node_modules', 'sql.js', 'dist', file),
        path.join(
          process.resourcesPath || '',
          'app.asar.unpacked',
          'node_modules',
          'sql.js',
          'dist',
          file
        ),
      ];
      for (const candidate of candidates) {
        if (candidate && fs.existsSync(candidate)) {
          return candidate;
        }
      }
      return file;
    };

    const SQL = await initSqlJs({ locateFile: wasmLocate });

    if (!this.isMemoryOnly && fs.existsSync(this.dbPath)) {
      const buffer = fs.readFileSync(this.dbPath);
      this.db = new SQL.Database(buffer);
    } else {
      this.db = new SQL.Database();
    }

    this.db.run('PRAGMA foreign_keys = ON;');
    this.runMigrations();
    this.persist();
  }

  private ensureOpen(): Database {
    if (!this.db) {
      throw new Error('Banco SQLite ainda não foi inicializado. Chame open() primeiro.');
    }
    return this.db;
  }

  private runMigrations(): void {
    const db = this.ensureOpen();
    db.run(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);

    const appliedRows = this.all<{ version: number }>('SELECT version FROM schema_migrations');
    const applied = new Set(appliedRows.map((r) => r.version));

    // Before upgrading an existing database, keep a one-off backup copy of the previous schema
    // so an app update can never lose the user's data (keys, profile, history).
    const pending = MIGRATIONS.filter((m) => !applied.has(m.version));
    if (pending.length > 0 && applied.size > 0 && !this.isMemoryOnly && fs.existsSync(this.dbPath)) {
      // Named after the last schema version fully in place before the first pending migration.
      const currentVersion = Math.min(...pending.map((m) => m.version)) - 1;
      const backupPath = `${this.dbPath}.bak-v${currentVersion}`;
      try {
        if (!fs.existsSync(backupPath)) fs.copyFileSync(this.dbPath, backupPath);
      } catch {
        // Backup is best-effort; migrations remain transactional.
      }
    }

    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      db.run('BEGIN TRANSACTION;');
      try {
        if (migration.sql.trim()) db.exec(migration.sql);
        migration.run?.(db);
        const stmt = db.prepare(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)'
        );
        stmt.run([migration.version, migration.name, new Date().toISOString()]);
        stmt.free();
        db.run('COMMIT;');
      } catch (err) {
        db.run('ROLLBACK;');
        throw err;
      }
    }
  }

  run(sql: string, params: SqlValue[] = []): void {
    const db = this.ensureOpen();
    const stmt = db.prepare(sql);
    try {
      stmt.run(params);
    } finally {
      stmt.free();
    }
    if (!this.inTransaction) {
      this.persist();
    }
  }

  runAndGetChanges(sql: string, params: SqlValue[] = []): number {
    const db = this.ensureOpen();
    const stmt = db.prepare(sql);
    let changes = 0;
    try {
      stmt.run(params);
      changes = db.getRowsModified();
    } finally {
      stmt.free();
    }
    if (!this.inTransaction) {
      this.persist();
    }
    return changes;
  }

  get<T = Record<string, unknown>>(sql: string, params: SqlValue[] = []): T | null {
    const db = this.ensureOpen();
    const stmt = db.prepare(sql);
    try {
      stmt.bind(params);
      if (!stmt.step()) return null;
      return stmt.getAsObject() as T;
    } finally {
      stmt.free();
    }
  }

  all<T = Record<string, unknown>>(sql: string, params: SqlValue[] = []): T[] {
    const db = this.ensureOpen();
    const stmt = db.prepare(sql);
    const results: T[] = [];
    try {
      stmt.bind(params);
      while (stmt.step()) {
        results.push(stmt.getAsObject() as T);
      }
      return results;
    } finally {
      stmt.free();
    }
  }

  transaction<T>(fn: () => T): T {
    const db = this.ensureOpen();
    const outer = !this.inTransaction;
    if (outer) {
      this.inTransaction = true;
      db.run('BEGIN TRANSACTION;');
    }
    try {
      const result = fn();
      if (outer) {
        db.run('COMMIT;');
        this.inTransaction = false;
        this.persist();
      }
      return result;
    } catch (err) {
      if (outer) {
        try {
          db.run('ROLLBACK;');
        } finally {
          this.inTransaction = false;
        }
      }
      throw err;
    }
  }

  persist(): void {
    if (this.isMemoryOnly || !this.db) return;
    const dir = path.dirname(this.dbPath);
    fs.mkdirSync(dir, { recursive: true });
    const data = this.db.export();
    const tempPath = `${this.dbPath}.tmp`;
    fs.writeFileSync(tempPath, Buffer.from(data));
    fs.renameSync(tempPath, this.dbPath);
  }

  close(): void {
    if (!this.db) return;
    this.persist();
    this.db.close();
    this.db = null;
  }
}
