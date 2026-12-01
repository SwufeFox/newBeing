import { Client } from "@modelcontextprotocol/client";
import type { ArbitrageStressComparison, ArbitrageStressResult } from "@newbeing/application";
import { DEFAULT_WORKSPACE_STATE, MAX_RESEARCH_BARS, type InstrumentSpecVersion, type ReplaySession } from "@newbeing/core";
import { beginPaperIntent, identifyDataset, listPaperRecoveries, paperAccountId, advanceReplaySession, closeDatabaseForTests, commandReplay, createConfiguredReplaySession, saveDatasetSnapshot, saveWorkspaceState, saveEventDataset, saveInstrumentSpec } from "@newbeing/storage";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as z from "zod/v4";

const client = new Client({ name: "newbeing-mcp-smoke", version: "0.1.0" });
const projectRoot = fileURLToPath(new URL("../../../", import.meta.url));
const serverPath = fileURLToPath(new URL("./server.ts", import.meta.url));
const dataDirectory = mkdtempSync(path.join(tmpdir(), "newbeing-mcp-smoke-"));
const previousDataDirectory = process.env.NEWBEING_DATA_DIR;
process.env.NEWBEING_DATA_DIR = dataDirectory;
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["--import", "tsx", serverPath],
  cwd: `${projectRoot}/packages/mcp`,
  env: {
    PATH: process.env.PATH ?? "",
    NODE_ENV: "test",
    NEWBEING_E2E_FIXTURES: "1",
    NEWBEING_DATA_DIR: dataDirectory,
  },
  stderr: "inherit",
});

function readPayload(result: Awaited<ReturnType<typeof client.callTool>>): Record<string, unknown> {
  if (result.isError) throw new Error("MCP tool invocation returned an error.");
  const text = result.content.find((item) => item.type === "text");
  if (!text || text.type !== "text") throw new Error("MCP tool invocation returned no text payload.");
  return JSON.parse(text.text) as Record<string, unknown>;
}
const structuredSweepSchema = z.object({
  data: z.object({
    values: z.array(z.number()),
    candidateRuns: z.array(z.object({
      value: z.number(),
      resultId: z.string(),
      segment: z.object({ start: z.number(), end: z.number(), datasetId: z.string().optional() }),
      metrics: z.record(z.string(), z.unknown()),
    })),
    candidateRunLimit: z.number(),
  }),
});
const structuredSweepFailureSchema = z.object({
  schemaVersion: z.literal(1),
  ok: z.literal(false),
  error: z.object({ code: z.string(), nextAction: z.string() }),
});


function arbitrageEvents() {
  const T0 = 1_760_000_000_000;
  const base = (id: string, instrumentKey: string, observedAt: number, payload: Record<string, unknown>, venue: "binance" | "okx") => ({
    id, kind: payload.kind as string, instrumentKey, venue, exchangeTime: observedAt, observedAt,
    timePrecisionMs: 1, sequence: null, collectorVersion: "smoke/1.0.0",
    provenance: "test-fixture" as const, quality: "ok" as const, payload,
  });
  return [
    base("a1", "binance:BTCUSDT", T0, { kind: "book-snapshot", bids: [{ price: "100", quantity: "5" }], asks: [{ price: "100", quantity: "5" }] }, "binance"),
    base("a2", "okx:BTC-USDT-SWAP", T0, { kind: "book-snapshot", bids: [{ price: "101", quantity: "500" }], asks: [{ price: "102", quantity: "500" }] }, "okx"),
    base("a3", "binance:BTCUSDT", T0 + 60_000, { kind: "mark", price: "101" }, "binance"),
    base("a4", "okx:BTC-USDT-SWAP", T0 + 60_000, { kind: "mark", price: "101" }, "okx"),
  ] as never;
}

function arbitrageRule(key: string, venue: "binance" | "okx", productId: string, extra: Partial<InstrumentSpecVersion>): InstrumentSpecVersion {
  return {
    key, venue, productId, version: 1, underlying: "BTC", quoteCurrency: "USDT", settlementCurrency: "USDT",
    marginCurrency: null, quantityUnit: "contract", contractMultiplier: "1", quantityStep: "1", priceTick: "0.1",
    minimumQuantity: "1", minimumNotional: null,
    marketType: "perpetual", funding: null, expiry: null, conversion: null,
    source: { uri: "https://example.invalid/rules", publishedAt: null, observedAt: 1_759_999_000_000, rawHash: "b".repeat(64), confirmation: "confirmed" },
    effectiveAt: 1_759_999_000_000, supersededAt: null, ...extra,
  };
}

function arbitrageSpotRule(): InstrumentSpecVersion {
  return arbitrageRule("binance:BTCUSDT", "binance", "BTCUSDT", { marketType: "spot", quantityUnit: "base" });
}

function arbitragePerpRule(): InstrumentSpecVersion {
  return arbitrageRule("okx:BTC-USDT-SWAP", "okx", "BTC-USDT-SWAP", { contractMultiplier: "1" });
}

function baseArbitrageArguments(datasetId: string) {
  return {
    hypothesis: "Smoke: spot/perp basis on recorded fixture events.",
    dataset_id: datasetId,
    instrument_keys: ["binance:BTCUSDT", "okx:BTC-USDT-SWAP"],
    legs: [
      { client_order_id: "spot", account: "binance-cash", instrument_key: "binance:BTCUSDT", side: "buy", quantity: "1", order_type: "market", limit_price: null, post_only: false },
      { client_order_id: "perp", account: "okx-margin", instrument_key: "okx:BTC-USDT-SWAP", side: "sell", quantity: "100", order_type: "market", limit_price: null, post_only: false },
    ],
    max_unhedged_exposure: "10",
    max_naked_time_ms: 60_000,
    count_pending_exposure: true,
    failure_policy: "hold-and-flag",
    remediation_price_limit: null,
    exit_price_limit: null,
    execution: { id: "smoke", version: "1", order_delay_ms: 0, cancel_delay_ms: 0, queue_model: "trade-through", depth_share: null, maker_fee_rate: "0", taker_fee_rate: "0.0005", slippage_rate: "0" },
    capital: [
      { account: "binance-cash", venue: "binance", currency: "USDT", amount: "10000" },
      { account: "okx-margin", venue: "okx", currency: "USDT", amount: "10000" },
    ],
    terminal_policy: "leave-open",
    falsification: [{ code: "NO_EDGE", description: "net must stay under 5", metric: "netPnl", comparator: ">", threshold: "5" }],
    evidence: { dataset: "test-fixture", instruments: "observed", funding: "missing", fx: "missing", depth: "observed" },
    parent_spec_id: null,
  };
}

try {
  await client.connect(transport);
  const tools = await client.listTools();
  const names = tools.tools.map((tool) => tool.name);
  const required = ["get_workspace_context", "get_market_data", "run_backtest", "run_research_sweep", "rerun_backtest", "rerun_backtest_sweep", "get_research_sweep", "prepare_order"];
  const missing = required.filter((name) => !names.includes(name));
  if (missing.length > 0) throw new Error(`MCP tool registration missing: ${missing.join(", ")}`);
  const expected = ["get_workspace_context", "get_market_data", "list_strategies", "get_strategy", "create_strategy", "run_backtest", "run_research_sweep", "rerun_backtest", "rerun_backtest_sweep", "get_research_sweep", "list_experiments", "get_backtest_result", "update_strategy", "open_workspace_view", "get_portfolio", "prepare_order", "list_derivative_instruments", "get_derivative_market", "get_derivative_portfolio", "list_arbitrage_datasets", "get_arbitrage_opportunities", "list_arbitrage_experiments", "freeze_arbitrage_experiment", "run_arbitrage_experiment", "get_arbitrage_run", "list_arbitrage_runs", "run_arbitrage_stress", "get_arbitrage_stress"];
  if (names.length !== expected.length || expected.some((name) => !names.includes(name))) throw new Error("MCP execution surface changed; only the approved tools may be registered.");
  const prompts = await client.listPrompts();
  if (["research_question", "explain_result", "replay_review"].some((name) => !prompts.prompts.some((prompt) => prompt.name === name))) throw new Error("MCP prompt registration is incomplete.");
  const prompt = await client.getPrompt({ name: "research_question", arguments: { question: "Compare a bounded strategy range." } });
  if (!JSON.stringify(prompt).includes("run_research_sweep")) throw new Error("MCP research prompt omitted the bounded sweep workflow.");
  const resources = await client.listResources();
  if (["newbeing://agent-guide/v1", "newbeing://safety/v1"].some((uri) => !resources.resources.some((resource) => resource.uri === uri))) throw new Error("MCP policy resources are incomplete.");
  const guide = await client.readResource({ uri: "newbeing://agent-guide/v1" });
  if (!guide.contents.some((item) => "text" in item && item.text.includes(`${MAX_RESEARCH_BARS.toLocaleString("en-US")} completed bars`) && item.text.includes("candidateRuns") && item.text.includes("SWEEP_NO_FINITE_TRAINING_SHARPE"))) throw new Error("MCP agent guide omitted bounded sweep evidence or stable failure guidance.");
  /* ── Arbitrage Lab: the same application use cases the web routes call. ── */
  const arbitrageDataset = await client.callTool({ name: "list_arbitrage_datasets", arguments: {} });
  const arbitrageDatasets = readPayload(arbitrageDataset) as { datasets: unknown[] };
  if (!Array.isArray(arbitrageDatasets.datasets)) throw new Error("Arbitrage dataset listing is not an array.");

  const arbitrationSpec = saveEventDataset(arbitrageEvents(), { createdAt: "2026-12-01T00:00:00.000Z" });
  for (const spec of [arbitrageSpotRule(), arbitragePerpRule()]) saveInstrumentSpec(spec);
  const arbitrageOpportunities = await client.callTool({
    name: "get_arbitrage_opportunities",
    arguments: { dataset_id: arbitrationSpec.datasetId },
  });
  const opportunities = readPayload(arbitrageOpportunities) as { items: Array<{ grossSpread: string }>; feeBasis: string };
  if (opportunities.feeBasis !== "not applied") throw new Error("Arbitrage opportunities applied fees that were not supplied.");
  if (!Array.isArray(opportunities.items)) throw new Error("Arbitrage opportunities are not an array.");

  const frozen = await client.callTool({
    name: "freeze_arbitrage_experiment",
    arguments: baseArbitrageArguments(arbitrationSpec.datasetId),
  });
  const frozenSpec = readPayload(frozen) as { spec: { specId: string } };
  const run = await client.callTool({ name: "run_arbitrage_experiment", arguments: { spec_id: frozenSpec.spec.specId } });
  const runReport = readPayload(run) as { report: { runId: string; outcomeId: string; pnl: { reconciled: boolean; netPnl: string | null } } };
  if (!runReport.report.pnl.reconciled) throw new Error("Arbitrage run report is not reconciled.");
  const rerun = await client.callTool({ name: "run_arbitrage_experiment", arguments: { spec_id: frozenSpec.spec.specId } });
  const rerunReport = readPayload(rerun) as { report: { outcomeId: string } };
  if (rerunReport.report.outcomeId !== runReport.report.outcomeId) throw new Error("Arbitrage replay produced a different outcome.");
  const listedRuns = await client.callTool({ name: "list_arbitrage_runs", arguments: {} });
  if (!Array.isArray((readPayload(listedRuns) as { runs: unknown[] }).runs)) throw new Error("Arbitrage run listing is not an array.");

  const stressCall = {
    name: "run_arbitrage_stress",
    arguments: { spec_id: frozenSpec.spec.specId, scenario: { label: "Higher taker fee", taker_fee_rate: "0.001" } },
  };
  const { stress } = readPayload(await client.callTool(stressCall)) as { stress: ArbitrageStressResult };
  const baselineNetPnl = runReport.report.pnl.netPnl;
  const stressedNetPnl = stress.outcome.netPnl;
  if (
    stress.scenario.takerFeeRate !== "0.001" || !stress.outcome.reconciled
    || baselineNetPnl === null || stressedNetPnl === null || !(Number(stressedNetPnl) < Number(baselineNetPnl))
    || stress.netPnlDelta === null || !(Number(stress.netPnlDelta) < 0)
  ) {
    throw new Error("The taker fee stress must lower reconciled net PnL on the recorded fixture.");
  }
  if (stress.outcome.specId === frozenSpec.spec.specId || stress.outcome.runId === runReport.report.runId || stress.outcome.outcomeId === runReport.report.outcomeId) {
    throw new Error("The stress scenario must have its own saved spec, run and outcome identity.");
  }
  const { experiments } = readPayload(await client.callTool({ name: "list_arbitrage_experiments", arguments: {} })) as {
    experiments: Array<{ specId: string; parentSpecId: string | null; datasetId: string }>;
  };
  const childSpec = experiments.find((experiment) => experiment.specId === stress.outcome.specId);
  if (childSpec?.parentSpecId !== frozenSpec.spec.specId || childSpec.datasetId !== arbitrationSpec.datasetId) {
    throw new Error("The frozen stress child did not retain its baseline and recorded dataset.");
  }

  const stressReadCall = { name: "get_arbitrage_stress", arguments: { spec_id: stress.outcome.specId } };
  const { comparison } = readPayload(await client.callTool(stressReadCall)) as { comparison: ArbitrageStressComparison };
  const savedScenario = comparison.scenarios.find(({ outcome }) => outcome.specId === stress.outcome.specId);
  if (
    comparison.datasetId !== arbitrationSpec.datasetId || comparison.baseline.specId !== frozenSpec.spec.specId
    || comparison.baseline.outcomeId !== runReport.report.outcomeId || comparison.baseline.netPnl !== baselineNetPnl
    || comparison.execution.takerFeeRate !== "0.0005"
  ) {
    throw new Error("Reading a saved stress child must resolve its original baseline and assumptions.");
  }
  if (
    !savedScenario || savedScenario.outcome.runId !== stress.outcome.runId || savedScenario.outcome.outcomeId !== stress.outcome.outcomeId
    || savedScenario.scenario.takerFeeRate !== stress.scenario.takerFeeRate || savedScenario.outcome.netPnl !== stressedNetPnl
    || savedScenario.netPnlDelta !== stress.netPnlDelta || !savedScenario.outcome.evidence.provenance.includes("test-fixture")
  ) {
    throw new Error("The stress comparison did not retain the saved scenario, net PnL delta or fixture provenance.");
  }

  const researchBars = Array.from({ length: 80 }, (_, index) => {
    const close = 100 + Math.sin(index / 2.7) * 8 + Math.sin(index / 7) * 3 + index * 0.03;
    return { timestamp: index * 60_000, open: close, high: close + 1, low: close - 1, close, volume: index + 1 };
  });
  const researchInput = { exchange: "binance" as const, symbol: "BTC/USDT", timeframe: "1m" as const, candles: researchBars };
  const researchDatasetId = saveDatasetSnapshot(researchInput);
  if (identifyDataset(researchInput).datasetId !== researchDatasetId) throw new Error("MCP smoke dataset identity is unstable.");
  const sweepResponse = await client.callTool({
    name: "run_research_sweep",
    arguments: {
      dataset_id: researchDatasetId,
      symbol: "BTC/USDT",
      timeframe: "1m",
      strategy_id: "momentum-reversal",
      parameters: { lookback: 2, thresholdPct: 1 },
      parameter: "thresholdPct",
      from: 0.5,
      to: 5,
      step: 0.5,
      mode: "walk-forward",
      selection_metric: "sharpe_ratio",
      max_training_drawdown: 0.9,
      initial_capital: 1_000,
      position_fraction: 1,
      fee_rate: 0,
      slippage_rate: 0,
      account_mode: "spot",
      allow_shorts: false,
    },
  });
  const sweepPayload = readPayload(sweepResponse);
  if (!sweepResponse.structuredContent || JSON.stringify(sweepResponse.structuredContent) !== JSON.stringify(sweepPayload)) {
    throw new Error("MCP sweep text and structured success envelopes differ.");
  }
  const sweepData = sweepPayload.data as {
    sweepId: string;
    values: number[];
    candidateRuns: { value: number; resultId: string; segment: { start: number; end: number }; metrics: Record<string, unknown> }[];
    candidateRunCount: number;
    candidateRunLimit: number;
    walkForward: { selectionMetric: string; selectionConstraints?: { maxTrainingDrawdown?: number } };
  };
  const structuredSweep = structuredSweepSchema.parse(sweepResponse.structuredContent);
  if (structuredSweep.data.candidateRuns.length > 160 || structuredSweep.data.candidateRunLimit > 160 ||
      JSON.stringify(structuredSweep.data.candidateRuns) !== JSON.stringify(sweepData.candidateRuns)) {
    throw new Error("MCP structured sweep response omitted bounded training-candidate evidence from its text envelope.");
  }
  if (sweepData.walkForward.selectionMetric !== "sharpeRatio" || sweepData.walkForward.selectionConstraints?.maxTrainingDrawdown !== 0.9 ||
      sweepData.candidateRuns.length !== sweepData.values.length * 4 || sweepData.candidateRunCount !== sweepData.candidateRuns.length ||
      sweepData.candidateRunLimit !== sweepData.values.length * 4 || sweepData.candidateRuns.length > 160 ||
      sweepData.candidateRuns.some((run) => run.segment.start !== 0 || !run.resultId || Object.hasOwn(run, "trades") || Object.hasOwn(run, "equityCurve"))) {
    throw new Error("MCP sweep summary omitted bounded training-candidate evidence or leaked full run data.");
  }
  const expectedEvidence = JSON.stringify(sweepData.candidateRuns.map(({ value, segment, metrics }) => ({ value, segment, metrics })));
  for (const name of ["get_research_sweep", "rerun_backtest_sweep"] as const) {
    const payload = readPayload(await client.callTool({ name, arguments: { sweep_id: sweepData.sweepId } }));
    const saved = payload.data as typeof sweepData;
    if (JSON.stringify(saved.candidateRuns.map(({ value, segment, metrics }) => ({ value, segment, metrics }))) !== expectedEvidence) {
      throw new Error(`MCP ${name} did not preserve candidate evidence.`);
    }
  }

  const tradedRun = sweepData.candidateRuns.find((run) => typeof run.metrics.tradeCount === "number" && run.metrics.tradeCount > 0);
  if (!tradedRun) throw new Error("MCP smoke requires a saved training result with trades.");
  const resultSummary = readPayload(await client.callTool({ name: "get_backtest_result", arguments: { result_id: tradedRun.resultId } }));
  const explicitSummary = readPayload(await client.callTool({ name: "get_backtest_result", arguments: { result_id: tradedRun.resultId, trade_limit: 0 } }));
  const resultDetails = readPayload(await client.callTool({ name: "get_backtest_result", arguments: { result_id: tradedRun.resultId, trade_limit: 1, include_equity_curve: true } }));
  if (resultSummary.tradeCount !== tradedRun.metrics.tradeCount || !Array.isArray(resultSummary.trades) || resultSummary.trades.length !== 0 ||
      !Array.isArray(explicitSummary.trades) || explicitSummary.trades.length !== 0 ||
      !Array.isArray(resultDetails.trades) || resultDetails.trades.length !== 1 ||
      !Array.isArray(resultDetails.equityCurve) || resultDetails.equityCurve.length !== tradedRun.segment.end - tradedRun.segment.start ||
      (resultSummary.equityCurve as { pointCount: number }).pointCount !== resultDetails.equityCurve.length) {
    throw new Error("MCP saved-result summaries must retain total counts and expose only explicitly requested detail.");
  }
  for (const trade_limit of [-1, 201]) {
    if (!(await client.callTool({ name: "get_backtest_result", arguments: { result_id: tradedRun.resultId, trade_limit } })).isError) {
      throw new Error("MCP accepted a trade detail limit outside 0–200.");
    }
  }

  const flatBars = researchBars.map((bar) => ({ ...bar, open: 100, high: 101, low: 99, close: 100 }));
  const flatDatasetId = saveDatasetSnapshot({ ...researchInput, candles: flatBars });
  const failedSweep = await client.callTool({
    name: "run_research_sweep",
    arguments: {
      dataset_id: flatDatasetId,
      symbol: "BTC/USDT",
      timeframe: "1m",
      strategy_id: "momentum-reversal",
      parameters: { lookback: 2, thresholdPct: 1 },
      parameter: "thresholdPct",
      from: 0.5,
      to: 1.5,
      step: 0.5,
      mode: "walk-forward",
      selection_metric: "sharpe_ratio",
      initial_capital: 1_000,
      position_fraction: 1,
      fee_rate: 0,
      slippage_rate: 0,
      account_mode: "spot",
      allow_shorts: false,
    },
  });
  const failedText = failedSweep.content.find((item) => item.type === "text");
  const failureText = failedText?.type === "text" ? failedText.text : null;
  const textFailure = failureText === null ? null : structuredSweepFailureSchema.safeParse(JSON.parse(failureText));
  const structuredFailure = structuredSweepFailureSchema.safeParse(failedSweep.structuredContent);
  if (!failedSweep.isError || !textFailure?.success || !structuredFailure.success ||
      JSON.stringify(structuredFailure.data) !== JSON.stringify(textFailure.data) ||
      textFailure.data.error.code !== "SWEEP_NO_FINITE_TRAINING_SHARPE" || !textFailure.data.error.nextAction.includes("total_return")) {
    throw new Error("MCP sweep text and structured error envelopes omitted the stable no-finite-Sharpe code or recovery guidance.");
  }
  const pendingOwner = paperAccountId("BTC/USD", "kraken");
  beginPaperIntent({ clientOrderId: "mcp-interrupted-order", symbol: "BTC/USD", side: "buy", quantity: 0.1 }, pendingOwner);
  const context = readPayload(await client.callTool({ name: "get_workspace_context", arguments: {} }));
  if (!context.state) throw new Error("MCP workspace context tool returned no workspace state.");
  const recovery = context.paperRecovery as { pending: { clientOrderId: string; accountId: string }[] };
  if (!recovery?.pending.some((order) => order.clientOrderId === "mcp-interrupted-order" && order.accountId === pendingOwner) || listPaperRecoveries().length !== 0) throw new Error("MCP must expose pending ownership without resolving it.");
  const strategies = readPayload(await client.callTool({ name: "list_strategies", arguments: {} }));
  if (!Array.isArray(strategies.strategies) || strategies.strategies.length === 0) throw new Error("MCP list_strategies tool returned no strategies.");
  const strategyId = `custom-mcp-smoke-${Date.now().toString(36)}`;
  const created = readPayload(await client.callTool({
    name: "create_strategy",
    arguments: { id: strategyId, name: "MCP smoke draft", description: "Isolated stdio smoke test", parameters: {}, source: "// smoke draft; intentionally not executable" },
  }));
  if (created.executable !== false) throw new Error("MCP create_strategy incorrectly marked a source draft executable.");
  const fetched = readPayload(await client.callTool({ name: "get_strategy", arguments: { strategy_id: strategyId } }));
  if (fetched.executable !== false) throw new Error("MCP get_strategy did not return the saved draft as non-executable.");
  const shared = readPayload(await client.callTool({ name: "get_portfolio", arguments: { symbol: "BTC/USDT", account_mode: "shared-spot" } }));
  if (shared.accountMode !== "shared-spot" || shared.account !== null) throw new Error("MCP shared-wallet reads must not seed or return a legacy wallet.");
  if (!(await client.callTool({ name: "prepare_order", arguments: { symbol: "BTC/USDT", side: "buy", quantity: 1, account_mode: "shared-spot" } })).isError) throw new Error("MCP silently routed a shared preview to the legacy wallet.");
  const derivativesPortfolio = readPayload(await client.callTool({ name: "get_derivative_portfolio", arguments: { venue: "okx", settle: "USDT" } }));
  if (derivativesPortfolio.account !== null) throw new Error("MCP derivatives reads must not initialize an account.");
  const derivativeList = readPayload(await client.callTool({ name: "list_derivative_instruments", arguments: { kind: "perpetual", query: "BTC" } }));
  const derivativeInstruments = derivativeList.instruments as { id: string; kind: string; source: string }[];
  if (!derivativeInstruments?.length || derivativeInstruments[0]?.kind !== "perpetual" || derivativeInstruments[0]?.source !== "fixture") throw new Error("MCP derivatives fixtures must be explicit and retain native product identity.");
  const derivativeMarket = readPayload(await client.callTool({ name: "get_derivative_market", arguments: { instrument_id: derivativeInstruments[0]!.id } }));
  if ((derivativeMarket.quote as { instrumentId: string }).instrumentId !== derivativeInstruments[0]!.id) throw new Error("MCP derivative quote does not match its product.");
  const seedBar = { timestamp: 60_000, open: 100, high: 105, low: 95, close: 100, volume: 10 };
  const session: ReplaySession = { id: "mcp-smoke-replay", exchange: "binance", symbol: "BTC/USDT", timeframe: "1m", startAt: 120_000, cursor: 60_000, bars: [seedBar], status: "active", createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() };
  createConfiguredReplaySession(session, { id: "binance:spot:BTCUSDT", venue: "binance", nativeId: "BTCUSDT", symbol: session.symbol, base: "BTC", quote: "USDT", marketType: "spot" }, { initialCapital: 25_000, feeRate: 0.002, slippageRate: 0.001 });
  const queued = commandReplay(session.id, 0, { action: "order", order: { clientOrderId: "mcp-smoke-entry", side: "buy", type: "market", quantity: 1 } });
  const advanced = advanceReplaySession(session.id, session.cursor, { ...seedBar, timestamp: 120_000 }, undefined, queued.revision);
  saveWorkspaceState({ ...DEFAULT_WORKSPACE_STATE, activeWorkspace: "replay", activeReplayId: session.id, timeframe: "1m" });
  const portfolio = readPayload(await client.callTool({ name: "get_portfolio", arguments: { symbol: session.symbol } }));
  const wallet = portfolio.portfolio as { quoteBalance: number; baseBalance: number; feeRate: number };
  if (portfolio.mode !== "replay" || wallet.baseBalance !== 1 || Math.abs(wallet.quoteBalance - (25_000 - 100.1 * 1.002)) > 1e-8 || wallet.feeRate !== 0.002) throw new Error("MCP Replay portfolio diverges from the configured fill ledger.");
  const marketSummary = readPayload(await client.callTool({ name: "get_market_data", arguments: { symbol: session.symbol, timeframe: "1m" } }));
  const marketSummaryData = marketSummary.summary;
  if (marketSummary.candles !== undefined || typeof marketSummaryData !== "object" || marketSummaryData === null || !("bars" in marketSummaryData) || typeof marketSummaryData.bars !== "number" || marketSummaryData.bars !== advanced.session.bars.length) throw new Error("MCP market data should return a bounded summary unless bars are requested.");
  const market = readPayload(await client.callTool({ name: "get_market_data", arguments: { symbol: session.symbol, timeframe: "1m", include_bars: true } }));
  if (JSON.stringify(market.candles) !== JSON.stringify(advanced.session.bars) || market.futureBarsLoaded !== 0) throw new Error("MCP returned data beyond the revealed Replay prefix.");
  const blocked = [
    { name: "get_market_data", arguments: { symbol: "ETH/USDT", timeframe: "1m" } },
    { name: "get_market_data", arguments: { symbol: session.symbol, timeframe: "1d" } },
    { name: "get_portfolio", arguments: { symbol: "ETH/USDT" } },
    { name: "get_portfolio", arguments: { symbol: session.symbol, account_mode: "shared-spot" } },
    { name: "list_derivative_instruments", arguments: { kind: "option" } },
    { name: "get_derivative_market", arguments: { instrument_id: derivativeInstruments[0]!.id } },
    { name: "get_derivative_portfolio", arguments: { venue: "okx", settle: "USDT" } },
    { name: "get_market_data", arguments: { symbol: session.symbol, timeframe: "1m", exchange: "kraken" } },
    { name: "get_portfolio", arguments: { symbol: session.symbol, exchange: "kraken" } },
    { name: "run_backtest", arguments: { symbol: session.symbol, timeframe: "1m", strategy_id: "rsi-mean-reversion", initial_capital: 1_000, position_fraction: 0.5, fee_rate: 0.001, slippage_rate: 0.001 } },
    { name: "run_research_sweep", arguments: { symbol: session.symbol, timeframe: "1m", strategy_id: "rsi-mean-reversion", parameter: "period", from: 10, to: 12, step: 1, initial_capital: 1_000, position_fraction: 0.5, fee_rate: 0.001, slippage_rate: 0.001 } },
    { name: "rerun_backtest", arguments: { result_id: "hidden" } },
    { name: "rerun_backtest_sweep", arguments: { sweep_id: "hidden" } },
    { name: "get_research_sweep", arguments: { sweep_id: "hidden" } },
    { name: "list_experiments", arguments: {} },
    { name: "get_backtest_result", arguments: { result_id: "hidden" } },
    { name: "list_arbitrage_datasets", arguments: {} },
    { name: "get_arbitrage_opportunities", arguments: { dataset_id: arbitrationSpec.datasetId } },
    { name: "list_arbitrage_experiments", arguments: {} },
    { name: "freeze_arbitrage_experiment", arguments: baseArbitrageArguments(arbitrationSpec.datasetId) },
    { name: "run_arbitrage_experiment", arguments: { spec_id: frozenSpec.spec.specId } },
    { name: "get_arbitrage_run", arguments: { run_id: frozenSpec.spec.specId } },
    { name: "get_arbitrage_run", arguments: { run_id: frozenSpec.spec.specId, checkpoint: true } },
    { name: "list_arbitrage_runs", arguments: {} },
    { name: "prepare_order", arguments: { symbol: session.symbol, side: "buy", quantity: 1 } },
    { name: "prepare_order", arguments: { symbol: session.symbol, side: "buy", quantity: 1, mode: "live" } },
  ];
  for (const call of blocked) {
    if (!(await client.callTool(call)).isError) throw new Error(`MCP Replay/live boundary failed for ${call.name}.`);
  }
  for (const call of [stressCall, stressReadCall]) {
    const blockedStress = await client.callTool(call);
    const message = blockedStress.content.find((item) => item.type === "text");
    if (!blockedStress.isError || message?.type !== "text" || !message.text.includes("Replay")) {
      throw new Error(`MCP did not refuse ${call.name} during Replay.`);
    }
  }
  const blockedSweep = await client.callTool({ name: "get_research_sweep", arguments: { sweep_id: "hidden" } });
  const blockedSweepText = blockedSweep.content.find((item) => item.type === "text");
  if (!blockedSweep.isError || !blockedSweepText || blockedSweepText.type !== "text" || JSON.parse(blockedSweepText.text).error?.code !== "RESEARCH_OPERATION_FAILED") throw new Error("MCP research errors must use the stable versioned envelope.");
  saveWorkspaceState({ ...DEFAULT_WORKSPACE_STATE, exchange: "kraken", activeWorkspace: "replay", activeReplayId: session.id, timeframe: "1m" });
  for (const call of [
    { name: "get_market_data", arguments: { symbol: session.symbol, timeframe: "1m" } },
    { name: "get_portfolio", arguments: { symbol: session.symbol } },
  ]) {
    if (!(await client.callTool(call)).isError) throw new Error(`MCP accepted a mismatched Replay venue for ${call.name}.`);
  }
  console.error(JSON.stringify({
    status: "ok",
    transport: "official SDK stdio client",
    toolCount: names.length,
    invocations: ["get_workspace_context", "research_question prompt", "agent-guide resource", "list_strategies", "create_strategy", "get_strategy", "get_portfolio", "get_market_data", "run_research_sweep", "rerun_backtest", "rerun_backtest_sweep", "get_research_sweep", "list_experiments", "get_backtest_result", "run_arbitrage_stress", "get_arbitrage_stress", "prepare_order"],
    replayBoundaries: true,
    isolatedDatabase: true,
  }));

} finally {
  await client.close();
  closeDatabaseForTests();
  if (previousDataDirectory === undefined) delete process.env.NEWBEING_DATA_DIR;
  else process.env.NEWBEING_DATA_DIR = previousDataDirectory;
  rmSync(dataDirectory, { recursive: true, force: true });
}
