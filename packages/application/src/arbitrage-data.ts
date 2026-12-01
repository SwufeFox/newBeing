import { z } from "zod";
import { assertNoFixtureSubstitution, datasetProvenance, type EventDatasetManifest, type InstrumentSpecVersion, type MarketEvent, type MarketEventKind } from "@newbeing/core";
import { getExchangeAdapter, type ExchangeAdapter } from "@newbeing/market-data";
import { getDerivativeInstrument, getDerivativeQuote } from "@newbeing/market-data/derivatives";
import {
  eventDatasetExists, getInstrumentSpec, getInstrumentSpecByHash, getInstrumentSpecVersion, instrumentContentHash,
  listInstrumentSpecs, recoverEventDatasets, saveEventDataset, saveInstrumentSpec,
} from "@newbeing/storage";
import { assertArbitrageAvailable, loadEventDataset } from "./arbitrage.js";
import { captureArbitrageEvents, derivativeRule, spotRule, type CaptureTarget } from "./capture.js";
import { ResearchError } from "./research-inputs.js";

const decimal = z.string().regex(/^-?\d+(?:\.\d+)?$/).max(80);
const nonnegativeDecimal = decimal.refine((value) => !value.startsWith("-"));
const positiveDecimal = nonnegativeDecimal.refine((value) => /[1-9]/.test(value));
const venue = z.enum(["binance", "okx", "deribit", "coinbaseexchange", "kraken"]);
const instrumentKey = z.string().min(3).max(160);
const instrumentVersion = z.number().int().min(1);
const contentHash = z.string().regex(/^[a-f0-9]{64}$/);
const currency = z.string().regex(/^[A-Z0-9]{1,20}$/);
const timestamp = z.number().int().nonnegative();

export const arbitrageDatasetIdSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

export const arbitrageCaptureSchema = z.strictObject({
  spotSymbol: z.string().regex(/^[A-Z0-9]{2,20}\/[A-Z0-9]{2,20}$/).optional(),
  spotExchange: z.enum(["binance", "coinbaseexchange", "okx", "kraken"]).default("binance"),
  derivativeInstrumentId: z.string().regex(/^(okx|deribit):(perpetual|future|option):[^\s]+$/).optional(),
  intervalMs: z.number().int().min(250).max(60_000).default(1_000),
  maxEvents: z.number().int().min(2).max(10_000).default(240),
  maxDurationMs: z.number().int().min(1_000).max(600_000).default(30_000),
  maxBytes: z.number().int().min(1_000).max(20_000_000).default(4_000_000),
}).refine(({ spotSymbol, derivativeInstrumentId }) => spotSymbol !== undefined || derivativeInstrumentId !== undefined, {
  message: "A capture needs at least one market data source.",
});

type CaptureRequest = z.output<typeof arbitrageCaptureSchema>;
type SpotExchange = CaptureRequest["spotExchange"];

type CaptureDependencies = {
  signal?: AbortSignal;
  now?: () => number;
  spot?: {
    getAdapter: (exchange: SpotExchange) => ExchangeAdapter;
    isFixture: (exchange: SpotExchange) => boolean;
    sourceLabel: (exchange: SpotExchange) => string;
  };
  derivatives?: { getInstrument: typeof getDerivativeInstrument; getQuote: typeof getDerivativeQuote };
};

/** Assemble public capture targets within the same deadline as their sample reads. */
export async function captureArbitrageDataset(request: CaptureRequest, dependencies: CaptureDependencies = {}) {
  assertArbitrageAvailable();
  const { spotSymbol, spotExchange, derivativeInstrumentId } = request;
  const spot = dependencies.spot;
  const spotSource = spotSymbol === undefined ? null : spot?.sourceLabel(spotExchange) ?? `${spotExchange} via CCXT`;
  const spotProvenance = spotSymbol !== undefined && spot?.isFixture(spotExchange) ? "test-fixture" : "public-live";
  const derivatives = dependencies.derivatives ?? { getInstrument: getDerivativeInstrument, getQuote: getDerivativeQuote };

  const outcome = await captureArbitrageEvents({
    targets: async (read) => {
      const targets: CaptureTarget[] = [];
      let derivativeTarget: CaptureTarget | undefined;
      if (derivativeInstrumentId !== undefined) {
        const { value: instrument, receivedAt } = await read(() => derivatives.getInstrument(derivativeInstrumentId));
        const provenance = instrument.source === "fixture" ? "test-fixture" : "public-live";
        if (spotSymbol !== undefined) assertNoFixtureSubstitution([spotProvenance, provenance]);
        derivativeTarget = {
          provenance,
          instrument: derivativeRule(instrument, receivedAt),
          derivative: { quote: derivatives.getQuote, instrumentId: instrument.id },
        };
      }
      if (spotSymbol !== undefined) {
        const adapter = (spot?.getAdapter ?? getExchangeAdapter)(spotExchange);
        const { getInstrument } = adapter;
        if (!getInstrument) throw new ResearchError("Instrument metadata is unavailable for this connector.", 422);
        const { value: instrument, receivedAt } = await read(() => getInstrument.call(adapter, spotSymbol));
        if (!instrument.active) throw new ResearchError("Instrument is inactive.", 422);
        targets.push({
          provenance: spotProvenance,
          instrument: spotRule({
            venue: spotExchange, nativeId: instrument.nativeId, base: instrument.base, quote: instrument.quote,
            quantityStep: instrument.precision.amount, priceTick: instrument.precision.price,
            minimumQuantity: instrument.limits.amount.min, minimumNotional: instrument.limits.cost.min,
            effectiveAt: receivedAt, observedAt: receivedAt, rawMetadata: instrument,
          }),
          spot: { adapter, symbol: spotSymbol },
        });
      }
      if (derivativeTarget) targets.push(derivativeTarget);
      return targets;
    },
    budget: { maxEvents: request.maxEvents, maxDurationMs: request.maxDurationMs, maxBytes: request.maxBytes },
    now: dependencies.now ?? Date.now,
    intervalMs: request.intervalMs,
    ...(dependencies.signal === undefined ? {} : { signal: dependencies.signal }),
  });
  return {
    ...outcome,
    source: spotSource ?? (outcome.manifest.provenance.includes("test-fixture") ? "Deterministic test fixture" : "native public derivatives API"),
  };
}

const bookLevel = z.strictObject({ price: positiveDecimal, quantity: nonnegativeDecimal });
const payloadSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("book-snapshot"), bids: z.array(bookLevel), asks: z.array(bookLevel) }),
  z.strictObject({ kind: z.literal("book-delta"), side: z.enum(["bid", "ask"]), price: positiveDecimal, quantity: nonnegativeDecimal }),
  z.strictObject({ kind: z.literal("trade"), price: positiveDecimal, quantity: positiveDecimal, aggressor: z.enum(["buy", "sell", "unknown"]), tradeId: z.string().min(1) }),
  z.strictObject({ kind: z.literal("quote"), bid: positiveDecimal.nullable(), ask: positiveDecimal.nullable() }),
  z.strictObject({ kind: z.literal("mark"), price: positiveDecimal }),
  z.strictObject({ kind: z.literal("index"), price: positiveDecimal }),
  z.strictObject({ kind: z.literal("funding-settlement"), rate: decimal, amount: decimal, currency: z.string().min(1), settlementTime: timestamp }),
  z.strictObject({ kind: z.literal("rule-change"), specKey: z.string().min(1), summary: z.string() }),
  z.strictObject({ kind: z.literal("halt"), reason: z.string() }),
  z.strictObject({ kind: z.literal("resume"), reason: z.string() }),
  z.strictObject({ kind: z.literal("official-settlement"), price: nonnegativeDecimal, currency: z.string().min(1) }),
]);

const eventSchema = z.strictObject({
  id: z.string().min(1).max(160),
  kind: z.enum(["book-snapshot", "book-delta", "trade", "quote", "mark", "index", "funding-settlement", "rule-change", "halt", "resume", "official-settlement"]),
  instrumentKey,
  venue,
  exchangeTime: timestamp.nullable(),
  observedAt: timestamp,
  timePrecisionMs: timestamp.nullable(),
  sequence: timestamp.nullable(),
  collectorVersion: z.string().min(1).max(80),
  provenance: z.enum(["public-live", "recorded-history", "test-fixture", "simulated-fill", "shadow-quote"]),
  quality: z.enum(["ok", "stale", "suspect"]),
  payload: payloadSchema,
}).refine(({ kind, payload }) => kind === payload.kind, { path: ["payload", "kind"] });

export const arbitrageEventImportSchema = z.strictObject({ events: z.array(eventSchema).min(1).max(200_000) });

export function importArbitrageDataset(events: readonly MarketEvent[]) {
  assertArbitrageAvailable();
  assertNoFixtureSubstitution(datasetProvenance(events));
  const manifest = saveEventDataset(events);
  return manifest.quality.usable ? { manifest } : {
    manifest, warning: "Dataset contains invalid events and cannot back an experiment.",
  };
}

function readArbitrageDataset(datasetId: string) {
  try {
    return loadEventDataset(datasetId);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      if (!eventDatasetExists(datasetId)) throw new ResearchError("Event dataset not found.", 404, {
        code: "ARBITRAGE_DATASET_NOT_FOUND", nextAction: "List saved arbitrage datasets or import the original event stream.",
      });
      throw new ResearchError("An event dataset chunk is missing.", 422, {
        code: "ARBITRAGE_DATASET_INCOMPLETE", nextAction: "Import the original event stream again to restore the missing chunk.",
      });
    }
    throw error;
  }
}

interface InstrumentCoverage {
  instrumentKey: string;
  events: number;
  kinds: Partial<Record<MarketEventKind, number>>;
}

export interface ArbitrageDatasetSummary {
  manifest: EventDatasetManifest;
  events: number;
  coverage?: EventDatasetManifest["coverage"] & { byInstrument: InstrumentCoverage[] };
}

/** Inspect a verified dataset without returning its event rows. */
export function getArbitrageDataset(datasetId: string, { includeCoverage = true }: { includeCoverage?: boolean } = {}): ArbitrageDatasetSummary {
  const { manifest, events } = readArbitrageDataset(datasetId);
  const summary = { manifest, events: events.length };
  if (!includeCoverage) return summary;

  const coverageByInstrument = new Map<string, InstrumentCoverage>();
  for (const { instrumentKey, kind } of events) {
    let entry = coverageByInstrument.get(instrumentKey);
    if (!entry) {
      entry = { instrumentKey, events: 0, kinds: {} };
      coverageByInstrument.set(instrumentKey, entry);
    }
    entry.events += 1;
    entry.kinds[kind] = (entry.kinds[kind] ?? 0) + 1;
  }
  return { ...summary, coverage: { ...manifest.coverage, byInstrument: [...coverageByInstrument.values()] } };
}

export function recoverArbitrageDatasets() {
  assertArbitrageAvailable();
  return recoverEventDatasets();
}

export const arbitrageInstrumentSpecSchema = z.strictObject({
  key: instrumentKey,
  venue,
  productId: z.string().min(1).max(120),
  version: instrumentVersion.max(1_000),
  underlying: currency,
  quoteCurrency: currency,
  settlementCurrency: currency,
  marginCurrency: currency.nullable(),
  quantityUnit: z.enum(["base", "contract"]),
  contractMultiplier: decimal,
  quantityStep: decimal,
  priceTick: decimal,
  minimumQuantity: decimal,
  minimumNotional: decimal.nullable(),
  marketType: z.enum(["spot", "perpetual", "future", "option"]),
  funding: z.object({ rate: decimal, intervalMs: z.number().int().positive(), settlements: z.array(timestamp).nullable() }).nullable(),
  expiry: z.object({ at: timestamp, settlement: z.enum(["cash", "physical"]), officialPrice: decimal.nullable() }).nullable(),
  conversion: z.object({ kind: z.enum(["split", "reverse-split", "rebase", "contract-conversion"]), ratio: decimal, effectiveAt: timestamp }).nullable(),
  source: z.object({
    uri: z.string().min(1).max(500),
    publishedAt: timestamp.nullable(),
    observedAt: timestamp,
    rawHash: contentHash,
    confirmation: z.enum(["confirmed", "unconfirmed", "conflicted"]),
  }),
  effectiveAt: timestamp,
  supersededAt: timestamp.nullable(),
});

export const arbitrageInstrumentQuerySchema = z.strictObject({
  instrumentKey: instrumentKey.optional(),
  version: instrumentVersion.optional(),
  contentHash: contentHash.optional(),
});

export function listArbitrageInstruments(query: z.output<typeof arbitrageInstrumentQuerySchema> = {}) {
  assertArbitrageAvailable();
  const { instrumentKey: key, version, contentHash: hash } = query;
  if (version !== undefined && hash !== undefined) throw new ResearchError("Choose an instrument rule version or content hash.", 422);
  if (key === undefined) {
    if (version !== undefined || hash !== undefined) throw new ResearchError("An instrument key is required to select a rule revision.", 422);
    return { items: listInstrumentSpecs() };
  }
  const spec = hash !== undefined ? getInstrumentSpecByHash(key, hash)
    : version !== undefined ? getInstrumentSpecVersion(key, version) : getInstrumentSpec(key);
  if (!spec) throw new ResearchError("Instrument rule not found.", 404, {
    code: "ARBITRAGE_INSTRUMENT_NOT_FOUND", nextAction: "List saved instrument rules and check the instrument key, version or content hash.",
  });
  return { spec, contentHash: instrumentContentHash(spec) };
}

export function publishArbitrageInstrument(spec: InstrumentSpecVersion) {
  assertArbitrageAvailable();
  const stored = saveInstrumentSpec(spec);
  return { spec, contentHash: stored.contentHash };
}

export function previewArbitrageInstrument(spec: InstrumentSpecVersion) {
  assertArbitrageAvailable();
  return { key: spec.key, contentHash: instrumentContentHash(spec) };
}
