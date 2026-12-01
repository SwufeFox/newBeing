/// <reference lib="es2024.promise" />

import { setTimeout as delay } from "node:timers/promises";
import { Decimal } from "decimal.js";
import type { ExchangeAdapter, DerivativeInstrument, DerivativeQuote, OrderBookSnapshot } from "@newbeing/market-data";
import type { Candle, EventDatasetManifest, InstrumentSpecVersion, MarketEvent, Provenance, VenueId } from "@newbeing/core";
import { ArbitrageValidationError, assertNoFixtureSubstitution, canonicalJson } from "@newbeing/core";
import { publishInstrumentRule, saveEventDataset } from "@newbeing/storage";
import { assertArbitrageAvailable } from "./arbitrage.js";
import { hashInput } from "./implementation.js";
import { ResearchError } from "./research-inputs.js";

export const CAPTURE_COLLECTOR_VERSION = "public-capture/1.1.0";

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
  /** The adapter's actual source. Existing public callers can omit it. */
  provenance?: "public-live" | "test-fixture";
  /** Spot-shaped public book source (CCXT adapter). */
  spot?: { adapter: ExchangeAdapter; symbol: string };
  /** Native derivatives quote source: only the read this capture needs. */
  derivative?: { quote: (instrumentId: string) => Promise<DerivativeQuote>; instrumentId: string };
}

type CaptureRead = <T>(provider: () => Promise<T>) => Promise<{ value: T; receivedAt: number }>;

export interface CaptureOptions {
  /** The callback form keeps instrument metadata reads in the same capture budget. */
  targets: readonly CaptureTarget[] | ((read: CaptureRead) => Promise<readonly CaptureTarget[]>);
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

export class CaptureError extends Error {
  constructor(readonly stoppedBy: CaptureOutcome["stoppedBy"], message: string) {
    super(message);
    this.name = "CaptureError";
  }
}

function marketEvent(target: CaptureTarget, observedAt: number, exchangeTime: number | null, payload: MarketEvent["payload"]): MarketEvent {
  const { key, venue } = target.instrument;
  const channel = payload.kind === "book-snapshot" ? "book" : payload.kind;
  return {
    id: `${key}:${channel}:${observedAt}`,
    kind: payload.kind,
    instrumentKey: key,
    venue,
    exchangeTime,
    observedAt,
    timePrecisionMs: exchangeTime === null ? null : 1,
    sequence: null,
    collectorVersion: CAPTURE_COLLECTOR_VERSION,
    provenance: target.provenance ?? "public-live",
    quality: "ok",
    payload,
  };
}

function positive(value: number | null): value is number {
  return value !== null && Number.isFinite(value) && value > 0;
}

function decimalText(value: number): string {
  return new Decimal(value).toFixed();
}

function bookEvent(target: CaptureTarget, at: number, book: OrderBookSnapshot): MarketEvent | null {
  const valid = (level: OrderBookSnapshot["bids"][number]) => positive(level.price) && positive(level.amount);
  const bids = book.bids.filter(valid).slice(0, 5);
  const asks = book.asks.filter(valid).slice(0, 5);
  if (bids.length === 0 || asks.length === 0) return null;
  return marketEvent(target, at, book.timestamp, {
    kind: "book-snapshot",
    bids: bids.map((level) => ({ price: decimalText(level.price), quantity: decimalText(level.amount) })),
    asks: asks.map((level) => ({ price: decimalText(level.price), quantity: decimalText(level.amount) })),
  });
}

function quoteEvents(target: CaptureTarget, at: number, quote: DerivativeQuote): MarketEvent[] {
  if ((quote.source === "fixture") !== (target.provenance === "test-fixture")) {
    throw new Error("Derivative quote provenance does not match the configured capture source.");
  }
  const events: MarketEvent[] = [];
  const exchangeTime = positive(quote.timestamp) ? quote.timestamp : null;
  const bid = positive(quote.bid) ? quote.bid : null;
  const ask = positive(quote.ask) ? quote.ask : null;
  if ((bid !== null || ask !== null) && (bid === null || ask === null || bid <= ask)) {
    events.push(marketEvent(target, at, exchangeTime, {
      kind: "quote", bid: bid === null ? null : decimalText(bid), ask: ask === null ? null : decimalText(ask),
    }));
  }
  if (positive(quote.mark)) events.push(marketEvent(target, at, exchangeTime, { kind: "mark", price: decimalText(quote.mark) }));
  if (positive(quote.index)) events.push(marketEvent(target, at, exchangeTime, { kind: "index", price: decimalText(quote.index) }));
  return events;
}

/**
 * Collect labeled quotes, depth and marks into one immutable event dataset.
 * A read failure ends the capture and preserves any recorded prefix for resume.
 * A capture with no recorded events throws before publishing anything.
 */
export async function captureArbitrageEvents(options: CaptureOptions): Promise<CaptureOutcome> {
  const budget = { ...options.budget, ...options.resume?.budget };
  const interval = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const deadline = options.now() + budget.maxDurationMs;
  const eventLimit = new CaptureError("budget-events", "The event budget cannot fit another capture event.");
  const byteLimit = new CaptureError("budget-bytes", "The byte budget cannot fit another capture event.");
  const durationLimit = new CaptureError("budget-duration", "The capture duration expired before another event could be recorded.");
  const cancellation = new CaptureError("cancelled", "The capture was cancelled.");
  const events: MarketEvent[] = [];
  const ids = new Set<string>();
  let bytes = 2;

  function append(event: MarketEvent): void {
    if (ids.has(event.id)) return;
    if (events.length >= budget.maxEvents) throw eventLimit;
    const nextBytes = bytes + Buffer.byteLength(canonicalJson(event), "utf8") + (events.length === 0 ? 0 : 1);
    if (nextBytes > budget.maxBytes) throw byteLimit;
    ids.add(event.id);
    events.push(event);
    bytes = nextBytes;
  }

  function checkCapacity(): void {
    if (events.length >= budget.maxEvents) throw eventLimit;
    if (bytes >= budget.maxBytes) throw byteLimit;
  }

  assertArbitrageAvailable();
  const prefix = options.resume?.events ?? [];
  const provenance = new Set<Provenance>();
  for (const event of prefix) provenance.add(event.provenance);
  if (typeof options.targets !== "function") {
    for (const target of options.targets) provenance.add(target.provenance ?? "public-live");
  }
  assertNoFixtureSubstitution([...provenance]);
  for (const event of prefix) append(event);

  const stop = new AbortController();
  const onCancel = () => stop.abort(cancellation);
  if (options.signal?.aborted) onCancel();
  else options.signal?.addEventListener("abort", onCancel, { once: true });
  const timer = setTimeout(() => stop.abort(durationLimit), Math.max(0, deadline - options.now()));
  const sleep = options.sleep ?? ((ms: number) => delay(ms, undefined, { signal: stop.signal }));

  function checkAvailable(at = options.now()): void {
    assertArbitrageAvailable();
    if (stop.signal.aborted) throw stop.signal.reason;
    if (at >= deadline) throw durationLimit;
  }

  // Provider APIs need not expose cancellation. Stop waiting here and discard any
  // late result, while still handling a late rejection from the original promise.
  const read: CaptureRead = async <T>(provider: () => Promise<T>) => {
    checkAvailable();
    const pending = Promise.withResolvers<T>();
    const abortRead = () => pending.reject(stop.signal.reason);
    stop.signal.addEventListener("abort", abortRead, { once: true });
    let receivedAt: number;
    let value: T;
    try {
      provider().then(pending.resolve, pending.reject);
      value = await pending.promise;
    } finally {
      receivedAt = options.now();
      stop.signal.removeEventListener("abort", abortRead);
      checkAvailable(receivedAt);
    }
    return { value, receivedAt };
  };

  let targets: readonly CaptureTarget[] = typeof options.targets === "function" ? [] : options.targets;
  let stopped: CaptureError;
  try {
    checkAvailable();
    const resolveTargets = options.targets;
    if (typeof resolveTargets === "function") {
      targets = (await read(() => resolveTargets(read))).value;
      for (const target of targets) provenance.add(target.provenance ?? "public-live");
      assertNoFixtureSubstitution([...provenance]);
    }
    checkCapacity();
    while (true) {
      let usableSample = false;
      for (const target of targets) {
        const { spot, derivative } = target;
        if (spot) {
          checkCapacity();
          const { value, receivedAt } = await read(() => spot.adapter.fetchOrderBook(spot.symbol, 5));
          const event = bookEvent(target, receivedAt, value);
          if (event) {
            usableSample = true;
            append(event);
          }
        }
        if (derivative) {
          checkCapacity();
          const { value, receivedAt } = await read(() => derivative.quote(derivative.instrumentId));
          for (const event of quoteEvents(target, receivedAt, value)) {
            usableSample = true;
            append(event);
          }
        }
      }
      if (!usableSample) throw new Error("A capture sample produced no usable quote or depth.");
      checkCapacity();
      await read(() => sleep(Math.min(interval, deadline - options.now())));
    }
  } catch (error) {
    if (error instanceof ResearchError || error instanceof ArbitrageValidationError) throw error;
    stopped = error instanceof CaptureError ? error : new CaptureError("error", error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onCancel);
  }

  if (events.length === 0) throw stopped;
  assertArbitrageAvailable();
  const instruments = targets.map(({ instrument }) => {
    const { key, contentHash } = publishInstrumentRule(instrument);
    return { key, contentHash };
  });
  assertArbitrageAvailable();
  const manifest = saveEventDataset(events, { createdAt: new Date(options.now()).toISOString() });
  return { manifest, events: events.length, stoppedBy: stopped.stoppedBy, error: stopped.stoppedBy === "error" ? stopped.message : null, instruments };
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
    // Venue instrument metadata does not report a funding rate or schedule.
    funding: null,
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
