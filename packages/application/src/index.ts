import { randomUUID } from "node:crypto";
import { getStrategy, runBacktest, type BacktestConfig, type BacktestResult, type StrategyParameters } from "@newbeing/core";
import { fetchCompletedCandlesRange, fetchLatestCompletedCandles, findCandleGaps, getExchangeAdapter, type ExchangeAdapter } from "@newbeing/market-data";
import type { ExchangeId, Timeframe } from "@newbeing/core";
import { getExperiment, getWorkspaceState, identifyDataset, saveDatasetSnapshot, saveResearchResults } from "@newbeing/storage";
import { assertResearchAvailable, assertSameOutcome, originalResearchInput, reproductionFor, ResearchError, resolveResearchStrategy } from "./research-inputs.js";
export { assertResearchAvailable, ResearchError } from "./research-inputs.js";
export * from "./accounts.js";
export * from "./spot.js";
export * from "./paper.js";
export * from "./replay.js";
export * from "./sweep.js";
export * from "./train-holdout.js";
export * from "./evaluations.js";
export * from "./arbitrage.js";
export * from "./capture.js";
export * from "./arbitrage-data.js";

export interface ResearchBacktestRequest {
  /** Venue to source candles from. Optional for backwards compatibility;
   *  falls back to the workspace's active exchange. */
  exchange?: ExchangeId;
  symbol: string;
  timeframe: Timeframe;
  strategyId: string;
  parameters: StrategyParameters;
  config: BacktestConfig;
  /** Optional inclusive UTC bar-open timestamp; endAt is exclusive. */
  startAt?: number;
  endAt?: number;
  limit?: number;
  openInWorkspace?: boolean;
}


export async function runResearchBacktest(
  request: ResearchBacktestRequest,
  dependencies: { now?: () => number; marketAdapter?: ExchangeAdapter; candleProvenance?: () => { source: "live" | "local-cache"; cachedAt: string | null; fallback: boolean } | null } = {},
): Promise<BacktestResult> {
  assertResearchAvailable();
  if (request.endAt !== undefined && request.startAt === undefined) throw new Error("endAt requires startAt.");
  if (request.startAt !== undefined && request.limit !== undefined) throw new Error("limit cannot be combined with an explicit historical range.");
  const { strategy, parameters } = resolveResearchStrategy(request.strategyId, request.parameters);
  /* One venue for the whole run: sourcing candles from one place and labelling
     the result with another would make the result untraceable. */
  const workspace = getWorkspaceState();
  const exchange = request.exchange ?? workspace.state.exchange;
  const adapter = dependencies.marketAdapter ?? getExchangeAdapter(exchange);
  const now = dependencies.now?.() ?? Date.now();
  const candles = request.startAt === undefined
    ? await fetchLatestCompletedCandles(adapter, request.symbol, request.timeframe, request.limit ?? 600, now)
    : await fetchCompletedCandlesRange(adapter, request.symbol, request.timeframe, request.startAt, request.endAt, now);
  assertResearchAvailable();
  if (candles.length < 2) throw new Error(`${exchange} returned fewer than two completed bars; no backtest was saved.`);
  const gaps = findCandleGaps(candles, request.timeframe);
  if (gaps.length > 0) {
    throw new Error(`Dataset contains ${gaps.length} missing interval(s). Refresh data or choose another symbol; incomplete data was not backtested.`);
  }
  const result = runBacktest({
    candles,
    symbol: request.symbol,
    timeframe: request.timeframe,
    exchange,
    datasetId: identifyDataset({ exchange, symbol: request.symbol, timeframe: request.timeframe, candles }).datasetId,
    strategy,
    parameters,
    config: request.config,
    resultId: randomUUID(),
  });
  const provenance = dependencies.candleProvenance?.();
  if (provenance) {
    result.candleSource = provenance.source;
    result.candleCache = { fallback: provenance.fallback, cachedAt: provenance.cachedAt };
  }
  saveDatasetSnapshot({ exchange, symbol: request.symbol, timeframe: request.timeframe, candles });
  result.reproduction = reproductionFor(result.datasetId);
  saveResearchResults([result], undefined, (request.openInWorkspace ?? true) ? {
    expected: workspace,
    state: { ...workspace.state, activeWorkspace: "research", selectedStrategyId: strategy.id, activeBacktestId: result.resultId },
  } : undefined);

  return result;
}

/** A new result ID and timestamp; all computational inputs come from the saved record. */
export function rerunResearchBacktest(id: string): BacktestResult {
  assertResearchAvailable();
  const saved = getExperiment(id);
  if (!saved) throw new ResearchError("Backtest result not found.", 404);
  const { strategy, snapshot, reproduction } = originalResearchInput(saved);
  const result = runBacktest({ candles: snapshot.candles, exchange: snapshot.exchange, symbol: snapshot.symbol, timeframe: snapshot.timeframe, datasetId: saved.datasetId, strategy, parameters: saved.parameters, config: saved.assumptions, resultId: randomUUID() });
  result.reproduction = reproduction;
  result.rerunOf = id;
  assertSameOutcome(saved, result);
  saveResearchResults([result]);
  return result;
}
