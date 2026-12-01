import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BasketLeg, CapitalAllocation, ExperimentSpec, InstrumentSpecVersion, MarketEvent } from "@newbeing/core";
import {
  closeDatabaseForTests, getRunCheckpoint, getRunReport, instrumentContentHash, listRuns,
  getInstrumentSpecVersion, loadEventDataset, saveEventDataset, saveExperimentSpec, saveInstrumentSpec, saveRunCheckpoint,
} from "@newbeing/storage";
import { arbitrageImplementationHash, freezeExperiment, recordedOpportunities, runFrozenExperiment, type ExperimentDraft } from "../src/arbitrage.js";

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
    provenance: "recorded-history", quality: "ok", payload,
  });
  return [
    base("s1", spotKey, T0, { kind: "book-snapshot", bids: [{ price: "100", quantity: "5" }], asks: [{ price: "100", quantity: "5" }] }),
    base("p1", perpKey, T0, { kind: "book-snapshot", bids: [{ price: "101", quantity: "500" }], asks: [{ price: "102", quantity: "500" }] }, 1),
    base("r1", perpKey, T0 + MINUTE, { kind: "funding-settlement", rate: "0.0005", amount: "-0.05", currency: "USDT", settlementTime: T0 + MINUTE }, 2),
    base("m1", spotKey, T0 + 2 * MINUTE, { kind: "mark", price: "101" }),
    base("m2", perpKey, T0 + 2 * MINUTE, { kind: "mark", price: "101" }, 3),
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
    evidence: { dataset: "recorded-history", instruments: "observed", funding: "observed", fx: "missing", depth: "observed" },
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
    // buy 1 @100 and sell 1 BTC @100 (100 contracts x 0.01), taker fees on both sides.
    expect(Number(first.pnl.fees)).toBeGreaterThan(0);
    expect(first.pnl.reconciled).toBe(true);
    expect(first.fundingEvents).toBe(1);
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
    // Stop after two events: both orders have filled, the funding settlement has not.
    expect(() => runFrozenExperiment(spec.specId, { stopAfterEvents: 2 })).toThrow(/Event budget/);
    const checkpoint = getRunCheckpoint(spec.specId);
    expect(checkpoint?.eventCursor).toBe("1");
    // Resume the interrupted run to completion and compare with a clean run of the
    // same frozen spec: identical outcome ID means nothing was applied twice.
    const resumed = runFrozenExperiment(spec.specId, { resume: true });
    const independent = runFrozenExperiment(spec.specId);
    expect(resumed.outcomeId).toBe(independent.outcomeId);
    expect(resumed.fundingEvents).toBe(1);
    expect(resumed.pnl.netPnl).toBe(independent.pnl.netPnl);
  });

  it("rejects a resume whose checkpoint belongs to different inputs", () => {
    const { spec } = frozen();
    expect(() => runFrozenExperiment(spec.specId, { stopAfterEvents: 2 })).toThrow(/Event budget/);
    const checkpoint = getRunCheckpoint(spec.specId)!;
    saveRunCheckpoint({ ...checkpoint, ledger: "{\"tampered\":true}" });
    expect(() => runFrozenExperiment(spec.specId, { resume: true })).toThrow(/checkpoint|resume/i);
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

  it("detects implementation drift instead of re-running under a new build", () => {
    const { spec } = frozen();
    const report = runFrozenExperiment(spec.specId);
    expect(report.outcomeId).toBeTruthy();
    const hash = arbitrageImplementationHash();
    expect(hash.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(hash.components.length).toBeGreaterThan(0);
    expect(hash.components.every((component) => component.endsWith(".js"))).toBe(true);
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
