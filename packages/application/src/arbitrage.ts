import { randomUUID } from "node:crypto";
import { Decimal } from "decimal.js";
import {
  ArbitrageEngine, arbDecimal, arbString, canonicalJson, type BasketLeg, type BasketPolicy, type CapitalAllocation,
  type ExecutionModel, type ExperimentSpec, type FalsificationCondition, type InstrumentSpecVersion,
  type MarketEvent, type RunCheckpoint, type RunReport, type TerminalPolicy,
} from "@newbeing/core";
import {
  getExperimentSpec, getInstrumentSpec, getRunCheckpoint, getRunReport, instrumentContentHash,
  listEventDatasets, listExperimentSpecs, listRuns, loadEventDataset, saveExperimentSpec,
  saveRunCheckpoint, saveRunReport,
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

export * from "./implementation.js";

/**
 * Freeze a draft into an immutable spec bound to verified dataset and rule contents.
 * Any change to an effective field yields a different spec ID, so a modified
 * experiment is a new experiment rather than a silent overwrite.
 */
export function freezeExperiment(draft: ExperimentDraft, dependencies: { now?: () => number } = {}): ExperimentSpec {
  assertResearchAvailable();
  const now = dependencies.now?.() ?? Date.now();
  const dataset = loadEventDataset(draft.datasetId);
  if (draft.instrumentKeys.length === 0) throw new ResearchError("An experiment must reference at least one instrument spec.", 422);
  const instruments = draft.instrumentKeys.map((key): { key: string; contentHash: string; spec: InstrumentSpecVersion } => {
    const spec = getInstrumentSpec(key);
    if (!spec) throw new ResearchError(`Instrument spec ${key} is not published locally; a run cannot invent rules.`, 422);
    return { key, contentHash: instrumentContentHash(spec), spec };
  });
  const declared = new Map(instruments.map((entry) => [entry.key, entry.spec]));
  for (const leg of draft.legs) {
    const instrument = declared.get(leg.instrumentKey);
    if (!instrument) throw new ResearchError(`Leg ${leg.clientOrderId} references ${leg.instrumentKey}, which the experiment did not declare.`, 422);
    const allocation = draft.capital.find((entry) => entry.account === leg.account);
    if (!allocation) throw new ResearchError(`Leg ${leg.clientOrderId} trades in ${leg.account}, which declares no capital.`, 422);
    if (allocation.currency !== instrument.settlementCurrency) {
      throw new ResearchError(`Account ${leg.account} holds ${allocation.currency} but ${instrument.key} settles in ${instrument.settlementCurrency}; no FX is assumed.`, 422);
    }
    if (instrument.venue !== allocation.venue) throw new ResearchError(`Account ${leg.account} is at ${allocation.venue} but ${instrument.key} trades at ${instrument.venue}.`, 422);
  }
  const currencies = new Set(draft.capital.map((allocation) => allocation.currency));
  if (currencies.size > 1 && draft.evidence.fx !== "observed") {
    throw new ResearchError("Capital in multiple currencies needs an observed FX input; one PnL currency cannot be assumed.", 422);
  }
  if (draft.evidence.funding === "assumed") {
    throw new ResearchError("Assumed funding cannot be frozen as an experiment input; use recorded settlements or an explicit none scenario.", 422);
  }
  if (draft.evidence.depth === "missing" && draft.execution.queueModel !== "trade-through") {
    throw new ResearchError("A queue model needs recorded depth; without it only quote-quality research is possible.", 422);
  }
  const sample = draft.sample ?? { startAt: dataset.manifest.range.startAt, endAt: dataset.manifest.range.endAt };
  if (sample.endAt <= sample.startAt) throw new ResearchError("Experiment sample range is empty.", 422);
  if (sample.startAt < dataset.manifest.range.startAt || sample.endAt > dataset.manifest.range.endAt) {
    throw new ResearchError("Experiment sample extends beyond the frozen dataset; future events cannot be included.", 422);
  }
  const { hash, components } = arbitrageImplementationHash();
  const base: Omit<ExperimentSpec, "specId"> = {
    parentSpecId: draft.parentSpecId,
    hypothesis: draft.hypothesis,
    datasetId: draft.datasetId,
    instruments: instruments.map(({ key, contentHash }) => ({ key, contentHash })),
    instrumentSpecs: instruments.map(({ key, contentHash }) => ({ key, contentHash })),
    basket: { id: randomUUID(), hypothesis: draft.hypothesis, legs: draft.legs.map((leg) => ({ ...leg })), policy: draft.policy },
    execution: draft.execution,
    fees: { maker: draft.execution.makerFeeRate, taker: draft.execution.takerFeeRate, fundingScenario: draft.evidence.funding === "missing" ? "none" : "recorded" },
    latency: { orderMs: draft.execution.orderDelayMs, cancelMs: draft.execution.cancelDelayMs },
    capital: draft.capital,
    terminalPolicy: draft.terminalPolicy,
    sample,
    falsification: draft.falsification,
    evidence: draft.evidence,
    implementation: { format: 2, hash, components },
    createdAt: new Date(now).toISOString(),
  };
  const spec: ExperimentSpec = { ...base, specId: hashInput({ format: "newbeing-arbitrage-experiment-v1", ...base }) };
  saveExperimentSpec(spec);
  return spec;
}

/** Load a frozen spec and verify the implementation it recorded still exists here. */
export function loadFrozenSpec(specId: string): ExperimentSpec {
  const spec = getExperimentSpec(specId);
  if (!spec) throw new ResearchError("Experiment spec not found.", 404);
  const current = arbitrageImplementationHash();
  if (spec.implementation.hash !== current.hash) {
    throw new ResearchError(
      `Frozen experiment was recorded with implementation ${spec.implementation.hash.slice(0, 12)} but this deployment hashes ${current.hash.slice(0, 12)}; a rerun would not reproduce the saved result.`,
      409,
      { code: "ARBITRAGE_IMPLEMENTATION_DRIFT", nextAction: "Rerun the experiment as a new spec on the current implementation, or restore the recorded build." },
    );
  }
  return spec;
}

function loadBoundInstruments(spec: ExperimentSpec): Record<string, InstrumentSpecVersion> {
  const instruments: Record<string, InstrumentSpecVersion> = {};
  for (const ref of spec.instruments) {
    const instrument = getInstrumentSpec(ref.key);
    if (!instrument) throw new ResearchError(`Instrument spec ${ref.key} is missing from local storage.`, 409);
    if (instrumentContentHash(instrument) !== ref.contentHash) throw new ResearchError(`Instrument spec ${ref.key} no longer matches the frozen content hash.`, 409);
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

/**
 * Execute a frozen spec against its frozen dataset.
 *
 * Deterministic: the same spec and dataset always produce the same outcome ID.
 * Resumption replays the stored prefix and refuses to continue when the recomputed
 * checkpoint differs, so a crash cannot double-apply a fill, fee or settlement.
 */
export function runFrozenExperiment(specId: string, options: RunOptions = {}): RunReport {
  assertResearchAvailable();
  const spec = loadFrozenSpec(specId);
  const instruments = loadBoundInstruments(spec);
  const dataset = loadEventDataset(spec.datasetId);
  const events = dataset.events.filter((event) => event.observedAt >= spec.sample.startAt && event.observedAt <= spec.sample.endAt);
  if (events.length === 0) throw new ResearchError("The frozen dataset has no events inside the experiment sample.", 422);

  const engine = new ArbitrageEngine({ spec, instruments, events, manifest: dataset.manifest });
  engine.submitBasket(spec.sample.startAt);

  let startIndex = 0;
  if (options.resume) {
    const checkpoint = getRunCheckpoint(spec.specId);
    if (!checkpoint) throw new ResearchError("No resumable checkpoint exists for this experiment.", 404);
    startIndex = replayToCheckpoint(engine, events, checkpoint);
  }

  let applied = 0;
  for (let index = startIndex; index < events.length; index++) {
    engine.state.cursor = index;
    engine.apply(events[index]!);
    applied += 1;
    if (options.checkpointEvery !== undefined && applied % options.checkpointEvery === 0) {
      const checkpoint = engine.checkpoint();
      saveRunCheckpoint(checkpoint);
      options.onCheckpoint?.(checkpoint);
    }
    if (options.stopAfterEvents !== undefined && applied >= options.stopAfterEvents) {
      const checkpoint = engine.checkpoint();
      saveRunCheckpoint(checkpoint);
      options.onCheckpoint?.(checkpoint);
      throw new ResearchError(`Event budget reached after ${applied} events; the run is checkpointed and can resume.`, 409, {
        code: "ARBITRAGE_EVENT_BUDGET_REACHED",
        nextAction: "Resume the run, or raise the event budget for this spec.",
      });
    }
  }

  const report = engine.finish(spec.sample.endAt);
  const existing = getRunReport(report.runId);
  if (existing && existing.outcomeId !== report.outcomeId) {
    throw new ResearchError("Replaying the frozen experiment produced a different outcome; the implementation or inputs changed.", 409, {
      code: "ARBITRAGE_OUTCOME_DRIFT",
      nextAction: "Compare the saved report with this run and publish a new spec instead of overwriting the recorded result.",
    });
  }
  saveRunReport(report);
  return report;
}

/** Rebuild engine state from a prefix and verify it equals the stored checkpoint.
 *  Anything else means the checkpoint belongs to different inputs. */
function replayToCheckpoint(engine: ArbitrageEngine, events: readonly MarketEvent[], checkpoint: RunCheckpoint): number {
  const cursor = checkpoint.eventCursor === null ? -1 : Number(checkpoint.eventCursor);
  if (!Number.isInteger(cursor) || cursor < -1 || cursor >= events.length) throw new ResearchError("Stored checkpoint cursor is outside the frozen dataset.", 422);
  for (let index = 0; index <= cursor; index++) {
    engine.state.cursor = index;
    engine.apply(events[index]!);
  }
  const rebuilt = engine.checkpoint();
  if (rebuilt.state !== checkpoint.state || rebuilt.ledger !== checkpoint.ledger) {
    throw new ResearchError("Replayed prefix does not match the stored checkpoint; refusing to resume and re-apply fills.", 409, {
      code: "ARBITRAGE_CHECKPOINT_MISMATCH",
      nextAction: "Start a new run from the frozen spec instead of resuming this checkpoint.",
    });
  }
  return cursor + 1;
}

export interface RecordedOpportunityLeg { instrumentKey: string; venue: string; price: string; quantityUnits: string }
export interface RecordedOpportunity {
  buy: RecordedOpportunityLeg;
  sell: RecordedOpportunityLeg;
  grossSpread: string;
  netSpread: string | null;
  executableUnits: string;
  observedAt: number;
  feeBasis: string;
}

/**
 * Best executable cross-leg spread that the recorded book snapshots actually show.
 *
 * Prices come from recorded depth, size is bounded by the depth present, and the pair
 * is only compared when both legs settle in one currency. Fees are applied only when
 * the caller supplies both taker rates; otherwise the spread is reported as gross and
 * says so, instead of presenting a zero-fee number as net.
 */
export function recordedOpportunities(datasetId: string, fees?: { buyTakerFee: string; sellTakerFee: string }): RecordedOpportunity[] {
  const dataset = loadEventDataset(datasetId);
  const tops = new Map<string, { bid: { price: string; quantity: string }; ask: { price: string; quantity: string }; at: number }>();
  for (const event of dataset.events) {
    if (event.payload.kind !== "book-snapshot") continue;
    const bid = event.payload.bids[0];
    const ask = event.payload.asks[0];
    if (!bid || !ask) continue;
    tops.set(event.instrumentKey, { bid: { price: bid.price, quantity: bid.quantity }, ask: { price: ask.price, quantity: ask.quantity }, at: event.observedAt });
  }
  const specifications = new Map([...tops.keys()].flatMap((key) => {
    const spec = getInstrumentSpec(key);
    return spec ? [[key, spec] as const] : [];
  }));
  const groups = new Map<string, string[]>();
  for (const key of specifications.keys()) {
    const spec = specifications.get(key)!;
    const list = groups.get(spec.underlying) ?? [];
    list.push(key);
    groups.set(spec.underlying, list);
  }
  const items: RecordedOpportunity[] = [];
  const buyFee = fees === undefined ? null : arbDecimal(fees.buyTakerFee, "buy taker fee");
  const sellFee = fees === undefined ? null : arbDecimal(fees.sellTakerFee, "sell taker fee");
  for (const keys of groups.values()) {
    for (const buyKey of keys) {
      for (const sellKey of keys) {
        if (buyKey === sellKey) continue;
        const buySpec = specifications.get(buyKey)!;
        const sellSpec = specifications.get(sellKey)!;
        if (buySpec.settlementCurrency !== sellSpec.settlementCurrency) continue;
        const buy = tops.get(buyKey)!;
        const sell = tops.get(sellKey)!;
        const ask = arbDecimal(buy.ask.price, "ask");
        const bid = arbDecimal(sell.bid.price, "bid");
        const gross = bid.minus(ask);
        const net = buyFee !== null && sellFee !== null ? gross.minus(ask.times(buyFee)).minus(bid.times(sellFee)) : null;
        const buyUnits = arbDecimal(buy.ask.quantity, "quantity").times(arbDecimal(buySpec.contractMultiplier, "multiplier"));
        const sellUnits = arbDecimal(sell.bid.quantity, "quantity").times(arbDecimal(sellSpec.contractMultiplier, "multiplier"));
        items.push({
          buy: { instrumentKey: buyKey, venue: buySpec.venue, price: buy.ask.price, quantityUnits: arbString(buyUnits) },
          sell: { instrumentKey: sellKey, venue: sellSpec.venue, price: sell.bid.price, quantityUnits: arbString(sellUnits) },
          grossSpread: arbString(gross),
          netSpread: net === null ? null : arbString(net),
          executableUnits: arbString(Decimal.min(buyUnits, sellUnits)),
          observedAt: Math.min(buy.at, sell.at),
          feeBasis: net === null ? "fees not applied" : `${arbString(buyFee!)} / ${arbString(sellFee!)}`,
        });
      }
    }
  }
  return items.sort((left, right) => Number(right.netSpread ?? right.grossSpread) - Number(left.netSpread ?? left.grossSpread)).slice(0, 40);
}

export { listEventDatasets, listExperimentSpecs, listRuns, getRunReport, getRunCheckpoint, getExperimentSpec };
export { canonicalJson };
