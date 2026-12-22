import type { SqlDatabase, SqlJsStatic, SqlValue } from 'sql.js';
import { SCHEMA_STATEMENTS } from '../services/storage-schema';

// EdgeOne Makers KV storage for eowarden.
//
// The storage repositories speak the D1 interface (prepare, bind, first, all,
// run, batch) with SQLite SQL. In KV mode every request opens an in-memory
// SQLite database (sql.js), loads the tables a statement touches from KV,
// runs the SQL unchanged, and writes the changed rows back to KV.
//
// KV is only reachable from Edge Functions, so reads and writes go through the
// signed bridge in edge-functions/eowarden-kv.js.

type BindValue = string | number | boolean | bigint | null | undefined | ArrayBuffer | ArrayBufferView;
type StoredValue = string | number | null | { $b: string };
type StoredRow = Record<string, StoredValue>;
export type StoredTable = { v: 1; rows: Record<string, StoredRow> };
export type TableChanges = { put: Record<string, StoredRow>; del: string[] };
type D1Result<Row> = { results: Row[]; success: true; meta: { changes: number; last_row_id: number; duration: number } };

export interface KvTableStore {
  load(tables: string[]): Promise<Record<string, StoredTable | null>>;
  commit(changes: Record<string, TableChanges>): Promise<void>;
}

export const KV_BRIDGE_PATH = '/eowarden-kv';
// Edge Functions accept request bodies up to 1 MB. Leave room for headers and JSON framing.
const MAX_COMMIT_BODY_BYTES = 768 * 1024;

const EXTRA_SCHEMA_STATEMENTS = [
  'CREATE TABLE IF NOT EXISTS rate_limit_buckets (bucket_key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_expires ON rate_limit_buckets(expires_at)',
];

// --- Bridge client ---

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function createKvBridgeStore(
  url: string,
  secret: string,
  fetchImpl: (request: Request) => Promise<Response> = (request) => fetch(request),
): KvTableStore {
  const encoder = new TextEncoder();
  const key = crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);

  async function call<T>(payload: unknown): Promise<T> {
    const body = JSON.stringify(payload);
    const timestamp = String(Date.now());
    const signature = toHex(await crypto.subtle.sign('HMAC', await key, encoder.encode(timestamp + '\n' + body)));
    const response = await fetchImpl(new Request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-NW-KV-Timestamp': timestamp,
        'X-NW-KV-Signature': signature,
      },
      body,
    }));
    if (!response.ok) throw new Error('eowarden KV request failed (' + response.status + ')');
    return response.json() as Promise<T>;
  }

  return {
    async load(tables) {
      const result = await call<{ tables?: Record<string, StoredTable | null> }>({ op: 'load', tables });
      return result.tables ?? {};
    },
    async commit(changes) {
      for (const chunk of chunkChanges(changes)) {
        await call({ op: 'commit', changes: chunk });
      }
    },
  };
}

// Split a commit so that each bridge request stays under the Edge Function body limit.
export function chunkChanges(changes: Record<string, TableChanges>, maxBytes = MAX_COMMIT_BODY_BYTES): Record<string, TableChanges>[] {
  const chunks: Record<string, TableChanges>[] = [];
  let current: Record<string, TableChanges> = {};
  let size = 0;
  const entry = (table: string): TableChanges => (current[table] ??= { put: {}, del: [] });
  const reserve = (bytes: number) => {
    if (size > 0 && size + bytes > maxBytes) {
      chunks.push(current);
      current = {};
      size = 0;
    }
    size += bytes;
  };
  for (const [table, change] of Object.entries(changes)) {
    for (const pk of change.del) {
      reserve(pk.length + 8);
      entry(table).del.push(pk);
    }
    for (const [pk, row] of Object.entries(change.put)) {
      reserve(pk.length + JSON.stringify(row).length + 8);
      entry(table).put[pk] = row;
    }
  }
  if (size > 0) chunks.push(current);
  return chunks;
}

// --- SQLite runtime shared by all requests in an instance ---

interface SqlRuntime {
  SQL: SqlJsStatic;
  template: Uint8Array;
  tables: string[];
  tablePattern: RegExp;
  primaryKeys: Map<string, string[]>;
  parents: Map<string, Set<string>>;
  children: Map<string, Set<string>>;
}

function isIgnorableSchemaError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return message.includes('already exists') || message.includes('duplicate column name');
}

function buildRuntime(SQL: SqlJsStatic): SqlRuntime {
  const db = new SQL.Database();
  try {
    db.run('CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    for (const statement of [...SCHEMA_STATEMENTS, ...EXTRA_SCHEMA_STATEMENTS]) {
      try {
        db.run(statement);
      } catch (error) {
        if (!isIgnorableSchemaError(error)) throw error;
      }
    }
    const tables = (db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")[0]?.values ?? [])
      .map((row) => String(row[0]));
    const primaryKeys = new Map<string, string[]>();
    const parents = new Map<string, Set<string>>();
    const children = new Map<string, Set<string>>();
    for (const table of tables) {
      parents.set(table, new Set());
      children.set(table, new Set());
    }
    for (const table of tables) {
      if (!/^[a-z][a-z0-9_]*$/.test(table)) throw new Error('Unsupported table name for KV storage: ' + table);
      const columns = db.exec(`PRAGMA table_info("${table}")`)[0]?.values ?? [];
      const keys = columns
        .filter((column) => Number(column[5]) > 0)
        .sort((a, b) => Number(a[5]) - Number(b[5]))
        .map((column) => String(column[1]));
      if (keys.length === 0) throw new Error('KV storage needs a primary key on table ' + table);
      primaryKeys.set(table, keys);
      for (const fk of db.exec(`PRAGMA foreign_key_list("${table}")`)[0]?.values ?? []) {
        const parent = String(fk[2]);
        parents.get(table)?.add(parent);
        children.get(parent)?.add(table);
      }
    }
    // Longest names first so that a table name never shadows a longer one.
    const alternatives = [...tables].sort((a, b) => b.length - a.length).join('|');
    return {
      SQL,
      template: db.export(),
      tables,
      tablePattern: new RegExp('\\b(' + alternatives + ')\\b', 'gi'),
      primaryKeys,
      parents,
      children,
    };
  } finally {
    db.close();
  }
}

let runtimePromise: Promise<SqlRuntime> | null = null;

function getRuntime(loadSqlJs: () => Promise<SqlJsStatic>): Promise<SqlRuntime> {
  runtimePromise ??= loadSqlJs().then(buildRuntime).catch((error) => {
    runtimePromise = null;
    throw error;
  });
  return runtimePromise;
}

// --- Value encoding ---

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeValue(value: SqlValue): StoredValue {
  return value instanceof Uint8Array ? { $b: bytesToBase64(value) } : value;
}

function decodeValue(value: StoredValue | undefined): SqlValue {
  if (value === undefined || value === null) return null;
  if (typeof value === 'object') return typeof value.$b === 'string' ? base64ToBytes(value.$b) : null;
  return value;
}

function toSqlValue(value: BindValue): SqlValue {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return value as string | number;
}

function isWriteStatement(sql: string): boolean {
  return !/^\s*(SELECT|PRAGMA|EXPLAIN)\b/i.test(sql);
}

// --- D1-compatible database ---

class KvStatement {
  constructor(
    private database: KvDatabase,
    readonly sql: string,
    readonly values: SqlValue[] = [],
  ) {}

  bind(...values: BindValue[]): KvStatement {
    return new KvStatement(this.database, this.sql, values.map(toSqlValue));
  }

  async first<Row>(column?: string): Promise<Row | null> {
    const row = (await this.all<Record<string, unknown>>()).results[0];
    if (!row) return null;
    return (column === undefined ? row : row[column] ?? null) as Row | null;
  }

  async all<Row>(): Promise<D1Result<Row>> {
    const [result] = await this.database.execute<Row>([this], false);
    return result;
  }

  async run<Row>(): Promise<D1Result<Row>> {
    return this.all<Row>();
  }

  async raw<Row extends unknown[]>(): Promise<Row[]> {
    const { results } = await this.all<Record<string, unknown>>();
    return results.map((row) => Object.values(row) as Row);
  }
}

class KvDatabase {
  // The adapter creates the full schema itself, like the PostgreSQL migrations do.
  readonly managedSchema = true;

  private db: SqlDatabase | null = null;
  private runtime: SqlRuntime | null = null;
  private loaded = new Set<string>();
  private snapshots = new Map<string, Map<string, string>>();
  private queue: Promise<unknown> = Promise.resolve();
  private failure: Error | null = null;

  constructor(
    private store: KvTableStore,
    private loadSqlJs: () => Promise<SqlJsStatic>,
  ) {}

  prepare(sql: string): KvStatement {
    return new KvStatement(this, sql);
  }

  async batch<Row>(statements: KvStatement[]): Promise<D1Result<Row>[]> {
    return this.execute<Row>(statements, true);
  }

  async exec(sql: string): Promise<{ count: number; duration: number }> {
    const statements = sql.split(';').map((part) => part.trim()).filter(Boolean).map((part) => this.prepare(part));
    await this.execute(statements, true);
    return { count: statements.length, duration: 0 };
  }

  // Statements run one at a time so that table loads and commits never interleave.
  execute<Row>(statements: KvStatement[], transaction: boolean): Promise<D1Result<Row>[]> {
    const next = this.queue.then(() => this.executeNow<Row>(statements, transaction));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async open(): Promise<{ db: SqlDatabase; runtime: SqlRuntime }> {
    if (this.failure) throw this.failure;
    if (!this.db || !this.runtime) {
      const runtime = await getRuntime(this.loadSqlJs);
      const db = new runtime.SQL.Database(runtime.template);
      db.run('PRAGMA foreign_keys = ON');
      this.runtime = runtime;
      this.db = db;
    }
    return { db: this.db, runtime: this.runtime };
  }

  private mentionedTables(runtime: SqlRuntime, sql: string): Set<string> {
    const found = new Set<string>();
    for (const match of sql.matchAll(runtime.tablePattern)) found.add(match[1].toLowerCase());
    return found;
  }

  // A write may check parent rows and cascade into child rows, so load both.
  private writeClosure(runtime: SqlRuntime, tables: Set<string>): Set<string> {
    const closure = new Set<string>();
    const descend = (table: string) => {
      if (closure.has(table)) return;
      closure.add(table);
      for (const child of runtime.children.get(table) ?? []) descend(child);
    };
    for (const table of tables) descend(table);
    const ascend = (table: string, seen: Set<string>) => {
      for (const parent of runtime.parents.get(table) ?? []) {
        if (seen.has(parent)) continue;
        seen.add(parent);
        ascend(parent, seen);
      }
    };
    const ancestors = new Set<string>();
    for (const table of closure) ascend(table, ancestors);
    for (const table of ancestors) closure.add(table);
    return closure;
  }

  private readTable(db: SqlDatabase, runtime: SqlRuntime, table: string): Map<string, string> {
    const keys = runtime.primaryKeys.get(table) ?? [];
    const rows = new Map<string, string>();
    const statement = db.prepare(`SELECT * FROM "${table}"`);
    try {
      while (statement.step()) {
        const row = statement.getAsObject();
        const encoded: StoredRow = {};
        for (const [column, value] of Object.entries(row)) encoded[column] = encodeValue(value);
        rows.set(JSON.stringify(keys.map((column) => encoded[column] ?? null)), JSON.stringify(encoded));
      }
    } finally {
      statement.free();
    }
    return rows;
  }

  private async ensureLoaded(db: SqlDatabase, runtime: SqlRuntime, tables: Iterable<string>): Promise<void> {
    const missing = [...tables].filter((table) => !this.loaded.has(table));
    if (missing.length === 0) return;
    const stored = await this.store.load(missing);
    db.run('PRAGMA foreign_keys = OFF');
    try {
      for (const table of missing) {
        const rows = Object.values(stored[table]?.rows ?? {});
        const columns = new Set(
          (db.exec(`PRAGMA table_info("${table}")`)[0]?.values ?? []).map((column) => String(column[1]))
        );
        const statements = new Map<string, ReturnType<SqlDatabase['prepare']>>();
        try {
          for (const row of rows) {
            const names = Object.keys(row).filter((name) => columns.has(name));
            if (names.length === 0) continue;
            const sql = `INSERT OR REPLACE INTO "${table}" (${names.map((name) => `"${name}"`).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`;
            let statement = statements.get(sql);
            if (!statement) {
              statement = db.prepare(sql);
              statements.set(sql, statement);
            }
            statement.bind(names.map((name) => decodeValue(row[name])));
            statement.step();
          }
        } finally {
          for (const statement of statements.values()) statement.free();
        }
        this.snapshots.set(table, this.readTable(db, runtime, table));
        this.loaded.add(table);
      }
    } finally {
      db.run('PRAGMA foreign_keys = ON');
    }
  }

  private collectChanges(db: SqlDatabase, runtime: SqlRuntime, tables: Iterable<string>): {
    changes: Record<string, TableChanges>;
    next: Map<string, Map<string, string>>;
  } {
    const changes: Record<string, TableChanges> = {};
    const next = new Map<string, Map<string, string>>();
    for (const table of tables) {
      const before = this.snapshots.get(table) ?? new Map<string, string>();
      const after = this.readTable(db, runtime, table);
      const change: TableChanges = { put: {}, del: [] };
      for (const [pk, row] of after) {
        if (before.get(pk) !== row) change.put[pk] = JSON.parse(row) as StoredRow;
      }
      for (const pk of before.keys()) {
        if (!after.has(pk)) change.del.push(pk);
      }
      if (change.del.length > 0 || Object.keys(change.put).length > 0) {
        changes[table] = change;
        next.set(table, after);
      }
    }
    return { changes, next };
  }

  private runStatement<Row>(db: SqlDatabase, statement: KvStatement, write: boolean): D1Result<Row> {
    const prepared = db.prepare(statement.sql);
    const results: Row[] = [];
    try {
      prepared.bind(statement.values);
      while (prepared.step()) results.push(prepared.getAsObject() as Row);
    } finally {
      prepared.free();
    }
    const changes = write ? db.getRowsModified() : 0;
    const lastRowId = write ? Number(db.exec('SELECT last_insert_rowid()')[0]?.values[0]?.[0] ?? 0) : 0;
    return { results, success: true, meta: { changes, last_row_id: lastRowId, duration: 0 } };
  }

  private async executeNow<Row>(statements: KvStatement[], transaction: boolean): Promise<D1Result<Row>[]> {
    const { db, runtime } = await this.open();
    const writes = statements.map((statement) => isWriteStatement(statement.sql));
    const readTables = new Set<string>();
    const writeTables = new Set<string>();
    statements.forEach((statement, index) => {
      for (const table of this.mentionedTables(runtime, statement.sql)) {
        (writes[index] ? writeTables : readTables).add(table);
      }
    });
    const touched = this.writeClosure(runtime, writeTables);
    await this.ensureLoaded(db, runtime, new Set([...readTables, ...touched]));

    if (!writes.some(Boolean)) {
      return statements.map((statement) => this.runStatement<Row>(db, statement, false));
    }

    const useTransaction = transaction || statements.length > 1;
    if (useTransaction) db.run('BEGIN');
    let results: D1Result<Row>[];
    try {
      results = statements.map((statement, index) => this.runStatement<Row>(db, statement, writes[index]));
      if (useTransaction) db.run('COMMIT');
    } catch (error) {
      if (useTransaction) {
        try { db.run('ROLLBACK'); } catch { /* the transaction was already closed */ }
      }
      throw error;
    }

    const { changes, next } = this.collectChanges(db, runtime, touched);
    if (Object.keys(changes).length > 0) {
      try {
        await this.store.commit(changes);
      } catch (error) {
        // The in-memory copy no longer matches KV. Refuse further work in this request.
        this.failure = error instanceof Error ? error : new Error(String(error));
        throw this.failure;
      }
      for (const [table, rows] of next) this.snapshots.set(table, rows);
    }
    return results;
  }
}

export function connectKvDatabase(store: KvTableStore, loadSqlJs: () => Promise<SqlJsStatic>): D1Database {
  return new KvDatabase(store, loadSqlJs) as unknown as D1Database;
}

export function kvBridgeUrl(vars: Record<string, string | undefined>): string | null {
  const explicit = vars.NW_KV_BRIDGE_URL?.trim();
  if (explicit) return explicit;
  const origin = vars.NODEWARDEN_PUBLIC_ORIGIN?.trim();
  if (!origin) return null;
  return new URL(KV_BRIDGE_PATH, origin).toString();
}
