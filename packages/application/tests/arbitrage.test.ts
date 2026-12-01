import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ArbitrageEngine, type BasketLeg, type CapitalAllocation, type ExperimentSpec, type InstrumentSpecVersion, type MarketEvent, type RunCheckpoint } from "@newbeing/core";
import {
  closeDatabaseForTests, getDatabase, getExperimentSpec, getRunCheckpoint, getRunReport, instrumentContentHash,
  getInstrumentSpecVersion, listExperimentSpecs, listRuns, loadEventDataset, saveEventDataset, saveExperimentSpec, saveInstrumentSpec, saveRunCheckpoint,
} from "@newbeing/storage";
import { ArbitrageRunPausedError, arbitrageImplementationHash, freezeExperiment, getArbitrageRunFills, getArbitrageStress, recordedOpportunities, runArbitrageStress, runFrozenExperiment, type ExperimentDraft } from "../src/arbitrage.js";

const T0 = 1_760_000_000_000;
const MINUTE = 60_000;

let directory: string;
beforeEach(() => {
  closeDatabaseForTests();
  directory = mkdtempSync(path.join(tmpdir(), "newbeing-arbitrage-"));
  process.env.NEWBEING_DATA_DIR = directory;
});
afterEach(() => {
  closeDatabaseForTests();
  delete process.env.NEWBEING_DATA_DIR;
  rmSync(directory, { recursive: true, force: true });
});

function rule(key: string, venue: InstrumentSpecVersion["venue"], productId: string, overrides: Partial<InstrumentSpecVersion> = {}): InstrumentSpecVersion {
  return {
    key, venue, productId, version: 1, underlying: "BTC", quoteCurrency: "USDT", settlementCurrency: "USDT",
    marginCurrency: null, quantityUnit: "contract", contractMultiplier: "1", quantityStep: "1", priceTick: "0.1",
    minimumQuantity: "1", minimumNotional: null,
    marketType: "perpetual", funding: null, expiry: null, conversion: null,
    source: { uri: `https://example.invalid/${productId}`, publishedAt: T0 - 60 * MINUTE, observedAt: T0 - 60 * MINUTE, rawHash: "a".repeat(64), confirmation: "confirmed" },
    effectiveAt: T0 - 60 * MINUTE, supersededAt: null, ...overrides,
  };
}

function eventsFor(spotKey: string, perpKey: string): MarketEvent[] {
  const base = (id: string, key: string, observedAt: number, payload: MarketEvent["payload"], sequence: number | null = null): MarketEvent => ({
    id, kind: payload.kind, instrumentKey: key, venue: key.startsWith("okx") ? "okx" : "binance",
    exchangeTime: observedAt, observedAt, timePrecisionMs: 1, sequence, collectorVersion: "collector/1.0.0",
    provenance: "test-fixture", quality: "ok", payload,
  });
  return [
    base("s1", spotKey, T0, { kind: "book-snapshot", bids: [{ price: "100", quantity: "5" }], asks: [{ price: "100", quantity: "5" }] }),
    base("p1", perpKey, T0, { kind: "book-snapshot", bids: [{ price: "101", quantity: "500" }], asks: [{ price: "102", quantity: "500" }] }, 1),
    base("m2", perpKey, T0 + MINUTE - 1, { kind: "mark", price: "101" }, 2),
    base("r1", perpKey, T0 + MINUTE, { kind: "funding-settlement", rate: "0.0005", amount: "-0.05", currency: "USDT", settlementTime: T0 + MINUTE }, 3),
    base("m1", spotKey, T0 + 2 * MINUTE, { kind: "mark", price: "101" }),
  ];
}

function draft(datasetId: string, spot: InstrumentSpecVersion, perp: InstrumentSpecVersion): ExperimentDraft {
  const legs: BasketLeg[] = [
    { clientOrderId: "spot-buy", account: "binance-cash", instrumentKey: spot.key, side: "buy", quantity: "1", orderType: "market", limitPrice: null, postOnly: false },
    { clientOrderId: "perp-sell", account: "okx-margin", instrumentKey: perp.key, side: "sell", quantity: "100", orderType: "market", limitPrice: null, postOnly: false },
  ];
  const capital: CapitalAllocation[] = [
    { account: "binance-cash", venue: "binance", currency: "USDT", amount: "10000" },
    { account: "okx-margin", venue: "okx", currency: "USDT", amount: "10000" },
  ];
  return {
    hypothesis: "Spot/perp basis with recorded funding reverts to zero within the sample.",
    datasetId,
    instrumentKeys: [spot.key, perp.key],
    legs,
    capital,
    policy: { maxUnhedgedExposure: "10", maxNakedTimeMs: 5 * MINUTE, countPendingExposure: true, failurePolicy: "hold-and-flag", remediationPriceLimit: null, exitPriceLimit: null },
    execution: { id: "taker-queue", version: "1", orderDelayMs: 0, cancelDelayMs: 0, queueModel: "trade-through", depthShare: null, makerFeeRate: "0.0002", takerFeeRate: "0.0005", slippageRate: "0" },
    terminalPolicy: "leave-open",
    falsification: [{ code: "NO_EDGE", description: "net result must not exceed 5 USDT", metric: "netPnl", comparator: ">", threshold: "5" }],
    evidence: { dataset: "test-fixture", instruments: "observed", funding: "observed", fx: "missing", depth: "observed" },
    parentSpecId: null,
    sample: null,
  };
}

function frozen(): { spec: ExperimentSpec; datasetId: string } {
  const spot = rule("binance:BTCUSDT", "binance", "BTCUSDT", { marketType: "spot", quantityUnit: "base" });
  const perp = rule("okx:BTC-USDT-SWAP", "okx", "BTC-USDT-SWAP", { contractMultiplier: "0.01", funding: { rate: "0.0005", intervalMs: 8 * 3_600_000, settlements: null } });
  saveInstrumentSpec(spot);
  saveInstrumentSpec(perp);
  const datasetId = saveEventDataset(eventsFor(spot.key, perp.key), { createdAt: "2026-11-30T00:00:00.000Z" }).datasetId;
  const spec = freezeExperiment(draft(datasetId, spot, perp), { now: () => T0 + 10 * MINUTE });
  return { spec, datasetId };
}

describe("frozen arbitrage experiment", () => {
  it("binds the dataset, rule hashes and implementation, then replays to one outcome", () => {
    const { spec } = frozen();
    expect(spec.specId).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(spec.implementation.components.some((component) => component.includes("/dist/arbitrage/"))).toBe(true);
    const first = runFrozenExperiment(spec.specId);
    const second = runFrozenExperiment(spec.specId);
    expect(second.outcomeId).toBe(first.outcomeId);
    expect(second.outcomeId).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(second.pnl.netPnl).toBe(first.pnl.netPnl);
    expect(first.legs.map((leg) => [leg.clientOrderId, leg.filled])).toEqual([["spot-buy", "1"], ["perp-sell", "100"]]);
    // Buy 1 BTC at 100 and sell 1 BTC equivalent at 101 (100 contracts x 0.01 BTC).
    expect(Number(first.pnl.fees)).toBeGreaterThan(0);
    expect(first.pnl.reconciled).toBe(true);
    expect(first.fundingEvents).toBe(1);
  });

  it("deduplicates a bounded freeze and rejects invalid drafts before publication", () => {
    const { spec, datasetId } = frozen();
    const spot = getInstrumentSpecVersion(spec.basket.legs[0]!.instrumentKey, 1)!;
    const perp = getInstrumentSpecVersion(spec.basket.legs[1]!.instrumentKey, 1)!;
    const scoped = { ...draft(datasetId, spot, perp), sample: { startAt: T0, endAt: T0 + 20_000 } };
    const first = freezeExperiment(scoped, { now: () => T0 + 1 });
    expect(freezeExperiment(scoped, { now: () => T0 + 2 })).toEqual(first);
    expect(listExperimentSpecs()).toHaveLength(2);
    expect(first.sample).toEqual(scoped.sample);
    expect(runFrozenExperiment(first.specId).fundingEvents).toBe(0);
    expect(() => freezeExperiment({ ...scoped, sample: { startAt: T0 + 1, endAt: T0 + 20_000 } })).toThrow(/no events/i);
    expect(() => freezeExperiment({ ...scoped, legs: [{ ...scoped.legs[0]!, quantity: "1.5" }, scoped.legs[1]!] })).toThrow(/quantity step/);
    expect(() => freezeExperiment({ ...scoped, parentSpecId: `sha256:${"f".repeat(64)}` })).toThrow(/parent experiment/i);
    expect(listExperimentSpecs()).toHaveLength(2);
  });

  it("keeps a financing charge inside the reconciliation instead of hiding it", () => {
    const { spec } = frozen();
    const report = runFrozenExperiment(spec.specId);
    // A positive funding rate is paid by longs, so this short receives
    // 100 contracts x 0.01 BTC x 101 mark x 0.0005 = 0.0505 USDT.
    expect(report.pnl.funding).toBe("0.0505");
    expect(Number(report.pnl.cashDelta) + Number(report.pnl.positionValueDelta)).toBeCloseTo(Number(report.pnl.netPnl), 12);
    expect(report.accounts.map((account) => account.account)).toEqual(["binance-cash", "okx-margin"]);
  });

  it("lists saved runs with their outcome identity and report availability", () => {
    const { spec } = frozen();
    const report = runFrozenExperiment(spec.specId);
    expect(getRunReport(report.runId)?.outcomeId).toBe(report.outcomeId);
    expect(listRuns()).toEqual([{
      runId: spec.specId, specId: spec.specId, outcomeId: report.outcomeId,
      status: "completed", createdAt: report.createdAt, hasReport: true,
    }]);
  });

  it("resumes an interrupted run without re-applying fills, fees or funding", () => {
    const { spec } = frozen();
    // Stop after two events. Both orders filled, and funding has yet to settle.
    const checkpoints: RunCheckpoint[] = [];
    expect(() => runFrozenExperiment(spec.specId, {
      checkpointEvery: 1, stopAfterEvents: 2, onCheckpoint: (checkpoint) => checkpoints.push(checkpoint),
    })).toThrow(ArbitrageRunPausedError);
    expect(listRuns()[0]).toMatchObject({ runId: spec.specId, status: "paused", hasReport: false });
    expect(checkpoints.map((checkpoint) => checkpoint.eventCursor)).toEqual(["0", "1"]);
    expect(getRunCheckpoint(spec.specId)).toEqual(checkpoints[1]);
    expect(checkpoints.map((checkpoint) => checkpoint.format)).toEqual([2, 2]);
    const digest = expect.stringMatching(/^[a-f0-9]{64}$/);
    expect(checkpoints.map(({ state }) => JSON.parse(state))).toMatchObject([
      { fills: { count: 1, sha256: digest } },
      { fills: { count: 2, sha256: digest } },
    ]);
    // Resume the interrupted run to completion and compare with a clean run of the
    // same frozen spec: identical outcome ID means nothing was applied twice.
    const resumed = runFrozenExperiment(spec.specId, { resume: true });
    const independent = runFrozenExperiment(spec.specId);
    expect(resumed.outcomeId).toBe(independent.outcomeId);
    expect(resumed.fundingEvents).toBe(1);
    expect(resumed.pnl.netPnl).toBe(independent.pnl.netPnl);
    expect(runFrozenExperiment(spec.specId, { resume: true })).toEqual(resumed);
    const firstFill = getArbitrageRunFills(spec.specId, { limit: 1 });
    expect(firstFill).toMatchObject({ items: [{ clientOrderId: "spot-buy", sourceEventId: "s1", price: "100", quantity: "1" }], nextCursor: 0 });
    expect(getArbitrageRunFills(spec.specId, { cursor: firstFill.nextCursor! })).toMatchObject({
      items: [{ clientOrderId: "perp-sell", sourceEventId: "p1", price: "101", quantity: "100" }], nextCursor: null,
    });
  });

  it("rejects a resume whose checkpoint belongs to different inputs", () => {
    const { spec } = frozen();
    expect(() => runFrozenExperiment(spec.specId, { stopAfterEvents: 2 })).toThrow(/Event budget/);
    const checkpoint = getRunCheckpoint(spec.specId)!;
    saveRunCheckpoint({ ...checkpoint, ledger: "{\"tampered\":true}" });
    expect(() => runFrozenExperiment(spec.specId, { resume: true })).toThrow(/checkpoint|resume/i);
  });

  it("rejects a saved fill digest that disagrees with the replayed prefix", () => {
    const { spec } = frozen();
    expect(() => runFrozenExperiment(spec.specId, { stopAfterEvents: 2 })).toThrow(/Event budget/);
    const checkpoint = getRunCheckpoint(spec.specId)!;
    const state = checkpoint.state.replace(/("sha256":")[a-f0-9]{64}/, (_, key: string) => `${key}${"0".repeat(64)}`);
    expect(state).not.toBe(checkpoint.state);
    saveRunCheckpoint({ ...checkpoint, state });
    expect(() => runFrozenExperiment(spec.specId, { resume: true })).toThrow(/Replayed prefix does not match/);
  });

  it("resumes a matching legacy checkpoint with inline fills", () => {
    const { spec, datasetId } = frozen();
    const { events, manifest } = loadEventDataset(datasetId);
    const instruments = Object.fromEntries(spec.instruments.map(({ key }) => [key, getInstrumentSpecVersion(key, 1)!]));
    const prefix = ArbitrageEngine.replay({ spec, events, instruments, manifest }, events.slice(0, 2));
    saveRunCheckpoint(prefix.checkpoint());
    const resumed = runFrozenExperiment(spec.specId, { resume: true });
    expect(resumed.outcomeId).toBe(runFrozenExperiment(spec.specId).outcomeId);
    expect(resumed.fundingEvents).toBe(1);
  });

  it("refuses a leg whose account holds another settlement currency", () => {
    const spot = rule("binance:BTCUSDT", "binance", "BTCUSDT", { marketType: "spot", quantityUnit: "base", settlementCurrency: "USDC" });
    const perp = rule("okx:BTC-USDT-SWAP", "okx", "BTC-USDT-SWAP", { contractMultiplier: "0.01" });
    saveInstrumentSpec(spot);
    saveInstrumentSpec(perp);
    const datasetId = saveEventDataset(eventsFor(spot.key, perp.key), { createdAt: "2026-11-30T00:00:00.000Z" }).datasetId;
    expect(() => freezeExperiment(draft(datasetId, spot, perp), { now: () => T0 })).toThrow(/settles in USDC|no FX/);
  });

  it("rejects assumed funding as a freezable input", () => {
    // Same product keys as every other case: a rule key is the product, and each test
    // gets its own database, so the same key means the same product here.
    const spot = rule("binance:BTCUSDT", "binance", "BTCUSDT", { marketType: "spot", quantityUnit: "base" });
    const perp = rule("okx:BTC-USDT-SWAP", "okx", "BTC-USDT-SWAP", { contractMultiplier: "0.01" });
    saveInstrumentSpec(spot);
    saveInstrumentSpec(perp);
    const datasetId = saveEventDataset(eventsFor(spot.key, perp.key), { createdAt: "2026-11-30T00:00:00.000Z" }).datasetId;
    const base = draft(datasetId, spot, perp);
    expect(() => freezeExperiment({ ...base, evidence: { ...base.evidence, funding: "assumed" } }, { now: () => T0 })).toThrow(/Assumed funding/);
  });

  it("checks every compiled file again before reusing its fingerprint", () => {
    const core = path.join(directory, "node_modules", "@newbeing", "core");
    const application = path.join(directory, "node_modules", "@newbeing", "application");
    for (const root of [core, application]) {
      mkdirSync(path.join(root, "dist", "arbitrage"), { recursive: true });
      writeFileSync(path.join(root, "package.json"), JSON.stringify({ main: "./dist/index.js" }));
      writeFileSync(path.join(root, "dist", "index.js"), "export {};\n");
    }
    const engine = path.join(core, "dist", "arbitrage", "engine.js");
    writeFileSync(engine, "export const engine = 1;\n");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(directory);
    try {
      const before = arbitrageImplementationHash();
      expect(arbitrageImplementationHash()).toEqual(before);
      writeFileSync(engine, "export const engine = 2;\n");
      const changed = arbitrageImplementationHash();
      expect(changed.components).toEqual(before.components);
      expect(changed.hash).not.toBe(before.hash);
      const addition = path.join(application, "dist", "arbitrage", "market.js");
      writeFileSync(addition, "export {};\n");
      expect(arbitrageImplementationHash().components).toContain("@newbeing/application/dist/arbitrage/market.js");
      rmSync(addition);
      expect(arbitrageImplementationHash()).toEqual(changed);
    } finally {
      cwd.mockRestore();
    }
  });

  it("verifies the stored dataset still reproduces its identity", () => {
    const { datasetId } = frozen();
    const loaded = loadEventDataset(datasetId);
    expect(loaded.events).toHaveLength(5);
    expect(loaded.manifest.quality.usable).toBe(true);
    expect(instrumentContentHash(rule("binance:BTCUSDT-spot", "binance", "BTCUSDT", { marketType: "spot", quantityUnit: "base" }))).toMatch(/^[a-f0-9]{64}$/);
  });

  it("reruns with the frozen rules after a later venue revision", () => {
    const { spec, datasetId } = frozen();
    const original = runFrozenExperiment(spec.specId);
    const spot = getInstrumentSpecVersion("binance:BTCUSDT", 1)!;
    const perp = getInstrumentSpecVersion("okx:BTC-USDT-SWAP", 1)!;
    saveInstrumentSpec({
      ...spot, version: 2, minimumQuantity: "2", effectiveAt: T0 + 3 * MINUTE,
      source: { ...spot.source, observedAt: T0 + 3 * MINUTE },
    });
    expect(runFrozenExperiment(spec.specId).outcomeId).toBe(original.outcomeId);
    const backdated = freezeExperiment(draft(datasetId, spot, perp));
    expect(runFrozenExperiment(backdated.specId).legs[0]?.filled).toBe("1");
  });

  it("keeps duplicate events inspectable and refuses them at freeze and run", () => {
    const { spec, datasetId } = frozen();
    const { events } = loadEventDataset(datasetId);
    const invalid = saveEventDataset([events[0]!, ...events]);
    expect(invalid.quality.usable).toBe(false);
    const spot = getInstrumentSpecVersion("binance:BTCUSDT", 1)!;
    const perp = getInstrumentSpecVersion("okx:BTC-USDT-SWAP", 1)!;
    expect(() => freezeExperiment(draft(invalid.datasetId, spot, perp))).toThrow(/contains invalid events/);
    const oldSpecId = `sha256:${"e".repeat(64)}`;
    saveExperimentSpec({ ...spec, specId: oldSpecId, datasetId: invalid.datasetId });
    expect(() => runFrozenExperiment(oldSpecId)).toThrow(/contains invalid events/);
  });

  it("uses only time-aligned order books to report cross-venue depth", () => {
    const { datasetId } = frozen();
    const opportunity = recordedOpportunities(datasetId).find((row) => row.buy.venue === "binance");
    expect(opportunity).toMatchObject({ grossSpread: "1", executableUnits: "5", buy: { observedAt: T0 }, sell: { observedAt: T0 } });
    const { events } = loadEventDataset(datasetId);
    const aligned = saveEventDataset([events[0]!, { ...events[1]!, observedAt: T0 + 1_000, exchangeTime: T0 + 1_000 }]);
    expect(recordedOpportunities(aligned.datasetId)[0]?.observedAt).toBe(T0 + 1_000);
    const unmatched = saveEventDataset([events[0]!, { ...events[1]!, observedAt: T0 + MINUTE, exchangeTime: T0 + MINUTE }]);
    expect(recordedOpportunities(unmatched.datasetId)).toEqual([]);
  });
});

describe("arbitrage stress comparison", () => {
  it("pairs fee and latency outcomes using the saved rule versions and reuses the child on retry", () => {
    const { spec } = frozen();
    const baseline = runFrozenExperiment(spec.specId);
    const spot = getInstrumentSpecVersion("binance:BTCUSDT", 1)!;
    // This corrected revision would change the quantity rules if resolved afresh.
    saveInstrumentSpec({ ...spot, version: 2, minimumQuantity: "2" });

    const fees = runArbitrageStress(spec.specId, { label: "Higher taker fee", takerFeeRate: "0.0015" }, { now: () => T0 + MINUTE });
    expect(fees.outcome).toMatchObject({ netPnl: "0.749", currency: "USDT", reconciled: true });
    expect(fees.netPnlDelta).toBe("-0.201");
    const child = getExperimentSpec(fees.outcome.specId)!;
    expect(child).toMatchObject({
      datasetId: spec.datasetId, sample: spec.sample, instruments: spec.instruments, capital: spec.capital,
      parentSpecId: spec.specId, execution: { takerFeeRate: "0.0015" },
    });
    expect(runFrozenExperiment(child.specId).outcomeId).toBe(fees.outcome.outcomeId);

    const retried = runArbitrageStress(child.specId, { label: " Higher taker fee ", takerFeeRate: "0.001500" }, { now: () => T0 + 2 * MINUTE });
    expect(retried).toEqual(fees);
    const delayed = runArbitrageStress(spec.specId, { label: "Orders enter after funding", orderDelayMs: MINUTE + 1 }, { now: () => T0 + 3 * MINUTE });
    expect(getRunReport(delayed.outcome.runId)?.pnl.funding).toBe("0");
    expect(delayed.netPnlDelta).toBe("-0.0505");
    expect(getArbitrageStress(child.specId)).toMatchObject({
      baseline: { outcomeId: baseline.outcomeId, evidence: { provenance: ["test-fixture"] } },
      scenarios: [delayed, fees],
    });
    const latest = getArbitrageStress(child.specId, { limit: 1 });
    expect(latest).toMatchObject({ scenarios: [delayed], selectedScenario: fees, nextCursor: delayed.outcome.specId });
    expect(getArbitrageStress(spec.specId, { cursor: latest.nextCursor!, limit: 1 })).toMatchObject({
      scenarios: [fees], selectedScenario: null, nextCursor: null,
    });
    expect(getRunReport(baseline.runId)).toEqual(baseline);
  });

  it("replays limited depth against scaled quantities and refuses off-lot sizes", () => {
    const { spec } = frozen();
    runFrozenExperiment(spec.specId);
    const limited = runArbitrageStress(spec.specId, { label: "Double size at 20% depth", sizeMultiplier: "2", bookLiquidityFraction: "0.2" });
    expect(limited.outcome.legs.map(({ requested, filled }) => [requested, filled])).toEqual([["2", "1"], ["200", "100"]]);
    expect(limited.outcome.executionSummary).toMatchObject({
      fillState: "partial", legs: [{ filled: "1", requested: "2" }, { filled: "100", requested: "200" }],
      residualExposure: { BTC: "0" },
    });
    expect(limited.netPnlDelta).toBe("0");
    expect(() => runArbitrageStress(spec.specId, { label: "Fractional lot", sizeMultiplier: "1.5" })).toThrow(/quantity step/);
    expect(getArbitrageStress(spec.specId).scenarios).toEqual([limited]);
  });

  it("refuses to estimate capacity from unsized quotes even if depth arrives later", () => {
    const { spec } = frozen();
    const spot = getInstrumentSpecVersion(spec.basket.legs[0]!.instrumentKey, 1)!;
    const perp = getInstrumentSpecVersion(spec.basket.legs[1]!.instrumentKey, 1)!;
    const [first, second, ...remaining] = eventsFor(spot.key, perp.key);
    const quote: MarketEvent = { ...first!, id: "unsized", kind: "quote", payload: { kind: "quote", bid: "100", ask: "100" } };
    const laterBook = { ...first!, observedAt: T0 + 1, exchangeTime: T0 + 1 };
    const dataset = saveEventDataset([quote, second!, laterBook, ...remaining]);
    const baseline = freezeExperiment(draft(dataset.datasetId, spot, perp));
    expect(runFrozenExperiment(baseline.specId).risk.breaches).toContain(`QUOTE_ONLY_FILL:${spot.key}`);
    expect(() => runArbitrageStress(baseline.specId, { label: "Capacity", sizeMultiplier: "2" })).toThrow(/without quote-only baseline fills/);
    expect(getArbitrageStress(baseline.specId).scenarios).toEqual([]);
  });

  it("keeps a missing PnL difference unavailable and rolls back a failed publication", () => {
    const { spec } = frozen();
    const spot = getInstrumentSpecVersion(spec.basket.legs[0]!.instrumentKey, 1)!;
    const perp = getInstrumentSpecVersion(spec.basket.legs[1]!.instrumentKey, 1)!;
    const dataset = saveEventDataset(eventsFor(spot.key, perp.key).filter((event) => event.payload.kind !== "mark"));
    const baseline = freezeExperiment(draft(dataset.datasetId, spot, perp));
    expect(runFrozenExperiment(baseline.specId).pnl.netPnl).toBeNull();
    const scenario = { label: "Higher fee", takerFeeRate: "0.001" };
    const sqlite = getDatabase().$client;
    sqlite.exec("CREATE TRIGGER stop_stress_publication BEFORE INSERT ON arbitrage_runs BEGIN SELECT RAISE(ABORT, 'injected stress publication failure'); END");
    expect(() => runArbitrageStress(baseline.specId, scenario)).toThrow(/injected stress publication failure/);
    expect(listExperimentSpecs().filter((entry) => entry.parentSpecId === baseline.specId)).toEqual([]);
    expect(getArbitrageStress(baseline.specId).scenarios).toEqual([]);
    sqlite.exec("DROP TRIGGER stop_stress_publication");
    const saved = runArbitrageStress(baseline.specId, scenario);
    expect(saved.outcome.netPnl).toBeNull();
    expect(saved.netPnlDelta).toBeNull();
    expect(getArbitrageStress(baseline.specId).scenarios).toEqual([saved]);
  });
});
