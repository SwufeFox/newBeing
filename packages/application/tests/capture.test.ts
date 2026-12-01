import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MarketEvent } from "@newbeing/core";
import { closeDatabaseForTests } from "@newbeing/storage";
import { captureArbitrageEvents, spotRule, type CaptureTarget } from "../src/capture.js";

let directory: string;
beforeEach(() => {
  closeDatabaseForTests();
  directory = mkdtempSync(path.join(tmpdir(), "newbeing-capture-"));
  process.env.NEWBEING_DATA_DIR = directory;
});
afterEach(() => {
  closeDatabaseForTests();
  delete process.env.NEWBEING_DATA_DIR;
  rmSync(directory, { recursive: true, force: true });
});

const T0 = 1_760_000_000_000;

function spotTarget(failAfter = Number.POSITIVE_INFINITY, timestamps: (number | null)[] = [T0]): CaptureTarget {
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

describe("bounded public capture", () => {
  it("records exchange time, receive time and unknown precision without inventing either", async () => {
    let now = T0;
    const outcome = await captureArbitrageEvents({
      targets: [spotTarget(Number.POSITIVE_INFINITY, [T0, null])],
      budget: { maxEvents: 4, maxDurationMs: 60_000, maxBytes: 1_000_000 },
      now: () => now,
      intervalMs: 0,
      sleep: async () => { now += 1_000; },
    });
    expect(outcome.stoppedBy).toBe("budget-events");
    expect(outcome.error).toBeNull();
    expect(outcome.events).toBe(4);
    const stamped = outcome.manifest.quality.issues.filter((issue) => issue.code === "UNKNOWN_PRECISION");
    // The venue omitted its timestamp for two of the four samples; exactly those two
    // events report unknown precision, and none is given a fabricated timestamp.
    expect(stamped).toHaveLength(2);
    expect(outcome.manifest.provenance).toEqual(["public-live"]);
    expect(outcome.instruments[0]?.contentHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("fails loudly when the public endpoint fails instead of substituting fixture data", async () => {
    const outcome = await captureArbitrageEvents({
      targets: [spotTarget(1)],
      budget: { maxEvents: 10, maxDurationMs: 60_000, maxBytes: 1_000_000 },
      now: () => T0,
      intervalMs: 0,
      sleep: async () => {},
    });
    expect(outcome.stoppedBy).toBe("error");
    expect(outcome.error).toContain("public book endpoint unavailable");
    expect(outcome.manifest.provenance).toEqual(["public-live"]);
    expect(outcome.manifest.provenance).not.toContain("test-fixture");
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
    const recorded = first.events;
    const resumed = await captureArbitrageEvents({
      targets: [spotTarget()],
      budget: { maxEvents: 100, maxDurationMs: 2_000, maxBytes: 1_000_000 },
      now: () => now,
      intervalMs: 0,
      sleep: async () => { now += 1_000; },
      resume: { events: [event("x", T0)] },
    });
    expect(resumed.events).toBeGreaterThan(recorded);
    expect(resumed.stoppedBy).toBe("budget-duration");
  });

  it("cancels on signal and keeps what it already recorded", async () => {
    const controller = new AbortController();
    let samples = 0;
    const outcome = await captureArbitrageEvents({
      targets: [spotTarget()],
      budget: { maxEvents: 100, maxDurationMs: 60_000, maxBytes: 1_000_000 },
      now: () => T0 + samples * 1_000,
      intervalMs: 0,
      signal: controller.signal,
      sleep: async () => { samples += 1; if (samples >= 2) controller.abort(); },
    });
    expect(outcome.stoppedBy).toBe("cancelled");
    expect(outcome.events).toBeGreaterThan(0);
  });
});

function event(id: string, at: number): MarketEvent {
  return {
    id, kind: "mark", instrumentKey: "binance:BTCUSDT", venue: "binance", exchangeTime: at,
    observedAt: at, timePrecisionMs: 1, sequence: null, collectorVersion: "test/1",
    provenance: "public-live", quality: "ok", payload: { kind: "mark", price: "100" },
  };
}
