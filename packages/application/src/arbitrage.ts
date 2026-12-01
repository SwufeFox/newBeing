import { createHash, type Hash } from "node:crypto";
import { Decimal } from "decimal.js";
import { z } from "zod";
import {
  ARB_PRECISION, ArbitrageEngine, arbDecimal, arbitrageNetPnlDelta, arbPositive, arbString, assertNoFixtureSubstitution, canonicalJson,
  type ArbitrageStressAssumptions, type BasketLeg, type BasketPolicy, type CapitalAllocation, type EngineInput,
  type EventDatasetManifest, type ExecutionModel, type ExperimentSpec, type FalsificationCondition, type InstrumentSpecVersion,
  type FillRecord, type MarketEvent, type Provenance, type RunCheckpoint, type RunReport, type TerminalPolicy,
} from "@newbeing/core";
import {
  ArbitrageParentSpecNotFoundError, InvalidArbitrageStressCursorError,
  getArbitrageRunFills as readRunFills,
  getExperimentSpec as readExperimentSpec, getInstrumentSpec, getInstrumentSpecByHash,
  getRunCheckpoint as readRunCheckpoint, getRunReport as readRunReport, instrumentContentHash,
  listArbitrageStressRuns, listEventDatasets as readEventDatasets, listExperimentSpecs as readExperimentSpecs,
  listInstrumentSpecs as readInstrumentSpecs, listRuns as readRuns, loadEventDataset as readEventDataset,
  publishFrozenExperimentSpec, saveArbitrageStressRun, saveRunCheckpoint, saveRunReport,
  type ArbitrageStressRunPage, type LoadedEventDataset,
} from "@newbeing/storage";
import { arbitrageImplementationHash, hashInput } from "./implementation.js";
import { assertResearchAvailable, ResearchError } from "./research-inputs.js";

export interface ExperimentDraft {
  hypothesis: string;
  datasetId: string;
  instrumentKeys: readonly string[];
  legs: readonly BasketLeg[];
  policy: BasketPolicy;
  execution: ExecutionModel;
  capital: readonly CapitalAllocation[];
  terminalPolicy: TerminalPolicy;
  falsification: readonly FalsificationCondition[];
  evidence: ExperimentSpec["evidence"];
  parentSpecId: string | null;
  /** Sample window inside the dataset; null means the whole dataset range. */
  sample: { startAt: number; endAt: number } | null;
}

const stressDecimal = z.string().regex(/^-?\d+(?:\.\d+)?$/).max(80);
export const arbitrageStressScenarioSchema = z.object({
  label: z.string().trim().min(1).max(80),
  makerFeeRate: stressDecimal.optional(),
  takerFeeRate: stressDecimal.optional(),
  orderDelayMs: z.number().int().nonnegative().optional(),
  bookLiquidityFraction: stressDecimal.optional(),
  sizeMultiplier: stressDecimal.optional(),
}).strict();

export interface ArbitrageStressOutcome extends Pick<RunReport, "runId" | "specId" | "outcomeId" | "status" | "legs" | "residualExposure" | "evidence"> {
  netPnl: string | null;
  currency: string | null;
  reconciled: boolean;
  maxUnhedgedExposure: string;
  nakedTimeMs: number;
  breachCount: number;
  executionSummary: {
    fillState: "no-fills" | "partial" | "filled";
    legs: readonly Pick<RunReport["legs"][number], "clientOrderId" | "instrumentKey" | "filled" | "requested">[];
    residualExposure: RunReport["residualExposure"];
  };
}

export interface ArbitrageStressResult {
  scenario: ArbitrageStressAssumptions;
  outcome: ArbitrageStressOutcome;
  netPnlDelta: string | null;
  createdAt: string;
}

export interface ArbitrageStressComparison {
  datasetId: string;
  sample: ExperimentSpec["sample"];
  execution: Pick<ExecutionModel, "makerFeeRate" | "takerFeeRate" | "orderDelayMs" | "bookLiquidityFraction">;
  baseline: ArbitrageStressOutcome;
  scenarios: ArbitrageStressResult[];
  selectedScenario: ArbitrageStressResult | null;
  nextCursor: string | null;
}

export * from "./implementation.js";

export function assertArbitrageAvailable(): void {
  assertResearchAvailable("Arbitrage research is disabled while Replay is active, to avoid exposing future-derived results.", {
    code: "ARBITRAGE_REPLAY_BLOCKED",
    nextAction: "Leave Replay before accessing arbitrage research.",
    retryable: true,
  });
}

function requireUsableDataset(manifest: EventDatasetManifest, source?: Provenance): void {
  if (!manifest.quality.usable) {
    throw new ResearchError("This event dataset contains invalid events and cannot back research.", 422, {
      code: "ARBITRAGE_DATASET_INVALID",
      nextAction: "Inspect the dataset quality report and import a valid event stream.",
    });
  }
  assertNoFixtureSubstitution(manifest.provenance);
  if (source !== undefined && !manifest.provenance.includes(source)) {
    throw new ResearchError("The experiment's declared provenance is missing from the recorded dataset.", 422);
  }
}

/**
 * Freeze a draft into an immutable spec bound to verified dataset and rule contents.
 * Any change to an effective field yields a different spec ID, so a modified
 * experiment is a new experiment rather than a silent overwrite.
 */
export function freezeExperiment(draft: ExperimentDraft, dependencies: { now?: () => number } = {}): ExperimentSpec {
  assertArbitrageAvailable();
  const dataset = readEventDataset(draft.datasetId);
  const { manifest } = dataset;
  requireUsableDataset(manifest, draft.evidence.dataset);
  const sample = draft.sample ?? manifest.range;
  if (!Number.isSafeInteger(sample.startAt) || !Number.isSafeInteger(sample.endAt) || sample.endAt <= sample.startAt) {
    throw new ResearchError("Experiment sample requires an increasing range of integer timestamps.", 422, {
      code: "ARBITRAGE_SAMPLE_INVALID", nextAction: "Choose an inclusive sample window within the dataset's recorded range.",
    });
  }
  if (sample.startAt < manifest.range.startAt || sample.endAt > manifest.range.endAt) {
    throw new ResearchError("Experiment sample extends beyond the frozen dataset; future events cannot be included.", 422);
  }
  const events = eventsInSample(dataset, sample);
  if (draft.instrumentKeys.length === 0) throw new ResearchError("An experiment must reference at least one instrument spec.", 422);
  const instruments = draft.instrumentKeys.map((key): { key: string; contentHash: string; spec: InstrumentSpecVersion } => {
    const spec = getInstrumentSpec(key, sample.startAt);
    if (!spec) throw new ResearchError(`Instrument spec ${key} is unavailable at the start of the experiment sample.`, 422);
    return { key, contentHash: instrumentContentHash(spec), spec };
  });
  const instrumentRefs = instruments.map(({ key, contentHash }) => ({ key, contentHash }));
  if (draft.evidence.funding === "assumed") {
    throw new ResearchError("Assumed funding cannot be frozen as an experiment input; use recorded settlements or an explicit none scenario.", 422);
  }
  if (draft.evidence.depth === "missing" && draft.execution.queueModel !== "trade-through") {
    throw new ResearchError("A queue model needs recorded depth; without it only quote-quality research is possible.", 422);
  }
  const { hash, components } = arbitrageImplementationHash();
  const base = {
    parentSpecId: draft.parentSpecId,
    hypothesis: draft.hypothesis,
    datasetId: draft.datasetId,
    instruments: instrumentRefs,
    instrumentSpecs: instrumentRefs,
    basket: { hypothesis: draft.hypothesis, legs: draft.legs.map((leg) => ({ ...leg })), policy: draft.policy },
    execution: draft.execution,
    fees: { maker: draft.execution.makerFeeRate, taker: draft.execution.takerFeeRate, fundingScenario: draft.evidence.funding === "missing" ? "none" : "recorded" },
    latency: { orderMs: draft.execution.orderDelayMs, cancelMs: draft.execution.cancelDelayMs },
    capital: draft.capital,
    terminalPolicy: draft.terminalPolicy,
    sample,
    falsification: draft.falsification,
    evidence: draft.evidence,
    implementation: { format: 2, hash, components },
  } satisfies Omit<ExperimentSpec, "specId" | "createdAt" | "basket"> & { basket: Omit<ExperimentSpec["basket"], "id"> };
  const specId = hashInput({ format: "newbeing-arbitrage-experiment-v2", ...base });
  const spec: ExperimentSpec = {
    ...base,
    specId,
    basket: { ...base.basket, id: specId },
    createdAt: new Date(dependencies.now?.() ?? Date.now()).toISOString(),
  };
  new ArbitrageEngine({ spec, instruments: Object.fromEntries(instruments.map(({ key, spec }) => [key, spec])), events, manifest });
  try {
    const createdAt = publishFrozenExperimentSpec(spec);
    return { ...spec, createdAt };
  } catch (error) {
    if (error instanceof ArbitrageParentSpecNotFoundError) {
      throw new ResearchError("Parent experiment spec not found.", 404, {
        code: "ARBITRAGE_PARENT_NOT_FOUND", nextAction: "Choose an existing parent spec or omit the parent.",
      });
    }
    throw error;
  }
}

/** Load a frozen spec and verify the implementation it recorded still exists here. */
export function loadFrozenSpec(specId: string): ExperimentSpec {
  const spec = getExperimentSpec(specId);
  if (!spec) throw new ResearchError("Experiment spec not found.", 404, {
    code: "ARBITRAGE_SPEC_NOT_FOUND", nextAction: "Read the experiment list and use a saved spec ID.",
  });
  assertFrozenImplementation(spec);
  return spec;
}

function assertFrozenImplementation(spec: ExperimentSpec): void {
  const current = arbitrageImplementationHash();
  if (spec.implementation.hash !== current.hash) {
    throw new ResearchError(
      `Frozen experiment was recorded with implementation ${spec.implementation.hash.slice(0, 12)} but this deployment hashes ${current.hash.slice(0, 12)}; a rerun would not reproduce the saved result.`,
      409,
      { code: "ARBITRAGE_IMPLEMENTATION_DRIFT", nextAction: "Rerun the experiment as a new spec on the current implementation, or restore the recorded build." },
    );
  }
}

function loadBoundInstruments(spec: ExperimentSpec): Record<string, InstrumentSpecVersion> {
  const instruments: Record<string, InstrumentSpecVersion> = {};
  for (const ref of spec.instruments) {
    const instrument = getInstrumentSpecByHash(ref.key, ref.contentHash);
    if (!instrument) throw new ResearchError(`Frozen instrument spec ${ref.key} with hash ${ref.contentHash} is unavailable.`, 409);
    instruments[ref.key] = instrument;
  }
  return instruments;
}

export interface RunOptions {
  /** Persist a resumable checkpoint every N events. */
  checkpointEvery?: number;
  /** Stop after this many newly applied events, leaving a resumable checkpoint. This
   *  is the event budget a bounded capture or an interrupted run uses. */
  stopAfterEvents?: number;
  /** Resume from a stored checkpoint instead of starting over. */
  resume?: boolean;
  onCheckpoint?: (checkpoint: RunCheckpoint) => void;
}

export class ArbitrageRunPausedError extends ResearchError {
  constructor(readonly checkpoint: RunCheckpoint, readonly appliedEvents: number) {
    super(`Event budget reached after ${appliedEvents} events; the run is checkpointed and can resume.`, 409, {
      code: "ARBITRAGE_EVENT_BUDGET_REACHED",
      nextAction: "Resume the run from its saved checkpoint.",
      retryable: true,
    });
    this.name = "ArbitrageRunPausedError";
  }
}

/**
 * Execute a frozen spec against its frozen dataset.
 *
 * Deterministic: the same spec and dataset always produce the same outcome ID.
 * Resumption replays the stored prefix and refuses to continue when the recomputed
 * checkpoint differs, so a crash cannot double-apply a fill, fee or settlement.
 */
export function runFrozenExperiment(specId: string, options: RunOptions = {}): RunReport {
  const checkpoint = options.resume ? getRunCheckpoint(specId) : undefined;
  if ((options.resume && checkpoint === undefined) || options.stopAfterEvents !== undefined) {
    const saved = getRunReport(specId);
    if (saved) return saved;
  }
  const spec = loadFrozenSpec(specId);
  if (options.resume && checkpoint === undefined) {
    throw new ResearchError("No resumable checkpoint exists for this experiment.", 404, {
      code: "ARBITRAGE_CHECKPOINT_NOT_FOUND", nextAction: "Start a run from the frozen spec.",
    });
  }
  const { report, fills } = executeFrozenRun(readFrozenRunInput(spec), options, checkpoint);
  const existing = readRunReport(report.runId);
  if (existing && existing.outcomeId !== report.outcomeId) {
    throw new ResearchError("Replaying the frozen experiment produced a different outcome; the implementation or inputs changed.", 409, {
      code: "ARBITRAGE_OUTCOME_DRIFT",
      nextAction: "Compare the saved report with this run and publish a new spec instead of overwriting the recorded result.",
    });
  }
  saveRunReport(report, fills);
  return report;
}

function readFrozenRunInput(spec: ExperimentSpec): EngineInput {
  const instruments = loadBoundInstruments(spec);
  const dataset = readEventDataset(spec.datasetId);
  requireUsableDataset(dataset.manifest, spec.evidence.dataset);
  return { spec, instruments, events: eventsInSample(dataset, spec.sample), manifest: dataset.manifest };
}

function eventsInSample(dataset: LoadedEventDataset, sample: ExperimentSpec["sample"]): readonly MarketEvent[] {
  const { range } = dataset.manifest;
  if (sample.startAt === range.startAt && sample.endAt === range.endAt) return dataset.events;
  const events = dataset.events.filter((event) => event.observedAt >= sample.startAt && event.observedAt <= sample.endAt);
  if (events.length === 0) throw new ResearchError("The frozen dataset has no events inside the experiment sample.", 422, {
    code: "ARBITRAGE_SAMPLE_EMPTY", nextAction: "Choose a sample that covers recorded events.",
  });
  return events;
}

function executeFrozenRun(input: EngineInput, options: RunOptions = {}, resumeFrom?: RunCheckpoint): { report: RunReport; fills: readonly FillRecord[] } {
  const { spec, events } = input;
  const engine = new ArbitrageEngine(input);
  engine.submitBasket(spec.sample.startAt);

  let fillHash: Hash | undefined;
  let hashedFills = 0;
  function compactCheckpoint(): RunCheckpoint {
    const hash = fillHash ??= createHash("sha256").update("newbeing-arbitrage-fills-v2\n");
    const { fills } = engine.state;
    // Fills append in replay order. Each checkpoint extends the same prefix digest.
    for (; hashedFills < fills.length; hashedFills++) {
      hash.update(canonicalJson(fills[hashedFills]!)).update("\n");
    }
    return engine.checkpoint({ count: hashedFills, sha256: hash.copy().digest("hex") });
  }

  const startIndex = resumeFrom === undefined ? 0 : replayToCheckpoint(engine, events, resumeFrom, compactCheckpoint);

  let applied = 0;
  for (let index = startIndex; index < events.length; index++) {
    engine.state.cursor = index;
    engine.apply(events[index]!);
    applied += 1;
    const stopping = options.stopAfterEvents !== undefined && applied >= options.stopAfterEvents;
    if (stopping || (options.checkpointEvery !== undefined && applied % options.checkpointEvery === 0)) {
      const checkpoint = compactCheckpoint();
      saveRunCheckpoint(checkpoint, stopping ? "paused" : "running");
      options.onCheckpoint?.(checkpoint);
      if (stopping) throw new ArbitrageRunPausedError(checkpoint, applied);
    }
  }

  const report = engine.finish(spec.sample.endAt);
  // The core supplies canonical identity material. Persist its digest so a run list
  // does not have to carry a second copy of each report inside the ID.
  report.outcomeId = `sha256:${createHash("sha256").update(report.outcomeId, "utf8").digest("hex")}`;
  return { report, fills: engine.state.fills };
}

function stressBaseline(specId: string): { spec: ExperimentSpec; report: RunReport; selected: ExperimentSpec } {
  assertArbitrageAvailable();
  const selected = readExperimentSpec(specId);
  if (!selected) throw new ResearchError("Experiment spec not found.", 404);
  const spec = selected.stressScenario === undefined ? selected
    : selected.parentSpecId === null ? undefined : readExperimentSpec(selected.parentSpecId);
  if (!spec || spec.stressScenario !== undefined) throw new ResearchError("Stress baseline not found.", 404);
  const report = readRunReport(spec.specId);
  if (!report) throw new ResearchError("Run the frozen baseline before starting a stress test.", 409);
  return { spec, report, selected };
}

function stressOutcome(report: RunReport): ArbitrageStressOutcome {
  const { runId, specId, outcomeId, status, pnl, legs, residualExposure, risk, evidence } = report;
  return {
    runId, specId, outcomeId, status, legs, residualExposure, evidence,
    netPnl: pnl.netPnl, currency: pnl.currency, reconciled: pnl.reconciled,
    maxUnhedgedExposure: risk.maxUnhedgedExposure, nakedTimeMs: risk.nakedTimeMs, breachCount: risk.breaches.length,
    executionSummary: {
      fillState: legs.every((leg) => leg.filled === "0") ? "no-fills" : legs.every((leg) => leg.filled === leg.requested) ? "filled" : "partial",
      legs: legs.map(({ clientOrderId, instrumentKey, filled, requested }) => ({ clientOrderId, instrumentKey, filled, requested })),
      residualExposure,
    },
  };
}

function stressResult(baseline: RunReport, scenario: ArbitrageStressAssumptions, report: RunReport, createdAt: string): ArbitrageStressResult {
  return { scenario, outcome: stressOutcome(report), netPnlDelta: arbitrageNetPnlDelta(baseline, report), createdAt };
}

/** Historical comparisons can be read after a build change. */
export function getArbitrageStress(specId: string, options?: { cursor?: string; limit?: number }): ArbitrageStressComparison {
  const { spec, report, selected } = stressBaseline(specId);
  let page: ArbitrageStressRunPage;
  try {
    page = listArbitrageStressRuns(spec.specId, options);
  } catch (error) {
    if (error instanceof InvalidArbitrageStressCursorError) {
      throw new ResearchError("Stress cursor does not belong to this baseline.", 422, {
        code: "ARBITRAGE_STRESS_CURSOR_INVALID", nextAction: "Use the nextCursor returned by a page for this baseline.",
      });
    }
    throw error;
  }
  const scenarios = page.items.map((entry) => stressResult(report, entry.scenario, entry.report, entry.createdAt));
  let selectedScenario = scenarios.find((entry) => entry.outcome.specId === selected.specId) ?? null;
  if (selected.stressScenario !== undefined && selectedScenario === null) {
    const saved = readRunReport(selected.specId);
    if (!saved) throw new ResearchError("Stress scenario report not found.", 404);
    selectedScenario = stressResult(report, selected.stressScenario, saved, selected.createdAt);
  }
  const { makerFeeRate, takerFeeRate, orderDelayMs, bookLiquidityFraction } = spec.execution;
  return {
    datasetId: spec.datasetId, sample: spec.sample, baseline: stressOutcome(report),
    execution: { makerFeeRate, takerFeeRate, orderDelayMs, ...(bookLiquidityFraction === undefined ? {} : { bookLiquidityFraction }) },
    scenarios, selectedScenario, nextCursor: page.nextCursor,
  };
}

function stressAssumptions(base: ExperimentSpec, input: z.input<typeof arbitrageStressScenarioSchema>): ArbitrageStressAssumptions {
  const parsed = arbitrageStressScenarioSchema.safeParse(input);
  if (!parsed.success) throw new ResearchError("Invalid stress scenario assumptions.", 422);
  const values = parsed.data;
  const scenario: ArbitrageStressAssumptions = { label: values.label };
  for (const field of ["makerFeeRate", "takerFeeRate", "bookLiquidityFraction"] as const) {
    const raw = values[field];
    if (raw === undefined) continue;
    const limit = field === "bookLiquidityFraction" ? 1 : 0.1;
    const value = arbDecimal(raw, field);
    if (value.lt(0) || value.gt(limit)) throw new ResearchError(`${field} must be within [0, ${limit}].`, 422);
    const baselineValue = base.execution[field];
    if (baselineValue === undefined || !value.eq(arbDecimal(baselineValue, field))) scenario[field] = arbString(value);
  }
  if (values.orderDelayMs !== undefined && values.orderDelayMs !== base.execution.orderDelayMs) {
    if (!Number.isSafeInteger(base.sample.endAt + values.orderDelayMs)) throw new ResearchError("Order delay exceeds the supported time range.", 422);
    scenario.orderDelayMs = values.orderDelayMs;
  }
  if (values.sizeMultiplier !== undefined) {
    const multiplier = arbPositive(values.sizeMultiplier, "size multiplier");
    if (!multiplier.eq(1)) scenario.sizeMultiplier = arbString(multiplier);
  }
  if (Object.keys(scenario).length === 1) throw new ResearchError("Change at least one assumption from the baseline.", 422);
  return scenario;
}

function assertStressLiquidity(input: EngineInput, baseline: RunReport, scenario: ArbitrageStressAssumptions): void {
  if (scenario.bookLiquidityFraction === undefined && scenario.sizeMultiplier === undefined) return;
  const { legs } = input.spec.basket;
  if (scenario.bookLiquidityFraction !== undefined && legs.every((leg) => leg.postOnly)) {
    throw new ResearchError("Book liquidity applies to legs that can execute against the recorded book.", 422);
  }
  const books = new Set<string>();
  const trades = new Set<string>();
  for (const event of input.events) {
    if (event.payload.kind === "book-snapshot") books.add(event.instrumentKey);
    if (event.payload.kind === "trade") trades.add(event.instrumentKey);
  }
  for (const leg of legs) {
    if (!leg.postOnly && (!books.has(leg.instrumentKey) || baseline.risk.breaches.includes(`QUOTE_ONLY_FILL:${leg.instrumentKey}`))) {
      throw new ResearchError(`Depth and capacity stress require recorded order-book sizes for ${leg.instrumentKey} without quote-only baseline fills.`, 422);
    }
    if (leg.postOnly && scenario.sizeMultiplier !== undefined && !trades.has(leg.instrumentKey)) {
      throw new ResearchError(`Capacity stress requires recorded trades for post-only leg ${leg.clientOrderId}.`, 422);
    }
  }
}

/** Keep the baseline's exact inputs and vary only explicitly named assumptions. */
export function runArbitrageStress(specId: string, assumptions: z.input<typeof arbitrageStressScenarioSchema>, dependencies: { now?: () => number } = {}): ArbitrageStressResult {
  const { spec: base, report: baseline } = stressBaseline(specId);
  assertFrozenImplementation(base);
  const scenario = stressAssumptions(base, assumptions);
  const input = readFrozenRunInput(base);
  assertStressLiquidity(input, baseline, scenario);
  const { makerFeeRate, takerFeeRate, orderDelayMs, bookLiquidityFraction, sizeMultiplier } = scenario;
  const execution = {
    ...base.execution,
    makerFeeRate: makerFeeRate ?? base.execution.makerFeeRate,
    takerFeeRate: takerFeeRate ?? base.execution.takerFeeRate,
    orderDelayMs: orderDelayMs ?? base.execution.orderDelayMs,
    ...(bookLiquidityFraction === undefined ? {} : { bookLiquidityFraction }),
  };
  const multiplier = sizeMultiplier === undefined ? undefined : arbDecimal(sizeMultiplier, "size multiplier");
  const legs = multiplier === undefined ? base.basket.legs : base.basket.legs.map((leg) => {
    const quantity = arbDecimal(leg.quantity, "leg quantity").times(multiplier);
    if (quantity.decimalPlaces() > ARB_PRECISION.quantityDecimals) {
      throw new ResearchError(`Scaled quantity for ${leg.clientOrderId} exceeds supported precision.`, 422);
    }
    return { ...leg, quantity: arbString(quantity) };
  });
  const spec = {
    ...base,
    specId: hashInput({ format: "newbeing-arbitrage-stress-v1", baseSpecId: base.specId, scenario }),
    parentSpecId: base.specId,
    stressScenario: scenario,
    basket: { ...base.basket, legs },
    execution,
    fees: { ...base.fees, maker: execution.makerFeeRate, taker: execution.takerFeeRate },
    latency: { ...base.latency, orderMs: execution.orderDelayMs },
    createdAt: new Date(dependencies.now?.() ?? Date.now()).toISOString(),
  };
  const { report, fills } = executeFrozenRun({ ...input, spec });
  if (sizeMultiplier !== undefined && report.risk.breaches.some((breach) => breach.startsWith("QUOTE_ONLY_FILL:"))) {
    throw new ResearchError("A capacity scenario requires recorded order-book sizes for every aggressive fill.", 422);
  }
  const result = stressResult(baseline, scenario, report, spec.createdAt);
  result.createdAt = saveArbitrageStressRun(spec, report, fills);
  return result;
}

/** Rebuild engine state from a prefix and verify it equals the stored checkpoint.
 *  Anything else means the checkpoint belongs to different inputs. */
function replayToCheckpoint(
  engine: ArbitrageEngine,
  events: readonly MarketEvent[],
  checkpoint: RunCheckpoint,
  compactCheckpoint: () => RunCheckpoint,
): number {
  const cursor = checkpoint.eventCursor === null ? -1 : Number(checkpoint.eventCursor);
  if (!Number.isInteger(cursor) || cursor < -1 || cursor >= events.length) throw new ResearchError("Stored checkpoint cursor is outside the frozen dataset.", 422);
  for (let index = 0; index <= cursor; index++) {
    engine.state.cursor = index;
    engine.apply(events[index]!);
  }
  const rebuilt = checkpoint.format === 2 ? compactCheckpoint() : engine.checkpoint();
  if (rebuilt.format !== checkpoint.format || rebuilt.specId !== checkpoint.specId || rebuilt.runId !== checkpoint.runId ||
    rebuilt.eventCursor !== checkpoint.eventCursor || rebuilt.updatedAt !== checkpoint.updatedAt ||
    rebuilt.state !== checkpoint.state || rebuilt.ledger !== checkpoint.ledger || rebuilt.pendingOrders !== checkpoint.pendingOrders) {
    throw new ResearchError("Replayed prefix does not match the stored checkpoint; refusing to resume and re-apply fills.", 409, {
      code: "ARBITRAGE_CHECKPOINT_MISMATCH",
      nextAction: "Start a new run from the frozen spec instead of resuming this checkpoint.",
    });
  }
  return cursor + 1;
}

export interface RecordedOpportunityLeg {
  instrumentKey: string;
  venue: string;
  price: string;
  quantityUnits: string;
  observedAt: number;
}
export interface RecordedOpportunity {
  buy: RecordedOpportunityLeg;
  sell: RecordedOpportunityLeg;
  grossSpread: string;
  netSpread: string | null;
  executableUnits: string;
  observedAt: number;
  feeBasis: string;
}

const MAX_OPPORTUNITY_SKEW_MS = 30_000;

/**
 * Best executable cross-leg spread that the recorded book snapshots actually show.
 *
 * Prices and sizes come from recorded depth. Both venues must quote and settle in
 * the same currencies and the snapshots must have been received close together.
 * Fees are applied only when the caller supplies both taker rates.
 */
export function recordedOpportunities(datasetId: string, fees?: { buyTakerFee: string; sellTakerFee: string }): RecordedOpportunity[] {
  assertArbitrageAvailable();
  const dataset = readEventDataset(datasetId);
  requireUsableDataset(dataset.manifest);
  type SnapshotTop = { observedAt: number; venue: MarketEvent["venue"]; bid: { price: string; quantity: string }; ask: { price: string; quantity: string } };
  const tops = new Map<string, SnapshotTop>();
  for (const event of dataset.events) {
    if (event.payload.kind !== "book-snapshot") continue;
    const bid = event.payload.bids[0];
    const ask = event.payload.asks[0];
    if (event.quality !== "ok" || !bid || !ask) {
      tops.delete(event.instrumentKey);
      continue;
    }
    tops.set(event.instrumentKey, { observedAt: event.observedAt, venue: event.venue, bid, ask });
  }
  interface Top {
    buy: RecordedOpportunityLeg;
    sell: RecordedOpportunityLeg;
    askPrice: Decimal;
    bidPrice: Decimal;
    askUnits: Decimal;
    bidUnits: Decimal;
  }
  const groups = new Map<string, Top[]>();
  for (const [key, snapshot] of tops) {
    const spec = getInstrumentSpec(key, snapshot.observedAt);
    if (!spec || spec.venue !== snapshot.venue) continue;
    const { bid, ask } = snapshot;
    const bidPrice = arbDecimal(bid.price, "bid");
    const askPrice = arbDecimal(ask.price, "ask");
    const multiplier = arbDecimal(spec.contractMultiplier, "multiplier");
    const bidUnits = arbDecimal(bid.quantity, "bid size").times(multiplier);
    const askUnits = arbDecimal(ask.quantity, "ask size").times(multiplier);
    if (bidPrice.lte(0) || askPrice.lt(bidPrice) || bidUnits.lte(0) || askUnits.lte(0)) continue;
    const leg = { instrumentKey: key, venue: spec.venue, observedAt: snapshot.observedAt };
    const groupKey = `${spec.underlying}:${spec.quoteCurrency}:${spec.settlementCurrency}`;
    const group = groups.get(groupKey) ?? [];
    group.push({
      buy: { ...leg, price: ask.price, quantityUnits: arbString(askUnits) },
      sell: { ...leg, price: bid.price, quantityUnits: arbString(bidUnits) },
      askPrice, bidPrice, askUnits, bidUnits,
    });
    groups.set(groupKey, group);
  }
  const items: Array<{ opportunity: RecordedOpportunity; spread: Decimal }> = [];
  const buyFee = fees === undefined ? null : arbDecimal(fees.buyTakerFee, "buy taker fee");
  const sellFee = fees === undefined ? null : arbDecimal(fees.sellTakerFee, "sell taker fee");
  const feeBasis = buyFee === null || sellFee === null ? "fees not applied" : `${arbString(buyFee)} / ${arbString(sellFee)}`;
  for (const group of groups.values()) {
    for (const buyer of group) {
      for (const seller of group) {
        if (buyer.buy.venue === seller.sell.venue || Math.abs(buyer.buy.observedAt - seller.sell.observedAt) > MAX_OPPORTUNITY_SKEW_MS) continue;
        const gross = seller.bidPrice.minus(buyer.askPrice);
        const net = buyFee !== null && sellFee !== null
          ? gross.minus(buyer.askPrice.times(buyFee)).minus(seller.bidPrice.times(sellFee)) : null;
        items.push({
          spread: net ?? gross,
          opportunity: {
            buy: buyer.buy, sell: seller.sell,
            grossSpread: arbString(gross), netSpread: net === null ? null : arbString(net),
            executableUnits: arbString(Decimal.min(buyer.askUnits, seller.bidUnits)),
            observedAt: Math.max(buyer.buy.observedAt, seller.sell.observedAt), feeBasis,
          },
        });
      }
    }
  }
  return items.sort((left, right) => right.spread.comparedTo(left.spread)).slice(0, 40).map(({ opportunity }) => opportunity);
}

function guardedArbitrageRead<Args extends unknown[], Value>(read: (...args: Args) => Value): (...args: Args) => Value {
  return (...args) => {
    assertArbitrageAvailable();
    return read(...args);
  };
}

export const listEventDatasets = guardedArbitrageRead(readEventDatasets);
export const loadEventDataset = guardedArbitrageRead(readEventDataset);
export const listInstrumentSpecs = guardedArbitrageRead(readInstrumentSpecs);
export const listExperimentSpecs = guardedArbitrageRead(readExperimentSpecs);
export const getExperimentSpec = guardedArbitrageRead(readExperimentSpec);
export const listRuns = guardedArbitrageRead(readRuns);
export const getRunReport = guardedArbitrageRead(readRunReport);
export const getRunCheckpoint = guardedArbitrageRead(readRunCheckpoint);
export const getArbitrageRunFills = guardedArbitrageRead(readRunFills);
export { canonicalJson };
