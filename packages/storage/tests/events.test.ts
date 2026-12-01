import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { canonicalJson, DEFAULT_WORKSPACE_STATE, type ExperimentSpec, type FillRecord, type InstrumentSpecVersion, type MarketEvent, type RunCheckpoint, type RunReport } from "@newbeing/core";
import {
  ArbitrageParentSpecNotFoundError, ArbitrageReplayBlockedError, InvalidArbitrageStressCursorError, arbitrageRuns, closeDatabaseForTests,
  eventChunkPath, eventDatasets, EVENTS_PER_CHUNK, getArbitrageRunFills, getDatabase, getEventDatasetRow, getExperimentSpec,
  getInstrumentSpec, getInstrumentSpecByHash, getRunCheckpoint, getRunReport, identifyEventDataset, instrumentSpecs,
  listArbitrageStressRuns, listEventDatasets, listRuns, loadEventDataset, publishFrozenExperimentSpec, publishInstrumentRule,
  recoverEventDatasets, saveArbitrageStressRun, saveEventDataset, saveExperimentSpec, saveInstrumentSpec, saveRunCheckpoint,
  saveRunReport, saveWorkspaceState, storageDirectory, type EventPublishStage,
} from "../src/index.js";

const T0 = 1_760_000_000_000;
const CREATED_AT = "2026-11-30T00:00:00.000Z";
const REIMPORT_AT = "2026-12-01T00:00:00.000Z";
const event = (id: string, observedAt: number, sequence: number | null = null): MarketEvent => ({
  id, kind: "trade", instrumentKey: "binance:BTC-USDT", venue: "binance", exchangeTime: observedAt,
  observedAt, timePrecisionMs: 1, sequence, collectorVersion: "collector/1.0.0",
  provenance: "test-fixture", quality: "ok",
  payload: { kind: "trade", price: "100", quantity: "1", aggressor: "buy", tradeId: id },
});

const rule: InstrumentSpecVersion = {
  key: "binance:BTC-USDT", venue: "binance", productId: "BTC-USDT", version: 1, underlying: "BTC",
  quoteCurrency: "USDT", settlementCurrency: "USDT", marginCurrency: null, quantityUnit: "base",
  contractMultiplier: "1", quantityStep: "0.01", priceTick: "0.1", minimumQuantity: "0.01", minimumNotional: null,
  marketType: "spot", funding: null, expiry: null, conversion: null, supersededAt: null, effectiveAt: T0 - 100,
  source: {
    uri: "https://example.invalid/fixtures/BTC-USDT", publishedAt: null, observedAt: T0 - 100,
    rawHash: "a".repeat(64), confirmation: "confirmed",
  },
};

function eventManifestPath(datasetId: string): string {
  return path.join(storageDirectory(), "events", "manifests", `${datasetId.slice(7)}.json`);
}

let directory: string;
beforeEach(() => {
  closeDatabaseForTests();
  directory = mkdtempSync(path.join(tmpdir(), "newbeing-events-"));
  process.env.NEWBEING_DATA_DIR = directory;
});
afterEach(() => {
  closeDatabaseForTests();
  delete process.env.NEWBEING_DATA_DIR;
  rmSync(directory, { recursive: true, force: true });
});

describe("immutable event dataset", () => {
  const events = Array.from({ length: 5 }, (_, index) => event(`e${index}`, T0 + index * 1_000, index + 1));

  it("round-trips events through content-addressed chunks and a separate format", () => {
    const manifest = saveEventDataset(events, { createdAt: "2026-11-30T00:00:00.000Z" });
    expect(manifest.format).toBe("newbeing-events-v1");
    expect(manifest.chunks).toHaveLength(1);
    expect(manifest.coverage.hasTrades).toBe(true);
    expect(manifest.coverage.hasDepth).toBe(false);
    closeDatabaseForTests();
    const loaded = loadEventDataset(manifest.datasetId);
    expect(loaded.events).toEqual(events);
    expect(loaded.manifest.datasetId).toBe(manifest.datasetId);
    expect(listEventDatasets().map((row) => row.datasetId)).toEqual([manifest.datasetId]);
  });

  it("identifies a dataset by event content alone, so re-import deduplicates", () => {
    const manifest = saveEventDataset(events, { createdAt: "2026-11-30T00:00:00.000Z" });
    const again = saveEventDataset(events, { createdAt: "2026-12-01T00:00:00.000Z" });
    expect(again.datasetId).toBe(manifest.datasetId);
    // Order matters: the same events in another order are another dataset.
    const reordered = identifyEventDataset([...events].reverse(), "2026-11-30T00:00:00.000Z");
    expect(reordered.datasetId).not.toBe(manifest.datasetId);
  });

  it("splits large imports into multiple chunks and verifies each one", () => {
    const many = Array.from({ length: 4_500 }, (_, index) => event(`数据-${index}`, T0 + index, index + 1));
    const manifest = saveEventDataset(many, { createdAt: "2026-11-30T00:00:00.000Z" });
    expect(manifest.chunks).toHaveLength(3);
    const expectedHash = createHash("sha256").update(canonicalJson({ format: "newbeing-events-v1", provenance: ["test-fixture"], events: many })).digest("hex");
    expect(manifest.datasetId).toBe(`sha256:${expectedHash}`);
    expect(loadEventDataset(manifest.datasetId).events).toHaveLength(4_500);
    for (const chunk of manifest.chunks) expect(eventChunkPath(chunk.chunkId)).toContain(chunk.chunkId.slice(7));
  });

  it.each<EventPublishStage>(["chunk-temp-written", "chunk-published", "manifest-published"])("recovers an interrupted publication at %s", (stage) => {
    expect(() => saveEventDataset(events, { createdAt: CREATED_AT, onStage: (at) => { if (at === stage) throw new Error("interrupted"); } })).toThrow("interrupted");
    closeDatabaseForTests();
    expect(listEventDatasets()).toEqual([]);
    // Retrying the same import publishes the identical dataset without duplicating bytes.
    const manifest = saveEventDataset(events, { createdAt: REIMPORT_AT });
    const firstManifestTimestamp = stage === "manifest-published" ? CREATED_AT : REIMPORT_AT;
    expect(manifest.createdAt).toBe(firstManifestTimestamp);
    expect(getEventDatasetRow(manifest.datasetId)?.createdAt).toBe(firstManifestTimestamp);
    expect(loadEventDataset(manifest.datasetId).events).toEqual(events);
    // A killed writer leaves a protocol temp behind; the maintenance pass discards it
    // and reports the dataset as verified instead of silently trusting the directory.
    const recovery = recoverEventDatasets();
    expect(recovery.errors).toEqual([]);
    expect(recovery.verified).toContain(manifest.datasetId);
    expect(readdirSync(path.join(storageDirectory(), "events", "chunks")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("reindexes an orphan manifest and only discards protocol temps in both directories", () => {
    const { datasetId, manifest } = identifyEventDataset(events, CREATED_AT);
    expect(() => saveEventDataset(events, { createdAt: CREATED_AT, onStage: (stage) => {
      if (stage === "manifest-published") throw new Error("interrupted");
    } })).toThrow("interrupted");
    closeDatabaseForTests();
    expect(listEventDatasets()).toEqual([]);
    const chunkPath = eventChunkPath(manifest.chunks[0]!.chunkId);
    const manifestPath = eventManifestPath(datasetId);
    const tempNames = [chunkPath, manifestPath].map((filename) => `.${path.basename(filename, ".json")}.07478ce7-66cb-4f18-bede-e39e7ed1bc02.tmp`);
    writeFileSync(path.join(path.dirname(chunkPath), tempNames[0]!), "incomplete");
    writeFileSync(path.join(path.dirname(manifestPath), tempNames[1]!), "incomplete");
    writeFileSync(path.join(path.dirname(manifestPath), "unrelated.tmp"), "keep");

    const recovery = recoverEventDatasets();
    expect(recovery.errors).toEqual([]);
    expect(recovery.verified).toEqual([datasetId]);
    expect(recovery.discarded).toEqual(tempNames);
    expect(readdirSync(path.dirname(manifestPath))).toContain("unrelated.tmp");
    expect(getEventDatasetRow(datasetId)?.createdAt).toBe(CREATED_AT);
    expect(loadEventDataset(datasetId)).toEqual({ manifest, events });
  });

  it("holds the writer lock while a chunk temp belongs to an active import", () => {
    getDatabase();
    const other = new Database(path.join(directory, "newbeing.sqlite"), { timeout: 0 });
    try {
      let checked = false;
      saveEventDataset(events, { createdAt: CREATED_AT, onStage: (stage) => {
        if (stage !== "chunk-temp-written") return;
        expect(() => other.transaction(() => undefined).immediate()).toThrow(/database is locked/i);
        expect(() => recoverEventDatasets()).toThrow(/requires its own SQLite transaction/);
        checked = true;
      } });
      expect(checked).toBe(true);
    } finally {
      other.close();
    }
  });

  it("restores missing immutable files with their original timestamp on reimport", () => {
    const manifest = saveEventDataset(events, { createdAt: CREATED_AT });
    expect(loadEventDataset(manifest.datasetId)).toEqual({ manifest, events });
    rmSync(eventChunkPath(manifest.chunks[0]!.chunkId));
    expect(() => loadEventDataset(manifest.datasetId)).toThrow(/ENOENT/);
    expect(saveEventDataset(events, { createdAt: REIMPORT_AT })).toEqual(manifest);
    rmSync(eventManifestPath(manifest.datasetId));
    expect(() => loadEventDataset(manifest.datasetId)).toThrow(/ENOENT/);
    expect(saveEventDataset(events, { createdAt: REIMPORT_AT })).toEqual(manifest);
    expect(loadEventDataset(manifest.datasetId)).toEqual({ manifest, events });
  });

  it("verifies a final chunk that already exists when the link is attempted", () => {
    const { manifest } = identifyEventDataset(events, CREATED_AT);
    const filename = eventChunkPath(manifest.chunks[0]!.chunkId);
    expect(() => saveEventDataset(events, { createdAt: CREATED_AT, onStage: (stage) => {
      if (stage === "chunk-temp-written") writeFileSync(filename, "{}");
    } })).toThrow(/chunk integrity check/);
    expect(listEventDatasets()).toEqual([]);
  });

  it("rolls back a Replay transition attempted inside a publication hook", () => {
    const { datasetId, manifest } = identifyEventDataset(events, CREATED_AT);
    expect(() => saveEventDataset(events, { createdAt: CREATED_AT, onStage: (stage) => {
      if (stage === "chunk-temp-written") saveWorkspaceState({ ...DEFAULT_WORKSPACE_STATE, activeWorkspace: "replay" });
    } })).toThrow(ArbitrageReplayBlockedError);
    expect(listEventDatasets()).toEqual([]);
    expect(() => loadEventDataset(datasetId)).toThrow(/ENOENT/);
    expect(saveEventDataset(events, { createdAt: CREATED_AT })).toEqual(manifest);
  });

  it("rejects tampered coverage when loading, reimporting and recovering an orphan", () => {
    const { datasetId, manifest } = identifyEventDataset(events, CREATED_AT);
    expect(() => saveEventDataset(events, { createdAt: CREATED_AT, onStage: (stage) => {
      if (stage === "manifest-published") throw new Error("interrupted");
    } })).toThrow("interrupted");
    expect(loadEventDataset(datasetId)).toEqual({ manifest, events });
    writeFileSync(eventManifestPath(datasetId), canonicalJson({ ...manifest, coverage: { ...manifest.coverage, hasTrades: false } }));

    expect(() => loadEventDataset(datasetId)).toThrow(/manifest integrity check/);
    expect(() => saveEventDataset(events, { createdAt: REIMPORT_AT })).toThrow(/manifest integrity check/);
    const recovery = recoverEventDatasets();
    expect(recovery.verified).toEqual([]);
    expect(recovery.errors).toEqual([{ datasetId, error: "Event manifest integrity check failed." }]);
    expect(listEventDatasets()).toEqual([]);
  });

  it("detects a changed timestamp on an indexed manifest", () => {
    const manifest = saveEventDataset(events, { createdAt: CREATED_AT });
    expect(loadEventDataset(manifest.datasetId)).toEqual({ manifest, events });
    writeFileSync(eventManifestPath(manifest.datasetId), canonicalJson({ ...manifest, createdAt: REIMPORT_AT }));
    expect(() => loadEventDataset(manifest.datasetId)).toThrow(/index does not match/);
  });

  it("checks the current index even when the manifest bytes are unchanged", () => {
    const manifest = saveEventDataset(events, { createdAt: CREATED_AT });
    expect(loadEventDataset(manifest.datasetId)).toEqual({ manifest, events });
    getDatabase().update(eventDatasets).set({ createdAt: REIMPORT_AT }).where(eq(eventDatasets.datasetId, manifest.datasetId)).run();
    expect(() => loadEventDataset(manifest.datasetId)).toThrow(/index does not match/);
  });

  it("reverifies a changed manifest after reimport with a new index row", () => {
    const manifest = saveEventDataset(events, { createdAt: CREATED_AT });
    const original = loadEventDataset(manifest.datasetId);
    rmSync(eventManifestPath(manifest.datasetId));
    getDatabase().delete(eventDatasets).where(eq(eventDatasets.datasetId, manifest.datasetId)).run();
    const reimported = saveEventDataset(events, { createdAt: REIMPORT_AT });
    expect(reimported.datasetId).toBe(manifest.datasetId);
    expect(reimported.createdAt).toBe(REIMPORT_AT);
    expect(loadEventDataset(manifest.datasetId)).toEqual({ manifest: reimported, events });
    expect(original.manifest.createdAt).toBe(CREATED_AT);
  });

  it("rejects a same-length change in the last chunk on a warm read", () => {
    const many = Array.from({ length: EVENTS_PER_CHUNK + 1 }, (_, index) => event(`e${index}`, T0 + index, index + 1));
    const manifest = saveEventDataset(many, { createdAt: CREATED_AT });
    const filename = eventChunkPath(manifest.chunks.at(-1)!.chunkId);
    const original = readFileSync(filename, "utf8");
    const tampered = original.replace('"price":"100"', '"price":"101"');
    expect(tampered).not.toBe(original);
    expect(Buffer.byteLength(tampered)).toBe(Buffer.byteLength(original));
    const fileTime = new Date(T0);
    utimesSync(filename, fileTime, fileTime);
    expect(loadEventDataset(manifest.datasetId).events).toHaveLength(many.length);
    writeFileSync(filename, tampered, "utf8");
    utimesSync(filename, fileTime, fileTime);
    expect(() => loadEventDataset(manifest.datasetId)).toThrow(/chunk hash mismatch/);
  });

  it("shares a deeply frozen decoded dataset on warm reads", () => {
    const book: MarketEvent = {
      ...events[0]!, kind: "book-snapshot",
      payload: { kind: "book-snapshot", bids: [{ price: "99", quantity: "1" }], asks: [{ price: "101", quantity: "1" }] },
    };
    const manifest = saveEventDataset([book], { createdAt: CREATED_AT });
    const loaded = loadEventDataset(manifest.datasetId);
    const first = loaded.events[0]!;
    expect(Reflect.set(loaded, "manifest", {})).toBe(false);
    expect(Reflect.set(loaded.manifest.coverage, "hasDepth", false)).toBe(false);
    expect(Reflect.set(loaded.manifest.chunks[0]!, "chunkId", "changed")).toBe(false);
    expect(Reflect.set(loaded.events, "0", events[0])).toBe(false);
    expect(Reflect.set(first, "observedAt", T0 + 1)).toBe(false);
    if (first.payload.kind !== "book-snapshot") throw new Error("Expected a book snapshot.");
    expect(Reflect.set(first.payload.bids, "0", { price: "1", quantity: "1" })).toBe(false);
    expect(Reflect.set(first.payload.bids[0]!, "price", "1")).toBe(false);
    expect(loadEventDataset(manifest.datasetId)).toBe(loaded);
    expect(loaded).toEqual({ manifest, events: [book] });
  });
});

function experiment(specId: string): ExperimentSpec {
  return {
    specId, parentSpecId: null, hypothesis: "storage fixture", datasetId: `sha256:${"a".repeat(64)}`,
    instruments: [], instrumentSpecs: [],
    basket: { id: specId, hypothesis: "storage fixture", legs: [], policy: {
      maxUnhedgedExposure: "0", maxNakedTimeMs: 0, countPendingExposure: true, failurePolicy: "hold-and-flag",
      remediationPriceLimit: null, exitPriceLimit: null,
    } },
    execution: { id: "fixture", version: "1", orderDelayMs: 0, cancelDelayMs: 0, queueModel: "trade-through",
      depthShare: null, makerFeeRate: "0", takerFeeRate: "0", slippageRate: "0" },
    fees: { maker: "0", taker: "0", fundingScenario: "none" }, latency: { orderMs: 0, cancelMs: 0 },
    capital: [], terminalPolicy: "leave-open", sample: { startAt: T0, endAt: T0 }, falsification: [],
    evidence: { dataset: "test-fixture", instruments: "observed", funding: "missing", fx: "missing", depth: "missing" },
    implementation: { format: 1, hash: "fixture-implementation", components: [] }, createdAt: CREATED_AT,
  };
}

function reportFor(specId: string): RunReport {
  return {
    runId: specId, specId, outcomeId: `outcome-${specId}`, status: "completed", legs: [], accounts: [],
    residualExposure: {}, fundingEvents: 0, markout: [], falsification: [], createdAt: CREATED_AT,
    pnl: { currency: null, netPnl: null, pricePnl: "0", fees: "0", funding: "0", borrowFees: "0", cashDelta: "0",
      positionValueDelta: "0", reconciled: true, comparable: false, note: null },
    risk: { maxUnhedgedExposure: "0", nakedTimeMs: 0, breaches: [] },
    costs: { fees: "0", slippage: "0", funding: "0", borrow: "0" },
    evidence: { provenance: ["test-fixture"], state: "observed", unavailable: [] },
  };
}

const fill: FillRecord = {
  clientOrderId: "fixture-order", instrumentKey: rule.key, account: "fixture-account", side: "buy", price: "100",
  quantity: "1", fee: "0", liquidity: "maker", at: T0, reason: "trade",
};

describe("Arbitrage storage", () => {
  it("resolves an earlier immutable rule by hash and selects the newest visible, effective rule", () => {
    const original = saveInstrumentSpec(rule);
    const laterObserved = { ...rule, version: 2, effectiveAt: T0, source: { ...rule.source, observedAt: T0 + 100 } };
    const laterEffective = { ...rule, version: 3, effectiveAt: T0 + 200, source: { ...rule.source, observedAt: T0 + 50 } };
    saveInstrumentSpec(laterObserved);
    saveInstrumentSpec(laterEffective);

    expect(getInstrumentSpec(rule.key, T0 - 101)).toBeUndefined();
    expect(getInstrumentSpec(rule.key, T0 + 99)).toEqual(rule);
    expect(getInstrumentSpec(rule.key, T0 + 100)).toEqual(laterObserved);
    expect(getInstrumentSpec(rule.key, T0 + 200)).toEqual(laterEffective);
    expect(getInstrumentSpec(rule.key)).toEqual(laterEffective);
    expect(getInstrumentSpecByHash(rule.key, original.contentHash)).toEqual(rule);
    expect(getInstrumentSpecByHash("binance:ETH-USDT", original.contentHash)).toBeUndefined();
    getDatabase().update(instrumentSpecs).set({ payload: canonicalJson({ ...rule, quantityStep: "2" }) }).where(
      // A corrupted row can still claim the frozen hash.
      eq(instrumentSpecs.contentHash, original.contentHash),
    ).run();
    expect(() => getInstrumentSpecByHash(rule.key, original.contentHash)).toThrow(/content integrity/);
  });

  it("publishes a new revision when a venue returns to earlier rule semantics", () => {
    const original = publishInstrumentRule(rule);
    publishInstrumentRule({ ...rule, quantityStep: "2", effectiveAt: T0, source: { ...rule.source, observedAt: T0 } });
    const reverted = publishInstrumentRule({ ...rule, effectiveAt: T0 + 100, source: { ...rule.source, observedAt: T0 + 100 } });
    expect(getInstrumentSpec(rule.key, T0)?.quantityStep).toBe("2");
    expect(getInstrumentSpec(rule.key, T0 + 100)?.quantityStep).toBe(rule.quantityStep);
    expect(reverted).toMatchObject({ version: 3, reused: false });
    expect(getInstrumentSpecByHash(rule.key, original.contentHash)).toEqual(rule);
  });

  it("guards storage writes while Replay owns the workspace", () => {
    saveWorkspaceState({ ...DEFAULT_WORKSPACE_STATE, activeWorkspace: "replay" });
    expect(() => saveEventDataset([event("fixture", T0)], { createdAt: CREATED_AT })).toThrow(ArbitrageReplayBlockedError);
    expect(() => recoverEventDatasets()).toThrow(ArbitrageReplayBlockedError);
    expect(() => saveInstrumentSpec(rule)).toThrow(ArbitrageReplayBlockedError);
    expect(() => publishInstrumentRule(rule)).toThrow(ArbitrageReplayBlockedError);
    const spec = experiment("fixture-spec");
    const child = { ...experiment("fixture-scenario"), parentSpecId: spec.specId, stressScenario: { label: "fixture" } };
    expect(() => publishFrozenExperimentSpec(spec)).toThrow(ArbitrageReplayBlockedError);
    expect(() => saveRunReport(reportFor(spec.specId), [])).toThrow(ArbitrageReplayBlockedError);
    expect(() => saveArbitrageStressRun(child, reportFor(child.specId), [fill])).toThrow(ArbitrageReplayBlockedError);
    expect(() => saveRunCheckpoint({
      runId: "fixture-run", specId: "fixture-spec", eventCursor: null, state: "{}", ledger: "{}", pendingOrders: "[]", updatedAt: CREATED_AT,
    })).toThrow(ArbitrageReplayBlockedError);
    expect(listEventDatasets()).toEqual([]);
    expect(getInstrumentSpec(rule.key)).toBeUndefined();
    expect(listRuns()).toEqual([]);
  });

  it("lists report presence without parsing reports and preserves legacy report identities", () => {
    const legacy = { runId: "fixture-legacy", specId: "fixture-spec", outcomeId: '{"legacy":"fixture"}', status: "completed", createdAt: REIMPORT_AT };
    getDatabase().insert(arbitrageRuns).values({ ...legacy, report: canonicalJson(legacy) }).run();
    const checkpoint: RunCheckpoint = {
      runId: "fixture-running", specId: "fixture-spec", eventCursor: null, state: "{}", ledger: "{}", pendingOrders: "[]", updatedAt: CREATED_AT,
    };
    saveRunCheckpoint(checkpoint);
    saveRunCheckpoint({ ...checkpoint, runId: legacy.runId });
    expect(getRunReport(legacy.runId)).toEqual(legacy);
    expect(getRunCheckpoint(legacy.runId)).toBeUndefined();

    getDatabase().update(arbitrageRuns).set({ report: "invalid JSON" }).where(eq(arbitrageRuns.runId, legacy.runId)).run();
    expect(listRuns()).toEqual([
      { ...legacy, hasReport: true },
      { runId: checkpoint.runId, specId: checkpoint.specId, outcomeId: "", status: "running", createdAt: CREATED_AT, hasReport: false },
    ]);
  });

  it("returns the first publication time and requires a stored parent for frozen publication", () => {
    const parent = experiment("parent");
    const child = { ...experiment("child"), parentSpecId: parent.specId };
    expect(() => publishFrozenExperimentSpec(child)).toThrow(ArbitrageParentSpecNotFoundError);
    expect(getExperimentSpec(child.specId)).toBeUndefined();
    const historical = { ...child, specId: "historical-child" };
    expect(saveExperimentSpec(historical)).toBe(historical.specId);
    expect(publishFrozenExperimentSpec(parent)).toBe(CREATED_AT);
    expect(publishFrozenExperimentSpec(child)).toBe(CREATED_AT);
    expect(publishFrozenExperimentSpec({ ...child, createdAt: REIMPORT_AT })).toBe(CREATED_AT);
    expect(() => publishFrozenExperimentSpec({ ...child, hypothesis: "changed" })).toThrow(/write-once/);
    expect(getExperimentSpec(child.specId)).toEqual(child);
  });

  it("preserves the highest checkpoint cursor, retains a pause and protects the finished run", () => {
    const report = reportFor("checkpointed");
    const checkpoint: RunCheckpoint = {
      runId: report.runId, specId: report.specId, eventCursor: "10", state: "{}", ledger: "{}", pendingOrders: "[]", updatedAt: CREATED_AT,
    };
    saveRunCheckpoint(checkpoint, "paused");
    saveRunCheckpoint({ ...checkpoint, eventCursor: "9", updatedAt: REIMPORT_AT });
    expect(getRunCheckpoint(report.runId)).toEqual(checkpoint);
    saveRunCheckpoint(checkpoint);
    expect(listRuns()[0]?.status).toBe("paused");
    saveRunCheckpoint({ ...checkpoint, eventCursor: "11" });
    expect(listRuns()[0]?.status).toBe("running");
    saveRunReport(report, []);
    saveRunCheckpoint({ ...checkpoint, eventCursor: "12" }, "paused");
    expect(getRunReport(report.runId)).toEqual(report);
    expect(getRunCheckpoint(report.runId)).toBeUndefined();
    expect(listRuns()[0]?.status).toBe("completed");
  });

  it("reopens legacy reports and distinguishes unavailable fills from an observed empty result", () => {
    const legacy = reportFor("legacy");
    const sqlite = new Database(path.join(directory, "newbeing.sqlite"));
    try {
      sqlite.exec(`CREATE TABLE arbitrage_runs (
        run_id TEXT PRIMARY KEY, spec_id TEXT NOT NULL, outcome_id TEXT NOT NULL, status TEXT NOT NULL,
        checkpoint TEXT, report TEXT, created_at TEXT NOT NULL
      )`);
      sqlite.prepare("INSERT INTO arbitrage_runs VALUES (?, ?, ?, ?, NULL, ?, ?)")
        .run(legacy.runId, legacy.specId, legacy.outcomeId, legacy.status, canonicalJson(legacy), legacy.createdAt);
    } finally {
      sqlite.close();
    }

    expect(getRunReport(legacy.runId)).toEqual(legacy);
    saveRunReport(legacy, []);
    expect(getArbitrageRunFills(legacy.runId)).toEqual({ items: null, nextCursor: null });
    const empty = reportFor("empty");
    saveRunReport(empty, []);
    closeDatabaseForTests();
    expect(getRunReport(empty.runId)).toEqual(empty);
    expect(getArbitrageRunFills(empty.runId)).toEqual({ items: [], nextCursor: null });
    expect(getRunReport(legacy.runId)).toEqual(legacy);
  });

  it("paginates ordered fill evidence and rejects drift without duplicating rows on retry", () => {
    const report = reportFor("filled");
    const fills = Array.from({ length: 202 }, (_, index) => ({ ...fill, at: T0 + index }));
    saveRunReport(report, fills);
    saveRunReport(report, fills);
    expect(() => saveRunReport(report, fills.slice(1))).toThrow(/fill evidence drift/);
    expect(() => getArbitrageRunFills(report.runId, { cursor: -1 })).toThrow(RangeError);
    expect(getArbitrageRunFills(report.runId).items).toHaveLength(20);
    const page = getArbitrageRunFills(report.runId, { limit: 500 });
    expect(page).toEqual({ items: fills.slice(0, 200).map((item, sequence) => ({ ...item, sequence })), nextCursor: 199 });
    expect(getArbitrageRunFills(report.runId, { cursor: page.nextCursor! })).toEqual({
      items: fills.slice(200).map((item, index) => ({ ...item, sequence: index + 200 })), nextCursor: null,
    });
  });

  it("rolls back stress children, reports and earlier fill rows together", () => {
    const parent = experiment("parent");
    const child = { ...experiment("scenario"), parentSpecId: parent.specId, stressScenario: { label: "cost" } };
    const report = reportFor(child.specId);
    const fills = [fill, { ...fill, at: T0 + 1 }];
    publishFrozenExperimentSpec(parent);
    const sqlite = getDatabase().$client;
    sqlite.exec(`CREATE TEMP TRIGGER fail_fill BEFORE INSERT ON arbitrage_run_fills
      WHEN NEW.sequence = 1 BEGIN SELECT RAISE(ABORT, 'fill write failure'); END`);
    expect(() => saveArbitrageStressRun(child, report, fills)).toThrow(/fill write failure/);
    expect(getExperimentSpec(child.specId)).toBeUndefined();
    expect(getRunReport(report.runId)).toBeUndefined();
    expect(getArbitrageRunFills(report.runId)).toEqual({ items: null, nextCursor: null });
    expect(sqlite.prepare("SELECT count(*) AS count FROM arbitrage_run_fills").get()).toEqual({ count: 0 });

    sqlite.exec("DROP TRIGGER fail_fill");
    expect(saveArbitrageStressRun(child, report, fills)).toBe(CREATED_AT);
    expect(saveArbitrageStressRun({ ...child, createdAt: REIMPORT_AT }, report, fills)).toBe(CREATED_AT);
    expect(getArbitrageRunFills(report.runId)).toEqual({ items: fills.map((item, sequence) => ({ ...item, sequence })), nextCursor: null });
  });

  it("paginates equal-time stress runs with a stable child key and rejects cursors outside the page scope", () => {
    for (const parent of ["parent-a", "parent-b"]) publishFrozenExperimentSpec(experiment(parent));
    const ordinaryChild = { ...experiment("ordinary-child"), parentSpecId: "parent-a" };
    publishFrozenExperimentSpec(ordinaryChild);
    saveRunReport(reportFor(ordinaryChild.specId));
    for (const [specId, parentSpecId, createdAt] of [
      ["scenario-a", "parent-a", CREATED_AT], ["scenario-c", "parent-a", CREATED_AT], ["scenario-b", "parent-a", CREATED_AT],
      ["scenario-newer", "parent-a", REIMPORT_AT], ["scenario-foreign", "parent-b", REIMPORT_AT],
    ] as const) {
      const child = { ...experiment(specId), parentSpecId, createdAt, stressScenario: { label: specId } };
      saveArbitrageStressRun(child, reportFor(child.specId));
    }

    const page = listArbitrageStressRuns("parent-a", { limit: 2 });
    expect(page.items.map(({ report, createdAt }) => [report.specId, createdAt])).toEqual([
      ["scenario-newer", REIMPORT_AT], ["scenario-c", CREATED_AT],
    ]);
    expect(page.nextCursor).toBe("scenario-c");
    const last = listArbitrageStressRuns("parent-a", { cursor: page.nextCursor!, limit: 2 });
    expect(last.items.map(({ scenario }) => scenario.label)).toEqual(["scenario-b", "scenario-a"]);
    expect(last.nextCursor).toBeNull();
    for (const cursor of ["scenario-foreign", "ordinary-child", "missing"]) {
      expect(() => listArbitrageStressRuns("parent-a", { cursor })).toThrow(InvalidArbitrageStressCursorError);
    }
  });
});
