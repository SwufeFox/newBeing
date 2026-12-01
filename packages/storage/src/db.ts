import { mkdirSync } from "node:fs";
import { existsSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";

export type NewBeingDatabase = BetterSQLite3Database<typeof schema> & { $client: Database.Database };

export function storageDirectory(): string {
  const configured = process.env.NEWBEING_DATA_DIR;
  if (configured) return path.resolve(configured);
  let current = process.cwd();
  while (true) {
    if (existsSync(path.join(current, "pnpm-workspace.yaml"))) return path.join(current, ".newbeing");
    const parent = path.dirname(current);
    if (parent === current) return path.join(process.cwd(), ".newbeing");
    current = parent;
  }
}

const globalKey = "__newbeing_sqlite_v1__";
type DbGlobal = typeof globalThis & { [globalKey]?: { sqlite: Database.Database; drizzle: NewBeingDatabase } };

export function getDatabase(): NewBeingDatabase {
  const globalWithDb = globalThis as DbGlobal;
  const cached = globalWithDb[globalKey];
  if (cached) return cached.drizzle;
  const directory = storageDirectory();
  mkdirSync(directory, { recursive: true });
  const sqlite = new Database(path.join(directory, "newbeing.sqlite"));
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  try {
    migrateDatabase(sqlite);
    const drizzleDb = drizzle(sqlite, { schema });
    globalWithDb[globalKey] = { sqlite, drizzle: drizzleDb };
    return drizzleDb;
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

/** All schema changes commit together. Unknown legacy ownership stays NULL. */
export function migrateDatabase(sqlite: Database.Database): void {
  sqlite.transaction(() => migrateSchema(sqlite)).immediate();
}

function migrateSchema(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS candle_cache (
      exchange TEXT NOT NULL, symbol TEXT NOT NULL, timeframe TEXT NOT NULL, timestamp INTEGER NOT NULL,
      open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL, volume REAL NOT NULL,
      cached_at INTEGER NOT NULL, PRIMARY KEY(exchange, symbol, timeframe, timestamp)
    );
    CREATE INDEX IF NOT EXISTS candle_cache_range_idx ON candle_cache(exchange, symbol, timeframe, timestamp);
    CREATE INDEX IF NOT EXISTS candle_cache_ttl_idx ON candle_cache(cached_at);
    CREATE TABLE IF NOT EXISTS workspace_states (
      id INTEGER PRIMARY KEY CHECK (id = 1), payload TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS strategies (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL,
      description TEXT NOT NULL, parameters TEXT NOT NULL, source TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS dataset_snapshots (
      dataset_id TEXT PRIMARY KEY, byte_length INTEGER NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS saved_sweeps (
      sweep_id TEXT PRIMARY KEY, result TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS saved_sweeps_created_at_idx ON saved_sweeps(created_at DESC);
    CREATE TABLE IF NOT EXISTS saved_evaluations (
      evaluation_id TEXT PRIMARY KEY, request TEXT NOT NULL, report TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS saved_evaluations_created_at_idx ON saved_evaluations(created_at DESC);
    CREATE TABLE IF NOT EXISTS experiments (
      result_id TEXT PRIMARY KEY, dataset_id TEXT NOT NULL, symbol TEXT NOT NULL,
      timeframe TEXT NOT NULL, strategy_id TEXT NOT NULL, strategy_version TEXT NOT NULL,
      assumptions TEXT NOT NULL, result TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS experiments_created_at_idx ON experiments(created_at DESC);
    CREATE TABLE IF NOT EXISTS spot_accounts (
      id TEXT PRIMARY KEY, payload TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS paper_accounts (
      id TEXT PRIMARY KEY, quote_balance REAL NOT NULL, base_balance REAL NOT NULL,
      average_entry_price REAL, realized_pnl REAL NOT NULL, fee_rate REAL NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS paper_orders (
      client_order_id TEXT PRIMARY KEY, symbol TEXT NOT NULL, side TEXT NOT NULL,
      quantity REAL NOT NULL, status TEXT NOT NULL, fill_price REAL, fee REAL NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS paper_orders_status_idx ON paper_orders(status, created_at);
    CREATE TABLE IF NOT EXISTS paper_recoveries (
      client_order_id TEXT PRIMARY KEY REFERENCES paper_orders(client_order_id), action_id TEXT NOT NULL UNIQUE,
      account_id TEXT, previous_status TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT NOT NULL,
      requires_review INTEGER NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS order_previews (
      id TEXT PRIMARY KEY, symbol TEXT NOT NULL, side TEXT NOT NULL, quantity REAL NOT NULL,
      mode TEXT NOT NULL, reference_price REAL NOT NULL, estimated_notional REAL NOT NULL,
      estimated_fee REAL NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL, order_id TEXT
    );
    CREATE INDEX IF NOT EXISTS order_previews_status_idx ON order_previews(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS order_previews_symbol_idx ON order_previews(symbol, created_at DESC);
    CREATE TABLE IF NOT EXISTS replay_sessions (
      id TEXT PRIMARY KEY, exchange TEXT NOT NULL DEFAULT 'binance', symbol TEXT NOT NULL,
      timeframe TEXT NOT NULL, start_at INTEGER NOT NULL, cursor INTEGER NOT NULL,
      bars TEXT NOT NULL, candle_source TEXT, candle_cache TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS replay_executions (
      session_id TEXT PRIMARY KEY REFERENCES replay_sessions(id), payload TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS event_datasets (
      dataset_id TEXT PRIMARY KEY, byte_length INTEGER NOT NULL, events INTEGER NOT NULL,
      start_at INTEGER NOT NULL, end_at INTEGER NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS event_datasets_created_at_idx ON event_datasets(created_at DESC);
    CREATE TABLE IF NOT EXISTS instrument_specs (
      key TEXT PRIMARY KEY, content_hash TEXT NOT NULL, payload TEXT NOT NULL, venue TEXT NOT NULL,
      underlying TEXT NOT NULL, settlement_currency TEXT NOT NULL, effective_at INTEGER NOT NULL,
      observed_at INTEGER NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS instrument_specs_lookup_idx ON instrument_specs(venue, underlying, effective_at DESC);
    CREATE INDEX IF NOT EXISTS instrument_specs_content_hash_idx ON instrument_specs(content_hash);
    CREATE TABLE IF NOT EXISTS arbitrage_experiments (
      spec_id TEXT PRIMARY KEY, parent_spec_id TEXT, dataset_id TEXT NOT NULL, hypothesis TEXT NOT NULL,
      payload TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS arbitrage_experiments_created_at_idx ON arbitrage_experiments(created_at DESC);
    CREATE INDEX IF NOT EXISTS arbitrage_experiments_parent_created_at_idx ON arbitrage_experiments(parent_spec_id, created_at, spec_id);
    CREATE TABLE IF NOT EXISTS arbitrage_runs (
      run_id TEXT PRIMARY KEY, spec_id TEXT NOT NULL, outcome_id TEXT NOT NULL, status TEXT NOT NULL,
      checkpoint TEXT, report TEXT, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS arbitrage_runs_spec_idx ON arbitrage_runs(spec_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS arbitrage_run_fill_evidence (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES arbitrage_runs(run_id), digest TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS arbitrage_run_fills (
      run_id TEXT NOT NULL REFERENCES arbitrage_runs(run_id), sequence INTEGER NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY(run_id, sequence)
    ) WITHOUT ROWID;
  `);
  sqlite.exec("CREATE TABLE IF NOT EXISTS derivatives_accounts (id TEXT PRIMARY KEY, payload TEXT NOT NULL)");
  const ordersTable = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'derivatives_orders'").get();
  if (!ordersTable) {
    sqlite.exec(`CREATE TABLE derivatives_orders (
      account_id TEXT NOT NULL REFERENCES derivatives_accounts(id), sequence INTEGER NOT NULL,
      client_order_id TEXT NOT NULL, instrument_id TEXT NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY (account_id, sequence), UNIQUE (account_id, client_order_id)
    ); CREATE INDEX derivatives_orders_lookup_idx ON derivatives_orders(client_order_id, instrument_id)`);
    const insert = sqlite.prepare("INSERT INTO derivatives_orders (account_id, sequence, client_order_id, instrument_id, payload) VALUES (?, ?, ?, ?, ?)");
    const update = sqlite.prepare("UPDATE derivatives_accounts SET payload = ? WHERE id = ?");
    for (const row of sqlite.prepare("SELECT id, payload FROM derivatives_accounts").all() as Array<{ id: string; payload: string }>) {
      const state: unknown = JSON.parse(row.payload);
      if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("Invalid legacy derivatives account.");
      const account = state as Record<string, unknown>;
      if (account.id !== row.id || !Array.isArray(account.orders)) throw new Error("Invalid legacy derivatives account identity or orders.");
      for (const [index, item] of account.orders.entries()) {
        if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Invalid legacy derivatives order.");
        const order = item as Record<string, unknown>;
        if (typeof order.clientOrderId !== "string" || !order.clientOrderId.trim() || typeof order.instrumentId !== "string" || !order.instrumentId.trim()) throw new Error("Invalid legacy derivatives order identity.");
        insert.run(row.id, index + 1, order.clientOrderId, order.instrumentId, JSON.stringify(order));
      }
      delete account.orders;
      delete account.orderCount;
      update.run(JSON.stringify(account), row.id);
    }
  }
  /* Migration: databases created before replay sessions recorded their venue
     have the table without the column. CREATE TABLE IF NOT EXISTS leaves such a
     table untouched, so add the column explicitly. Every existing session could
     only have been sourced from Binance, so the default is the truthful value,
     not a guess. Replay is NOT NULL + has a default, so this cannot lose rows. */
  const replayColumns = sqlite.pragma("table_info(replay_sessions)") as Array<{ name: string }>;
  if (!replayColumns.some((column) => column.name === "exchange")) {
    sqlite.exec("ALTER TABLE replay_sessions ADD COLUMN exchange TEXT NOT NULL DEFAULT 'binance'");
  }
  if (!replayColumns.some((column) => column.name === "candle_source")) {
    sqlite.exec("ALTER TABLE replay_sessions ADD COLUMN candle_source TEXT");
  }
  if (!replayColumns.some((column) => column.name === "candle_cache")) {
    sqlite.exec("ALTER TABLE replay_sessions ADD COLUMN candle_cache TEXT");
  }
  for (const [table, columns] of Object.entries({
    paper_accounts: { cost_basis: "REAL" },
    paper_orders: { account_id: "TEXT" },
    order_previews: { account_id: "TEXT", exchange: "TEXT" },
  })) {
    const existing = sqlite.pragma(`table_info(${table})`) as Array<{ name: string }>;
    for (const [column, type] of Object.entries(columns)) {
      if (!existing.some((entry) => entry.name === column)) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }
  sqlite.exec("CREATE INDEX IF NOT EXISTS paper_orders_account_idx ON paper_orders(account_id, created_at DESC); CREATE INDEX IF NOT EXISTS order_previews_account_idx ON order_previews(account_id, created_at DESC)");
}

export function closeDatabaseForTests(): void {
  const globalWithDb = globalThis as DbGlobal;
  const cached = globalWithDb[globalKey];
  if (cached) {
    cached.sqlite.close();
    delete globalWithDb[globalKey];
  }
}
