import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ArbitrageValidationError, canonicalJson, DEFAULT_WORKSPACE_STATE, type MarketEvent } from "@newbeing/core";
import type { DerivativeQuote } from "@newbeing/market-data";
import { closeDatabaseForTests, listEventDatasets, listInstrumentSpecs, loadEventDataset, saveWorkspaceState } from "@newbeing/storage";
import { captureArbitrageEvents, derivativeRule, spotRule, type CaptureTarget } from "../src/capture.js";

let directory: string;
beforeEach(() => {
  closeDatabaseForTests();
  directory = mkdtempSync(path.join(tmpdir(), "newbeing-capture-"));
  process.env.NEWBEING_DATA_DIR = directory;
});
afterEach(() => {
  vi.useRealTimers();
  closeDatabaseForTests();
  delete process.env.NEWBEING_DATA_DIR;
  rmSync(directory, { recursive: true, force: true });
});

const T0 = 1_760_000_000_000;
const budget = { maxEvents: 10, maxDurationMs: 60_000, maxBytes: 1_000_000 };

function spotTarget(failAfter = Number.POSITIVE_INFINITY, timestamps: (number | null)[] = [T0]): CaptureTarget & Required<Pick<CaptureTarget, "spot">> {
  let calls = 0;
  return {
    instrument: spotRule({
      venue: "binance", nativeId: "BTCUSDT", base: "BTC", quote: "USDT",
      effectiveAt: T0 - 1_000, observedAt: T0 - 1_000, rawMetadata: { id: "BTCUSDT", precision: { price: 2 } },
    }),
    spot: {
      adapter: {
        id: "binance",
        searchSymbols: async () => [],
        fetchOHLCV: async () => [],
        fetchOHLCVSince: async () => [],
        fetchSummary: async () => ({ symbol: "BTC/USDT", last: null, changePct24h: null, high24h: null, low24h: null, quoteVolume24h: null, bid: null, ask: null, timestamp: null }),
        fetchSummaries: async () => [],
        fetchOrderBook: async () => {
          calls += 1;
          if (calls > failAfter) throw new Error("public book endpoint unavailable");
          return {
            symbol: "BTC/USDT",
            timestamp: timestamps[(calls - 1) % timestamps.length] ?? null,
            bids: [{ price: 100, amount: 2 }, { price: 99.5, amount: 3 }],
            asks: [{ price: 100.5, amount: 2 }, { price: 101, amount: 4 }],
          };
        },
        fetchRecentTrades: async () => [],
        close: async () => {},
      },
      symbol: "BTC/USDT",
    },
  };
}

function derivativeTarget(overrides: Partial<DerivativeQuote> = {}): CaptureTarget & Required<Pick<CaptureTarget, "derivative">> {
  const instrumentId = "okx:perpetual:BTC-USDT-SWAP";
  const source = overrides.source ?? "native-api";
  return {
    provenance: source === "fixture" ? "test-fixture" : "public-live",
    instrument: derivativeRule({
      id: instrumentId, venue: "okx", nativeId: "BTC-USDT-SWAP", symbol: "BTC/USDT", kind: "perpetual",
      base: "BTC", quote: "USDT", settle: "USDT", contractSize: 0.01, linear: true, inverse: false,
      expiry: null, strike: null, optionRight: null, active: true, quantityStep: 0.1, minContracts: 0.1,
      priceTick: 0.1, priceTickSteps: [], source,
    }, T0 - 1_000),
    derivative: {
      instrumentId,
      quote: async () => ({
        instrumentId, timestamp: T0, bid: 99, ask: 101, last: null, mark: 100, index: 100.5,
        fundingRate: null, nextFundingAt: null, openInterest: null, iv: null, delta: null, source,
        ...overrides,
      }),
    },
  };
}

describe("bounded event capture", () => {
  it("stamps each provider result at receipt and leaves unknown sequences null across channels", async () => {
    let now = T0;
    const spot = spotTarget(Number.POSITIVE_INFINITY, [T0, null]);
    const fetchOrderBook = spot.spot.adapter.fetchOrderBook;
    spot.spot.adapter.fetchOrderBook = async (...args) => {
      const book = await fetchOrderBook(...args);
      now += 100;
      return book;
    };
    const derivative = derivativeTarget();
    const quote = derivative.derivative.quote;
    derivative.derivative.quote = async (id) => {
      const result = await quote(id);
      now += 200;
      return result;
    };
    const outcome = await captureArbitrageEvents({
      targets: [spot, derivative],
      budget: { ...budget, maxEvents: 8 },
      now: () => now,
      sleep: async () => { now += 1_000; },
    });
    const { events } = loadEventDataset(outcome.manifest.datasetId);
    expect(events.map((event) => [event.kind, event.observedAt - T0, event.exchangeTime, event.sequence])).toEqual([
      ["book-snapshot", 100, T0, null],
      ["quote", 300, T0, null], ["mark", 300, T0, null], ["index", 300, T0, null],
      ["book-snapshot", 1_400, null, null],
      ["quote", 1_600, T0, null], ["mark", 1_600, T0, null], ["index", 1_600, T0, null],
    ]);
    expect(outcome).toMatchObject({ stoppedBy: "budget-events", error: null, events: 8 });
    expect(outcome.manifest.quality).toMatchObject({ gaps: 0, outOfOrder: 0 });
    expect(events[4]?.timePrecisionMs).toBeNull();
    expect(outcome.manifest.provenance).toEqual(["public-live"]);
    expect(outcome.instruments[0]?.contentHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("fails explicitly and leaves no dataset or rule when the first provider read fails", async () => {
    await expect(captureArbitrageEvents({ targets: [spotTarget(0)], budget, now: () => T0 })).rejects.toMatchObject({
      stoppedBy: "error", message: "public book endpoint unavailable",
    });
    expect(listEventDatasets()).toEqual([]);
    expect(listInstrumentSpecs()).toEqual([]);
  });

  it("fails explicitly when a round has no usable quote or depth", async () => {
    const target = derivativeTarget({ bid: null, ask: null, mark: null, index: null });
    await expect(captureArbitrageEvents({ targets: [target], budget, now: () => T0 })).rejects.toMatchObject({
      stoppedBy: "error", message: "A capture sample produced no usable quote or depth.",
    });
    expect(listEventDatasets()).toEqual([]);
  });

  it("keeps a sample recorded earlier in the same round when another provider fails", async () => {
    const derivative = derivativeTarget();
    derivative.derivative.quote = async () => { throw new Error("public quote endpoint unavailable"); };
    const outcome = await captureArbitrageEvents({ targets: [spotTarget(), derivative], budget, now: () => T0 });
    expect(outcome).toMatchObject({ stoppedBy: "error", error: "public quote endpoint unavailable", events: 1 });
    expect(outcome.manifest.provenance).toEqual(["public-live"]);
    expect(loadEventDataset(outcome.manifest.datasetId).events.map((event) => event.kind)).toEqual(["book-snapshot"]);
  });

  it("labels fixture inputs and only records the derivative fields provided", async () => {
    const spot = spotTarget();
    spot.provenance = "test-fixture";
    const derivative = derivativeTarget({ source: "fixture", bid: null, ask: 1e-8, mark: null, index: null });
    const outcome = await captureArbitrageEvents({ targets: [spot, derivative], budget: { ...budget, maxEvents: 2 }, now: () => T0 });
    expect(outcome.manifest.provenance).toEqual(["test-fixture"]);
    const { events } = loadEventDataset(outcome.manifest.datasetId);
    expect(events[1]?.payload).toEqual({ kind: "quote", bid: null, ask: "0.00000001" });
    expect(events.map((event) => [event.kind, event.provenance])).toEqual([
      ["book-snapshot", "test-fixture"], ["quote", "test-fixture"],
    ]);
    expect(derivative.instrument.funding).toBeNull();
  });

  it("rejects mixed sources and mixed resume prefixes before the first sample read", async () => {
    const spot = spotTarget();
    const book = vi.fn(spot.spot.adapter.fetchOrderBook);
    spot.spot.adapter.fetchOrderBook = book;
    const fixture = derivativeTarget({ source: "fixture" });
    await expect(captureArbitrageEvents({ targets: [spot, fixture], budget, now: () => T0 })).rejects.toBeInstanceOf(ArbitrageValidationError);
    await expect(captureArbitrageEvents({
      targets: [spot], budget, now: () => T0,
      resume: { events: [{ ...event("fixture", T0), provenance: "test-fixture" }] },
    })).rejects.toBeInstanceOf(ArbitrageValidationError);
    expect(book).not.toHaveBeenCalled();
    expect(listEventDatasets()).toEqual([]);
  });

  it("refuses a fixture quote returned by a source declared public", async () => {
    const derivative = derivativeTarget({ source: "fixture" });
    derivative.provenance = "public-live";
    await expect(captureArbitrageEvents({ targets: [derivative], budget, now: () => T0 })).rejects.toMatchObject({
      stoppedBy: "error", message: "Derivative quote provenance does not match the configured capture source.",
    });
    expect(listEventDatasets()).toEqual([]);
  });

  it("enforces event caps within a quote response and stops before reading another provider", async () => {
    const outcome = await captureArbitrageEvents({
      targets: [derivativeTarget(), spotTarget(0)], budget: { ...budget, maxEvents: 2 }, now: () => T0,
    });
    expect(outcome).toMatchObject({ stoppedBy: "budget-events", events: 2, error: null });
    expect(loadEventDataset(outcome.manifest.datasetId).events.map((event) => event.kind)).toEqual(["quote", "mark"]);
  });

  it("enforces exact UTF-8 array bytes, including delimiters, before appending", async () => {
    const target = derivativeTarget();
    const baseline = await captureArbitrageEvents({ targets: [target], budget: { ...budget, maxEvents: 1 }, now: () => T0 });
    const [quote] = loadEventDataset(baseline.manifest.datasetId).events;
    const prefix = event("μ", T0);
    const maxBytes = Buffer.byteLength(canonicalJson([prefix, quote]), "utf8");
    const options = { targets: [target], now: () => T0, resume: { events: [prefix] } };
    const exact = await captureArbitrageEvents({ ...options, budget: { ...budget, maxBytes } });
    const oneLess = await captureArbitrageEvents({ ...options, budget: { ...budget, maxBytes: maxBytes - 1 } });
    expect(exact).toMatchObject({ stoppedBy: "budget-bytes", events: 2 });
    expect(oneLess).toMatchObject({ stoppedBy: "budget-bytes", events: 1 });
    await expect(captureArbitrageEvents({
      targets: [target], now: () => T0, budget: { ...budget, maxBytes: Buffer.byteLength(canonicalJson([quote]), "utf8") - 1 },
    })).rejects.toMatchObject({ stoppedBy: "budget-bytes" });
    expect(listEventDatasets()).toHaveLength(3);
  });

  it("stops at the duration budget and resumes without duplicating recorded events", async () => {
    let now = T0;
    const first = await captureArbitrageEvents({
      targets: [spotTarget()],
      budget: { maxEvents: 100, maxDurationMs: 2_000, maxBytes: 1_000_000 },
      now: () => now,
      intervalMs: 0,
      sleep: async () => { now += 1_000; },
    });
    expect(first.stoppedBy).toBe("budget-duration");
    const { events } = loadEventDataset(first.manifest.datasetId);
    now = T0;
    const resumed = await captureArbitrageEvents({
      targets: [spotTarget()],
      budget: { ...budget, maxEvents: 3 },
      now: () => now,
      intervalMs: 0,
      sleep: async () => { now += 1_000; },
      resume: { events: [...events, ...events] },
    });
    expect(resumed).toMatchObject({ stoppedBy: "budget-events", events: 3 });
    expect(loadEventDataset(resumed.manifest.datasetId).events.map((event) => event.observedAt)).toEqual([T0, T0 + 1_000, T0 + 2_000]);
  });

  it("discards provider data received at or after the injected deadline", async () => {
    let now = T0;
    const spot = spotTarget();
    const fetchOrderBook = spot.spot.adapter.fetchOrderBook;
    spot.spot.adapter.fetchOrderBook = async (...args) => {
      const result = await fetchOrderBook(...args);
      now += 50;
      return result;
    };
    await expect(captureArbitrageEvents({ targets: [spot], budget: { ...budget, maxDurationMs: 50 }, now: () => now }))
      .rejects.toMatchObject({ stoppedBy: "budget-duration" });
    expect(listEventDatasets()).toEqual([]);
  });

  it("times out a hung first read and ignores its late result", async () => {
    vi.useFakeTimers();
    const spot = spotTarget();
    const book = await spot.spot.adapter.fetchOrderBook(spot.spot.symbol);
    const pending = Promise.withResolvers<typeof book>();
    spot.spot.adapter.fetchOrderBook = () => pending.promise;
    const capture = captureArbitrageEvents({ targets: [spot], budget: { ...budget, maxDurationMs: 50 }, now: () => T0 });
    const timedOut = expect(capture).rejects.toMatchObject({ stoppedBy: "budget-duration" });
    await vi.advanceTimersByTimeAsync(50);
    await timedOut;
    pending.resolve(book);
    await pending.promise;
    expect(listEventDatasets()).toEqual([]);
    expect(listInstrumentSpecs()).toEqual([]);
  });

  it("cancels a pending provider read and persists only the prefix already recorded", async () => {
    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<DerivativeQuote>();
    const derivative = derivativeTarget();
    derivative.derivative.quote = () => {
      entered.resolve();
      return pending.promise;
    };
    const capture = captureArbitrageEvents({ targets: [spotTarget(), derivative], budget, now: () => T0, signal: controller.signal });
    await entered.promise;
    controller.abort();
    const outcome = await capture;
    expect(outcome).toMatchObject({ stoppedBy: "cancelled", events: 1 });
    pending.reject(new Error("late provider rejection"));
    expect(loadEventDataset(outcome.manifest.datasetId).events.map((event) => event.kind)).toEqual(["book-snapshot"]);
  });

  it("cancels while an injected sleep is pending", async () => {
    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<void>();
    const capture = captureArbitrageEvents({
      targets: [spotTarget()], budget, now: () => T0, signal: controller.signal,
      sleep: () => { entered.resolve(); return pending.promise; },
    });
    await entered.promise;
    controller.abort();
    expect(await capture).toMatchObject({ stoppedBy: "cancelled", events: 1 });
    pending.resolve();
  });

  it("blocks a capture when Replay takes ownership while a provider is pending", async () => {
    const derivative = derivativeTarget();
    const quote = derivative.derivative.quote;
    derivative.derivative.quote = async (id) => {
      const result = await quote(id);
      saveWorkspaceState({ ...DEFAULT_WORKSPACE_STATE, activeWorkspace: "replay" });
      return result;
    };
    await expect(captureArbitrageEvents({ targets: [spotTarget(), derivative], budget, now: () => T0 })).rejects.toMatchObject({ status: 409 });
    expect(listEventDatasets()).toEqual([]);
    expect(listInstrumentSpecs()).toEqual([]);
  });
});

function event(id: string, at: number): MarketEvent {
  return {
    id, kind: "mark", instrumentKey: "binance:BTCUSDT", venue: "binance", exchangeTime: at,
    observedAt: at, timePrecisionMs: 1, sequence: null, collectorVersion: "test/1",
    provenance: "public-live", quality: "ok", payload: { kind: "mark", price: "100" },
  };
}
