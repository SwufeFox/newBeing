import { Client, type CallToolResult } from "@modelcontextprotocol/client";
import type { ArbitrageStressComparison, ArbitrageStressResult } from "@newbeing/application";
import { DEFAULT_WORKSPACE_STATE, MAX_RESEARCH_BARS, type EventDatasetManifest, type ExperimentSpec, type FillRecord, type InstrumentSpecVersion, type MarketEvent, type ReplaySession, type RunReport } from "@newbeing/core";
import { beginPaperIntent, identifyDataset, listPaperRecoveries, paperAccountId, advanceReplaySession, closeDatabaseForTests, commandReplay, createConfiguredReplaySession, saveDatasetSnapshot, saveWorkspaceState } from "@newbeing/storage";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { deepStrictEqual } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as z from "zod/v4";

const clientInfo = { name: "newbeing-mcp-smoke", version: "0.1.0" };
let client = new Client(clientInfo);
const projectRoot = fileURLToPath(new URL("../../../", import.meta.url));
const serverPath = fileURLToPath(new URL("./server.ts", import.meta.url));
const dataDirectory = mkdtempSync(path.join(tmpdir(), "newbeing-mcp-smoke-"));
const previousDataDirectory = process.env.NEWBEING_DATA_DIR;
process.env.NEWBEING_DATA_DIR = dataDirectory;
function createTransport() {
  return new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", serverPath],
    cwd: `${projectRoot}/packages/mcp`,
    env: {
      PATH: process.env.PATH ?? "",
      NODE_ENV: "test",
      NEWBEING_E2E_FIXTURES: "1",
      NEWBEING_MARKET_DATA_FIXTURE: "1",
      NEWBEING_DATA_DIR: dataDirectory,
    },
    stderr: "inherit",
  });
}

function readPayload(result: CallToolResult): Record<string, unknown> {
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

function readArbitragePayload(result: CallToolResult): Record<string, unknown> {
  const payload = readPayload(result);
  deepStrictEqual(result.structuredContent, { result: payload }, "Arbitrage text and structured success differ.");
  return payload;
}

const arbitrageFailureSchema = z.object({
  schemaVersion: z.literal(1),
  ok: z.literal(false),
  error: z.object({ code: z.string(), message: z.string().min(1), retryable: z.boolean(), nextAction: z.string().min(1) }),
});

function expectArbitrageFailure(result: CallToolResult, code: string) {
  const text = result.content.find((item) => item.type === "text");
  if (!result.isError || !text || text.type !== "text") throw new Error(`Expected MCP failure ${code}.`);
  const failure = arbitrageFailureSchema.parse(result.structuredContent);
  deepStrictEqual(failure, JSON.parse(text.text));
  deepStrictEqual(failure.error.code, code, failure.error.message);
  return failure.error;
}

const SAMPLE_START = 1_760_000_000_000;
const SAMPLE_END = SAMPLE_START + 60_000;

function arbitrageEvents(): MarketEvent[] {
  const base = (id: string, instrumentKey: string, observedAt: number, payload: MarketEvent["payload"], venue: "binance" | "okx"): MarketEvent => ({
    id, kind: payload.kind, instrumentKey, venue, exchangeTime: observedAt, observedAt,
    timePrecisionMs: 1, sequence: null, collectorVersion: "smoke/1.0.0", provenance: "test-fixture", quality: "ok", payload,
  });
  return [
    base("before-sample", "binance:BTCUSDT", SAMPLE_START - 1, { kind: "mark", price: "99" }, "binance"),
    base("a1", "binance:BTCUSDT", SAMPLE_START, { kind: "book-snapshot", bids: [{ price: "100", quantity: "5" }], asks: [{ price: "100", quantity: "5" }] }, "binance"),
    base("a2", "okx:BTC-USDT-SWAP", SAMPLE_START, { kind: "book-snapshot", bids: [{ price: "101", quantity: "500" }], asks: [{ price: "102", quantity: "500" }] }, "okx"),
    base("a3", "binance:BTCUSDT", SAMPLE_END, { kind: "mark", price: "101" }, "binance"),
    base("a4", "okx:BTC-USDT-SWAP", SAMPLE_END, { kind: "mark", price: "101" }, "okx"),
    base("after-sample", "binance:BTCUSDT", SAMPLE_END + 1, { kind: "mark", price: "150" }, "binance"),
  ];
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
  return arbitrageRule("okx:BTC-USDT-SWAP", "okx", "BTC-USDT-SWAP", { contractMultiplier: "0.01", marginCurrency: "USDT" });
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
  await client.connect(createTransport());
  const tools = await client.listTools();
  const names = tools.tools.map((tool) => tool.name);
  const required = ["get_workspace_context", "get_market_data", "run_backtest", "run_research_sweep", "rerun_backtest", "rerun_backtest_sweep", "get_research_sweep", "prepare_order"];
  const missing = required.filter((name) => !names.includes(name));
  if (missing.length > 0) throw new Error(`MCP tool registration missing: ${missing.join(", ")}`);
  const expected = [
    "get_workspace_context", "get_market_data", "list_strategies", "get_strategy", "create_strategy", "run_backtest", "run_research_sweep",
    "rerun_backtest", "rerun_backtest_sweep", "get_research_sweep", "list_experiments", "get_backtest_result", "update_strategy", "open_workspace_view",
    "get_portfolio", "prepare_order", "list_derivative_instruments", "get_derivative_market", "get_derivative_portfolio",
    "list_arbitrage_datasets", "get_arbitrage_opportunities", "list_arbitrage_experiments", "get_arbitrage_experiment", "freeze_arbitrage_experiment",
    "run_arbitrage_experiment", "get_arbitrage_run", "list_arbitrage_runs", "run_arbitrage_stress", "get_arbitrage_stress",
    "capture_arbitrage_dataset", "import_arbitrage_dataset", "get_arbitrage_dataset", "list_arbitrage_instruments", "publish_arbitrage_instrument",
  ];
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
  const initialDatasets = readArbitragePayload(await client.callTool({ name: "list_arbitrage_datasets", arguments: {} }));
  deepStrictEqual(initialDatasets.datasets, [], "MCP arbitrage must start with an empty dataset registry.");
  const importCall = { name: "import_arbitrage_dataset", arguments: { events: arbitrageEvents() } };
  const { manifest: importedDataset } = readArbitragePayload(await client.callTool(importCall)) as { manifest: EventDatasetManifest };
  const datasetId = importedDataset.datasetId;
  const readDatasetCall = { name: "get_arbitrage_dataset", arguments: { dataset_id: datasetId } };
  const savedDataset = readArbitragePayload(await client.callTool(readDatasetCall));
  deepStrictEqual(savedDataset.manifest, importedDataset, "Arbitrage dataset lookup changed its published manifest.");
  deepStrictEqual(importedDataset.provenance, ["test-fixture"]);
  deepStrictEqual(importedDataset.range, { startAt: SAMPLE_START - 1, endAt: SAMPLE_END + 1 });

  for (const spec of [arbitrageSpotRule(), arbitragePerpRule()]) {
    const publication = readArbitragePayload(await client.callTool({ name: "publish_arbitrage_instrument", arguments: { spec } }));
    const exactRule = readArbitragePayload(await client.callTool({
      name: "list_arbitrage_instruments", arguments: { instrument_key: spec.key, content_hash: publication.contentHash },
    }));
    deepStrictEqual(exactRule.spec, spec, "Arbitrage rule lookup did not return the published revision.");
  }

  const opportunities = readArbitragePayload(await client.callTool({ name: "get_arbitrage_opportunities", arguments: { dataset_id: datasetId } })) as {
    items: Array<{ grossSpread: string }>; feeBasis: string;
  };
  if (opportunities.feeBasis !== "not applied" || opportunities.items[0]?.grossSpread !== "1") {
    throw new Error("Arbitrage opportunity did not preserve the recorded, fee-free cross-venue spread.");
  }
  expectArbitrageFailure(await client.callTool({
    name: "get_arbitrage_opportunities", arguments: { dataset_id: datasetId, buy_taker_fee: "0.001" },
  }), "ARBITRAGE_VALIDATION_FAILED");
  const missingDataset = expectArbitrageFailure(await client.callTool({
    name: "get_arbitrage_opportunities", arguments: { dataset_id: `sha256:${"0".repeat(64)}` },
  }), "ARBITRAGE_DATASET_NOT_FOUND");
  if (missingDataset.message.includes(dataDirectory)) throw new Error("MCP dataset failure exposed its storage location.");

  const draft = { ...baseArbitrageArguments(datasetId), sample: { start_at: SAMPLE_START, end_at: SAMPLE_END } };
  const freezeCall = { name: "freeze_arbitrage_experiment", arguments: draft };
  for (const invalid of [
    { ...draft, unknown: true },
    { ...draft, sample: { ...draft.sample, unknown: true } },
    { ...draft, execution: { ...draft.execution, unknown: true } },
  ]) {
    if (!(await client.callTool({ name: freezeCall.name, arguments: invalid })).isError) throw new Error("MCP accepted an unknown experiment input.");
  }
  const frozenSpec = readArbitragePayload(await client.callTool(freezeCall)) as { spec: ExperimentSpec };
  deepStrictEqual(frozenSpec.spec.sample, { startAt: SAMPLE_START, endAt: SAMPLE_END });
  const duplicate = readArbitragePayload(await client.callTool({
    name: freezeCall.name, arguments: { ...draft, sample: { startAt: SAMPLE_START, endAt: SAMPLE_END } },
  }));
  deepStrictEqual(duplicate, frozenSpec, "Freezing the same effective draft published a duplicate spec.");
  const wholeDataset = readArbitragePayload(await client.callTool({
    name: freezeCall.name, arguments: { ...baseArbitrageArguments(datasetId), sample: null },
  })) as { spec: ExperimentSpec };
  deepStrictEqual(wholeDataset.spec.sample, importedDataset.range);
  deepStrictEqual(readArbitragePayload(await client.callTool({ name: freezeCall.name, arguments: baseArbitrageArguments(datasetId) })), wholeDataset);
  const specId = frozenSpec.spec.specId;
  const readExperimentCall = { name: "get_arbitrage_experiment", arguments: { spec_id: specId } };
  deepStrictEqual(readArbitragePayload(await client.callTool(readExperimentCall)), frozenSpec);
  expectArbitrageFailure(await client.callTool({ name: readExperimentCall.name, arguments: { spec_id: "unknown-spec" } }), "ARBITRAGE_SPEC_NOT_FOUND");

  const pause = readArbitragePayload(await client.callTool({
    name: "run_arbitrage_experiment", arguments: { spec_id: specId, stop_after_events: 2, checkpoint_every: 1 },
  }));
  if (pause.status !== "paused" || pause.specId !== specId || pause.runId !== specId || pause.eventCursor !== "1" || pause.appliedEvents !== 2 ||
      typeof pause.nextAction !== "string" || !pause.nextAction.includes("resume: true")) {
    throw new Error("MCP did not return a resumable pause as structured success.");
  }
  const readRunCall = { name: "get_arbitrage_run", arguments: { run_id: specId } };
  const pausedRun = readArbitragePayload(await client.callTool(readRunCall));
  if (pausedRun.status !== "paused" || pausedRun.eventCursor !== pause.eventCursor || pausedRun.runId !== pause.runId) {
    throw new Error("Default arbitrage run lookup did not discover its persisted checkpoint.");
  }
  const oldCheckpoint = readArbitragePayload(await client.callTool({ ...readRunCall, arguments: { ...readRunCall.arguments, checkpoint: true } }));
  deepStrictEqual(oldCheckpoint.checkpoint, pausedRun.checkpoint);
  if (!oldCheckpoint.checkpoint) throw new Error("Explicit legacy checkpoint lookup did not return the saved checkpoint.");

  await client.close();
  client = new Client(clientInfo);
  await client.connect(createTransport());

  const resumeCall = { name: "run_arbitrage_experiment", arguments: { spec_id: specId, resume: true } };
  const resumed = readArbitragePayload(await client.callTool(resumeCall)) as { status: string; report: RunReport };
  const runReport = resumed.report;
  if (resumed.status !== "completed" || !runReport.pnl.reconciled || runReport.pnl.netPnl !== "0.8995" || !runReport.risk.exposureByUnderlying?.BTC) {
    throw new Error("Scoped arbitrage run omitted inclusive sample evidence or BTC risk.");
  }
  deepStrictEqual(runReport.evidence.funding, "missing", "A held perp with no funding records must retain missing evidence.");
  deepStrictEqual(readArbitragePayload(await client.callTool(resumeCall)), resumed, "Repeated resume changed the saved report.");
  const rerun = readArbitragePayload(await client.callTool({ name: "run_arbitrage_experiment", arguments: { spec_id: specId } })) as { report: RunReport };
  deepStrictEqual(rerun.report.outcomeId, runReport.outcomeId, "Arbitrage replay produced a different outcome.");
  const listedRuns = readArbitragePayload(await client.callTool({ name: "list_arbitrage_runs", arguments: {} })) as { runs: Array<{ runId: string; hasReport: boolean }> };
  if (!listedRuns.runs.some((run) => run.runId === runReport.runId && run.hasReport)) throw new Error("Arbitrage runs omitted the completed report.");

  const defaultRun = readArbitragePayload(await client.callTool(readRunCall));
  deepStrictEqual(defaultRun, { report: runReport, status: "completed" });
  expectArbitrageFailure(await client.callTool({ name: readRunCall.name, arguments: { run_id: "unknown-run" } }), "ARBITRAGE_RUN_NOT_FOUND");
  const firstFillCall = { ...readRunCall, arguments: { ...readRunCall.arguments, include_fills: true, fill_limit: 1 } };
  type FillPage = { fills: { items: Array<FillRecord & { sequence: number }>; nextCursor: number | null } };
  const firstFills = (readArbitragePayload(await client.callTool(firstFillCall)) as FillPage).fills;
  const firstFill = firstFills.items[0];
  if (firstFills.items.length !== 1 || firstFills.nextCursor === null || firstFill?.sourceEventId !== "a1" || firstFill.quantity !== "1") {
    throw new Error("MCP fill page must include the spot fill and its recorded source event.");
  }
  const secondFills = (readArbitragePayload(await client.callTool({
    ...firstFillCall, arguments: { ...firstFillCall.arguments, fill_cursor: firstFills.nextCursor },
  })) as FillPage).fills;
  const secondFill = secondFills.items[0];
  if (secondFills.items.length !== 1 || secondFills.nextCursor !== null || secondFill?.sourceEventId !== "a2" || secondFill.quantity !== "100" ||
      secondFill.sequence <= firstFill.sequence) {
    throw new Error("MCP fill pagination must return the next actual contract fill once.");
  }
  if (!(await client.callTool({ ...firstFillCall, arguments: { ...firstFillCall.arguments, fill_limit: 201 } })).isError) {
    throw new Error("MCP accepted an unbounded fill page.");
  }

  const stressCall = {
    name: "run_arbitrage_stress",
    arguments: { spec_id: specId, scenario: { label: "Higher taker fee", taker_fee_rate: "0.001" } },
  };
  const { stress } = readArbitragePayload(await client.callTool(stressCall)) as { stress: ArbitrageStressResult };
  const baselineNetPnl = runReport.pnl.netPnl;
  const stressedNetPnl = stress.outcome.netPnl;
  if (
    stress.scenario.takerFeeRate !== "0.001" || !stress.outcome.reconciled
    || baselineNetPnl === null || stressedNetPnl === null || !(Number(stressedNetPnl) < Number(baselineNetPnl))
    || stress.netPnlDelta === null || !(Number(stress.netPnlDelta) < 0)
  ) {
    throw new Error("The taker fee stress must lower reconciled net PnL on the recorded fixture.");
  }
  if (stress.outcome.specId === specId || stress.outcome.runId === runReport.runId || stress.outcome.outcomeId === runReport.outcomeId) {
    throw new Error("The stress scenario must have its own saved spec, run and outcome identity.");
  }
  const { experiments } = readArbitragePayload(await client.callTool({ name: "list_arbitrage_experiments", arguments: {} })) as {
    experiments: Array<{ specId: string; parentSpecId: string | null; datasetId: string }>;
  };
  const childSpec = experiments.find((experiment) => experiment.specId === stress.outcome.specId);
  if (childSpec?.parentSpecId !== specId || childSpec.datasetId !== datasetId) {
    throw new Error("The frozen stress child did not retain its baseline and recorded dataset.");
  }

  const { stress: noLiquidity } = readArbitragePayload(await client.callTool({
    name: stressCall.name, arguments: { spec_id: specId, scenario: { label: "No recorded liquidity available", book_liquidity_fraction: "0" } },
  })) as { stress: ArbitrageStressResult };
  if (stress.outcome.executionSummary.fillState !== "filled" || noLiquidity.outcome.executionSummary.fillState !== "no-fills" ||
      noLiquidity.outcome.executionSummary.legs.some((leg) => leg.filled !== "0")) {
    throw new Error("Saved stress must distinguish filled legs from a no-fill outcome.");
  }
  deepStrictEqual(noLiquidity.outcome.evidence.funding, "not-applicable", "A stress run with no perp position has no funding obligation.");
  const stressPageCall = { name: "get_arbitrage_stress", arguments: { spec_id: specId, limit: 1 } };
  const { comparison: firstPage } = readArbitragePayload(await client.callTool(stressPageCall)) as { comparison: ArbitrageStressComparison };
  if (firstPage.scenarios.length !== 1 || firstPage.nextCursor === null) throw new Error("MCP omitted the next stress page.");
  const { comparison: secondPage } = readArbitragePayload(await client.callTool({
    ...stressPageCall, arguments: { ...stressPageCall.arguments, cursor: firstPage.nextCursor },
  })) as { comparison: ArbitrageStressComparison };
  const secondScenario = secondPage.scenarios[0];
  if (secondPage.scenarios.length !== 1 || secondPage.nextCursor !== null || !secondScenario ||
      secondScenario.outcome.specId === firstPage.scenarios[0]?.outcome.specId) {
    throw new Error("MCP stress pagination repeated or skipped saved scenarios.");
  }
  const exactReadCall = { ...stressPageCall, arguments: { ...stressPageCall.arguments, spec_id: secondScenario.outcome.specId } };
  const { comparison: exactComparison } = readArbitragePayload(await client.callTool(exactReadCall)) as { comparison: ArbitrageStressComparison };
  deepStrictEqual(exactComparison.scenarios, firstPage.scenarios);
  deepStrictEqual(exactComparison.selectedScenario, secondScenario, "MCP exact stress lookup lost the selected child outside the page.");

  const stressReadCall = { name: "get_arbitrage_stress", arguments: { spec_id: stress.outcome.specId } };
  const { comparison } = readArbitragePayload(await client.callTool(stressReadCall)) as { comparison: ArbitrageStressComparison };
  const savedScenario = comparison.selectedScenario;
  if (
    comparison.datasetId !== datasetId || comparison.baseline.specId !== specId
    || comparison.baseline.outcomeId !== runReport.outcomeId || comparison.baseline.netPnl !== baselineNetPnl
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
  const captureCall = { name: "capture_arbitrage_dataset", arguments: { derivative_instrument_id: derivativeInstruments[0]!.id, max_events: 2, max_duration_ms: 2_000 } };
  const capture = readArbitragePayload(await client.callTool(captureCall)) as { manifest: EventDatasetManifest; events: number; stoppedBy: string };
  if (capture.events !== 2 || capture.stoppedBy !== "budget-events" || capture.manifest.coverage.hasDepth) {
    throw new Error("Explicit derivative fixture capture did not honor its event budget and quote-only coverage.");
  }
  deepStrictEqual(capture.manifest.provenance, ["test-fixture"]);
  expectArbitrageFailure(await client.callTool({
    ...captureCall, arguments: { ...captureCall.arguments, derivative_instrument_id: "okx:perpetual:UNKNOWN-FIXTURE" },
  }), "ARBITRAGE_CAPTURE_ERROR");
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
    { name: "prepare_order", arguments: { symbol: session.symbol, side: "buy", quantity: 1 } },
    { name: "prepare_order", arguments: { symbol: session.symbol, side: "buy", quantity: 1, mode: "live" } },
  ];
  for (const call of blocked) {
    if (!(await client.callTool(call)).isError) throw new Error(`MCP Replay/live boundary failed for ${call.name}.`);
  }
  const arbitrageBlocked = [
    { name: "list_arbitrage_datasets", arguments: {} },
    { name: "get_arbitrage_opportunities", arguments: { dataset_id: datasetId } },
    { name: "list_arbitrage_experiments", arguments: {} },
    { name: "list_arbitrage_runs", arguments: {} },
    { name: "list_arbitrage_instruments", arguments: {} },
    { name: "publish_arbitrage_instrument", arguments: { spec: arbitrageSpotRule() } },
    { ...readRunCall, arguments: { ...readRunCall.arguments, checkpoint: true } },
    readDatasetCall, readExperimentCall, readRunCall, firstFillCall, freezeCall, resumeCall, importCall, captureCall, stressCall, stressReadCall,
  ];
  for (const call of arbitrageBlocked) {
    const failure = expectArbitrageFailure(await client.callTool(call), "ARBITRAGE_REPLAY_BLOCKED");
    if (!failure.retryable || !failure.nextAction.includes("Replay")) throw new Error(`MCP did not explain how to unblock ${call.name}.`);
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
    invocations: ["workspace context", "research prompt and agent guide", "strategy drafts", "market data and portfolios", "bounded research and saved results", "arbitrage import, rule publication and capture", "arbitrage freeze, pause, resume and fill history", "arbitrage stress and pagination", "Paper order preview"],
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
