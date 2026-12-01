import { index, integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const candleCache = sqliteTable("candle_cache", {
  exchange: text("exchange").notNull(),
  symbol: text("symbol").notNull(),
  timeframe: text("timeframe").notNull(),
  timestamp: integer("timestamp").notNull(),
  open: real("open").notNull(),
  high: real("high").notNull(),
  low: real("low").notNull(),
  close: real("close").notNull(),
  volume: real("volume").notNull(),
  cachedAt: integer("cached_at").notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.exchange, table.symbol, table.timeframe, table.timestamp] }),
  rangeIdx: index("candle_cache_range_idx").on(table.exchange, table.symbol, table.timeframe, table.timestamp),
  ttlIdx: index("candle_cache_ttl_idx").on(table.cachedAt),
}));


export const workspaceStates = sqliteTable("workspace_states", {
  id: integer("id").primaryKey(),
  payload: text("payload").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const strategies = sqliteTable("strategies", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  version: text("version").notNull(),
  description: text("description").notNull(),
  parameters: text("parameters").notNull(),
  source: text("source").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const datasetSnapshots = sqliteTable("dataset_snapshots", {
  datasetId: text("dataset_id").primaryKey(),
  byteLength: integer("byte_length").notNull(),
  createdAt: text("created_at").notNull(),
});

export const savedEvaluations = sqliteTable("saved_evaluations", {
  evaluationId: text("evaluation_id").primaryKey(),
  request: text("request").notNull(),
  report: text("report").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const savedSweeps = sqliteTable("saved_sweeps", {
  sweepId: text("sweep_id").primaryKey(),
  result: text("result").notNull(),
  createdAt: text("created_at").notNull(),
});

export const experiments = sqliteTable("experiments", {
  resultId: text("result_id").primaryKey(),
  datasetId: text("dataset_id").notNull(),
  symbol: text("symbol").notNull(),
  timeframe: text("timeframe").notNull(),
  strategyId: text("strategy_id").notNull(),
  strategyVersion: text("strategy_version").notNull(),
  assumptions: text("assumptions").notNull(),
  result: text("result").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const spotAccounts = sqliteTable("spot_accounts", {
  id: text("id").primaryKey(),
  payload: text("payload").notNull(),
});

export const paperAccounts = sqliteTable("paper_accounts", {
  id: text("id").primaryKey(),
  quoteBalance: real("quote_balance").notNull(),
  baseBalance: real("base_balance").notNull(),
  averageEntryPrice: real("average_entry_price"),
  costBasis: real("cost_basis"),
  realizedPnl: real("realized_pnl").notNull(),
  feeRate: real("fee_rate").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const paperOrders = sqliteTable("paper_orders", {
  clientOrderId: text("client_order_id").primaryKey(),
  accountId: text("account_id"),
  symbol: text("symbol").notNull(),
  side: text("side").notNull(),
  quantity: real("quantity").notNull(),
  status: text("status").notNull(),
  fillPrice: real("fill_price"),
  fee: real("fee").notNull(),
  createdAt: text("created_at").notNull(),
});

export const paperRecoveries = sqliteTable("paper_recoveries", {
  clientOrderId: text("client_order_id").primaryKey(),
  actionId: text("action_id").notNull().unique(),
  accountId: text("account_id"),
  previousStatus: text("previous_status").notNull(),
  outcome: text("outcome").notNull(),
  reason: text("reason").notNull(),
  requiresReview: integer("requires_review", { mode: "boolean" }).notNull(),
  createdAt: text("created_at").notNull(),
});

export const orderPreviews = sqliteTable("order_previews", {
  id: text("id").primaryKey(),
  accountId: text("account_id"),
  exchange: text("exchange"),
  symbol: text("symbol").notNull(),
  side: text("side").notNull(),
  quantity: real("quantity").notNull(),
  mode: text("mode").notNull(),
  referencePrice: real("reference_price").notNull(),
  estimatedNotional: real("estimated_notional").notNull(),
  estimatedFee: real("estimated_fee").notNull(),
  status: text("status").notNull(),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at").notNull(),
  orderId: text("order_id"),
});

export const replayExecutions = sqliteTable("replay_executions", {
  sessionId: text("session_id").primaryKey().references(() => replaySessions.id),
  payload: text("payload").notNull(),
});

export const replaySessions = sqliteTable("replay_sessions", {
  id: text("id").primaryKey(),
  /* Which venue the session's bars came from. Rows written before this column
     existed are backfilled to "binance" by the migration in db.ts, since that
     was the only venue the app could source from at the time. */
  exchange: text("exchange").notNull().default("binance"),
  symbol: text("symbol").notNull(),
  timeframe: text("timeframe").notNull(),
  startAt: integer("start_at").notNull(),
  cursor: integer("cursor").notNull(),
  bars: text("bars").notNull(),
  candleSource: text("candle_source"),
  candleCache: text("candle_cache"),
  status: text("status").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const eventDatasets = sqliteTable("event_datasets", {
  datasetId: text("dataset_id").primaryKey(),
  byteLength: integer("byte_length").notNull(),
  events: integer("events").notNull(),
  startAt: integer("start_at").notNull(),
  endAt: integer("end_at").notNull(),
  createdAt: text("created_at").notNull(),
});

export const instrumentSpecs = sqliteTable("instrument_specs", {
  key: text("key").primaryKey(),
  contentHash: text("content_hash").notNull(),
  payload: text("payload").notNull(),
  venue: text("venue").notNull(),
  underlying: text("underlying").notNull(),
  settlementCurrency: text("settlement_currency").notNull(),
  effectiveAt: integer("effective_at").notNull(),
  observedAt: integer("observed_at").notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => ({
  contentHashIdx: index("instrument_specs_content_hash_idx").on(table.contentHash),
}));

export const arbitrageExperiments = sqliteTable("arbitrage_experiments", {
  specId: text("spec_id").primaryKey(),
  parentSpecId: text("parent_spec_id"),
  datasetId: text("dataset_id").notNull(),
  hypothesis: text("hypothesis").notNull(),
  payload: text("payload").notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => ({
  parentCreatedAtIdx: index("arbitrage_experiments_parent_created_at_idx").on(table.parentSpecId, table.createdAt, table.specId),
}));

export const arbitrageRuns = sqliteTable("arbitrage_runs", {
  runId: text("run_id").primaryKey(),
  specId: text("spec_id").notNull(),
  outcomeId: text("outcome_id").notNull(),
  status: text("status").notNull(),
  checkpoint: text("checkpoint"),
  report: text("report"),
  createdAt: text("created_at").notNull(),
});

// A marker exists even when the run published zero fills. Historical runs have no marker.
export const arbitrageRunFillEvidence = sqliteTable("arbitrage_run_fill_evidence", {
  runId: text("run_id").primaryKey().notNull().references(() => arbitrageRuns.runId),
  digest: text("digest").notNull(),
});

export const arbitrageRunFills = sqliteTable("arbitrage_run_fills", {
  runId: text("run_id").notNull().references(() => arbitrageRuns.runId),
  sequence: integer("sequence").notNull(),
  payload: text("payload").notNull(),
}, (table) => ({ pk: primaryKey({ columns: [table.runId, table.sequence] }) }));
