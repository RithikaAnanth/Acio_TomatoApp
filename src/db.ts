import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { postgresMigrations } from "./migrations";

type Row = Record<string, unknown>;
export interface QuerySession {
  get<T extends Row>(sql: string, ...params: unknown[]): Promise<T | undefined>;
  all<T extends Row>(sql: string, ...params: unknown[]): Promise<T[]>;
  run(sql: string, ...params: unknown[]): Promise<{ changes: number }>;
}

const databaseUrl = process.env.DATABASE_URL;
const usePostgres = Boolean(databaseUrl) || process.env.DATABASE_DRIVER === "postgres";
const sqliteFilename = process.env.DATABASE_PATH ?? path.join(process.cwd(), "data", "tomato.sqlite");
let sqlite: Database.Database | undefined;
let pool: { query(sql: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>; connect(): Promise<{ query(sql: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>; release(): void }>; end(): Promise<void> } | undefined;

const transactionContext = new AsyncLocalStorage<QuerySession>();
const commitCallbacksContext = new AsyncLocalStorage<Array<() => void>>();
let sqliteLock: Promise<void> = Promise.resolve();

function acquireSqliteLock(): { wait: Promise<void>; release: () => void } {
  let release!: () => void;
  const previous = sqliteLock;
  sqliteLock = new Promise<void>(resolve => { release = resolve; });
  return { wait: previous, release };
}

function sqliteQuery(sql: string, params: unknown[]): { rows: Row[]; rowCount: number } {
  const statement = sqlite!.prepare(sql);
  if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql)) {
    const rows = statement.all(...params) as Row[];
    return { rows, rowCount: rows.length };
  }
  const result = statement.run(...params);
  return { rows: [], rowCount: result.changes };
}

function postgresParams(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

const numericColumns = new Set([
  "capacity", "lat", "lng", "last_seen_at", "created_at", "accepted_at", "ready_at", "picked_up_at",
  "delivered_at", "updated_at", "total", "delivery_lat", "delivery_lng", "quantity", "unit_price",
  "available_at", "attempts", "expires_at", "surge_multiplier", "amount", "received_at", "count", "load",
  "restaurant_lat", "restaurant_lng", "rider_lat", "rider_lng",
]);

function normalizeRows(rows: Row[]): Row[] {
  return rows.map(row => {
    const normalized: Row = { ...row };
    for (const [key, value] of Object.entries(normalized)) {
      if (numericColumns.has(key) && typeof value === "string" && value !== "" && Number.isFinite(Number(value))) {
        normalized[key] = Number(value);
      }
    }
    return normalized;
  });
}

async function performQuery<T extends Row>(sql: string, params: unknown[], connection?: QuerySession): Promise<{ rows: T[]; rowCount: number }> {
  if (usePostgres) {
    const target = (connection ?? transactionContext.getStore()) as unknown as { query(sql: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }> } | undefined;
    const result = await (target ?? pool!).query(postgresParams(sql), params);
    return { rows: normalizeRows(result.rows) as T[], rowCount: result.rowCount ?? result.rows.length };
  }
  if (!sqlite) throw new Error("Database has not been initialized.");
  const context = transactionContext.getStore();
  if (!context) {
    const lock = acquireSqliteLock();
    try {
      await lock.wait;
      const result = sqliteQuery(sql, params);
      return result as { rows: T[]; rowCount: number };
    } finally {
      lock.release();
    }
  }
  return sqliteQuery(sql, params) as { rows: T[]; rowCount: number };
}

function session(connection?: QuerySession): QuerySession {
  return {
    get: async <T extends Row>(sql: string, ...params: unknown[]): Promise<T | undefined> => {
      return (await performQuery<T>(sql, params, connection)).rows[0];
    },
    all: async <T extends Row>(sql: string, ...params: unknown[]): Promise<T[]> => {
      return (await performQuery<T>(sql, params, connection)).rows;
    },
    run: async (sql: string, ...params: unknown[]): Promise<{ changes: number }> => {
      return { changes: (await performQuery(sql, params, connection)).rowCount };
    },
  };
}

export const query: QuerySession = session();

export async function transaction<T>(work: (tx: QuerySession) => Promise<T>): Promise<T> {
  const existing = transactionContext.getStore();
  if (existing) return work(existing);
  if (usePostgres) {
    const client = await pool!.connect();
    const tx = session(client as unknown as QuerySession) as QuerySession & { query: typeof client.query };
    tx.query = client.query.bind(client);
    const callbacks: Array<() => void> = [];
    try {
      await client.query("BEGIN");
      const result = await commitCallbacksContext.run(callbacks, () => transactionContext.run(tx, () => work(tx)));
      await client.query("COMMIT");
      for (const callback of callbacks) callback();
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  const lock = acquireSqliteLock();
  await lock.wait;
  sqlite!.exec("BEGIN IMMEDIATE");
  const callbacks: Array<() => void> = [];
  try {
    const tx = session();
    const result = await commitCallbacksContext.run(callbacks, () => transactionContext.run(tx, () => work(tx)));
    sqlite!.exec("COMMIT");
    for (const callback of callbacks) callback();
    return result;
  } catch (error) {
    sqlite!.exec("ROLLBACK");
    throw error;
  } finally {
    lock.release();
  }
}

export function afterCommit(callback: () => void): void {
  const callbacks = commitCallbacksContext.getStore();
  if (callbacks) callbacks.push(callback);
  else callback();
}

export const db = (() => {
  if (usePostgres) return {
    close: async () => { await closeDatabase(); },
    prepare: () => { throw new Error("Use the asynchronous query/transaction API when PostgreSQL is selected."); },
  } as unknown as Database.Database;
  fs.mkdirSync(path.dirname(path.resolve(sqliteFilename)), { recursive: true });
  sqlite = new Database(sqliteFilename);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
      email TEXT UNIQUE, password_hash TEXT, capacity INTEGER, lat REAL, lng REAL, last_seen_at INTEGER, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rider_geo_keys (id INTEGER PRIMARY KEY, rider_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE);
    CREATE VIRTUAL TABLE IF NOT EXISTS rider_geo USING rtree(id,min_lat,max_lat,min_lng,max_lng);
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY, customer_id TEXT NOT NULL REFERENCES users(id), restaurant_id TEXT NOT NULL REFERENCES users(id),
      status TEXT NOT NULL CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
      payment_status TEXT NOT NULL DEFAULT 'pending' CHECK (payment_status IN ('pending','succeeded')), total INTEGER NOT NULL,
      delivery_lat REAL NOT NULL, delivery_lng REAL NOT NULL, rider_id TEXT REFERENCES users(id), created_at INTEGER NOT NULL,
      accepted_at INTEGER, ready_at INTEGER, picked_up_at INTEGER, delivered_at INTEGER, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS order_items (order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE, name TEXT NOT NULL, quantity INTEGER NOT NULL, unit_price INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS orders_rider_status ON orders(rider_id,status);
    CREATE INDEX IF NOT EXISTS orders_dispatch_candidates ON orders(restaurant_id,status) WHERE rider_id IS NULL;
    CREATE TABLE IF NOT EXISTS idempotency_keys (customer_id TEXT NOT NULL REFERENCES users(id), key TEXT NOT NULL, order_id TEXT NOT NULL REFERENCES orders(id), PRIMARY KEY (customer_id,key));
    CREATE TABLE IF NOT EXISTS dispatch_jobs (order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE, available_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS offers (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE, rider_id TEXT NOT NULL REFERENCES users(id),
      status TEXT NOT NULL CHECK (status IN ('pending','accepted','expired','declined')), created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      surge_multiplier REAL NOT NULL DEFAULT 1, UNIQUE (order_id,rider_id)
    );
    CREATE TABLE IF NOT EXISTS offer_orders (
      offer_id TEXT NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','expired')),
      PRIMARY KEY (offer_id,order_id), UNIQUE (order_id,offer_id)
    );
    CREATE INDEX IF NOT EXISTS offers_rider_status ON offers(rider_id,status);
    CREATE INDEX IF NOT EXISTS offers_order_status ON offers(order_id,status);
    CREATE INDEX IF NOT EXISTS offers_pending_expiry ON offers(expires_at) WHERE status='pending';
    CREATE UNIQUE INDEX IF NOT EXISTS offers_one_pending_per_rider ON offers(rider_id) WHERE status='pending';
    CREATE TABLE IF NOT EXISTS payments (event_id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id), amount INTEGER NOT NULL, received_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS order_events (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE, type TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL);
  `);
  const offerColumns = sqlite.pragma("table_info(offers)") as Array<{ name: string }>;
  if (!offerColumns.some(column => column.name === "surge_multiplier")) {
    sqlite.exec("ALTER TABLE offers ADD COLUMN surge_multiplier REAL NOT NULL DEFAULT 1");
  }
  const offerOrderColumns = sqlite.pragma("table_info(offer_orders)") as Array<{ name: string }>;
  if (!offerOrderColumns.some(column => column.name === "status")) {
    sqlite.exec("ALTER TABLE offer_orders ADD COLUMN status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','expired'))");
  }
  sqlite.exec("INSERT OR IGNORE INTO offer_orders(offer_id,order_id) SELECT id,order_id FROM offers");
  sqlite.exec(`
    UPDATE offer_orders SET status=COALESCE((SELECT status FROM offers WHERE id=offer_orders.offer_id),'expired')
    WHERE status='pending' AND EXISTS (SELECT 1 FROM offers WHERE id=offer_orders.offer_id AND status<>'pending')
  `);
  sqlite.exec("CREATE UNIQUE INDEX IF NOT EXISTS offer_orders_one_pending_per_order ON offer_orders(order_id) WHERE status='pending'");
  return sqlite;
})();

export const databaseReady: Promise<void> = (async () => {
  if (!usePostgres) return;
  if (!databaseUrl) throw new Error("DATABASE_URL is required when DATABASE_DRIVER=postgres.");
  let pg: { Pool: new (options: { connectionString: string; max?: number; connectionTimeoutMillis?: number; idleTimeoutMillis?: number; ssl?: boolean | { rejectUnauthorized: boolean } }) => typeof pool };
  try {
    pg = require("pg");
  } catch {
    throw new Error("PostgreSQL requires the 'pg' Node.js driver; install it in the runtime dependencies.");
  }
  const activePool = new pg.Pool({
    connectionString: databaseUrl,
    max: Number(process.env.DATABASE_POOL_SIZE ?? 10),
    connectionTimeoutMillis: Number(process.env.DATABASE_CONNECT_TIMEOUT_MS ?? 5000),
    idleTimeoutMillis: 30_000,
    ...(process.env.DATABASE_SSL === "true" ? { ssl: { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== "false" } } : {}),
  })!;
  pool = activePool;
  const startupRetries = Number(process.env.DATABASE_STARTUP_RETRIES ?? 10);
  if (!Number.isInteger(startupRetries) || startupRetries < 1 || startupRetries > 60) {
    throw new Error("DATABASE_STARTUP_RETRIES must be an integer between 1 and 60.");
  }
  let migrationClient: Awaited<ReturnType<typeof activePool.connect>> | undefined;
  for (let attempt = 1; attempt <= startupRetries; attempt++) {
    try {
      migrationClient = await activePool.connect();
      break;
    } catch (error) {
      if (attempt === startupRetries) throw error;
      const delayMs = Math.min(2_000, 200 * 2 ** (attempt - 1));
      console.warn(`PostgreSQL is not accepting connections yet; retrying in ${delayMs} ms (${attempt}/${startupRetries - 1}).`);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  if (!migrationClient) throw new Error("PostgreSQL connection retries completed without a client.");
  try {
    await migrationClient.query("SELECT pg_advisory_lock(731942605)");
    await migrationClient.query("CREATE EXTENSION IF NOT EXISTS postgis");
    await migrationClient.query("CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)");
    for (const migration of postgresMigrations) {
      const applied = await migrationClient.query("SELECT 1 FROM schema_migrations WHERE version=$1", [migration.version]);
      if (applied.rows.length) continue;
      await migrationClient.query("BEGIN");
      try {
        await migrationClient.query(migration.sql);
        await migrationClient.query("INSERT INTO schema_migrations(version,applied_at) VALUES($1,$2)", [migration.version, Date.now()]);
        await migrationClient.query("COMMIT");
      } catch (error) {
        await migrationClient.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    await migrationClient.query("SELECT pg_advisory_unlock(731942605)");
    migrationClient.release();
  }
})();

export async function closeDatabase(): Promise<void> {
  if (pool) await pool.end();
  pool = undefined;
  if (sqlite?.open) sqlite.close();
}

export async function updateRiderLocation(riderId: string, lat: number, lng: number, updatedAt: number): Promise<void> {
  await transaction(async tx => {
    await tx.run("UPDATE users SET lat=?,lng=?,last_seen_at=? WHERE id=? AND role='rider'", lat, lng, updatedAt, riderId);
    if (usePostgres) {
      await tx.run("UPDATE users SET geo=ST_SetSRID(ST_MakePoint(?,?),4326) WHERE id=? AND role='rider'", lng, lat, riderId);
      return;
    }
    await tx.run("INSERT OR IGNORE INTO rider_geo_keys(rider_id) VALUES(?)", riderId);
    const key = await tx.get<{ id: number }>("SELECT id FROM rider_geo_keys WHERE rider_id=?", riderId);
    if (key) await tx.run("INSERT OR REPLACE INTO rider_geo(id,min_lat,max_lat,min_lng,max_lng) VALUES(?,?,?,?,?)", key.id, lat, lat, lng, lng);
  });
}

export const isPostgresDatabase = usePostgres;
