import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_WORKSPACE_STATE, type InstrumentSpecVersion, type MarketEvent } from "@newbeing/core";
import { closeDatabaseForTests, listEventDatasets, saveWorkspaceState } from "@newbeing/storage";
import { GET as getDataset, POST as importEvents } from "../src/app/api/arbitrage/datasets/route.js";
import { GET as getRules, POST as publishRule, PUT as previewRule } from "../src/app/api/arbitrage/instruments/route.js";

const url = "http://localhost/api/arbitrage/datasets";
const headers = { "Content-Type": "application/json", Origin: "http://localhost" };
const mark: MarketEvent = {
  id: "fixture-mark", kind: "mark", instrumentKey: "binance:BTCUSDT", venue: "binance",
  observedAt: 1_760_000_000_000, exchangeTime: null, timePrecisionMs: null, sequence: null,
  collectorVersion: "fixture/1", provenance: "test-fixture", quality: "ok", payload: { kind: "mark", price: "100" },
};

let directory: string;
beforeEach(() => {
  closeDatabaseForTests();
  directory = mkdtempSync(path.join(tmpdir(), "newbeing-event-routes-"));
  process.env.NEWBEING_DATA_DIR = directory;
});
afterEach(() => {
  closeDatabaseForTests();
  delete process.env.NEWBEING_DATA_DIR;
  rmSync(directory, { recursive: true, force: true });
});

function submit(events: unknown[]) {
  return importEvents(new Request(url, { method: "POST", headers, body: JSON.stringify({ events }) }));
}

describe("arbitrage event import", () => {
  it("rejects inconsistent payloads and fixture/public mixtures before publication", async () => {
    const inconsistent = await submit([{ ...mark, kind: "trade" }]);
    expect(inconsistent.status).toBe(400);
    expect(await inconsistent.json()).toMatchObject({ issues: ["events.0.payload.kind"] });

    const mixed = await submit([mark, { ...mark, id: "public-mark", provenance: "public-live" }]);
    expect(mixed.status).toBe(422);
    expect(listEventDatasets()).toEqual([]);
  });

  it("returns a verified manifest and count, with a local-path-free missing response", async () => {
    const imported = await submit([mark]);
    expect(imported.status).toBe(201);
    const { manifest } = await imported.json();
    const response = await getDataset(new Request(`${url}?datasetId=${manifest.datasetId}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ manifest, events: 1 });

    const missing = await getDataset(new Request(`${url}?datasetId=sha256:${"0".repeat(64)}`));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: "Event dataset not found.", code: "ARBITRAGE_DATASET_NOT_FOUND" });
  });

  it("blocks publication when Replay starts while the request body is pending", async () => {
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
    const request: RequestInit & { duplex: "half" } = { method: "POST", headers, body, duplex: "half" };
    const pending = importEvents(new Request(url, request));
    saveWorkspaceState({ ...DEFAULT_WORKSPACE_STATE, activeWorkspace: "replay", activeReplayId: "fixture-replay" });
    stream.enqueue(new TextEncoder().encode(JSON.stringify({ events: [mark] })));
    stream.close();

    const response = await pending;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("Replay") });
    expect(listEventDatasets()).toEqual([]);
  });
});

describe("arbitrage instrument rules", () => {
  it("preserves publication and preview shapes and reads exact immutable revisions", async () => {
    const ruleUrl = "http://localhost/api/arbitrage/instruments";
    const spec: InstrumentSpecVersion = {
      key: mark.instrumentKey, venue: "binance", productId: "BTCUSDT", version: 1,
      underlying: "BTC", quoteCurrency: "USDT", settlementCurrency: "USDT", marginCurrency: null,
      quantityUnit: "base", contractMultiplier: "1", quantityStep: "0.001", priceTick: "0.01",
      minimumQuantity: "0.001", minimumNotional: "5", marketType: "spot", funding: null, expiry: null, conversion: null,
      source: { uri: "fixture:instrument-rules", publishedAt: null, observedAt: mark.observedAt, rawHash: "1".repeat(64), confirmation: "confirmed" },
      effectiveAt: mark.observedAt, supersededAt: null,
    };
    const preview = await previewRule(new Request(ruleUrl, { method: "PUT", headers, body: JSON.stringify(spec) }));
    expect(preview.status).toBe(200);
    const expected = await preview.json();
    expect(expected).toEqual({ key: spec.key, contentHash: expect.stringMatching(/^[a-f0-9]{64}$/) });

    const write = await publishRule(new Request(ruleUrl, { method: "POST", headers, body: JSON.stringify(spec) }));
    expect(write.status).toBe(201);
    expect(await write.json()).toEqual(expected);

    const summary = await getRules(new Request(ruleUrl));
    expect(await summary.json()).toMatchObject({ items: [{ key: spec.key, version: 1 }] });
    const select = `${ruleUrl}?instrumentKey=${encodeURIComponent(spec.key)}`;
    for (const selector of ["version=1", `contentHash=${expected.contentHash}`]) {
      const exact = await getRules(new Request(`${select}&${selector}`));
      expect(exact.status).toBe(200);
      expect(await exact.json()).toEqual({ spec, contentHash: expected.contentHash });
    }
    saveWorkspaceState({ ...DEFAULT_WORKSPACE_STATE, activeWorkspace: "replay", activeReplayId: "fixture-replay" });
    expect((await getRules(new Request(`${select}&version=1`))).status).toBe(409);
  });
});
