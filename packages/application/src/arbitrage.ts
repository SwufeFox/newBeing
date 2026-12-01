import { createHash, randomUUID, type Hash } from "node:crypto";
import { Decimal } from "decimal.js";
import {
  ArbitrageEngine, arbDecimal, arbString, assertNoFixtureSubstitution, canonicalJson,
  type BasketLeg, type BasketPolicy, type CapitalAllocation, type EventDatasetManifest,
  type ExecutionModel, type ExperimentSpec, type FalsificationCondition, type InstrumentSpecVersion,
  type MarketEvent, type Provenance, type RunCheckpoint, type RunReport, type TerminalPolicy,
} from "@newbeing/core";
import {
  getExperimentSpec as readExperimentSpec, getInstrumentSpec, getInstrumentSpecByHash,
  getRunCheckpoint as readRunCheckpoint, getRunReport as readRunReport, instrumentContentHash,
  listEventDatasets as readEventDatasets, listExperimentSpecs as readExperimentSpecs,
  listInstrumentSpecs as readInstrumentSpecs, listRuns as readRuns, loadEventDataset as readEventDataset,
  saveExperimentSpec, saveRunCheckpoint, saveRunReport,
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

export function assertArbitrageAvailable(): void {
  assertResearchAvailable("Arbitrage research is disabled while Replay is active, to avoid exposing future-derived results.");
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
  const now = dependencies.now?.() ?? Date.now();
  const { manifest } = readEventDataset(draft.datasetId);
  requireUsableDataset(manifest, draft.evidence.dataset);
  const sample = draft.sample ?? manifest.range;
  if (sample.endAt <= sample.startAt) throw new ResearchError("Experiment sample range is empty.", 422);
  if (sample.startAt < manifest.range.startAt || sample.endAt > manifest.range.endAt) {
    throw new ResearchError("Experiment sample extends beyond the frozen dataset; future events cannot be included.", 422);
  }
  if (draft.instrumentKeys.length === 0) throw new ResearchError("An experiment must reference at least one instrument spec.", 422);
  const instruments = draft.instrumentKeys.map((key): { key: string; contentHash: string; spec: InstrumentSpecVersion } => {
    const spec = getInstrumentSpec(key, sample.startAt);
    if (!spec) throw new ResearchError(`Instrument spec ${key} is unavailable at the start of the experiment sample.`, 422);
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

/**
 * Execute a frozen spec against its frozen dataset.
 *
 * Deterministic: the same spec and dataset always produce the same outcome ID.
 * Resumption replays the stored prefix and refuses to continue when the recomputed
 * checkpoint differs, so a crash cannot double-apply a fill, fee or settlement.
 */
export function runFrozenExperiment(specId: string, options: RunOptions = {}): RunReport {
  const spec = loadFrozenSpec(specId);
  const instruments = loadBoundInstruments(spec);
  const dataset = readEventDataset(spec.datasetId);
  requireUsableDataset(dataset.manifest, spec.evidence.dataset);
  const events = dataset.events.filter((event) => event.observedAt >= spec.sample.startAt && event.observedAt <= spec.sample.endAt);
  if (events.length === 0) throw new ResearchError("The frozen dataset has no events inside the experiment sample.", 422);

  const engine = new ArbitrageEngine({ spec, instruments, events, manifest: dataset.manifest });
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

  let startIndex = 0;
  if (options.resume) {
    const checkpoint = getRunCheckpoint(spec.specId);
    if (!checkpoint) throw new ResearchError("No resumable checkpoint exists for this experiment.", 404);
    startIndex = replayToCheckpoint(engine, events, checkpoint, compactCheckpoint);
  }

  let applied = 0;
  for (let index = startIndex; index < events.length; index++) {
    engine.state.cursor = index;
    engine.apply(events[index]!);
    applied += 1;
    const stopping = options.stopAfterEvents !== undefined && applied >= options.stopAfterEvents;
    if (stopping || (options.checkpointEvery !== undefined && applied % options.checkpointEvery === 0)) {
      const checkpoint = compactCheckpoint();
      saveRunCheckpoint(checkpoint);
      options.onCheckpoint?.(checkpoint);
    }
    if (stopping) {
      throw new ResearchError(`Event budget reached after ${applied} events; the run is checkpointed and can resume.`, 409, {
        code: "ARBITRAGE_EVENT_BUDGET_REACHED",
        nextAction: "Resume the run, or raise the event budget for this spec.",
      });
    }
  }

  const report = engine.finish(spec.sample.endAt);
  // The core supplies canonical identity material. Persist its digest so a run list
  // does not have to carry a second copy of each report inside the ID.
  report.outcomeId = `sha256:${createHash("sha256").update(report.outcomeId, "utf8").digest("hex")}`;
  const existing = readRunReport(report.runId);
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
export { canonicalJson };
