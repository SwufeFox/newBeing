import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { canonicalJson, inspectEvents, type EventChunkRef, type EventDatasetManifest, type MarketEvent } from "@newbeing/core";
import { getDatabase, storageDirectory } from "./db.js";
import { eventDatasets } from "./schema.js";

/** Event data is a separate immutable format from `newbeing-candles-v1`: an OHLC
 *  snapshot cannot represent order-book resets, funding settlements or rule changes. */
export const EVENT_DATASET_FORMAT = "newbeing-events-v1";
export const EVENTS_PER_CHUNK = 2_000;
const MAX_CHUNK_BYTES = 8_000_000;

export type EventPublishStage = "chunk-temp-written" | "chunk-published" | "manifest-published";

function eventDirectory(): string { return path.join(storageDirectory(), "events"); }
export function eventChunkPath(chunkId: string): string {
  if (!/^sha256:[a-f0-9]{64}$/.test(chunkId)) throw new Error("Invalid event chunk ID.");
  return path.join(eventDirectory(), "chunks", `${chunkId.slice(7)}.json`);
}
function manifestPath(datasetId: string): string {
  if (!/^sha256:[a-f0-9]{64}$/.test(datasetId)) throw new Error("Invalid event dataset ID.");
  return path.join(eventDirectory(), "manifests", `${datasetId.slice(7)}.json`);
}

interface ChunkPayload { format: "newbeing-events-chunk-v1"; datasetId: string; index: number; events: readonly MarketEvent[] }

/** Split events into deterministic chunks and hash both the whole dataset and each
 *  chunk. Sequence matters: the index is part of every chunk's content. */
export function identifyEventDataset(events: readonly MarketEvent[], createdAt: string): {
  datasetId: string; manifest: EventDatasetManifest; chunks: Array<{ chunkId: string; bytes: string }>;
} {
  if (!Array.isArray(events) || events.length === 0) throw new Error("An event dataset requires at least one event.");
  const provenance = [...new Set(events.map((event) => event.provenance))].sort();
  const quality = inspectEvents(events, { staleQuoteMs: 30_000 });
  const chunks: Array<{ chunkId: string; bytes: string; ref: EventChunkRef }> = [];
  const markers: Array<{ index: number; payload: ChunkPayload }> = [];
  for (let offset = 0; offset < events.length; offset += EVENTS_PER_CHUNK) {
    const slice = events.slice(offset, offset + EVENTS_PER_CHUNK);
    const index = offset / EVENTS_PER_CHUNK;
    markers.push({ index, payload: { format: "newbeing-events-chunk-v1", datasetId: "", index, events: slice } });
  }
  // The dataset hash covers every event exactly once, in order, before any chunk ID
  // is embedded: otherwise the manifest and the chunk bytes would chase each other.
  const datasetId = `sha256:${createHash("sha256").update(canonicalJson({ format: EVENT_DATASET_FORMAT, provenance, events }), "utf8").digest("hex")}`;
  for (const marker of markers) {
    marker.payload = { ...marker.payload, datasetId };
    const bytes = canonicalJson(marker.payload);
    if (Buffer.byteLength(bytes, "utf8") > MAX_CHUNK_BYTES) throw new Error("Event chunk exceeds the file size limit.");
    const chunkId = `sha256:${createHash("sha256").update(bytes, "utf8").digest("hex")}`;
    const slice = marker.payload.events;
    chunks.push({
      chunkId, bytes,
      ref: {
        chunkId,
        firstEventId: slice[0]!.id,
        lastEventId: slice.at(-1)!.id,
        firstObservedAt: slice[0]!.observedAt,
        lastObservedAt: slice.at(-1)!.observedAt,
        events: slice.length,
        bytes: Buffer.byteLength(bytes, "utf8"),
      },
    });
  }
  const manifest: EventDatasetManifest = {
    datasetId,
    format: EVENT_DATASET_FORMAT,
    chunks: chunks.map((chunk) => chunk.ref),
    instruments: [...new Set(events.map((event) => event.instrumentKey))].sort(),
    range: { startAt: events[0]!.observedAt, endAt: events.at(-1)!.observedAt },
    collectors: [...new Set(events.map((event) => event.collectorVersion))].sort(),
    provenance,
    quality,
    coverage: {
      fundingSettlements: events.filter((event) => event.payload.kind === "funding-settlement").length,
      rules: events.filter((event) => event.payload.kind === "rule-change").length,
      hasDepth: events.some((event) => event.payload.kind === "book-snapshot" || event.payload.kind === "book-delta"),
      hasTrades: events.some((event) => event.payload.kind === "trade"),
    },
    createdAt,
  };
  return { datasetId, manifest, chunks };
}

function readBytes(filename: string): string {
  if (statSync(filename).size > MAX_CHUNK_BYTES) throw new Error("Event file exceeds the file size limit.");
  return readFileSync(filename, "utf8");
}

/** Write-once publication with the same flush/link/verify protocol as candle snapshots. */
export function saveEventDataset(events: readonly MarketEvent[], options: { createdAt?: string; onStage?: (stage: EventPublishStage) => void } = {}): EventDatasetManifest {
  const createdAt = options.createdAt ?? new Date().toISOString();
  const { datasetId, manifest, chunks } = identifyEventDataset(events, createdAt);
  mkdirSync(path.join(eventDirectory(), "chunks"), { recursive: true });
  mkdirSync(path.join(eventDirectory(), "manifests"), { recursive: true });
  for (const chunk of chunks) {
    const filename = eventChunkPath(chunk.chunkId);
    if (existsSync(filename)) {
      if (readBytes(filename) !== chunk.bytes) throw new Error("Event chunk integrity check failed.");
      continue;
    }
    const temporary = path.join(eventDirectory(), "chunks", `.${chunk.chunkId.slice(7)}.${randomUUID()}.tmp`);
    const fd = openSync(temporary, "wx");
    try { writeFileSync(fd, chunk.bytes, "utf8"); fsyncSync(fd); } finally { closeSync(fd); }
    options.onStage?.("chunk-temp-written");
    try { linkSync(temporary, filename); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    unlinkSync(temporary);
    options.onStage?.("chunk-published");
  }
  const target = manifestPath(datasetId);
  if (existsSync(target)) {
    // Identity covers event content, not the wall clock: re-importing the same events
    // reuses the first publication's manifest instead of rewriting its timestamp.
    const stored = JSON.parse(readBytes(target)) as EventDatasetManifest;
    if (canonicalJson(stored.chunks) !== canonicalJson(manifest.chunks)) throw new Error("Event manifest integrity check failed.");
    options.onStage?.("manifest-published");
    return stored;
  }
  const manifestBytes = canonicalJson(manifest);
  {
    const temporary = path.join(eventDirectory(), "manifests", `.${datasetId.slice(7)}.${randomUUID()}.tmp`);
    const fd = openSync(temporary, "wx");
    try { writeFileSync(fd, manifestBytes, "utf8"); fsyncSync(fd); } finally { closeSync(fd); }
    try { linkSync(temporary, target); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    unlinkSync(temporary);
  }
  const db = getDatabase();
  db.insert(eventDatasets).values({
    datasetId, byteLength: Buffer.byteLength(manifestBytes, "utf8"), events: events.length,
    startAt: manifest.range.startAt, endAt: manifest.range.endAt, createdAt,
  }).onConflictDoNothing().run();
  options.onStage?.("manifest-published");
  return manifest;
}

export function loadEventDataset(datasetId: string): { manifest: EventDatasetManifest; events: MarketEvent[] } {
  if (!/^sha256:[a-f0-9]{64}$/.test(datasetId)) throw new Error("Invalid event dataset ID.");
  const bytes = readBytes(manifestPath(datasetId));
  const manifest = JSON.parse(bytes) as EventDatasetManifest;
  if (manifest.format !== EVENT_DATASET_FORMAT || manifest.datasetId !== datasetId) throw new Error("Event manifest identity mismatch.");
  const events: MarketEvent[] = [];
  for (const ref of manifest.chunks) {
    const chunkBytes = readBytes(eventChunkPath(ref.chunkId));
    if (`sha256:${createHash("sha256").update(chunkBytes, "utf8").digest("hex")}` !== ref.chunkId) throw new Error("Event chunk hash mismatch.");
    const chunk = JSON.parse(chunkBytes) as ChunkPayload;
    if (chunk.datasetId !== datasetId || chunk.format !== "newbeing-events-chunk-v1") throw new Error("Event chunk identity mismatch.");
    events.push(...chunk.events);
  }
  const recomputed = identifyEventDataset(events, manifest.createdAt);
  if (recomputed.datasetId !== datasetId) throw new Error("Loaded events do not reproduce the manifest identity.");
  return { manifest, events };
}

/** Explicit maintenance: discard protocol temps left by a killed writer and verify
 *  every published chunk against its manifest. Mirrors `recoverDatasetSnapshots`. */
export function recoverEventDatasets(): { verified: string[]; discarded: string[]; errors: Array<{ datasetId: string; error: string }> } {
  const result: ReturnType<typeof recoverEventDatasets> = { verified: [], discarded: [], errors: [] };
  const chunksDirectory = path.join(eventDirectory(), "chunks");
  if (existsSync(chunksDirectory)) {
    for (const entry of readdirSync(chunksDirectory)) {
      if (/^\.[a-f0-9]{64}\.[a-f0-9-]{36}\.tmp$/.test(entry)) {
        unlinkSync(path.join(chunksDirectory, entry));
        result.discarded.push(entry);
      }
    }
  }
  for (const row of getDatabase().select().from(eventDatasets).all()) {
    try {
      loadEventDataset(row.datasetId);
      result.verified.push(row.datasetId);
    } catch (error) {
      result.errors.push({ datasetId: row.datasetId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

export function listEventDatasets(limit = 20): Array<{ datasetId: string; events: number; startAt: number; endAt: number; createdAt: string }> {
  return getDatabase().select().from(eventDatasets).limit(Math.max(1, Math.min(100, limit))).all()
    .map(({ datasetId, events, startAt, endAt, createdAt }) => ({ datasetId, events, startAt, endAt, createdAt }));
}

export function eventDatasetExists(datasetId: string): boolean {
  return readDirectorySafe().includes(`${datasetId.slice(7)}.json`);
}

function readDirectorySafe(): string[] {
  const directory = path.join(eventDirectory(), "manifests");
  return existsSync(directory) ? readdirSync(directory) : [];
}

export function getEventDatasetRow(datasetId: string): { datasetId: string; byteLength: number; events: number; createdAt: string } | undefined {
  return getDatabase().select().from(eventDatasets).where(eq(eventDatasets.datasetId, datasetId)).get();
}
