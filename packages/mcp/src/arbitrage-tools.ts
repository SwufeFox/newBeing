import * as z from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  ArbitrageRunPausedError, ResearchError, arbitrageDatasetIdSchema, arbitrageStressScenarioSchema, freezeExperiment,
  getArbitrageRunFills, getArbitrageStress, getExperimentSpec, getRunCheckpoint, getRunReport, listEventDatasets,
  listExperimentSpecs, listRuns, recordedOpportunities, runArbitrageStress, runFrozenExperiment,
} from "@newbeing/application";
import { ArbitrageValidationError, type RunCheckpoint } from "@newbeing/core";
import { registerArbitrageDataTools } from "./arbitrage-data-tools.js";
import { arbitrageFailure, arbitrageResult } from "./arbitrage-response.js";

const decimal = z.string().regex(/^-?\d+(?:\.\d+)?$/).max(80);
const specId = z.string().min(1).max(160);
const timestamp = z.number().int().nonnegative();
const sample = z.union([
  z.strictObject({ start_at: timestamp, end_at: timestamp }),
  z.strictObject({ startAt: timestamp, endAt: timestamp }),
]);

function pausedRun(checkpoint: RunCheckpoint) {
  return {
    status: "paused",
    specId: checkpoint.specId,
    runId: checkpoint.runId,
    eventCursor: checkpoint.eventCursor,
    nextAction: "Call run_arbitrage_experiment with this spec_id and resume: true to continue.",
  };
}

/**
 * Arbitrage tools call the same application use cases as the web routes. They never
 * re-implement matching, ledger arithmetic or risk checks, and they cannot submit a
 * real order: the event engine only replays recorded events.
 */
export function registerArbitrageTools(server: McpServer): void {
  registerArbitrageDataTools(server);

  server.registerTool("list_arbitrage_datasets", {
    title: "List recorded event datasets",
    description: "List immutable event datasets (order book, trades, funding settlements, rule changes) available locally. Read-only.",
    inputSchema: z.strictObject({ limit: z.number().int().min(1).max(100).default(20) }),
    annotations: { readOnlyHint: true },
  }, async ({ limit }) => {
    try { return arbitrageResult({ datasets: listEventDatasets(limit) }); }
    catch (error) { return arbitrageFailure(error); }
  });

  server.registerTool("get_arbitrage_opportunities", {
    title: "Read recorded cross-leg spreads",
    description: "Compute best executable spreads from a frozen event dataset's recorded book snapshots, normalized to base units. Supply both taker rates for net spreads or omit both for gross spreads. This uses recorded evidence.",
    inputSchema: z.strictObject({
      dataset_id: arbitrageDatasetIdSchema,
      buy_taker_fee: decimal.optional(),
      sell_taker_fee: decimal.optional(),
    }),
    annotations: { readOnlyHint: true },
  }, async ({ dataset_id, buy_taker_fee, sell_taker_fee }) => {
    try {
      if ((buy_taker_fee === undefined) !== (sell_taker_fee === undefined)) {
        throw new ArbitrageValidationError("Supply both buy_taker_fee and sell_taker_fee, or omit both.");
      }
      const fees = buy_taker_fee !== undefined && sell_taker_fee !== undefined
        ? { buyTakerFee: buy_taker_fee, sellTakerFee: sell_taker_fee }
        : undefined;
      return arbitrageResult({ items: recordedOpportunities(dataset_id, fees), feeBasis: fees === undefined ? "not applied" : "applied" });
    } catch (error) { return arbitrageFailure(error); }
  });

  server.registerTool("list_arbitrage_experiments", {
    title: "List frozen arbitrage experiments",
    description: "List frozen experiment specs (hypothesis, dataset, creation time and parent). Read-only.",
    inputSchema: z.strictObject({ limit: z.number().int().min(1).max(100).default(20) }),
    annotations: { readOnlyHint: true },
  }, async ({ limit }) => {
    try { return arbitrageResult({ experiments: listExperimentSpecs(limit) }); }
    catch (error) { return arbitrageFailure(error); }
  });

  server.registerTool("get_arbitrage_experiment", {
    title: "Read a frozen arbitrage experiment",
    description: "Read the full immutable experiment by spec ID, including historical specs recorded on earlier builds.",
    inputSchema: z.strictObject({ spec_id: specId }),
    annotations: { readOnlyHint: true },
  }, async ({ spec_id }) => {
    try {
      const spec = getExperimentSpec(spec_id);
      if (!spec) throw new ResearchError("Experiment spec not found.", 404, {
        code: "ARBITRAGE_SPEC_NOT_FOUND",
        nextAction: "Use list_arbitrage_experiments to select a saved spec ID.",
      });
      return arbitrageResult({ spec });
    } catch (error) { return arbitrageFailure(error); }
  });

  server.registerTool("freeze_arbitrage_experiment", {
    title: "Freeze a multi-leg arbitrage experiment",
    description: "Publish an immutable experiment spec bound to a recorded dataset, instrument rule hashes, execution model, capital allocation and falsification conditions. An optional sample uses inclusive UTC milliseconds, as {start_at, end_at} or {startAt, endAt}. Omit it or pass null for the whole dataset. Any later input change requires a new spec.",
    inputSchema: z.strictObject({
      hypothesis: z.string().min(10).max(1_000),
      dataset_id: arbitrageDatasetIdSchema,
      instrument_keys: z.array(z.string().min(3).max(160)).min(1).max(8),
      legs: z.array(z.strictObject({
        client_order_id: z.string().min(1).max(80),
        account: z.string().min(1).max(80),
        instrument_key: z.string().min(3).max(160),
        side: z.enum(["buy", "sell"]),
        quantity: decimal,
        order_type: z.enum(["limit", "market"]),
        limit_price: decimal.nullable(),
        post_only: z.boolean(),
      })).min(2).max(8),
      max_unhedged_exposure: decimal,
      max_naked_time_ms: z.number().int().nonnegative(),
      count_pending_exposure: z.boolean(),
      failure_policy: z.enum(["complete-missing", "unwind-unhedged", "hold-and-flag"]),
      remediation_price_limit: decimal.nullable(),
      exit_price_limit: decimal.nullable(),
      execution: z.strictObject({
        id: z.string().min(1).max(80),
        version: z.string().min(1).max(40),
        order_delay_ms: z.number().int().nonnegative(),
        cancel_delay_ms: z.number().int().nonnegative(),
        queue_model: z.enum(["trade-through", "queue-position", "depth-share"]),
        depth_share: decimal.nullable(),
        maker_fee_rate: decimal,
        taker_fee_rate: decimal,
        slippage_rate: decimal,
      }),
      capital: z.array(z.strictObject({
        account: z.string().min(1).max(80),
        venue: z.enum(["binance", "okx", "deribit", "coinbaseexchange", "kraken"]),
        currency: z.string().regex(/^[A-Z0-9]{1,20}$/),
        amount: decimal,
      })).min(1).max(8),
      terminal_policy: z.enum(["close-at-last-event", "leave-open", "official-settlement"]),
      falsification: z.array(z.strictObject({
        code: z.string().min(1).max(60),
        description: z.string().min(1).max(300),
        metric: z.enum(["netPnl", "fundingPnl", "maxUnhedgedExposure", "nakedTimeMs", "costRatio"]),
        comparator: z.enum([">", ">=", "<", "<="]),
        threshold: decimal,
      })).max(10),
      evidence: z.strictObject({
        dataset: z.enum(["public-live", "recorded-history", "test-fixture", "simulated-fill", "shadow-quote"]),
        instruments: z.enum(["observed", "assumed", "missing", "invalid"]),
        funding: z.enum(["observed", "assumed", "missing", "invalid"]),
        fx: z.enum(["observed", "assumed", "missing", "invalid"]),
        depth: z.enum(["observed", "assumed", "missing", "invalid"]),
      }),
      parent_spec_id: z.string().min(1).max(160).nullable().default(null),
      sample: sample.nullable().optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async (input) => {
    try {
      const sampleWindow = input.sample;
      const spec = freezeExperiment({
        hypothesis: input.hypothesis,
        datasetId: input.dataset_id,
        instrumentKeys: input.instrument_keys,
        legs: input.legs.map((leg) => ({
          clientOrderId: leg.client_order_id,
          account: leg.account,
          instrumentKey: leg.instrument_key,
          side: leg.side,
          quantity: leg.quantity,
          orderType: leg.order_type,
          limitPrice: leg.limit_price,
          postOnly: leg.post_only,
        })),
        policy: {
          maxUnhedgedExposure: input.max_unhedged_exposure,
          maxNakedTimeMs: input.max_naked_time_ms,
          countPendingExposure: input.count_pending_exposure,
          failurePolicy: input.failure_policy,
          remediationPriceLimit: input.remediation_price_limit,
          exitPriceLimit: input.exit_price_limit,
        },
        execution: {
          id: input.execution.id,
          version: input.execution.version,
          orderDelayMs: input.execution.order_delay_ms,
          cancelDelayMs: input.execution.cancel_delay_ms,
          queueModel: input.execution.queue_model,
          depthShare: input.execution.depth_share,
          makerFeeRate: input.execution.maker_fee_rate,
          takerFeeRate: input.execution.taker_fee_rate,
          slippageRate: input.execution.slippage_rate,
        },
        capital: input.capital,
        terminalPolicy: input.terminal_policy,
        falsification: input.falsification.map((condition) => ({
          code: condition.code, description: condition.description, metric: condition.metric,
          comparator: condition.comparator, threshold: condition.threshold,
        })),
        evidence: input.evidence,
        parentSpecId: input.parent_spec_id,
        sample: sampleWindow == null ? null
          : "start_at" in sampleWindow ? { startAt: sampleWindow.start_at, endAt: sampleWindow.end_at } : sampleWindow,
      });
      return arbitrageResult({ spec });
    } catch (error) { return arbitrageFailure(error); }
  });

  server.registerTool("run_arbitrage_experiment", {
    title: "Run a frozen arbitrage experiment",
    description: "Replay a frozen experiment against its recorded dataset and persist the reconciled report. Use checkpoint_every for periodic checkpoints and stop_after_events to pause deliberately. Resume verifies the stored checkpoint before continuing, or returns the saved report if the run has already finished.",
    inputSchema: z.strictObject({
      spec_id: specId,
      resume: z.boolean().default(false),
      stop_after_events: z.number().int().positive().max(1_000_000).optional(),
      checkpoint_every: z.number().int().positive().max(1_000_000).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  }, async ({ spec_id, resume, stop_after_events, checkpoint_every }) => {
    try {
      const report = runFrozenExperiment(spec_id, {
        resume,
        ...(stop_after_events === undefined ? {} : { stopAfterEvents: stop_after_events }),
        ...(checkpoint_every === undefined ? {} : { checkpointEvery: checkpoint_every }),
      });
      return arbitrageResult({ specId: report.specId, status: report.status, report });
    } catch (error) {
      if (error instanceof ArbitrageRunPausedError) {
        return arbitrageResult({ ...pausedRun(error.checkpoint), appliedEvents: error.appliedEvents });
      }
      return arbitrageFailure(error);
    }
  });

  const stressScenario = arbitrageStressScenarioSchema.shape;
  server.registerTool("run_arbitrage_stress", {
    title: "Stress a saved arbitrage baseline",
    description: "Run and save a paired scenario on the baseline's recorded sample, instrument versions and capital. The spec ID may identify the baseline or a saved stress child. Fee overrides are absolute decimal rates (0.001 is 0.1%). Book liquidity is an absolute decimal fraction from 0 to 1, and the size multiplier scales baseline leg sizes. This tool uses recorded events only and has no live execution.",
    inputSchema: z.strictObject({
      spec_id: specId,
      scenario: z.strictObject({
        label: stressScenario.label,
        maker_fee_rate: stressScenario.makerFeeRate,
        taker_fee_rate: stressScenario.takerFeeRate,
        order_delay_ms: stressScenario.orderDelayMs,
        book_liquidity_fraction: stressScenario.bookLiquidityFraction,
        size_multiplier: stressScenario.sizeMultiplier,
      }),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, async ({ spec_id, scenario }) => {
    try {
      const stress = runArbitrageStress(spec_id, {
        label: scenario.label,
        makerFeeRate: scenario.maker_fee_rate,
        takerFeeRate: scenario.taker_fee_rate,
        orderDelayMs: scenario.order_delay_ms,
        bookLiquidityFraction: scenario.book_liquidity_fraction,
        sizeMultiplier: scenario.size_multiplier,
      });
      return arbitrageResult({ stress });
    } catch (error) { return arbitrageFailure(error); }
  });

  server.registerTool("get_arbitrage_stress", {
    title: "Read saved arbitrage stress comparisons",
    description: "Read the saved baseline and a page of paired stress scenarios. Pass nextCursor as cursor to continue. A saved stress child spec ID resolves to its baseline and returns that child as selectedScenario regardless of page.",
    inputSchema: z.strictObject({ spec_id: specId, cursor: specId.optional(), limit: z.number().int().min(1).max(200).optional() }),
    annotations: { readOnlyHint: true },
  }, async ({ spec_id, cursor, limit }) => {
    try {
      return arbitrageResult({ comparison: getArbitrageStress(spec_id, {
        ...(cursor === undefined ? {} : { cursor }),
        ...(limit === undefined ? {} : { limit }),
      }) });
    } catch (error) { return arbitrageFailure(error); }
  });

  server.registerTool("get_arbitrage_run", {
    title: "Read an arbitrage run or its checkpoint",
    description: "Read a saved report or discover a paused run and its resume cursor. Set checkpoint to request only checkpoint details. Set include_fills to page through saved fill rows for a completed run, using the returned fills.nextCursor as fill_cursor.",
    inputSchema: z.strictObject({
      run_id: specId,
      checkpoint: z.boolean().default(false),
      include_fills: z.boolean().default(false),
      fill_cursor: z.number().int().nonnegative().optional(),
      fill_limit: z.number().int().min(1).max(200).optional(),
    }),
    annotations: { readOnlyHint: true },
  }, async ({ run_id, checkpoint, include_fills, fill_cursor, fill_limit }) => {
    try {
      if (!checkpoint) {
        const report = getRunReport(run_id);
        if (report) {
          const fills = include_fills ? getArbitrageRunFills(run_id, {
            ...(fill_cursor === undefined ? {} : { cursor: fill_cursor }),
            ...(fill_limit === undefined ? {} : { limit: fill_limit }),
          }) : undefined;
          return arbitrageResult({ report, status: report.status, ...(fills === undefined ? {} : { fills }) });
        }
      }
      const savedCheckpoint = getRunCheckpoint(run_id);
      if (savedCheckpoint) return arbitrageResult({ ...pausedRun(savedCheckpoint), checkpoint: savedCheckpoint });
      if (checkpoint) return arbitrageResult({ checkpoint: null });
      throw new ResearchError("Arbitrage run not found.", 404, {
        code: "ARBITRAGE_RUN_NOT_FOUND",
        nextAction: "Use list_arbitrage_runs to select a saved run ID, or run the frozen experiment first.",
      });
    } catch (error) { return arbitrageFailure(error); }
  });

  server.registerTool("list_arbitrage_runs", {
    title: "List arbitrage runs",
    description: "List saved arbitrage runs, newest first, with their outcome IDs. Read-only.",
    inputSchema: z.strictObject({ limit: z.number().int().min(1).max(100).default(20) }),
    annotations: { readOnlyHint: true },
  }, async ({ limit }) => {
    try { return arbitrageResult({ runs: listRuns(limit) }); }
    catch (error) { return arbitrageFailure(error); }
  });
}
