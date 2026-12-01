import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_WORKSPACE_STATE, type MarketEvent } from "@newbeing/core";
import { closeDatabaseForTests, listEventDatasets, saveWorkspaceState } from "@newbeing/storage";
import { POST as importEvents } from "../src/app/api/arbitrage/datasets/route.js";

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
