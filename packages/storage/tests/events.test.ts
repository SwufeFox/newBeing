import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MarketEvent } from "@newbeing/core";
import {
  closeDatabaseForTests, eventChunkPath, identifyEventDataset, listEventDatasets, loadEventDataset,
  recoverEventDatasets, saveEventDataset, storageDirectory, type EventPublishStage,
} from "../src/index.js";

const T0 = 1_760_000_000_000;
const event = (id: string, observedAt: number, sequence: number | null = null): MarketEvent => ({
  id, kind: "trade", instrumentKey: "binance:BTC-USDT", venue: "binance", exchangeTime: observedAt,
  observedAt, timePrecisionMs: 1, sequence, collectorVersion: "collector/1.0.0",
  provenance: "recorded-history", quality: "ok",
  payload: { kind: "trade", price: "100", quantity: "1", aggressor: "buy", tradeId: id },
});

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
    const many = Array.from({ length: 4_500 }, (_, index) => event(`m${index}`, T0 + index, index + 1));
    const manifest = saveEventDataset(many, { createdAt: "2026-11-30T00:00:00.000Z" });
    expect(manifest.chunks).toHaveLength(3);
    expect(loadEventDataset(manifest.datasetId).events).toHaveLength(4_500);
    for (const chunk of manifest.chunks) expect(eventChunkPath(chunk.chunkId)).toContain(chunk.chunkId.slice(7));
  });

  it.each<EventPublishStage>(["chunk-temp-written", "chunk-published", "manifest-published"])("recovers an interrupted publication at %s", (stage) => {
    expect(() => saveEventDataset(events, { createdAt: "2026-11-30T00:00:00.000Z", onStage: (at) => { if (at === stage) throw new Error("interrupted"); } })).toThrow("interrupted");
    closeDatabaseForTests();
    // Retrying the same import publishes the identical dataset without duplicating bytes.
    const manifest = saveEventDataset(events, { createdAt: "2026-11-30T00:00:00.000Z" });
    expect(loadEventDataset(manifest.datasetId).events).toEqual(events);
    // A killed writer leaves a protocol temp behind; the maintenance pass discards it
    // and reports the dataset as verified instead of silently trusting the directory.
    const recovery = recoverEventDatasets();
    expect(recovery.errors).toEqual([]);
    expect(recovery.verified).toContain(manifest.datasetId);
    expect(readdirSync(path.join(storageDirectory(), "events", "chunks")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("refuses a manifest whose chunks were tampered with", () => {
    const manifest = saveEventDataset(events, { createdAt: "2026-11-30T00:00:00.000Z" });
    writeFileSync(eventChunkPath(manifest.chunks[0]!.chunkId), "{}", "utf8");
    expect(() => loadEventDataset(manifest.datasetId)).toThrow(/identity mismatch|hash mismatch/);
  });
});
