import * as z from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  arbitrageStressScenarioSchema, freezeExperiment, getArbitrageStress, getRunCheckpoint, getRunReport,
  listEventDatasets, listExperimentSpecs, listRuns, recordedOpportunities, runArbitrageStress, runFrozenExperiment,
} from "@newbeing/application";
import { logEvent } from "@newbeing/core";

const decimal = z.string().regex(/^-?\d+(?:\.\d+)?$/).max(80);
const datasetId = z.string().regex(/^sha256:[a-f0-9]{64}$/);

function result(value: unknown): { content: Array<{ type: "text"; text: string }>; structuredContent: Record<string, unknown> } {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: { result: value } };
}

function failure(error: unknown): { content: Array<{ type: "text"; text: string }>; isError: true } {
  const message = error instanceof Error ? error.message : "The arbitrage operation failed.";
  logEvent("warn", "mcp.arbitrage_failed", { message });
  return { content: [{ type: "text", text: message }], isError: true };
}

/**
 * Arbitrage tools call the same application use cases as the web routes. They never
 * re-implement matching, ledger arithmetic or risk checks, and they cannot submit a
 * real order: the event engine only replays recorded events.
 */
export function registerArbitrageTools(server: McpServer): void {
  server.registerTool("list_arbitrage_datasets", {
    title: "List recorded event datasets",
    description: "List immutable event datasets (order book, trades, funding settlements, rule changes) available locally. Read-only.",
    inputSchema: z.object({ limit: z.number().int().min(1).max(100).default(20) }),
    annotations: { readOnlyHint: true },
  }, async ({ limit }) => {
    try { return result({ datasets: listEventDatasets(limit) }); }
    catch (error) { return failure(error); }
  });

  server.registerTool("get_arbitrage_opportunities", {
    title: "Read recorded cross-leg spreads",
    description: "Compute best executable spreads from a frozen event dataset's recorded book snapshots, normalized to base units. Applies fees only when both taker rates are given; otherwise returns gross spreads and says fees were not applied. This is recorded evidence, not a live quote.",
    inputSchema: z.object({
      dataset_id: datasetId,
      buy_taker_fee: decimal.optional(),
      sell_taker_fee: decimal.optional(),
    }),
    annotations: { readOnlyHint: true },
  }, async ({ dataset_id, buy_taker_fee, sell_taker_fee }) => {
    try {
      const fees = buy_taker_fee !== undefined && sell_taker_fee !== undefined
        ? { buyTakerFee: buy_taker_fee, sellTakerFee: sell_taker_fee }
        : undefined;
      return result({ items: recordedOpportunities(dataset_id, fees), feeBasis: fees === undefined ? "not applied" : "applied" });
    } catch (error) { return failure(error); }
  });

  server.registerTool("list_arbitrage_experiments", {
    title: "List frozen arbitrage experiments",
    description: "List frozen experiment specs (hypothesis, dataset, creation time and parent). Read-only.",
    inputSchema: z.object({ limit: z.number().int().min(1).max(100).default(20) }),
    annotations: { readOnlyHint: true },
  }, async ({ limit }) => {
    try { return result({ experiments: listExperimentSpecs(limit) }); }
    catch (error) { return failure(error); }
  });

  server.registerTool("freeze_arbitrage_experiment", {
    title: "Freeze a multi-leg arbitrage experiment",
    description: "Publish an immutable experiment spec bound to a recorded dataset, instrument rule hashes, execution model, capital allocation and falsification conditions. Any later input change requires a new spec; nothing is executed.",
    inputSchema: z.object({
      hypothesis: z.string().min(10).max(1_000),
      dataset_id: datasetId,
      instrument_keys: z.array(z.string().min(3).max(160)).min(1).max(8),
      legs: z.array(z.object({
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
      execution: z.object({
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
      capital: z.array(z.object({
        account: z.string().min(1).max(80),
        venue: z.enum(["binance", "okx", "deribit", "coinbaseexchange", "kraken"]),
        currency: z.string().regex(/^[A-Z0-9]{1,20}$/),
        amount: decimal,
      })).min(1).max(8),
      terminal_policy: z.enum(["close-at-last-event", "leave-open", "official-settlement"]),
      falsification: z.array(z.object({
        code: z.string().min(1).max(60),
        description: z.string().min(1).max(300),
        metric: z.enum(["netPnl", "fundingPnl", "maxUnhedgedExposure", "nakedTimeMs", "costRatio"]),
        comparator: z.enum([">", ">=", "<", "<="]),
        threshold: decimal,
      })).max(10),
      evidence: z.object({
        dataset: z.enum(["public-live", "recorded-history", "test-fixture", "simulated-fill", "shadow-quote"]),
        instruments: z.enum(["observed", "assumed", "missing", "invalid"]),
        funding: z.enum(["observed", "assumed", "missing", "invalid"]),
        fx: z.enum(["observed", "assumed", "missing", "invalid"]),
        depth: z.enum(["observed", "assumed", "missing", "invalid"]),
      }),
      parent_spec_id: z.string().min(1).max(160).nullable().default(null),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async (input) => {
    try {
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
        sample: null,
      });
      return result({ spec });
    } catch (error) { return failure(error); }
  });

  server.registerTool("run_arbitrage_experiment", {
    title: "Run a frozen arbitrage experiment",
    description: "Replay a frozen experiment against its recorded dataset and persist the reconciled report. Deterministic: rerunning identical inputs must reproduce the same outcome ID. Resume replays and verifies the stored checkpoint before continuing.",
    inputSchema: z.object({
      spec_id: z.string().min(1).max(160),
      resume: z.boolean().default(false),
      stop_after_events: z.number().int().positive().max(1_000_000).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async ({ spec_id, resume, stop_after_events }) => {
    try {
      const report = runFrozenExperiment(spec_id, {
        resume,
        ...(stop_after_events === undefined ? {} : { stopAfterEvents: stop_after_events }),
      });
      return result({ specId: report.specId, report });
    } catch (error) { return failure(error); }
  });

  const stressScenario = arbitrageStressScenarioSchema.shape;
  server.registerTool("run_arbitrage_stress", {
    title: "Stress a saved arbitrage baseline",
    description: "Run and save a paired scenario on the baseline's recorded sample, instrument versions and capital. The spec ID may identify the baseline or a saved stress child. Fee overrides are absolute decimal rates (0.001 is 0.1%). Book liquidity is an absolute decimal fraction from 0 to 1, and the size multiplier scales baseline leg sizes. This tool uses recorded events only and has no live execution.",
    inputSchema: z.strictObject({
      spec_id: z.string().min(1).max(160),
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
      return result({ stress });
    } catch (error) { return failure(error); }
  });

  server.registerTool("get_arbitrage_stress", {
    title: "Read saved arbitrage stress comparisons",
    description: "Read the saved baseline and its paired stress scenarios. A saved stress child spec ID resolves to its baseline. This read-only tool has no live execution.",
    inputSchema: z.strictObject({ spec_id: z.string().min(1).max(160) }),
    annotations: { readOnlyHint: true },
  }, async ({ spec_id }) => {
    try { return result({ comparison: getArbitrageStress(spec_id) }); }
    catch (error) { return failure(error); }
  });

  server.registerTool("get_arbitrage_run", {
    title: "Read an arbitrage run or its checkpoint",
    description: "Read one saved arbitrage report, or the resumable checkpoint of an interrupted run. Read-only.",
    inputSchema: z.object({ run_id: z.string().min(1).max(160), checkpoint: z.boolean().default(false) }),
    annotations: { readOnlyHint: true },
  }, async ({ run_id, checkpoint }) => {
    try {
      if (checkpoint) return result({ checkpoint: getRunCheckpoint(run_id) ?? null });
      const report = getRunReport(run_id);
      if (!report) return failure(new Error("Run not found."));
      return result({ report });
    } catch (error) { return failure(error); }
  });

  server.registerTool("list_arbitrage_runs", {
    title: "List arbitrage runs",
    description: "List saved arbitrage runs, newest first, with their outcome IDs. Read-only.",
    inputSchema: z.object({ limit: z.number().int().min(1).max(100).default(20) }),
    annotations: { readOnlyHint: true },
  }, async ({ limit }) => {
    try { return result({ runs: listRuns(limit) }); }
    catch (error) { return failure(error); }
  });
}
