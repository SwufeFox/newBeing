import type { ExchangeAdapter, DerivativeInstrument, DerivativeQuote } from "@newbeing/market-data";
import type { Candle, EventDatasetManifest, InstrumentSpecVersion, MarketEvent, Provenance, VenueId } from "@newbeing/core";
import { canonicalJson } from "@newbeing/core";
import { publishInstrumentRule, saveEventDataset } from "@newbeing/storage";
import { hashInput } from "./implementation.js";

export const CAPTURE_COLLECTOR_VERSION = "public-capture/1.0.0";

/** A capture budget. Every field is a hard stop, so an unattended collector cannot
 *  run forever or fill the disk. */
export interface CaptureBudget {
  maxEvents: number;
  maxDurationMs: number;
  maxBytes: number;
}

export interface CaptureTarget {
  /** Rules are recorded once per target from the venue's own metadata. */
  instrument: InstrumentSpecVersion;
  /** Spot-shaped public book source (CCXT adapter). */
  spot?: { adapter: ExchangeAdapter; symbol: string };
  /** Native derivatives quote source: only the read this capture needs. */
  derivative?: { quote: (instrumentId: string) => Promise<DerivativeQuote>; instrumentId: string };
}

export interface CaptureOptions {
  targets: readonly CaptureTarget[];
  budget: CaptureBudget;
  /** Wall clock injected by the caller; the collector never reads the clock itself. */
  now: () => number;
  /** Delay between samples, injected so tests can capture without waiting. */
  sleep?: (ms: number) => Promise<void>;
  intervalMs?: number;
  signal?: AbortSignal;
  /** Events captured before an interrupted run, reused instead of re-fetched. */
  resume?: { events: readonly MarketEvent[]; budget?: Partial<CaptureBudget> };
}

export interface CaptureOutcome {
  manifest: EventDatasetManifest;
  events: number;
  stoppedBy: "budget-events" | "budget-duration" | "budget-bytes" | "cancelled" | "error";
  error: string | null;
  instruments: Array<{ key: string; contentHash: string }>;
}

const DEFAULT_INTERVAL_MS = 1_000;
const provenance: Provenance = "public-live";

function bookEvent(prefix: string, target: CaptureTarget, at: number, book: { bids: Array<{ price: number; amount: number }>; asks: Array<{ price: number; amount: number }>; timestamp: number | null }): MarketEvent[] {
  const events: MarketEvent[] = [];
  const depth = 5;
  if (book.bids.length > 0 && book.asks.length > 0) {
    events.push({
      id: `${prefix}:book:${at}`,
      kind: "book-snapshot",
      instrumentKey: target.instrument.key,
      venue: target.instrument.venue,
      exchangeTime: book.timestamp,
      observedAt: at,
      // CCXT reports a millisecond timestamp or nothing; a missing one stays null.
      timePrecisionMs: book.timestamp === null ? null : 1,
      sequence: null,
      collectorVersion: CAPTURE_COLLECTOR_VERSION,
      provenance,
      quality: "ok",
      payload: {
        kind: "book-snapshot",
        bids: book.bids.slice(0, depth).map((level) => ({ price: String(level.price), quantity: String(level.amount) })),
        asks: book.asks.slice(0, depth).map((level) => ({ price: String(level.price), quantity: String(level.amount) })),
      },
    });
  }
  return events;
}

function quoteEvents(prefix: string, target: CaptureTarget, at: number, quote: { bid: number | null; ask: number | null; timestamp: number; mark?: number | null; index?: number | null }): MarketEvent[] {
  const events: MarketEvent[] = [];
  if (quote.bid !== null && quote.ask !== null) {
    events.push({
      id: `${prefix}:quote:${at}`,
      kind: "quote",
      instrumentKey: target.instrument.key,
      venue: target.instrument.venue,
      exchangeTime: quote.timestamp > 0 ? quote.timestamp : null,
      observedAt: at,
      timePrecisionMs: quote.timestamp > 0 ? 1 : null,
      sequence: null,
      collectorVersion: CAPTURE_COLLECTOR_VERSION,
      provenance,
      quality: "ok",
      payload: { kind: "quote", bid: String(quote.bid), ask: String(quote.ask) },
    });
  }
  if (quote.mark !== undefined && quote.mark !== null) {
    events.push({
      id: `${prefix}:mark:${at}`,
      kind: "mark",
      instrumentKey: target.instrument.key,
      venue: target.instrument.venue,
      exchangeTime: quote.timestamp > 0 ? quote.timestamp : null,
      observedAt: at,
      timePrecisionMs: quote.timestamp > 0 ? 1 : null,
      sequence: null,
      collectorVersion: CAPTURE_COLLECTOR_VERSION,
      provenance,
      quality: "ok",
      payload: { kind: "mark", price: String(quote.mark) },
    });
  }
  if (quote.index !== undefined && quote.index !== null) {
    events.push({
      id: `${prefix}:index:${at}`,
      kind: "index",
      instrumentKey: target.instrument.key,
      venue: target.instrument.venue,
      exchangeTime: quote.timestamp > 0 ? quote.timestamp : null,
      observedAt: at,
      timePrecisionMs: quote.timestamp > 0 ? 1 : null,
      sequence: null,
      collectorVersion: CAPTURE_COLLECTOR_VERSION,
      provenance,
      quality: "ok",
      payload: { kind: "index", price: String(quote.index) },
    });
  }
  return events;
}

function measureBytes(events: readonly MarketEvent[]): number {
  return Buffer.byteLength(canonicalJson(events), "utf8");
}

/**
 * Collect public quotes, depth and marks into one immutable event dataset.
 *
 * Each sample is stamped with the exchange time the source reported (or null) and the
 * local receive time. A failed public read aborts the capture: it is never replaced by
 * fixture data. The budget stops the loop, and an interrupted capture returns the events
 * it already has so a resume can continue from them.
 */
export async function captureArbitrageEvents(options: CaptureOptions): Promise<CaptureOutcome> {
  const interval = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const budget: CaptureBudget = { ...options.budget, ...options.resume?.budget };
  const events: MarketEvent[] = [...(options.resume?.events ?? [])];
  const startedAt = options.now();
  let stoppedBy: CaptureOutcome["stoppedBy"] = "budget-events";
  let error: string | null = null;
  const instruments: Array<{ key: string; contentHash: string }> = [];

  for (const target of options.targets) {
    // Publish the rule exactly as the venue stated it; the raw metadata hash is the
    // evidence a later reader can re-check.
    const stored = publishInstrumentRule(target.instrument);
    instruments.push({ key: stored.key, contentHash: stored.contentHash });
  }

  // Events reference the stable product key; the revision lives in the rule record, so
  // a capture recorded before a rule was superseded still resolves to that product.
  const rules = new Map<CaptureTarget, string>();
  options.targets.forEach((target, index) => rules.set(target, instruments[index]!.key));

  let sequence = events.length;
  try {
    while (true) {
      if (options.signal?.aborted) { stoppedBy = "cancelled"; break; }
      const at = options.now();
      if (at - startedAt >= budget.maxDurationMs) { stoppedBy = "budget-duration"; break; }
      if (events.length >= budget.maxEvents) { stoppedBy = "budget-events"; break; }
      if (measureBytes(events) >= budget.maxBytes) { stoppedBy = "budget-bytes"; break; }

      const sampled: MarketEvent[] = [];
      for (const target of options.targets) {
        const prefix = rules.get(target)!;
        if (target.spot) {
          const book = await target.spot.adapter.fetchOrderBook(target.spot.symbol, 5);
          sampled.push(...bookEvent(prefix, target, at, book));
        }
        if (target.derivative) {
          const quote = await target.derivative.quote(target.derivative.instrumentId);
          sampled.push(...quoteEvents(prefix, target, at, quote));
        }
      }
      if (sampled.length === 0) throw new Error("A public sample produced no usable quote or depth; nothing is substituted.");
      for (const event of sampled) {
        // IDs are stable per instrument/sample, so a resumed capture cannot duplicate
        // an event it already recorded at the same local time.
        if (events.some((existing) => existing.id === event.id)) continue;
        events.push({ ...event, sequence: sequence++ });
      }
      if (events.length >= budget.maxEvents) { stoppedBy = "budget-events"; break; }
      if (measureBytes(events) >= budget.maxBytes) { stoppedBy = "budget-bytes"; break; }
      await sleep(interval);
    }
  } catch (caught) {
    stoppedBy = "error";
    error = caught instanceof Error ? caught.message : String(caught);
  }

  const manifest = saveEventDataset(events, { createdAt: new Date(options.now()).toISOString() });
  return { manifest, events: events.length, stoppedBy, error, instruments };
}

/** Rule version built from native venue metadata, with the metadata bytes hashed. */
export function instrumentFromNative(input: {
  venue: VenueId;
  productId: string;
  underlying: string;
  quoteCurrency: string;
  settlementCurrency: string;
  marginCurrency: string | null;
  quantityUnit: "base" | "contract";
  contractMultiplier: string;
  quantityStep: string;
  priceTick: string;
  minimumQuantity: string;
  minimumNotional: string | null;
  marketType: "spot" | "perpetual" | "future" | "option";
  funding: { rate: string; intervalMs: number; settlements: readonly number[] | null } | null;
  expiry: { at: number; settlement: "cash" | "physical"; officialPrice: string | null } | null;
  conversion: { kind: "split" | "reverse-split" | "rebase" | "contract-conversion"; ratio: string; effectiveAt: number } | null;
  effectiveAt: number;
  observedAt: number;
  rawMetadata: unknown;
  confirmation?: "confirmed" | "unconfirmed" | "conflicted";
}): InstrumentSpecVersion {
  return {
    key: `${input.venue}:${input.productId}`,
    venue: input.venue,
    productId: input.productId,
    version: 1,
    underlying: input.underlying,
    quoteCurrency: input.quoteCurrency,
    settlementCurrency: input.settlementCurrency,
    marginCurrency: input.marginCurrency,
    quantityUnit: input.quantityUnit,
    contractMultiplier: input.contractMultiplier,
    quantityStep: input.quantityStep,
    priceTick: input.priceTick,
    minimumQuantity: input.minimumQuantity,
    minimumNotional: input.minimumNotional,
    marketType: input.marketType,
    funding: input.funding,
    expiry: input.expiry,
    conversion: input.conversion,
    source: {
      uri: `${input.venue}://instrument/${input.productId}`,
      publishedAt: null,
      observedAt: input.observedAt,
      rawHash: hashInput(input.rawMetadata).slice(7),
      confirmation: input.confirmation ?? "confirmed",
    },
    effectiveAt: input.effectiveAt,
    supersededAt: null,
  };
}

/** Rules derived from a derivative instrument the venue reported. */
export function derivativeRule(instrument: DerivativeInstrument, observedAt: number): InstrumentSpecVersion {
  const venue = instrument.venue === "deribit" ? "deribit" : "okx";
  return instrumentFromNative({
    venue,
    productId: instrument.nativeId,
    underlying: instrument.base,
    quoteCurrency: instrument.quote,
    settlementCurrency: instrument.settle,
    marginCurrency: null,
    quantityUnit: "contract",
    contractMultiplier: String(instrument.contractSize),
    quantityStep: String(instrument.quantityStep ?? 1),
    priceTick: String(instrument.priceTick ?? 0.01),
    minimumQuantity: String(instrument.minContracts ?? instrument.quantityStep ?? 1),
    minimumNotional: null,
    marketType: instrument.kind,
    funding: instrument.kind === "perpetual" ? { rate: "0", intervalMs: 8 * 3_600_000, settlements: null } : null,
    expiry: instrument.expiry === null ? null : { at: instrument.expiry, settlement: "cash", officialPrice: null },
    conversion: null,
    effectiveAt: observedAt,
    observedAt,
    rawMetadata: instrument,
  });
}

/** Rules derived from a spot instrument the venue reported. */
export function spotRule(input: {
  venue: VenueId;
  nativeId: string;
  base: string;
  quote: string;
  contractMultiplier?: string;
  quantityStep?: number | null;
  priceTick?: number | null;
  minimumQuantity?: number | null;
  minimumNotional?: number | null;
  effectiveAt: number;
  observedAt: number;
  rawMetadata: unknown;
}): InstrumentSpecVersion {
  return instrumentFromNative({
    venue: input.venue,
    productId: input.nativeId,
    underlying: input.base,
    quoteCurrency: input.quote,
    settlementCurrency: input.quote,
    marginCurrency: null,
    quantityUnit: "base",
    contractMultiplier: input.contractMultiplier ?? "1",
    quantityStep: String(input.quantityStep ?? 0.00001),
    priceTick: String(input.priceTick ?? 0.01),
    minimumQuantity: String(input.minimumQuantity ?? input.quantityStep ?? 0.00001),
    minimumNotional: input.minimumNotional === null || input.minimumNotional === undefined ? null : String(input.minimumNotional),
    marketType: "spot",
    funding: null,
    expiry: null,
    conversion: null,
    effectiveAt: input.effectiveAt,
    observedAt: input.observedAt,
    rawMetadata: input.rawMetadata,
  });
}

export type { Candle };
