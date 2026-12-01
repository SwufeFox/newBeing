import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DerivativeInstrument, DerivativeQuote } from "@newbeing/market-data/derivatives";
import { DEFAULT_WORKSPACE_STATE } from "@newbeing/core";
import { closeDatabaseForTests, listEventDatasets, loadEventDataset, saveWorkspaceState } from "@newbeing/storage";
import { POST } from "../src/app/api/arbitrage/capture/route.js";

const market = vi.hoisted(() => ({ spotInstrument: vi.fn(), book: vi.fn(), spotFixture: vi.fn(), sourceLabel: vi.fn(), derivativeInstrument: vi.fn(), quote: vi.fn() }));
vi.mock("@/lib/market-adapter", () => ({
  getWebMarketAdapter: () => ({ getInstrument: market.spotInstrument, fetchOrderBook: market.book }),
  isWebMarketFixture: market.spotFixture,
  marketDataSourceLabel: market.sourceLabel,
}));
vi.mock("@newbeing/market-data/derivatives", () => ({ getDerivativeInstrument: market.derivativeInstrument, getDerivativeQuote: market.quote }));

const fixtureInstrument: DerivativeInstrument = {
  id: "okx:perpetual:BTC-USDT-SWAP", venue: "okx", nativeId: "BTC-USDT-SWAP", symbol: "BTC/USDT", kind: "perpetual",
  base: "BTC", quote: "USDT", settle: "USDT", contractSize: 0.01, linear: true, inverse: false,
  expiry: null, strike: null, optionRight: null, active: true, quantityStep: 0.1, minContracts: 0.1,
  priceTick: 0.1, priceTickSteps: [], source: "fixture",
};
const fixtureQuote: DerivativeQuote = {
  instrumentId: fixtureInstrument.id, timestamp: 1_760_000_000_000, bid: 99, ask: 101, last: null,
  mark: null, index: null, fundingRate: null, nextFundingAt: null, openInterest: null, iv: null, delta: null, source: "fixture",
};
const previousDirectory = process.env.NEWBEING_DATA_DIR;
let directory: string;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(fixtureQuote.timestamp);
  closeDatabaseForTests();
  directory = mkdtempSync(path.join(tmpdir(), "newbeing-arbitrage-capture-route-"));
  process.env.NEWBEING_DATA_DIR = directory;
  market.spotFixture.mockReturnValue(true);
  market.sourceLabel.mockReturnValue("Deterministic test fixture");
  market.spotInstrument.mockResolvedValue({
    active: true, nativeId: "BTCUSDT", base: "BTC", quote: "USDT", precision: { amount: 0.00001, price: 0.01 },
    limits: { amount: { min: 0.00001 }, cost: { min: 5 } },
  });
  market.book.mockResolvedValue({ symbol: "BTC/USDT", timestamp: null, bids: [{ price: 100, amount: 1 }], asks: [{ price: 101, amount: 1 }] });
  market.derivativeInstrument.mockResolvedValue(fixtureInstrument);
  market.quote.mockResolvedValue(fixtureQuote);
});
afterEach(() => {
  vi.useRealTimers();
  closeDatabaseForTests();
  if (previousDirectory === undefined) delete process.env.NEWBEING_DATA_DIR;
  else process.env.NEWBEING_DATA_DIR = previousDirectory;
  rmSync(directory, { recursive: true, force: true });
  vi.resetAllMocks();
});

function post(body: unknown, signal?: AbortSignal) {
  return POST(new Request("http://localhost/api/arbitrage/capture", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  }));
}

describe("arbitrage capture HTTP boundary", () => {
  it("labels spot and derivative fixture events in a successful capture", async () => {
    const response = await post({ spotSymbol: "BTC/USDT", derivativeInstrumentId: fixtureInstrument.id, maxEvents: 2 });
    expect(response.status).toBe(201);
    const result = await response.json();
    expect(result).toMatchObject({ source: "Deterministic test fixture", manifest: { provenance: ["test-fixture"] }, events: 2 });
    expect(loadEventDataset(result.manifest.datasetId).events.map((event) => [event.kind, event.provenance])).toEqual([
      ["book-snapshot", "test-fixture"], ["quote", "test-fixture"],
    ]);
  });

  it("rejects a derivative fixture paired with public spot before reading spot metadata or quotes", async () => {
    market.sourceLabel.mockReturnValue("Kraken via CCXT");
    market.spotFixture.mockReturnValue(false);
    const response = await post({ spotSymbol: "BTC/USDT", spotExchange: "kraken", derivativeInstrumentId: fixtureInstrument.id });
    expect(response.status).toBe(422);
    expect(market.spotInstrument).not.toHaveBeenCalled();
    expect(market.quote).not.toHaveBeenCalled();
    expect(listEventDatasets()).toEqual([]);
  });

  it("returns the first provider failure without saving an empty dataset", async () => {
    market.book.mockRejectedValue(new Error("Book source offline."));
    const response = await post({ spotSymbol: "BTC/USDT" });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "Book source offline.", stoppedBy: "error" });
    expect(listEventDatasets()).toEqual([]);
  });

  it("returns the verified prefix when the second provider fails", async () => {
    market.quote.mockRejectedValue(new Error("Derivative source offline."));
    const response = await post({ spotSymbol: "BTC/USDT", derivativeInstrumentId: fixtureInstrument.id });
    expect(response.status).toBe(502);
    const result = await response.json();
    expect(result).toMatchObject({ events: 1, source: "Deterministic test fixture", stoppedBy: "error", error: "Derivative source offline." });
    expect(loadEventDataset(result.manifest.datasetId).events).toMatchObject([{ kind: "book-snapshot", provenance: "test-fixture" }]);
  });

  it("blocks a capture before either instrument metadata read in Replay", async () => {
    saveWorkspaceState({ ...DEFAULT_WORKSPACE_STATE, activeWorkspace: "replay", activeReplayId: "fixture-replay" });
    const response = await post({ spotSymbol: "BTC/USDT", derivativeInstrumentId: fixtureInstrument.id });
    expect(response.status).toBe(409);
    expect(market.derivativeInstrument).not.toHaveBeenCalled();
    expect(market.spotInstrument).not.toHaveBeenCalled();
  });

  it("honors a cancelled request while its first metadata read is pending", async () => {
    const abort = new AbortController();
    const entered = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<DerivativeInstrument>();
    market.derivativeInstrument.mockImplementation(() => { entered.resolve(); return pending.promise; });
    const result = post({ derivativeInstrumentId: fixtureInstrument.id }, abort.signal);
    await entered.promise;
    abort.abort();
    const response = await result;
    expect(response.status).toBe(499);
    expect(await response.json()).toMatchObject({ stoppedBy: "cancelled" });
    pending.resolve(fixtureInstrument);
    await pending.promise;
    expect(market.quote).not.toHaveBeenCalled();
    expect(listEventDatasets()).toEqual([]);
  });
});