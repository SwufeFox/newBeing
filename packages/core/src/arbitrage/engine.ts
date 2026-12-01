import { Decimal } from "decimal.js";
import { canonicalJson } from "../canonical.js";
import { ARB_PRECISION, arbDecimal, arbPositive, arbString, executionFillCosts, ArbitrageValidationError, type ParsedExecutionRates } from "./math.js";
import { FundingJournal } from "./funding.js";
import type {
  AccountLedger, BookLevel, EventDatasetManifest, EvidenceState, ExperimentSpec, InstrumentSpecVersion,
  LegExecutionReport, MarketEvent, MarkoutSample, PnlReconciliation, Provenance,
  RunCheckpoint, RunReport, VenueId,
} from "./types.js";

const D = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_HALF_UP });
export const ZERO = new D(0);

export const ARBITRAGE_ENGINE_VERSION = "newbeing-arbitrage/0.1.0";
export const FUNDING_MODEL = "recorded-funding-settlements/v1";
export const MATCHING_MODEL = "event-book-queue/v2";
export const NORMALIZATION_MODEL = "instrument-spec-multiplier/v1";
export const FEE_MODEL = "explicit-maker-taker/v1";

interface EngineBookLevel { price: Decimal; quantity: Decimal; observedQuantity: Decimal; sourceEventId: string }
interface EngineBook { bids: EngineBookLevel[]; asks: EngineBookLevel[] }
interface EngineQuote { bid: Decimal | null; ask: Decimal | null; sourceEventId: string }

interface Exposure {
  net: Decimal;
  gross: Decimal;
  buys: Decimal;
  sells: Decimal;
}

interface UnderlyingRisk {
  maxGrossExposure: Decimal;
  maxUnhedgedExposure: Decimal;
  maxPotentialExposure: Decimal;
  nakedTimeMs: number;
  unhedgedSince: number | null;
  lastFlatAt: number | null;
}

interface WorkingOrder {
  clientOrderId: string;
  account: string;
  instrumentKey: string;
  side: "buy" | "sell";
  limitPrice: Decimal | null;
  quantity: Decimal;
  filled: Decimal;
  postOnly: boolean;
  liveAt: number;
  cancelRequestedAt: number | null;
  cancelAt: number | null;
  status: "pending" | "partially-filled" | "filled" | "rejected" | "cancelled";
  reasons: string[];
  fees: Decimal;
  lateReports: number;
  /** Quantity resting ahead of this order under the queue-position model. */
  queueAhead: Decimal;
  activated: boolean;
  remediation: boolean;
}

interface EnginePosition {
  instrumentKey: string;
  underlying: string;
  quantity: Decimal;
  multiplier: Decimal;
  settlement: string;
  marketType: InstrumentSpecVersion["marketType"];
  averageEntry: Decimal;
}

interface EngineAccountState {
  id: string;
  venue: VenueId;
  account: string;
  currency: string;
  cash: Decimal;
  reserved: Decimal;
  realized: Decimal;
  fees: Decimal;
  funding: Decimal;
  borrowFees: Decimal;
  positions: Map<string, EnginePosition>;
  /** Official margin input, when the dataset records one. Absent means not modelled. */
  margin: { required: Decimal; provided: Decimal } | null;
}

export interface FillRecord {
  clientOrderId: string;
  instrumentKey: string;
  account: string;
  side: "buy" | "sell";
  price: string;
  quantity: string;
  fee: string;
  liquidity: "maker" | "taker";
  at: number;
  reason: "book" | "trade" | "quote" | "remediation";
  /** Recorded market input used by the fill, when known. */
  sourceEventId?: string;
}

export interface EngineState {
  version: 1;
  spec: ExperimentSpec;
  cursor: number;
  lastObservedAt: number;
  orders: WorkingOrder[];
  accounts: EngineAccountState[];
  books: Record<string, EngineBook>;
  quotes: Record<string, EngineQuote>;
  marks: Record<string, Decimal>;
  indices: Record<string, Decimal>;
  fills: FillRecord[];
  fundingApplied: Set<string>;
  tradesSeen: Set<string>;
  settlementApplied: Set<string>;
  provenance: Set<Provenance>;
  maxUnhedgedExposure: Decimal;
  maxNakedTimeMs: number;
  breaches: Set<string>;
  markoutSamples: MarkoutSample[];
  pendingMarkouts: Array<{ instrumentKey: string; at: number; side: "buy" | "sell"; price: Decimal; baseQuantity: Decimal; horizonMs: number }>;
  eventsSeen: number;
}

export interface EngineInput {
  spec: ExperimentSpec;
  instruments: Readonly<Record<string, InstrumentSpecVersion>>;
  events: readonly MarketEvent[];
  manifest?: EventDatasetManifest;
}

const MARKOUT_HORIZONS_MS = [30_000, 300_000, 900_000] as const;
const SMALLEST_FILL_STEP = new D(10).pow(-ARB_PRECISION.quantityDecimals);

/** Deterministic replay of recorded events. No clock, network or randomness is read;
 *  every timestamp comes from an event's `observedAt`. */
export class ArbitrageEngine {
  readonly state: EngineState;
  private readonly instruments: Readonly<Record<string, InstrumentSpecVersion>>;
  private readonly manifest: EventDatasetManifest | undefined;
  private readonly legTerms = new Map<string, { quantity: Decimal; limitPrice: Decimal | null }>();
  private readonly fillSteps = new Map<string, Decimal>();
  private readonly multipliers = new Map<string, Decimal>();
  private readonly executionRates: ParsedExecutionRates;
  private readonly bookLiquidityFraction: Decimal | undefined;
  private readonly depthShare: Decimal;
  private readonly remediationPriceLimit: Decimal | null;
  private readonly exposureLimit: Decimal;
  private readonly underlyingRisk = new Map<string, UnderlyingRisk>();
  private readonly activeNaked = new Set<UnderlyingRisk>();
  private exposureDirty = true;
  private readonly markEventIds = new Map<string, string>();
  private readonly funding = new Map<string, FundingJournal>();

  constructor(input: EngineInput) {
    this.instruments = input.instruments;
    this.manifest = input.manifest;
    const { spec } = input;
    const { policy } = spec.basket;
    this.exposureLimit = arbDecimal(policy.maxUnhedgedExposure, "max unhedged exposure");
    if (this.exposureLimit.lt(0)) throw new ArbitrageValidationError("Max unhedged exposure must be nonnegative.");
    this.remediationPriceLimit = policy.remediationPriceLimit === null ? null : arbPositive(policy.remediationPriceLimit, "remediation price limit");
    this.depthShare = arbDecimal(spec.execution.depthShare ?? "0", "depth share");
    if (this.depthShare.lt(0) || this.depthShare.gt(1)) throw new ArbitrageValidationError("Depth share must be between 0 and 1.");
    const configuredFraction = spec.execution.bookLiquidityFraction;
    if (configuredFraction !== undefined) {
      const fraction = arbDecimal(configuredFraction, "book liquidity fraction");
      if (fraction.lt(0) || fraction.gt(1)) throw new ArbitrageValidationError("Book liquidity fraction must be between 0 and 1.");
      this.bookLiquidityFraction = fraction;
    }
    this.state = {
      version: 1,
      spec,
      cursor: -1,
      lastObservedAt: spec.sample.startAt,
      orders: [],
      accounts: spec.capital.map((allocation) => ({
        id: `account:${allocation.account}`,
        venue: allocation.venue,
        account: allocation.account,
        currency: allocation.currency,
        cash: arbPositive(allocation.amount, "initial capital"),
        reserved: ZERO, realized: ZERO, fees: ZERO, funding: ZERO, borrowFees: ZERO,
        positions: new Map(),
        margin: null,
      })),
      books: {},
      quotes: {},
      marks: {},
      indices: {},
      fills: [],
      fundingApplied: new Set(),
      tradesSeen: new Set(),
      settlementApplied: new Set(),
      provenance: new Set(),
      maxUnhedgedExposure: ZERO,
      maxNakedTimeMs: 0,
      breaches: new Set(),
      markoutSamples: [],
      pendingMarkouts: [],
      eventsSeen: 0,
    };
    this.executionRates = this.validate();
  }

  private validate(): ParsedExecutionRates {
    const { spec } = this.state;
    const { policy } = spec.basket;
    const { startAt, endAt } = spec.sample;
    if (!Number.isSafeInteger(startAt) || !Number.isSafeInteger(endAt) || startAt < 0 || endAt > 8.64e15 || endAt <= startAt) {
      throw new ArbitrageValidationError("Sample range must contain a non-empty interval of UTC milliseconds.");
    }
    for (const [label, delay] of [["Order delay", spec.execution.orderDelayMs], ["Cancel delay", spec.execution.cancelDelayMs]] as const) {
      if (!Number.isSafeInteger(delay) || delay < 0 || !Number.isSafeInteger(endAt + delay)) {
        throw new ArbitrageValidationError(`${label} must be a nonnegative integer within the supported time range.`);
      }
    }
    if (!Number.isSafeInteger(policy.maxNakedTimeMs) || policy.maxNakedTimeMs < 0) {
      throw new ArbitrageValidationError("Max naked time must be a nonnegative integer in milliseconds.");
    }
    if (policy.exitPriceLimit !== null) arbPositive(policy.exitPriceLimit, "exit price limit");
    if (new Set(spec.capital.map((allocation) => allocation.account)).size !== spec.capital.length) {
      throw new ArbitrageValidationError("Capital account IDs must be unique.");
    }
    for (const condition of spec.falsification) arbDecimal(condition.threshold, "falsification threshold");
    // A spec normally carries its instrument references. When the caller supplies the
    // bound instruments directly (tests, in-memory replay), derive the references from
    // those and require every leg to resolve; nothing is invented either way.
    const references = spec.instruments.length > 0
      ? spec.instruments
      : Object.values(this.instruments).map((instrument) => ({ key: instrument.key, contentHash: canonicalJson(instrument) }));
    if (references.length === 0) throw new ArbitrageValidationError("An experiment must reference at least one instrument spec.");
    for (const ref of references) {
      // Content hashes are verified by the application layer, which owns hashing;
      // core only requires that every frozen reference resolves to a bound spec.
      if (!this.instruments[ref.key]) throw new ArbitrageValidationError(`Instrument spec ${ref.key} is unavailable; a run cannot invent one.`);
      if (!ref.contentHash) throw new ArbitrageValidationError(`Instrument spec ${ref.key} carries no content hash.`);
    }
    if (spec.basket.legs.length < 2) throw new ArbitrageValidationError("A basket needs at least two legs; a single leg is not an arbitrage.");
    const lotRules = new Map<string, { minimum: Decimal; step: Decimal }>();
    for (const leg of spec.basket.legs) {
      if (this.legTerms.has(leg.clientOrderId)) throw new ArbitrageValidationError("Basket leg IDs must be unique.");
      const instrument = this.instruments[leg.instrumentKey];
      if (!instrument) throw new ArbitrageValidationError(`Leg ${leg.clientOrderId} references an unknown instrument.`);
      const account = this.account(leg.account);
      if (!account) throw new ArbitrageValidationError(`Leg ${leg.clientOrderId} trades in an account with no declared capital.`);
      if (instrument.venue !== account.venue) throw new ArbitrageValidationError(`Leg ${leg.clientOrderId} trades in an account at another venue; cross-venue settlement is never assumed.`);
      if (account.currency !== instrument.settlementCurrency) throw new ArbitrageValidationError(`Account ${leg.account} holds ${account.currency} but ${instrument.key} settles in ${instrument.settlementCurrency}; no FX is assumed.`);
      if (leg.orderType === "limit" && leg.limitPrice === null) throw new ArbitrageValidationError(`Limit leg ${leg.clientOrderId} needs a limit price.`);
      if (leg.postOnly && leg.orderType !== "limit") throw new ArbitrageValidationError("Post-only requires a limit order.");
      const quantity = arbPositive(leg.quantity, "leg quantity");
      const limitPrice = leg.limitPrice === null ? null : arbPositive(leg.limitPrice, "limit price");
      // Lot rules are part of the instrument, not the strategy: a size below the
      // venue minimum cannot be placed, so freezing it is an input error.
      const rules = lotRules.get(leg.instrumentKey);
      const minimum = rules?.minimum ?? arbDecimal(instrument.minimumQuantity, "minimum quantity");
      if (quantity.lt(minimum)) throw new ArbitrageValidationError(`Leg ${leg.clientOrderId} requests ${leg.quantity} but ${instrument.key} trades in increments of at least ${instrument.minimumQuantity}.`);
      const step = rules?.step ?? arbDecimal(instrument.quantityStep, "quantity step");
      const zeroStep = step.isZero();
      if (!zeroStep && !quantity.mod(step).isZero()) throw new ArbitrageValidationError(`Leg ${leg.clientOrderId} is not a multiple of ${instrument.key}'s quantity step ${instrument.quantityStep}.`);
      if (!rules) {
        if (minimum.lt(0) || step.lt(0)) throw new ArbitrageValidationError(`Instrument ${instrument.key} has negative lot rules.`);
        this.multiplier(instrument.key);
        if (instrument.marketType === "perpetual" || instrument.marketType === "future") {
          this.funding.set(instrument.key, new FundingJournal(ZERO));
        }
        lotRules.set(leg.instrumentKey, { minimum, step });
        this.fillSteps.set(leg.instrumentKey, zeroStep ? SMALLEST_FILL_STEP : step);
      }
      this.legTerms.set(leg.clientOrderId, { quantity, limitPrice });
    }
    const currencies = new Set(spec.capital.map((allocation) => allocation.currency));
    if (currencies.size > 1 && spec.evidence.fx !== "observed") {
      throw new ArbitrageValidationError("Capital in multiple currencies requires an observed FX input; no unified result can be computed without it.");
    }
    if (spec.basket.policy.failurePolicy === "unwind-unhedged" && spec.basket.policy.remediationPriceLimit === null) {
      throw new ArbitrageValidationError("Unwind remediation requires an explicit remediation price limit.");
    }
    const rates = {
      makerFeeRate: arbDecimal(spec.execution.makerFeeRate, "maker fee"),
      takerFeeRate: arbDecimal(spec.execution.takerFeeRate, "taker fee"),
      slippageRate: arbDecimal(spec.execution.slippageRate, "slippage"),
    };
    for (const [label, rate] of [["Maker fee", rates.makerFeeRate], ["Taker fee", rates.takerFeeRate], ["Slippage rate", rates.slippageRate]] as const) {
      if (rate.lt(0) || rate.gt(0.1)) throw new ArbitrageValidationError(`${label} must be within [0, 0.1].`);
    }
    return rates;
  }

  private account(id: string): EngineAccountState | undefined {
    return this.state.accounts.find((entry) => entry.account === id);
  }

  private instrument(key: string): InstrumentSpecVersion {
    const instrument = this.instruments[key];
    if (!instrument) throw new ArbitrageValidationError(`Unknown instrument ${key}.`);
    return instrument;
  }

  private multiplier(instrumentKey: string): Decimal {
    const cached = this.multipliers.get(instrumentKey);
    if (cached !== undefined) return cached;
    const multiplier = arbPositive(this.instrument(instrumentKey).contractMultiplier, "multiplier");
    this.multipliers.set(instrumentKey, multiplier);
    return multiplier;
  }

  submitBasket(at: number): void {
    const { spec } = this.state;
    for (const leg of spec.basket.legs) {
      const { quantity, limitPrice } = this.legTerms.get(leg.clientOrderId)!;
      const reference = limitPrice ?? this.marketPrice(leg.instrumentKey);
      this.state.orders.push({
        clientOrderId: leg.clientOrderId, account: leg.account, instrumentKey: leg.instrumentKey,
        side: leg.side, limitPrice, quantity, filled: ZERO, postOnly: leg.postOnly,
        liveAt: at + spec.execution.orderDelayMs, cancelRequestedAt: null, cancelAt: null,
        status: "pending", reasons: [], fees: ZERO, lateReports: 0, queueAhead: ZERO,
        activated: false, remediation: false,
      });
      // An unconfirmed order already commits capital in its own account, so no other
      // leg can spend it and a failed leg leaves a visible shortfall.
      if (leg.side === "buy") {
        const account = this.account(leg.account)!;
        account.reserved = account.reserved.plus(reference.times(quantity).times(this.multiplier(leg.instrumentKey)));
      }
    }
    this.exposureDirty = true;
    this.refreshExposure(at);
  }

  requestCancel(clientOrderId: string, at: number): void {
    const order = this.state.orders.find((entry) => entry.clientOrderId === clientOrderId);
    if (!order) throw new ArbitrageValidationError(`Unknown order ${clientOrderId}.`);
    if (order.status === "filled" || order.status === "cancelled" || order.status === "rejected") return;
    order.cancelRequestedAt = at;
    order.cancelAt = at + this.state.spec.execution.cancelDelayMs;
  }

  /** Apply one event. A run cannot process an event that arrived before its predecessor. */
  apply(event: MarketEvent): void {
    if (event.observedAt < this.state.lastObservedAt) throw new Error("A run cannot process an event that arrived earlier than the previous one.");
    this.state.eventsSeen += 1;
    this.state.lastObservedAt = event.observedAt;
    this.state.provenance.add(event.provenance);
    this.expireCancels(event.observedAt);
    // Keep exact-time samples pending until all events at this timestamp are visible.
    this.matureMarkouts(event.observedAt, false);
    const liquidityUpdated = this.revealLiquidity(event);
    this.matchLiveOrders(event.observedAt, liquidityUpdated ? event.instrumentKey : undefined);
    switch (event.payload.kind) {
      case "trade":
        this.matchTrade(event);
        break;
      case "mark":
      case "index": {
        const price = arbDecimal(event.payload.price, event.payload.kind);
        if (event.payload.kind === "mark") {
          this.state.marks[event.instrumentKey] = price;
          this.markEventIds.set(event.instrumentKey, event.id);
        } else this.state.indices[event.instrumentKey] = price;
        this.funding.get(event.instrumentKey)?.recordPrice(event.observedAt, price);
        break;
      }
      case "funding-settlement":
        this.applyFunding(event);
        break;
      case "rule-change":
        this.applyRuleChange(event);
        break;
      case "official-settlement":
        this.applySettlement(event);
        break;
      case "halt":
      case "resume":
        break;
    }
    this.refreshExposure(event.observedAt);
  }

  private revealLiquidity(event: MarketEvent): boolean {
    const { instrumentKey, payload } = event;
    switch (payload.kind) {
      case "book-snapshot": {
        const previous = this.state.books[instrumentKey];
        this.state.books[instrumentKey] = {
          bids: this.snapshotLevels(payload.bids, event.id, previous?.bids).sort((a, b) => b.price.comparedTo(a.price)),
          asks: this.snapshotLevels(payload.asks, event.id, previous?.asks).sort((a, b) => a.price.comparedTo(b.price)),
        };
        return true;
      }
      case "book-delta": {
        const book = this.state.books[instrumentKey];
        if (!book) {
          this.state.breaches.add(`DELTA_WITHOUT_SNAPSHOT:${instrumentKey}`);
          return false;
        }
        const isBid = payload.side === "bid";
        const side = isBid ? book.bids : book.asks;
        const price = arbDecimal(payload.price, "delta price");
        const quantity = arbDecimal(payload.quantity, "delta quantity");
        const index = side.findIndex((level) => level.price.eq(price));
        const level = side[index];
        if (level) {
          if (quantity.isZero()) side.splice(index, 1);
          else {
            level.quantity = this.availableBookQuantity(quantity, level);
            level.observedQuantity = quantity;
            level.sourceEventId = event.id;
          }
        } else if (quantity.gt(0)) {
          side.push({ price, quantity: this.availableBookQuantity(quantity), observedQuantity: quantity, sourceEventId: event.id });
          side.sort((a, b) => isBid ? b.price.comparedTo(a.price) : a.price.comparedTo(b.price));
        }
        return true;
      }
      case "quote":
        this.state.quotes[instrumentKey] = {
          bid: payload.bid === null ? null : arbDecimal(payload.bid, "quote bid"),
          ask: payload.ask === null ? null : arbDecimal(payload.ask, "quote ask"),
          sourceEventId: event.id,
        };
        return true;
      default:
        return false;
    }
  }

  private snapshotLevels(levels: readonly BookLevel[], sourceEventId: string, previous: EngineBookLevel[] | undefined): EngineBookLevel[] {
    if (this.bookLiquidityFraction === undefined) {
      return levels.map((level) => {
        const quantity = arbDecimal(level.quantity, "book quantity");
        return { price: arbDecimal(level.price, "book price"), quantity, observedQuantity: quantity, sourceEventId };
      });
    }
    const previousByPrice = new Map<string, EngineBookLevel>();
    for (const level of previous ?? []) previousByPrice.set(level.price.toString(), level);
    const nextByPrice = new Map<string, EngineBookLevel>();
    for (const level of levels) {
      const observedQuantity = arbDecimal(level.quantity, "book quantity");
      const price = arbDecimal(level.price, "book price");
      const key = price.toString();
      const quantity = this.availableBookQuantity(observedQuantity, previousByPrice.get(key));
      // Each price row is an absolute observation, so repeated prices cannot stack.
      nextByPrice.set(key, { price, quantity, observedQuantity, sourceEventId });
    }
    return [...nextByPrice.values()];
  }

  private availableBookQuantity(observedQuantity: Decimal, previous?: EngineBookLevel): Decimal {
    const fraction = this.bookLiquidityFraction;
    if (!previous) return fraction?.times(observedQuantity) ?? observedQuantity;
    if (fraction !== undefined && observedQuantity.eq(previous.observedQuantity)) return previous.quantity;
    // Absolute updates only add capacity for newly observed depth. Keep fractional
    // capacity until matching rounds the fill down to the instrument's lot step.
    const change = observedQuantity.minus(previous.observedQuantity);
    return D.max(ZERO, previous.quantity.plus(fraction?.times(change) ?? change));
  }

  private marketPrice(instrumentKey: string): Decimal {
    const book = this.state.books[instrumentKey];
    if (book && book.bids.length && book.asks.length) return book.bids[0]!.price.plus(book.asks[0]!.price).div(2);
    const mark = this.state.marks[instrumentKey];
    if (mark) return mark;
    return ZERO;
  }

  private valuationMark(instrumentKey: string): Decimal | undefined {
    return this.state.marks[instrumentKey] ?? this.state.indices[instrumentKey];
  }

  private matchLiveOrders(at: number, updatedInstrument?: string): void {
    for (const order of this.state.orders) {
      const working = order.status === "pending" || order.status === "partially-filled";
      if (!working || at < order.liveAt) continue;
      if (!order.activated) {
        order.activated = true;
        if (order.limitPrice !== null) {
          const book = this.state.books[order.instrumentKey];
          if (book && this.state.spec.execution.queueModel === "queue-position") {
            const levels = order.side === "buy" ? book.bids : book.asks;
            const level = levels.find((entry) => entry.price.eq(order.limitPrice!));
            order.queueAhead = (this.bookLiquidityFraction === undefined ? level?.quantity : level?.observedQuantity) ?? ZERO;
          }
          if (order.postOnly && this.crossesMarket(order)) {
            order.status = "rejected";
            this.exposureDirty = true;
            order.reasons.push("POST_ONLY_WOULD_CROSS");
            this.releaseReserve(order);
            continue;
          }
        }
      } else if (order.instrumentKey !== updatedInstrument) continue;
      if (!order.postOnly) this.aggress(order, at);
    }
  }

  private crossesMarket(order: WorkingOrder): boolean {
    const book = this.state.books[order.instrumentKey];
    if (book) {
      const levels = order.side === "buy" ? book.asks : book.bids;
      return levels.some((level) => (this.bookLiquidityFraction === undefined ? level.quantity : level.observedQuantity).gt(0)
        && this.withinLimit(order, level.price));
    }
    const price = this.quotePrice(order);
    return price !== null && this.withinLimit(order, price);
  }

  private quotePrice(order: WorkingOrder): Decimal | null {
    const quote = this.state.quotes[order.instrumentKey];
    return (order.side === "buy" ? quote?.ask : quote?.bid) ?? null;
  }

  private withinLimit(order: WorkingOrder, price: Decimal): boolean {
    return order.limitPrice === null || (order.side === "buy" ? price.lte(order.limitPrice) : price.gte(order.limitPrice));
  }

  /** Marketable orders share the displayed quantity at each book price. */
  private aggress(order: WorkingOrder, at: number): void {
    const book = this.state.books[order.instrumentKey];
    if (!book) {
      if (this.bookLiquidityFraction !== undefined) return;
      const quote = this.state.quotes[order.instrumentKey];
      const price = order.side === "buy" ? quote?.ask : quote?.bid;
      // Quote-only research models market orders without a recorded size.
      if (quote && price != null && order.limitPrice === null) {
        const filled = this.execute(order, price, order.quantity.minus(order.filled), at, "taker", "quote", quote.sourceEventId);
        if (filled.gt(0)) this.state.breaches.add(`QUOTE_ONLY_FILL:${order.instrumentKey}`);
      }
      return;
    }
    const levels = order.side === "buy" ? book.asks : book.bids;
    for (const level of levels) {
      if (!this.withinLimit(order, level.price)) break;
      if (level.quantity.lte(0)) continue;
      const filled = this.execute(order, level.price, level.quantity, at, "taker", "book", level.sourceEventId);
      level.quantity = level.quantity.minus(filled);
      if (order.status === "filled" || order.status === "rejected") break;
    }
  }

  private matchTrade(event: MarketEvent): void {
    if (event.payload.kind !== "trade") return;
    const tradeKey = JSON.stringify([event.instrumentKey, event.payload.tradeId]);
    if (this.state.tradesSeen.has(tradeKey)) return;
    this.state.tradesSeen.add(tradeKey);
    const tradePrice = arbDecimal(event.payload.price, "trade price");
    let remaining = arbDecimal(event.payload.quantity, "trade quantity");
    const model = this.state.spec.execution;
    const depthShare = model.queueModel === "depth-share" ? remaining.times(this.depthShare) : null;
    for (const order of this.state.orders) {
      if (remaining.lte(0)) break;
      if (order.instrumentKey !== event.instrumentKey) continue;
      if (order.status !== "pending" && order.status !== "partially-filled") continue;
      const { limitPrice } = order;
      if (!order.activated || limitPrice === null || !this.withinLimit(order, tradePrice)) continue;
      if (event.payload.aggressor === order.side) continue;
      if (model.queueModel === "trade-through") {
        // A print at the order's limit may have traded against someone ahead in queue.
        if (tradePrice.eq(limitPrice)) continue;
      } else if (order.queueAhead.gt(0)) {
        const consumed = D.min(order.queueAhead, remaining);
        remaining = remaining.minus(consumed);
        // Orders at the same resting price advance past the same external liquidity.
        for (const resting of this.state.orders) {
          if (resting.instrumentKey === order.instrumentKey && resting.side === order.side && resting.limitPrice?.eq(limitPrice)) {
            resting.queueAhead = D.max(ZERO, resting.queueAhead.minus(consumed));
          }
        }
      }
      const available = depthShare === null ? remaining : D.min(depthShare, remaining);
      // The public print supplies liquidity. The resting order executes at its own limit.
      remaining = remaining.minus(this.execute(order, limitPrice, available, event.observedAt, "maker", "trade", event.id));
    }
  }

  private execute(order: WorkingOrder, price: Decimal, available: Decimal, at: number, liquidity: "maker" | "taker", reason: "book" | "trade" | "quote", sourceEventId: string): Decimal {
    let quantity = D.min(order.quantity.minus(order.filled), available);
    if (quantity.lte(0)) return ZERO;
    const account = this.account(order.account)!;
    const instrument = this.instrument(order.instrumentKey);
    const fillStep = this.fillSteps.get(order.instrumentKey)!;
    quantity = quantity.minus(quantity.mod(fillStep));
    if (quantity.lte(0)) return ZERO;
    const multiplier = this.multiplier(order.instrumentKey);
    const unitCosts = executionFillCosts(price, multiplier, this.executionRates, liquidity);
    const spot = instrument.marketType === "spot";
    if (spot && order.side === "buy") {
      const costPerUnit = unitCosts.notional.plus(unitCosts.fee);
      if (account.cash.lt(costPerUnit.times(quantity))) {
        const affordableLots = account.cash.divToInt(costPerUnit.times(fillStep));
        quantity = D.max(ZERO, affordableLots).times(fillStep);
        if (quantity.isZero()) {
          this.state.breaches.add(`INSUFFICIENT_ACCOUNT_CASH:${order.clientOrderId}`);
          if (!order.reasons.includes("INSUFFICIENT_ACCOUNT_CASH")) order.reasons.push("INSUFFICIENT_ACCOUNT_CASH");
          this.releaseReserve(order);
          if (order.filled.isZero()) {
            order.status = "rejected";
            this.exposureDirty = true;
          }
          return ZERO;
        }
      }
    }
    const fee = unitCosts.fee.times(quantity);
    const baseQuantity = quantity.times(multiplier);
    const released = order.quantity.isZero() ? ZERO : this.reservedFor(order).times(quantity.div(order.quantity));
    account.reserved = Decimal.max(ZERO, account.reserved.minus(released));
    const signed = order.side === "buy" ? quantity : quantity.negated();
    const position = account.positions.get(order.instrumentKey) ?? {
      instrumentKey: order.instrumentKey, underlying: instrument.underlying, quantity: ZERO,
      multiplier, settlement: instrument.settlementCurrency, marketType: instrument.marketType, averageEntry: price,
    };
    const before = position.quantity;
    const after = before.plus(signed);
    if (spot) account.cash = account.cash.minus(signed.times(unitCosts.notional));
    // Realized PnL only for the portion that closes existing exposure; a flip realizes
    // the whole prior position and re-bases the remainder at this fill's price.
    const closingQuantity = before.isZero() || before.gt(0) === signed.gt(0) ? ZERO : D.min(before.abs(), quantity);
    if (closingQuantity.gt(0)) {
      const closedBase = closingQuantity.times(multiplier).times(before.gt(0) ? 1 : -1);
      const realized = price.minus(position.averageEntry).times(closedBase);
      account.realized = account.realized.plus(realized);
      if (!spot) account.cash = account.cash.plus(realized);
    }
    if (after.isZero()) {
      position.averageEntry = ZERO;
    } else if (before.isZero() || before.gt(0) !== after.gt(0)) {
      position.averageEntry = price;
    } else if (closingQuantity.isZero()) {
      position.averageEntry = position.averageEntry.times(before.abs()).plus(price.times(quantity)).div(after.abs());
    }
    position.quantity = after;
    account.cash = account.cash.minus(fee);
    account.fees = account.fees.plus(fee);
    order.fees = order.fees.plus(fee);
    order.filled = order.filled.plus(quantity);
    order.status = order.filled.eq(order.quantity) ? "filled" : "partially-filled";
    if (order.filled.eq(order.quantity)) this.releaseReserve(order);
    if (after.isZero()) account.positions.delete(order.instrumentKey);
    else account.positions.set(order.instrumentKey, position);
    this.funding.get(order.instrumentKey)?.recordPosition(account.id, at, after.times(position.multiplier));
    this.exposureDirty = true;
    // A fill that lands after a cancel request but before its effective time is a
    // genuine late report: keep it and count it instead of discarding the fill.
    if (order.cancelRequestedAt !== null && (order.cancelAt === null || at < order.cancelAt)) order.lateReports += 1;
    this.state.fills.push({
      clientOrderId: order.clientOrderId, instrumentKey: order.instrumentKey, account: order.account,
      side: order.side, price: arbString(price), quantity: arbString(quantity), fee: arbString(fee),
      liquidity, at, reason, sourceEventId,
    });
    for (const horizonMs of MARKOUT_HORIZONS_MS) {
      this.state.pendingMarkouts.push({ instrumentKey: order.instrumentKey, at, side: order.side, price, baseQuantity, horizonMs });
    }
    return quantity;
  }

  private reservedFor(order: WorkingOrder): Decimal {
    const price = order.limitPrice ?? this.state.marks[order.instrumentKey] ?? ZERO;
    return price.times(order.quantity).times(this.multiplier(order.instrumentKey));
  }

  private releaseReserve(order: WorkingOrder): void {
    const account = this.account(order.account);
    if (!account) return;
    account.reserved = Decimal.max(ZERO, account.reserved.minus(this.reservedFor(order)));
  }

  private expireCancels(at: number): void {
    for (const order of this.state.orders) {
      if (order.cancelAt === null || at < order.cancelAt) continue;
      if (order.status !== "pending" && order.status !== "partially-filled") continue;
      order.status = "cancelled";
      this.exposureDirty = true;
      order.reasons.push("CANCELLED_AFTER_DELAY");
      this.releaseReserve(order);
    }
  }

  /** Remediate an incomplete basket under the policy declared before the run. */
  remediate(at: number): void {
    const policy = this.state.spec.basket.policy;
    for (const order of [...this.state.orders]) {
      if (order.remediation || order.status !== "rejected" && order.status !== "cancelled") continue;
      const remaining = order.quantity.minus(order.filled);
      if (remaining.lte(0)) continue;
      this.state.breaches.add(`INCOMPLETE_LEG:${order.clientOrderId}`);
      if (policy.failurePolicy === "hold-and-flag") continue;
      const limit = this.remediationPriceLimit;
      const closeSide: "buy" | "sell" = policy.failurePolicy === "unwind-unhedged"
        ? order.side === "buy" ? "sell" : "buy"
        : order.side;
      const quantity = policy.failurePolicy === "unwind-unhedged" ? order.filled : remaining;
      if (quantity.lte(0)) continue;
      this.state.orders.push({
        clientOrderId: `${order.clientOrderId}:${policy.failurePolicy === "unwind-unhedged" ? "unwind" : "remediate"}`,
        account: order.account, instrumentKey: order.instrumentKey, side: closeSide, limitPrice: limit,
        quantity, filled: ZERO, postOnly: false, liveAt: at + this.state.spec.execution.orderDelayMs,
        cancelRequestedAt: null, cancelAt: null, status: "pending",
        reasons: [policy.failurePolicy === "unwind-unhedged" ? "UNWIND" : "REMEDIATION"],
        fees: ZERO, lateReports: 0, queueAhead: ZERO, activated: false, remediation: true,
      });
      this.exposureDirty = true;
    }
    this.refreshExposure(at);
  }

  private calculateExposure(): Map<string, Exposure> {
    const byUnderlying = new Map<string, Exposure>();
    const exposureFor = (underlying: string): Exposure => {
      let exposure = byUnderlying.get(underlying);
      if (exposure === undefined) {
        exposure = { net: ZERO, gross: ZERO, buys: ZERO, sells: ZERO };
        byUnderlying.set(underlying, exposure);
      }
      return exposure;
    };
    for (const account of this.state.accounts) {
      for (const position of account.positions.values()) {
        const exposure = exposureFor(position.underlying);
        const baseQuantity = position.quantity.times(position.multiplier);
        exposure.net = exposure.net.plus(baseQuantity);
        exposure.gross = exposure.gross.plus(baseQuantity.abs());
      }
    }
    for (const order of this.state.orders) {
      if (order.status !== "pending" && order.status !== "partially-filled") continue;
      const exposure = exposureFor(this.instrument(order.instrumentKey).underlying);
      const remaining = order.quantity.minus(order.filled).times(this.multiplier(order.instrumentKey));
      if (order.side === "buy") exposure.buys = exposure.buys.plus(remaining);
      else exposure.sells = exposure.sells.plus(remaining);
    }
    return byUnderlying;
  }

  private refreshExposure(at: number): void {
    if (this.exposureDirty) {
      const byUnderlying = this.calculateExposure();
      let maximum = ZERO;
      const countPending = this.state.spec.basket.policy.countPendingExposure;
      for (const [underlying, exposure] of byUnderlying) {
        let risk = this.underlyingRisk.get(underlying);
        if (risk === undefined) {
          risk = { maxGrossExposure: ZERO, maxUnhedgedExposure: ZERO, maxPotentialExposure: ZERO, nakedTimeMs: 0, unhedgedSince: null, lastFlatAt: null };
          this.underlyingRisk.set(underlying, risk);
        }
        const unhedged = exposure.net.abs();
        const potential = D.max(exposure.net.plus(exposure.buys).abs(), exposure.net.minus(exposure.sells).abs());
        risk.maxGrossExposure = D.max(risk.maxGrossExposure, exposure.gross);
        risk.maxUnhedgedExposure = D.max(risk.maxUnhedgedExposure, unhedged);
        risk.maxPotentialExposure = D.max(risk.maxPotentialExposure, potential);
        this.state.maxUnhedgedExposure = D.max(this.state.maxUnhedgedExposure, unhedged);
        maximum = D.max(maximum, countPending ? potential : unhedged);
        if (!unhedged.isZero()) {
          // A flat intermediate state within the same timestamp does not interrupt exposure.
          if (!this.activeNaked.has(risk) && risk.lastFlatAt !== at) risk.unhedgedSince = at;
          this.activeNaked.add(risk);
        }
      }
      for (const [underlying, risk] of this.underlyingRisk) {
        if (this.activeNaked.has(risk) && (byUnderlying.get(underlying)?.net ?? ZERO).isZero()) {
          this.advanceNakedTime(risk, at);
          risk.lastFlatAt = at;
          this.activeNaked.delete(risk);
        }
      }
      if (maximum.gt(this.exposureLimit)) this.state.breaches.add(`EXPOSURE_LIMIT:${arbString(maximum)}`);
      this.exposureDirty = false;
    }
    for (const risk of this.activeNaked) this.advanceNakedTime(risk, at);
  }

  private advanceNakedTime(risk: UnderlyingRisk, at: number): void {
    const naked = at - risk.unhedgedSince!;
    risk.nakedTimeMs = Math.max(risk.nakedTimeMs, naked);
    this.state.maxNakedTimeMs = Math.max(this.state.maxNakedTimeMs, naked);
    if (naked > this.state.spec.basket.policy.maxNakedTimeMs) this.state.breaches.add(`NAKED_TIME_LIMIT:${naked}`);
  }

  private exposureByUnderlying(): NonNullable<RunReport["risk"]["exposureByUnderlying"]> {
    return Object.fromEntries([...this.underlyingRisk].map(([underlying, risk]) => [underlying, {
      maxGrossExposure: arbString(risk.maxGrossExposure), maxUnhedgedExposure: arbString(risk.maxUnhedgedExposure),
      maxPotentialExposure: arbString(risk.maxPotentialExposure), nakedTimeMs: risk.nakedTimeMs,
    }]));
  }

  private applyFunding(event: MarketEvent): void {
    const { instrumentKey, observedAt, payload } = event;
    if (payload.kind !== "funding-settlement") return;
    const journal = this.funding.get(instrumentKey);
    if (!journal) return;
    const { settlementTime } = payload;
    const key = `${instrumentKey}:${settlementTime}`;
    if (journal.settled.has(settlementTime)) {
      this.state.breaches.add(`DUPLICATE_FUNDING_SETTLEMENT:${key}`);
      return;
    }
    if (!Number.isSafeInteger(settlementTime) || settlementTime < 0 || settlementTime > observedAt) {
      journal.problems.set(settlementTime, { state: "invalid", detail: `invalid funding settlement time for ${key}` });
      this.state.breaches.add(`INVALID_FUNDING_SETTLEMENT_TIME:${key}`);
      return;
    }
    if (settlementTime < this.state.spec.sample.startAt) return;
    if (payload.currency !== this.instrument(instrumentKey).settlementCurrency) {
      journal.problems.set(settlementTime, { state: "invalid", detail: `funding settlement currency mismatch for ${key}` });
      this.state.breaches.add(`FUNDING_CURRENCY_MISMATCH:${key}`);
      return;
    }
    const rate = arbDecimal(payload.rate, "funding rate");
    if (!rate.isZero()) {
      const mark = journal.priceAt(settlementTime);
      for (const account of this.state.accounts) {
        const baseQuantity = journal.positionBefore(account.id, settlementTime);
        if (baseQuantity.isZero()) continue;
        if (mark === undefined) {
          journal.problems.set(settlementTime, { state: "missing", detail: `mark or index visible at funding settlement for ${key}` });
          this.state.breaches.add(`MISSING_FUNDING_PRICE:${key}`);
          return;
        }
        // A positive rate charges longs and credits shorts at the settled notional.
        const signed = baseQuantity.times(mark).times(rate).negated();
        account.cash = account.cash.plus(signed);
        account.funding = account.funding.plus(signed);
      }
    }
    journal.problems.delete(settlementTime);
    journal.settled.add(settlementTime);
    this.state.fundingApplied.add(key);
  }

  private applyRuleChange(event: MarketEvent): void {
    if (event.payload.kind !== "rule-change") return;
    const instrument = this.instruments[event.payload.specKey];
    if (!instrument?.conversion) {
      this.state.breaches.add(`UNMODELLED_RULE_CHANGE:${event.payload.specKey}`);
      return;
    }
    const ratio = arbDecimal(instrument.conversion.ratio, "conversion ratio");
    if (ratio.lte(0)) throw new ArbitrageValidationError("A conversion ratio must be positive.");
    for (const account of this.state.accounts) {
      const position = account.positions.get(instrument.key);
      if (!position) continue;
      // A split/rebase restates units; the economic position is unchanged.
      const quantity = position.quantity.div(ratio);
      if (!quantity.eq(position.quantity)) {
        this.exposureDirty = true;
        position.quantity = quantity;
        this.funding.get(instrument.key)?.recordPosition(account.id, event.observedAt, quantity.times(position.multiplier));
      }
      position.averageEntry = position.averageEntry.times(ratio);
    }
  }

  private applySettlement(event: MarketEvent): void {
    if (event.payload.kind !== "official-settlement") return;
    const key = JSON.stringify([event.instrumentKey, event.observedAt, event.payload.currency]);
    if (this.state.settlementApplied.has(key)) return;
    this.state.settlementApplied.add(key);
    const price = arbDecimal(event.payload.price, "settlement price");
    for (const account of this.state.accounts) {
      const position = account.positions.get(event.instrumentKey);
      if (!position || position.quantity.isZero() || position.settlement !== event.payload.currency) continue;
      const baseQuantity = position.quantity.times(position.multiplier);
      const realized = price.minus(position.averageEntry).times(baseQuantity);
      const cash = position.marketType === "spot" ? price.times(baseQuantity) : realized;
      account.cash = account.cash.plus(cash);
      account.realized = account.realized.plus(realized);
      account.positions.delete(event.instrumentKey);
      this.funding.get(event.instrumentKey)?.recordPosition(account.id, event.observedAt, ZERO);
      this.exposureDirty = true;
    }
  }

  private matureMarkouts(at: number, includeBoundary = true): void {
    const { pendingMarkouts } = this.state;
    let retained = 0;
    for (const pending of pendingMarkouts) {
      const maturesAt = pending.at + pending.horizonMs;
      if (at < maturesAt || at === maturesAt && !includeBoundary) {
        pendingMarkouts[retained++] = pending;
        continue;
      }
      const mark = this.valuationMark(pending.instrumentKey);
      if (!mark) continue;
      const direction = pending.side === "buy" ? 1 : -1;
      // Diagnostic only. It is reported separately and never added to net PnL.
      this.state.markoutSamples.push({
        instrumentKey: pending.instrumentKey, at: pending.at, horizonMs: pending.horizonMs,
        markout: arbString(mark.minus(pending.price).times(direction).times(pending.baseQuantity)), matured: true,
      });
    }
    pendingMarkouts.length = retained;
  }

  /** Finish the run under the declared terminal policy, then report. */
  finish(at: number): RunReport {
    this.remediate(at);
    this.matureMarkouts(at);
    if (this.state.spec.terminalPolicy === "close-at-last-event") this.closeOpenPositions(at);
    for (const account of this.state.accounts) account.reserved = ZERO;
    this.refreshExposure(at);
    return this.report(at);
  }

  private closeOpenPositions(at: number): void {
    for (const account of this.state.accounts) {
      for (const position of [...account.positions.values()]) {
        if (position.quantity.isZero()) continue;
        const mark = this.state.marks[position.instrumentKey];
        if (!mark) { this.state.breaches.add(`MISSING_MARK_FOR_TERMINAL_CLOSE:${position.instrumentKey}`); continue; }
        const side: "buy" | "sell" = position.quantity.gt(0) ? "sell" : "buy";
        const quantity = position.quantity.abs();
        const costs = executionFillCosts(mark, quantity.times(position.multiplier), this.executionRates, "taker");
        const direction = position.quantity.gt(0) ? 1 : -1;
        const realized = mark.minus(position.averageEntry).times(quantity).times(position.multiplier).times(direction);
        account.realized = account.realized.plus(realized);
        if (position.marketType === "spot") account.cash = account.cash.plus(side === "sell" ? costs.notional : costs.notional.negated());
        else account.cash = account.cash.plus(realized);
        account.cash = account.cash.minus(costs.fee);
        account.fees = account.fees.plus(costs.fee);
        // The modelled terminal close is an explicit taker fill at the last mark.
        this.state.breaches.add(`MODELLED_TERMINAL_CLOSE:${position.instrumentKey}`);
        const sourceEventId = this.markEventIds.get(position.instrumentKey);
        this.state.fills.push({
          clientOrderId: `terminal:${position.instrumentKey}:${account.account}`, instrumentKey: position.instrumentKey,
          account: account.account, side, price: arbString(mark), quantity: arbString(quantity),
          fee: arbString(costs.fee), liquidity: "taker", at, reason: "remediation",
          ...(sourceEventId === undefined ? {} : { sourceEventId }),
        });
        account.positions.delete(position.instrumentKey);
        this.funding.get(position.instrumentKey)?.recordPosition(account.id, at, ZERO);
        this.exposureDirty = true;
      }
    }
  }

  report(at: number): RunReport {
    const spec = this.state.spec;
    const accounts = this.state.accounts.map((account): AccountLedger => {
      const positions = [...account.positions.values()].map((position) => ({
        instrumentKey: position.instrumentKey,
        underlying: position.underlying,
        quantity: arbString(position.quantity),
        baseEquivalent: arbString(position.quantity.times(position.multiplier)),
      }));
      const riskState = account.margin === null
        ? "normal"
        : account.margin.provided.lt(account.margin.required) ? "margin-shortfall"
        : account.margin.provided.lt(account.margin.required.times("1.2")) ? "margin-warning" : "normal";
      return {
        id: account.id, venue: account.venue, account: account.account, currency: account.currency,
        cash: arbString(account.cash), reserved: arbString(account.reserved), realized: arbString(account.realized),
        fees: arbString(account.fees), funding: arbString(account.funding), borrowFees: arbString(account.borrowFees),
        positions,
        margin: account.margin === null ? null : {
          currency: account.currency, balance: arbString(account.margin.provided),
          required: arbString(account.margin.required), sufficient: account.margin.provided.gte(account.margin.required),
        },
        riskState,
      };
    });
    const exposure = new Map<string, Decimal>();
    const missingSettlements = new Set<string>();
    // Equity change and price PnL are different sums. Spot inventory contributes its
    // marked value (its cost already left cash); a derivative contributes only its
    // unrealized PnL, because no cash bought the notional.
    let cashDelta = ZERO, spotValue = ZERO, derivativeUnrealized = ZERO, pricePnl = ZERO;
    let fees = ZERO, funding = ZERO, borrowFees = ZERO, realized = ZERO, slippage = ZERO;
    for (const account of this.state.accounts) {
      const initial = arbDecimal(spec.capital.find((entry) => entry.account === account.account)!.amount, "initial capital");
      cashDelta = cashDelta.plus(account.cash.minus(initial));
      fees = fees.plus(account.fees);
      funding = funding.plus(account.funding);
      borrowFees = borrowFees.plus(account.borrowFees);
      realized = realized.plus(account.realized);
      for (const position of account.positions.values()) {
        if (spec.terminalPolicy === "official-settlement") missingSettlements.add(position.instrumentKey);
        const current = exposure.get(position.underlying) ?? ZERO;
        exposure.set(position.underlying, current.plus(position.quantity.times(position.multiplier)));
        const mark = this.valuationMark(position.instrumentKey);
        if (!mark) continue;
        const marked = mark.minus(position.averageEntry).times(position.quantity).times(position.multiplier);
        pricePnl = pricePnl.plus(marked);
        if (position.marketType === "spot") spotValue = spotValue.plus(mark.times(position.quantity).times(position.multiplier));
        else derivativeUnrealized = derivativeUnrealized.plus(marked);
      }
    }
    for (const fill of this.state.fills) {
      if (fill.liquidity !== "taker") continue;
      slippage = slippage.plus(arbDecimal(fill.price, "price").times(arbDecimal(fill.quantity, "quantity")).times(this.executionRates.slippageRate));
    }
    const residual: Record<string, string> = {};
    for (const [underlying, value] of exposure) residual[underlying] = arbString(value);
    const currencies = [...new Set(this.state.accounts.map((account) => account.currency))];
    const legs = spec.basket.legs.map((leg): LegExecutionReport => {
      const order = this.state.orders.find((entry) => entry.clientOrderId === leg.clientOrderId)!;
      return {
        clientOrderId: leg.clientOrderId, instrumentKey: leg.instrumentKey,
        requested: arbString(order.quantity), filled: arbString(order.filled),
        remaining: arbString(order.quantity.minus(order.filled)),
        status: order.status, fees: arbString(order.fees), reasons: [...order.reasons], lateReports: order.lateReports,
      };
    });
    const positionValueDelta = spotValue.plus(derivativeUnrealized);
    const totalPricePnl = realized.plus(pricePnl);
    // An open position without an observed mark or index cannot be valued. Treating it as zero
    // would manufacture a PnL, so the report stays unreconciled and names the gap.
    const unmarked = [...this.state.accounts.flatMap((account) => [...account.positions.values()])]
      .filter((position) => !position.quantity.isZero() && this.valuationMark(position.instrumentKey) === undefined)
      .map((position) => position.instrumentKey);
    // A single settlement currency is known even when a position cannot be marked; the
    // two gaps are reported separately so a reader can tell them apart.
    const currencyKnown = currencies.length === 1;
    const pnl: PnlReconciliation = currencyKnown && unmarked.length === 0
      ? this.reconcile(currencies[0]!, cashDelta, positionValueDelta, totalPricePnl, fees, funding, borrowFees)
      : {
          currency: currencyKnown ? currencies[0]! : null, netPnl: null, pricePnl: arbString(totalPricePnl), fees: arbString(fees),
          funding: arbString(funding), borrowFees: arbString(borrowFees), cashDelta: arbString(cashDelta),
          positionValueDelta: arbString(positionValueDelta), reconciled: false, comparable: false,
          note: unmarked.length > 0
            ? `Open position without an observed mark or index: ${unmarked.join(", ")}. Net PnL is not computed rather than assuming zero.`
            : "Multiple settlement currencies without an FX input: native-currency reports only, and no unified PnL.",
        };
    const fundingEvidence = this.fundingEvidence(at);
    const falsification = spec.falsification.map((condition) => {
      const observed = condition.metric === "netPnl" ? pnl.netPnl
        : condition.metric === "fundingPnl" ? fundingEvidence.state === "observed" && currencyKnown ? arbString(funding) : null
        : condition.metric === "maxUnhedgedExposure" ? arbString(this.state.maxUnhedgedExposure)
        : condition.metric === "nakedTimeMs" ? String(this.state.maxNakedTimeMs)
        : pnl.netPnl === null ? null : arbString(arbDecimal(pnl.netPnl, "net pnl").div(arbDecimal(spec.capital[0]!.amount, "capital")));
      if (observed === null) {
        const invalid = condition.metric === "fundingPnl" && fundingEvidence.state === "invalid";
        if (invalid) return { code: condition.code, triggered: false, observed: null, state: "invalid" as const, detail: "A recorded funding settlement is invalid." };
        return { code: condition.code, triggered: false, observed: null, state: "missing" as const, detail: "The metric cannot be computed from the available evidence; it is not treated as zero." };
      }
      const left = arbDecimal(observed, "observed");
      const right = arbDecimal(condition.threshold, "threshold");
      const triggered = condition.comparator === ">" ? left.gt(right)
        : condition.comparator === ">=" ? left.gte(right)
        : condition.comparator === "<" ? left.lt(right)
        : left.lte(right);
      return { code: condition.code, triggered, observed, state: "observed" as const, detail: triggered ? "Falsification condition met; the hypothesis is not supported." : "Condition not met." };
    });
    const provenance = [...this.state.provenance].sort();
    const awaitingSettlement = missingSettlements.size > 0;
    const breaches = [...this.state.breaches];
    const unavailable = this.unavailableInputs(fundingEvidence.unavailable);
    for (const instrumentKey of missingSettlements) {
      breaches.push(`MISSING_OFFICIAL_SETTLEMENT:${instrumentKey}`);
      unavailable.push(`official settlement for ${instrumentKey}`);
    }
    const evidenceState = this.evidenceState(fundingEvidence.state);
    const report: RunReport = {
      runId: spec.specId,
      specId: spec.specId,
      outcomeId: "",
      status: awaitingSettlement ? "awaiting-settlement" : "completed",
      legs,
      accounts,
      residualExposure: residual,
      fundingEvents: this.state.fundingApplied.size,
      pnl,
      markout: [...this.state.markoutSamples],
      risk: {
        maxUnhedgedExposure: arbString(this.state.maxUnhedgedExposure), nakedTimeMs: this.state.maxNakedTimeMs,
        exposureByUnderlying: this.exposureByUnderlying(), breaches: breaches.sort(),
      },
      costs: { fees: arbString(fees), slippage: arbString(slippage), funding: arbString(funding), borrow: arbString(borrowFees) },
      evidence: { provenance, state: awaitingSettlement && evidenceState !== "invalid" ? "missing" : evidenceState, funding: fundingEvidence.state, unavailable },
      falsification,
      createdAt: new Date(at).toISOString(),
    };
    // The outcome identity binds the whole report except its own ID and the
    // publication timestamp, so a replay can prove it produced the same run.
    report.outcomeId = canonicalJson(["arbitrage-run-1", spec.specId, { ...report, outcomeId: "", createdAt: "" }]);
    return report;
  }

  private reconcile(currency: string, cashDelta: Decimal, positionValueDelta: Decimal, pricePnl: Decimal, fees: Decimal, funding: Decimal, borrowFees: Decimal): PnlReconciliation {
    const net = cashDelta.plus(positionValueDelta);
    const expected = pricePnl.minus(fees).plus(funding).minus(borrowFees);
    const netPnl = arbString(net);
    const reconciled = netPnl === arbString(expected);
    return {
      currency, netPnl, pricePnl: arbString(pricePnl), fees: arbString(fees),
      funding: arbString(funding), borrowFees: arbString(borrowFees), cashDelta: arbString(cashDelta),
      positionValueDelta: arbString(positionValueDelta), reconciled, comparable: true,
      note: reconciled ? null : "Cash and position deltas disagree with price PnL minus costs; investigate before trusting the result.",
    };
  }

  private fundingEvidence(at: number): { state: EvidenceState | "not-applicable"; unavailable: string[] } {
    const unavailable: string[] = [];
    let invalid = false;
    for (const [instrumentKey, journal] of this.funding) {
      for (const problem of journal.problems.values()) {
        unavailable.push(problem.detail);
        if (problem.state === "invalid") invalid = true;
      }
      if (!journal.hasHeldPosition) continue;
      const schedule = this.instrument(instrumentKey).funding?.settlements;
      if (schedule == null) {
        // Without a recorded schedule only instrument-level coverage can be checked.
        if (journal.settled.size === 0) unavailable.push(`funding settlements for ${instrumentKey}`);
        continue;
      }
      for (const time of schedule) {
        if (time >= this.state.spec.sample.startAt && time <= at && !journal.settled.has(time)
          && !journal.problems.has(time) && journal.hasPositionBefore(time)) {
          unavailable.push(`funding settlement for ${instrumentKey}:${time}`);
        }
      }
    }
    const state = invalid ? "invalid" : unavailable.length ? "missing" : this.state.fundingApplied.size ? "observed" : "not-applicable";
    return { state, unavailable: unavailable.length ? ["funding settlements", ...unavailable] : unavailable };
  }

  private evidenceState(funding: EvidenceState | "not-applicable"): EvidenceState {
    const { instruments, fx, depth } = this.state.spec.evidence;
    const states = [instruments, funding, fx, depth];
    if (states.includes("invalid")) return "invalid";
    if (states.includes("missing")) return "missing";
    if (states.includes("assumed")) return "assumed";
    return "observed";
  }

  private unavailableInputs(funding: string[]): string[] {
    const spec = this.state.spec;
    const missing = [...funding];
    if (spec.evidence.fx === "missing") missing.push("FX rates");
    if (spec.evidence.depth === "missing") missing.push("order-book depth");
    if (spec.evidence.instruments !== "observed") missing.push("confirmed instrument rules");
    if (this.manifest) {
      if (!this.manifest.coverage.hasDepth) missing.push("recorded depth");
    }
    return missing;
  }

  /** Serialize resumable state: a checkpoint restores to this exact prefix. */
  checkpoint(fillHistory?: { count: number; sha256: string }): RunCheckpoint {
    const accounts = this.state.accounts.map((account) => ({
      ...account,
      cash: arbString(account.cash), reserved: arbString(account.reserved), realized: arbString(account.realized),
      fees: arbString(account.fees), funding: arbString(account.funding), borrowFees: arbString(account.borrowFees),
      positions: [...account.positions.values()].map((position) => ({
        ...position, quantity: arbString(position.quantity), multiplier: arbString(position.multiplier), averageEntry: arbString(position.averageEntry),
      })),
      margin: account.margin === null ? null : { required: arbString(account.margin.required), provided: arbString(account.margin.provided) },
    }));
    const checkpoint: RunCheckpoint = {
      runId: this.state.spec.specId,
      specId: this.state.spec.specId,
      eventCursor: this.state.cursor >= 0 ? String(this.state.cursor) : null,
      state: canonicalJson({
        lastObservedAt: this.state.lastObservedAt,
        eventsSeen: this.state.eventsSeen,
        orders: this.state.orders.map((order) => ({
          ...order,
          quantity: arbString(order.quantity), filled: arbString(order.filled), fees: arbString(order.fees),
          queueAhead: arbString(order.queueAhead), limitPrice: order.limitPrice === null ? null : arbString(order.limitPrice),
        })),
        fills: fillHistory ?? this.state.fills,
        fundingApplied: [...this.state.fundingApplied].sort(),
        settlementApplied: [...this.state.settlementApplied].sort(),
        maxUnhedgedExposure: arbString(this.state.maxUnhedgedExposure),
        maxNakedTimeMs: this.state.maxNakedTimeMs,
        exposureByUnderlying: this.exposureByUnderlying(),
        breaches: [...this.state.breaches].sort(),
      }),
      ledger: canonicalJson({
        accounts,
        marks: Object.fromEntries(Object.entries(this.state.marks).map(([key, value]) => [key, arbString(value)])),
        indices: Object.fromEntries(Object.entries(this.state.indices).map(([key, value]) => [key, arbString(value)])),
      }),
      pendingOrders: canonicalJson(this.state.orders.filter((order) => order.status === "pending" || order.status === "partially-filled").map((order) => order.clientOrderId).sort()),
      updatedAt: new Date(this.state.lastObservedAt).toISOString(),
    };
    if (fillHistory !== undefined) checkpoint.format = 2;
    return checkpoint;
  }

  /** Deterministic replay of a prefix: identical inputs produce an identical checkpoint. */
  static replay(input: EngineInput, events: readonly MarketEvent[] = input.events): ArbitrageEngine {
    const engine = new ArbitrageEngine(input);
    engine.submitBasket(input.spec.sample.startAt);
    for (const event of events) {
      if (event.observedAt > input.spec.sample.endAt) break;
      engine.state.cursor += 1;
      engine.apply(event);
    }
    return engine;
  }
}

/** Contract counts that balance two legs by base-asset exposure rather than by count. */
export function balancedQuantities(targetUnits: string, multipliers: readonly [string, string]): { first: string; second: string; residual: string } {
  const target = arbDecimal(targetUnits, "target units");
  const scale = (multiplier: string): Decimal => target.div(arbDecimal(multiplier, "multiplier")).toDecimalPlaces(12, Decimal.ROUND_DOWN);
  const first = scale(multipliers[0]);
  const second = scale(multipliers[1]);
  const residual = first.times(arbDecimal(multipliers[0], "multiplier")).minus(second.times(arbDecimal(multipliers[1], "multiplier")));
  return { first: arbString(first), second: arbString(second), residual: arbString(residual) };
}

