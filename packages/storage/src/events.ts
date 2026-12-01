import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { desc, eq } from "drizzle-orm";
import { canonicalJson, datasetProvenance, inspectEvents, type EventChunkRef, type EventDatasetManifest, type MarketEvent } from "@newbeing/core";
import { assertArbitrageWriteAllowed, withArbitrageWrite } from "./arbitrage-write.js";
import { getDatabase, storageDirectory, type NewBeingDatabase } from "./db.js";
import { eventDatasets } from "./schema.js";

/** Event data is a separate immutable format from `newbeing-candles-v1`: an OHLC
 *  snapshot cannot represent order-book resets, funding settlements or rule changes. */
export const EVENT_DATASET_FORMAT = "newbeing-events-v1";
export const EVENTS_PER_CHUNK = 2_000;
const MAX_CHUNK_BYTES = 8_000_000;
const MAX_CACHED_DATASETS = 4;
const MAX_CACHED_DATASET_BYTES = 16 * 1024 * 1024;
const EVENT_CHUNK_FORMAT = "newbeing-events-chunk-v1";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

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

interface ChunkPayload { format: typeof EVENT_CHUNK_FORMAT; datasetId: string; index: number; events: readonly MarketEvent[] }

function describeChunk(chunkId: string, events: readonly MarketEvent[], bytes: number): EventChunkRef {
  return {
    chunkId, bytes, events: events.length,
    firstEventId: events[0]!.id,
    lastEventId: events.at(-1)!.id,
    firstObservedAt: events[0]!.observedAt,
    lastObservedAt: events.at(-1)!.observedAt,
  };
}

/** Split events into deterministic chunks and hash both the whole dataset and each
 *  chunk. Sequence matters: the index is part of every chunk's content. */
export function identifyEventDataset(events: readonly MarketEvent[], createdAt: string): {
  datasetId: string; manifest: EventDatasetManifest; chunks: Array<{ chunkId: string; bytes: string }>;
} {
  if (!Array.isArray(events) || events.length === 0) throw new Error("An event dataset requires at least one event.");
  const provenance = datasetProvenance(events);
  const chunks: Array<{ chunkId: string; bytes: string }> = [];
  const refs: EventChunkRef[] = [];
  // The dataset hash covers every event exactly once, in order, before any chunk ID
  // is embedded: otherwise the manifest and the chunk bytes would chase each other.
  const datasetId = `sha256:${createHash("sha256").update(canonicalJson({ format: EVENT_DATASET_FORMAT, provenance, events }), "utf8").digest("hex")}`;
  for (let offset = 0; offset < events.length; offset += EVENTS_PER_CHUNK) {
    const slice = events.slice(offset, offset + EVENTS_PER_CHUNK);
    const chunk: ChunkPayload = { format: EVENT_CHUNK_FORMAT, datasetId, index: offset / EVENTS_PER_CHUNK, events: slice };
    const bytes = canonicalJson(chunk);
    const byteLength = Buffer.byteLength(bytes, "utf8");
    if (byteLength > MAX_CHUNK_BYTES) throw new Error("Event chunk exceeds the file size limit.");
    const chunkId = `sha256:${createHash("sha256").update(bytes, "utf8").digest("hex")}`;
    chunks.push({ chunkId, bytes });
    refs.push(describeChunk(chunkId, slice, byteLength));
  }
  return { datasetId, manifest: describeDataset(events, datasetId, provenance, refs, createdAt), chunks };
}

function describeDataset(events: readonly MarketEvent[], datasetId: string, provenance: readonly MarketEvent["provenance"][], chunks: readonly EventChunkRef[], createdAt: string): EventDatasetManifest {
  const instruments = new Set<string>();
  const collectors = new Set<string>();
  const coverage = { fundingSettlements: 0, rules: 0, hasDepth: false, hasTrades: false };
  for (const event of events) {
    instruments.add(event.instrumentKey);
    collectors.add(event.collectorVersion);
    switch (event.payload.kind) {
      case "funding-settlement": coverage.fundingSettlements++; break;
      case "rule-change": coverage.rules++; break;
      case "book-snapshot":
      case "book-delta": coverage.hasDepth = true; break;
      case "trade": coverage.hasTrades = true; break;
    }
  }
  return {
    datasetId,
    format: EVENT_DATASET_FORMAT,
    chunks,
    instruments: [...instruments].sort(),
    range: { startAt: events[0]!.observedAt, endAt: events.at(-1)!.observedAt },
    collectors: [...collectors].sort(),
    provenance,
    quality: inspectEvents(events, { staleQuoteMs: 30_000 }),
    coverage,
    createdAt,
  };
}

function readBytes(filename: string): Buffer {
  if (statSync(filename).size > MAX_CHUNK_BYTES) throw new Error("Event file exceeds the file size limit.");
  return readFileSync(filename);
}

function parseManifest(datasetId: string, text: string): EventDatasetManifest {
  const manifest = JSON.parse(text) as EventDatasetManifest;
  if (manifest?.format !== EVENT_DATASET_FORMAT || manifest.datasetId !== datasetId) throw new Error("Event manifest identity mismatch.");
  if (!Array.isArray(manifest.chunks) || manifest.chunks.length === 0 || typeof manifest.createdAt !== "string") {
    throw new Error("Invalid event manifest.");
  }
  return manifest;
}

function readManifest(datasetId: string) {
  const bytes = readBytes(manifestPath(datasetId));
  const text = utf8.decode(bytes);
  return { manifest: parseManifest(datasetId, text), text, byteLength: bytes.length };
}

function verifyManifest(text: string, expected: EventDatasetManifest): void {
  if (text !== canonicalJson(expected)) throw new Error("Event manifest integrity check failed.");
}

function linkEventFile(filename: string, bytes: string, onTempWritten?: () => void): void {
  if (Buffer.byteLength(bytes, "utf8") > MAX_CHUNK_BYTES) throw new Error("Event file exceeds the file size limit.");
  const temporary = path.join(path.dirname(filename), `.${path.basename(filename, ".json")}.${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx");
  try { writeFileSync(fd, bytes, "utf8"); fsyncSync(fd); } finally { closeSync(fd); }
  onTempWritten?.();
  try { linkSync(temporary, filename); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  unlinkSync(temporary);
}

function syncEventDirectories(): void {
  // Windows flushes the files above but does not support opening directories for fsync.
  if (process.platform === "win32" || !existsSync(eventDirectory())) return;
  for (const directory of [path.join(eventDirectory(), "chunks"), path.join(eventDirectory(), "manifests"), eventDirectory(), storageDirectory()]) {
    if (!existsSync(directory)) continue;
    const fd = openSync(directory, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
}

function indexFields(manifest: EventDatasetManifest, byteLength: number, events: number): typeof eventDatasets.$inferInsert {
  return {
    datasetId: manifest.datasetId, createdAt: manifest.createdAt, byteLength, events,
    startAt: manifest.range.startAt, endAt: manifest.range.endAt,
  };
}

function checkIndex(db: NewBeingDatabase, expected: typeof eventDatasets.$inferInsert): void {
  const row = db.select().from(eventDatasets).where(eq(eventDatasets.datasetId, expected.datasetId)).get();
  if (row && (row.byteLength !== expected.byteLength || row.events !== expected.events || row.createdAt !== expected.createdAt ||
    row.startAt !== expected.startAt || row.endAt !== expected.endAt)) {
    throw new Error("Event dataset index does not match the immutable manifest.");
  }
}

function publishIndex(db: NewBeingDatabase, fields: typeof eventDatasets.$inferInsert): void {
  checkIndex(db, fields);
  db.insert(eventDatasets).values(fields).onConflictDoNothing().run();
}

/** Write-once publication with the same flush/link/verify protocol as candle snapshots. */
export function saveEventDataset(events: readonly MarketEvent[], options: { createdAt?: string; onStage?: (stage: EventPublishStage) => void } = {}): EventDatasetManifest {
  const { datasetId, manifest, chunks } = identifyEventDataset(events, options.createdAt ?? new Date().toISOString());
  return withArbitrageWrite((db) => {
    function notify(stage: EventPublishStage): void {
      if (!options.onStage) return;
      options.onStage(stage);
      // A synchronous callback can attempt a workspace update on this connection.
      assertArbitrageWriteAllowed();
    }

    const target = manifestPath(datasetId);
    let stored = existsSync(target) ? readManifest(datasetId) : undefined;
    if (stored) {
      verifyManifest(stored.text, { ...manifest, createdAt: stored.manifest.createdAt });
    } else {
      // A reimport can restore a lost file for an existing index entry too.
      manifest.createdAt = getEventDatasetRow(datasetId)?.createdAt ?? manifest.createdAt;
      mkdirSync(path.dirname(target), { recursive: true });
    }
    for (const chunk of chunks) {
      const filename = eventChunkPath(chunk.chunkId);
      const publish = !existsSync(filename);
      if (publish) {
        mkdirSync(path.dirname(filename), { recursive: true });
        linkEventFile(filename, chunk.bytes, () => notify("chunk-temp-written"));
      }
      // Verify the bytes at the final name even when a link succeeded or lost a race.
      if (utf8.decode(readBytes(filename)) !== chunk.bytes) throw new Error("Event chunk integrity check failed.");
      if (publish) notify("chunk-published");
    }
    if (!stored) {
      linkEventFile(target, canonicalJson(manifest));
      stored = readManifest(datasetId);
      verifyManifest(stored.text, { ...manifest, createdAt: stored.manifest.createdAt });
    }
    syncEventDirectories();
    notify("manifest-published");
    publishIndex(db, indexFields(stored.manifest, stored.byteLength, stored.manifest.quality.events));
    return stored.manifest;
  });
}

type Immutable<T> = { readonly [K in keyof T]: Immutable<T[K]> };
export type LoadedEventDataset = Immutable<{ manifest: EventDatasetManifest; events: MarketEvent[] }>;

const verifiedDatasets = new Map<string, Readonly<{
  manifestText: string;
  dataset: LoadedEventDataset;
  index: Readonly<typeof eventDatasets.$inferInsert>;
  serializedBytes: number;
}>>();

function freezeJson(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const child of Object.values(value)) freezeJson(child);
  Object.freeze(value);
}

export function loadEventDataset(datasetId: string): LoadedEventDataset {
  const filename = manifestPath(datasetId);
  const bytes = readBytes(filename);
  const text = utf8.decode(bytes);
  const cached = verifiedDatasets.get(filename);
  if (cached && cached.manifestText === text) {
    for (const { chunkId } of cached.dataset.manifest.chunks) readVerifiedChunk(chunkId);
    checkIndex(getDatabase(), cached.index);
    verifiedDatasets.delete(filename);
    verifiedDatasets.set(filename, cached);
    return cached.dataset;
  }

  verifiedDatasets.delete(filename);
  const { manifest, events, byteLength, serializedBytes } = verifyEventDataset(datasetId, {
    manifest: parseManifest(datasetId, text), text, byteLength: bytes.length,
  });
  const index = indexFields(manifest, byteLength, events.length);
  checkIndex(getDatabase(), index);
  const dataset = { manifest, events };

  if (serializedBytes <= MAX_CACHED_DATASET_BYTES) {
    freezeJson(dataset);
    let retainedBytes = serializedBytes;
    for (const entry of verifiedDatasets.values()) retainedBytes += entry.serializedBytes;
    while (verifiedDatasets.size >= MAX_CACHED_DATASETS || retainedBytes > MAX_CACHED_DATASET_BYTES) {
      const [oldestName, oldest] = verifiedDatasets.entries().next().value!;
      verifiedDatasets.delete(oldestName);
      retainedBytes -= oldest.serializedBytes;
    }
    verifiedDatasets.set(filename, Object.freeze({ manifestText: text, dataset, index: Object.freeze(index), serializedBytes }));
  }
  return dataset;
}

function readVerifiedChunk(chunkId: string): Buffer {
  const bytes = readBytes(eventChunkPath(chunkId));
  if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== chunkId) throw new Error("Event chunk hash mismatch.");
  return bytes;
}

function verifyEventDataset(datasetId: string, stored = readManifest(datasetId)) {
  const { manifest } = stored;
  const events: MarketEvent[] = [];
  const refs: EventChunkRef[] = [];
  let serializedBytes = stored.byteLength;
  // Stream the same canonical identity as identifyEventDataset. One serialization
  // of each event array verifies its chunk envelope and feeds the dataset hash.
  const hash = createHash("sha256").update('{"events":[');
  const chunkPrefix = `{"datasetId":"${datasetId}","events":`;
  for (const [index, ref] of manifest.chunks.entries()) {
    const bytes = readVerifiedChunk(ref.chunkId);
    serializedBytes += bytes.length;
    const text = utf8.decode(bytes);
    const chunk = JSON.parse(text) as ChunkPayload;
    if (chunk?.datasetId !== datasetId || chunk.format !== EVENT_CHUNK_FORMAT || chunk.index !== index) throw new Error("Event chunk identity mismatch.");
    if (!Array.isArray(chunk.events) || chunk.events.length === 0 || chunk.events.length > EVENTS_PER_CHUNK ||
      (index < manifest.chunks.length - 1 && chunk.events.length !== EVENTS_PER_CHUNK)) {
      throw new Error("Event chunk has an invalid event count.");
    }
    const canonicalEvents = canonicalJson(chunk.events);
    const chunkSuffix = `,"format":"${EVENT_CHUNK_FORMAT}","index":${index}}`;
    if (text.length !== chunkPrefix.length + canonicalEvents.length + chunkSuffix.length ||
      !text.startsWith(chunkPrefix) || !text.startsWith(canonicalEvents, chunkPrefix.length) || !text.endsWith(chunkSuffix)) {
      throw new Error("Event chunk is not in its canonical format.");
    }
    if (index > 0) hash.update(",");
    hash.update(canonicalEvents.slice(1, -1));
    refs.push(describeChunk(ref.chunkId, chunk.events, bytes.length));
    events.push(...chunk.events);
  }
  const provenance = datasetProvenance(events);
  hash.update(`],"format":"${EVENT_DATASET_FORMAT}","provenance":${canonicalJson(provenance)}}`);
  if (`sha256:${hash.digest("hex")}` !== datasetId) throw new Error("Loaded events do not reproduce the manifest identity.");
  verifyManifest(stored.text, describeDataset(events, datasetId, provenance, refs, manifest.createdAt));
  return { manifest, events, byteLength: stored.byteLength, serializedBytes };
}

export interface EventDatasetRecovery {
  verified: string[];
  discarded: string[];
  errors: Array<{ datasetId: string; error: string }>;
}

/** Verify published manifests and reconcile their index while holding the same
 *  writer lock as publication so a live writer's temporary files stay untouched. */
export function recoverEventDatasets(): EventDatasetRecovery {
  return withArbitrageWrite((db) => {
    const result: EventDatasetRecovery = { verified: [], discarded: [], errors: [] };
    const ids = new Set(db.select({ datasetId: eventDatasets.datasetId }).from(eventDatasets).all().map((row) => row.datasetId));
    for (const name of ["chunks", "manifests"]) {
      const directory = path.join(eventDirectory(), name);
      if (!existsSync(directory)) continue;
      for (const entry of readdirSync(directory)) {
        if (/^\.[a-f0-9]{64}\.[a-f0-9-]{36}\.tmp$/.test(entry)) {
          unlinkSync(path.join(directory, entry));
          result.discarded.push(entry);
        } else if (name === "manifests" && /^[a-f0-9]{64}\.json$/.test(entry)) {
          ids.add(`sha256:${entry.slice(0, -5)}`);
        }
      }
    }
    syncEventDirectories();
    for (const datasetId of ids) {
      try {
        const { manifest, events, byteLength } = verifyEventDataset(datasetId);
        publishIndex(db, indexFields(manifest, byteLength, events.length));
        result.verified.push(datasetId);
      } catch (error) {
        result.errors.push({ datasetId, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return result;
  });
}

export function listEventDatasets(limit = 20): Array<{ datasetId: string; events: number; startAt: number; endAt: number; createdAt: string }> {
  return getDatabase().select({
    datasetId: eventDatasets.datasetId, events: eventDatasets.events,
    startAt: eventDatasets.startAt, endAt: eventDatasets.endAt, createdAt: eventDatasets.createdAt,
  }).from(eventDatasets).orderBy(desc(eventDatasets.createdAt), desc(eventDatasets.datasetId))
    .limit(Math.max(1, Math.min(100, limit))).all();
}

export function eventDatasetExists(datasetId: string): boolean {
  return /^sha256:[a-f0-9]{64}$/.test(datasetId) && existsSync(manifestPath(datasetId));
}

export function getEventDatasetRow(datasetId: string): { datasetId: string; byteLength: number; events: number; createdAt: string } | undefined {
  return getDatabase().select().from(eventDatasets).where(eq(eventDatasets.datasetId, datasetId)).get();
}
