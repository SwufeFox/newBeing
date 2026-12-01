import { Decimal } from "decimal.js";
import { canonicalJson } from "../canonical.js";
import { allocateFill, arbDecimal, arbString, executionCosts, ArbitrageValidationError } from "./math.js";
import type {
  AccountLedger, EventDatasetManifest, ExperimentSpec, InstrumentSpecVersion,
  LegExecutionReport, MarketEvent, MarkoutSample, PnlReconciliation, Provenance,
  RunCheckpoint, RunReport, VenueId,
} from "./types.js";

const D = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_HALF_UP });
export const ZERO = new D(0);

export const ARBITRAGE_ENGINE_VERSION = "newbeing-arbitrage/0.1.0";
export const FUNDING_MODEL = "recorded-funding-settlements/v1";
export const MATCHING_MODEL = "event-book-queue/v1";
export const NORMALIZATION_MODEL = "instrument-spec-multiplier/v1";
export const FEE_MODEL = "explicit-maker-taker/v1";

interface EngineBookLevel { price: Decimal; quantity: Decimal }
interface EngineBook { bids: EngineBookLevel[]; asks: EngineBookLevel[]; updatedAt: number }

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
  /** True once an aggressive order has been matched against the book at least once. */
  aggressed: boolean;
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
}

export interface EngineState {
  version: 1;
  spec: ExperimentSpec;
  cursor: number;
  lastObservedAt: number;
  orders: WorkingOrder[];
  accounts: EngineAccountState[];
  books: Record<string, EngineBook>;
  marks: Record<string, Decimal>;
  fills: FillRecord[];
  fundingApplied: Set<string>;
  settlementApplied: Set<string>;
  provenance: Set<Provenance>;
  unhedgedSince: number | null;
  maxUnhedgedExposure: Decimal;
  maxNakedTimeMs: number;
  breaches: Set<string>;
  markoutSamples: MarkoutSample[];
  pendingMarkouts: Array<{ instrumentKey: string; at: number; side: "buy" | "sell"; price: Decimal; quantity: Decimal; horizonMs: number }>;
  eventsSeen: number;
}

export interface EngineInput {
  spec: ExperimentSpec;
  instruments: Readonly<Record<string, InstrumentSpecVersion>>;
  events: readonly MarketEvent[];
  manifest?: EventDatasetManifest;
}

const MARKOUT_HORIZONS_MS = [30_000, 300_000, 900_000] as const;

/** Deterministic replay of recorded events. No clock, network or randomness is read;
 *  every timestamp comes from an event's `observedAt`. */
export class ArbitrageEngine {
  readonly state: EngineState;
  private readonly instruments: Readonly<Record<string, InstrumentSpecVersion>>;
  private readonly manifest: EventDatasetManifest | undefined;

  constructor(input: EngineInput) {
    this.instruments = input.instruments;
    this.manifest = input.manifest;
    const { spec } = input;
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
        cash: arbDecimal(allocation.amount, "initial capital"),
        reserved: ZERO, realized: ZERO, fees: ZERO, funding: ZERO, borrowFees: ZERO,
        positions: new Map(),
        margin: null,
      })),
      books: {},
      marks: {},
      fills: [],
      fundingApplied: new Set(),
      settlementApplied: new Set(),
      provenance: new Set(input.events.map((event) => event.provenance)),
      unhedgedSince: null,
      maxUnhedgedExposure: ZERO,
      maxNakedTimeMs: 0,
      breaches: new Set(),
      markoutSamples: [],
      pendingMarkouts: [],
      eventsSeen: 0,
    };
    this.validate();
  }

  private validate(): void {
    const { spec } = this.state;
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
    const ids = new Set<string>();
    for (const leg of spec.basket.legs) {
      if (ids.has(leg.clientOrderId)) throw new ArbitrageValidationError("Basket leg IDs must be unique.");
      ids.add(leg.clientOrderId);
      const instrument = this.instruments[leg.instrumentKey];
      if (!instrument) throw new ArbitrageValidationError(`Leg ${leg.clientOrderId} references an unknown instrument.`);
      if (instrument.venue !== this.account(leg.account)?.venue) throw new ArbitrageValidationError(`Leg ${leg.clientOrderId} trades in an account at another venue; cross-venue settlement is never assumed.`);
      const account = this.state.accounts.find((entry) => entry.account === leg.account);
      if (!account) throw new ArbitrageValidationError(`Leg ${leg.clientOrderId} trades in an account with no declared capital.`);
      if (account.currency !== instrument.settlementCurrency) throw new ArbitrageValidationError(`Account ${leg.account} holds ${account.currency} but ${instrument.key} settles in ${instrument.settlementCurrency}; no FX is assumed.`);
      if (leg.orderType === "limit" && leg.limitPrice === null) throw new ArbitrageValidationError(`Limit leg ${leg.clientOrderId} needs a limit price.`);
      if (leg.postOnly && leg.orderType !== "limit") throw new ArbitrageValidationError("Post-only requires a limit order.");
      arbDecimal(leg.quantity, "leg quantity");
      // Lot rules are part of the instrument, not the strategy: a size below the
      // venue minimum cannot be placed, so freezing it is an input error.
      const minimum = arbDecimal(instrument.minimumQuantity, "minimum quantity");
      const size = arbDecimal(leg.quantity, "leg quantity");
      if (size.lt(minimum)) throw new ArbitrageValidationError(`Leg ${leg.clientOrderId} requests ${leg.quantity} but ${instrument.key} trades in increments of at least ${instrument.minimumQuantity}.`);
      const step = arbDecimal(instrument.quantityStep, "quantity step");
      if (!step.isZero() && !size.mod(step).isZero()) throw new ArbitrageValidationError(`Leg ${leg.clientOrderId} is not a multiple of ${instrument.key}'s quantity step ${instrument.quantityStep}.`);
    }
    const currencies = new Set(spec.capital.map((allocation) => allocation.currency));
    if (currencies.size > 1 && spec.evidence.fx !== "observed") {
      throw new ArbitrageValidationError("Capital in multiple currencies requires an observed FX input; no unified result can be computed without it.");
    }
    if (spec.basket.policy.failurePolicy === "unwind-unhedged" && spec.basket.policy.remediationPriceLimit === null) {
      throw new ArbitrageValidationError("Unwind remediation requires an explicit remediation price limit.");
    }
    arbDecimal(spec.execution.makerFeeRate, "maker fee");
    arbDecimal(spec.execution.takerFeeRate, "taker fee");
    arbDecimal(spec.execution.slippageRate, "slippage");
    if (spec.sample.endAt <= spec.sample.startAt) throw new ArbitrageValidationError("Sample range must be non-empty.");
  }

  private account(id: string): EngineAccountState | undefined {
    return this.state.accounts.find((entry) => entry.account === id);
  }

  private instrument(key: string): InstrumentSpecVersion {
    const instrument = this.instruments[key];
    if (!instrument) throw new ArbitrageValidationError(`Unknown instrument ${key}.`);
    return instrument;
  }

  submitBasket(at: number): void {
    const { spec } = this.state;
    for (const leg of spec.basket.legs) {
      const instrument = this.instrument(leg.instrumentKey);
      const quantity = arbDecimal(leg.quantity, "leg quantity");
      const limitPrice = leg.limitPrice === null ? null : arbDecimal(leg.limitPrice, "limit price");
      const reference = limitPrice ?? this.marketPrice(leg.instrumentKey);
      this.state.orders.push({
        clientOrderId: leg.clientOrderId, account: leg.account, instrumentKey: leg.instrumentKey,
        side: leg.side, limitPrice, quantity, filled: ZERO, postOnly: leg.postOnly,
        liveAt: at + spec.execution.orderDelayMs, cancelRequestedAt: null, cancelAt: null,
        status: "pending", reasons: [], fees: ZERO, lateReports: 0, queueAhead: ZERO,
        aggressed: false, remediation: false,
      });
      // An unconfirmed order already commits capital in its own account, so no other
      // leg can spend it and a failed leg leaves a visible shortfall.
      if (leg.side === "buy") {
        const account = this.account(leg.account)!;
        account.reserved = account.reserved.plus(reference.times(quantity).times(arbDecimal(instrument.contractMultiplier, "multiplier")));
      }
    }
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
    this.activateOrders(event.observedAt);
    this.expireCancels(event.observedAt);
    this.matureMarkouts(event.observedAt);
    switch (event.payload.kind) {
      case "book-snapshot": {
        this.state.books[event.instrumentKey] = {
          bids: event.payload.bids.map((level) => ({ price: arbDecimal(level.price, "bid price"), quantity: arbDecimal(level.quantity, "bid quantity") })).sort((a, b) => b.price.comparedTo(a.price)),
          asks: event.payload.asks.map((level) => ({ price: arbDecimal(level.price, "ask price"), quantity: arbDecimal(level.quantity, "ask quantity") })).sort((a, b) => a.price.comparedTo(b.price)),
          updatedAt: event.observedAt,
        };
        this.matchAggressive(event.instrumentKey, event.observedAt);
        break;
      }
      case "book-delta": {
        const book = this.state.books[event.instrumentKey];
        if (!book) { this.state.breaches.add(`DELTA_WITHOUT_SNAPSHOT:${event.instrumentKey}`); break; }
        const isBid = event.payload.side === "bid";
        const side = isBid ? book.bids : book.asks;
        const price = arbDecimal(event.payload.price, "delta price");
        const quantity = arbDecimal(event.payload.quantity, "delta quantity");
        const index = side.findIndex((level) => level.price.eq(price));
        if (quantity.isZero()) { if (index >= 0) side.splice(index, 1); }
        else if (index >= 0) side[index] = { price, quantity };
        else side.push({ price, quantity });
        side.sort((a, b) => (isBid ? b.price.comparedTo(a.price) : a.price.comparedTo(b.price)));
        this.matchAggressive(event.instrumentKey, event.observedAt);
        break;
      }
      case "trade":
        this.matchTrade(event);
        break;
      case "quote":
        if (event.payload.bid !== null) this.state.marks[event.instrumentKey] = arbDecimal(event.payload.bid, "bid");
        if (event.payload.ask !== null) this.state.marks[event.instrumentKey] = arbDecimal(event.payload.ask, "ask");
        this.matchQuote(event);
        break;
      case "mark":
      case "index":
        this.state.marks[event.instrumentKey] = arbDecimal(event.payload.price, "mark");
        break;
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

  private marketPrice(instrumentKey: string): Decimal {
    const book = this.state.books[instrumentKey];
    if (book && book.bids.length && book.asks.length) return book.bids[0]!.price.plus(book.asks[0]!.price).div(2);
    const mark = this.state.marks[instrumentKey];
    if (mark) return mark;
    return ZERO;
  }

  private activateOrders(at: number): void {
    for (const order of this.state.orders) {
      if (order.status !== "pending" || at < order.liveAt) continue;
      if (order.limitPrice !== null) {
        const book = this.state.books[order.instrumentKey];
        if (book && this.state.spec.execution.queueModel === "queue-position") {
          const levels = order.side === "buy" ? book.bids : book.asks;
          const level = levels.find((entry) => entry.price.eq(order.limitPrice!));
          order.queueAhead = level ? level.quantity : ZERO;
        }
        if (order.postOnly && this.crossesMarket(order)) {
          order.status = "rejected";
          order.reasons.push("POST_ONLY_WOULD_CROSS");
          this.releaseReserve(order);
          continue;
        }
      }
      // A live order with no crossed level yet waits; a market order with a book or
      // quote takes liquidity now. Neither path invents a price.
      if (this.marketable(order)) this.aggress(order, at);
    }
  }

  /** True when the order can trade at the current book/quote: market orders always
   *  can once a price exists, limits only when the market has crossed them. */
  private marketable(order: WorkingOrder): boolean {
    if (order.limitPrice === null) return this.state.books[order.instrumentKey] !== undefined || this.state.marks[order.instrumentKey] !== undefined;
    return this.crossesMarket(order);
  }

  private crossesMarket(order: WorkingOrder): boolean {
    const book = this.state.books[order.instrumentKey];
    if (book && order.limitPrice !== null) {
      if (order.side === "buy") return book.asks.some((level) => level.price.lte(order.limitPrice!));
      return book.bids.some((level) => level.price.gte(order.limitPrice!));
    }
    const mark = this.state.marks[order.instrumentKey];
    if (!mark || order.limitPrice === null) return false;
    return order.side === "buy" ? mark.lte(order.limitPrice) : mark.gte(order.limitPrice);
  }

  /** Spot purchases are paid from their own account's cash. A shortfall blocks the
   *  fill instead of borrowing from elsewhere or letting the balance go negative. */
  private affordableSpotBuy(account: EngineAccountState, order: WorkingOrder, price: Decimal): Decimal {
    const instrument = this.instrument(order.instrumentKey);
    if (order.side !== "buy" || instrument.marketType !== "spot") return order.quantity;
    const multiplier = arbDecimal(instrument.contractMultiplier, "multiplier");
    const unitCost = price.times(multiplier).times(new D(1).plus(arbDecimal(this.state.spec.execution.takerFeeRate, "taker fee")));
    if (unitCost.lte(0)) return ZERO;
    return Decimal.max(ZERO, account.cash.div(unitCost)).toDecimalPlaces(12, Decimal.ROUND_DOWN);
  }

  /** Marketable limit orders take resting liquidity at prices that satisfy the limit. */
  private aggress(order: WorkingOrder, at: number): void {
    const book = this.state.books[order.instrumentKey];
    if (!book) {
      const mark = this.state.marks[order.instrumentKey];
      if (!mark || order.limitPrice !== null) return;
      // With no book, only a market order can transact: the last observed quote is
      // the price, and the report labels the run as quote-quality research.
      this.state.breaches.add(`QUOTE_ONLY_FILL:${order.instrumentKey}`);
      this.execute(order, mark, order.quantity.minus(order.filled), at, "taker", "quote");
      return;
    }
    const levels = order.side === "buy" ? book.asks : book.bids;
    const account = this.account(order.account)!;
    let remaining = order.quantity.minus(order.filled);
    for (const level of levels) {
      if (remaining.lte(0)) break;
      if (order.limitPrice !== null && (order.side === "buy" ? level.price.gt(order.limitPrice) : level.price.lt(order.limitPrice))) break;
      const affordable = this.affordableSpotBuy(account, order, level.price);
      const allocation = allocateFill(remaining, Decimal.min(level.quantity, affordable));
      if (allocation.filled.lte(0)) {
        // Buying an unaffordable price stops the remaining quantity here; it is not
        // funded from another account, and the shortfall is recorded.
        this.state.breaches.add(`INSUFFICIENT_ACCOUNT_CASH:${order.clientOrderId}`);
        order.reasons.push("INSUFFICIENT_ACCOUNT_CASH");
        this.releaseReserve(order);
        if (order.filled.isZero()) order.status = "rejected";
        break;
      }
      this.execute(order, level.price, allocation.filled, at, "taker", "book");
      remaining = order.quantity.minus(order.filled);
    }
  }

  private matchAggressive(instrumentKey: string, at: number): void {
    for (const order of this.state.orders) {
      if (order.instrumentKey !== instrumentKey) continue;
      if (order.status !== "pending" && order.status !== "partially-filled") continue;
      if (order.liveAt > at || order.postOnly) continue;
      if (!this.marketable(order)) continue;
      this.aggress(order, at);
    }
  }

  private matchQuote(event: MarketEvent): void {
    if (event.payload.kind !== "quote") return;
    const executable = event.payload.ask ?? event.payload.bid;
    if (executable === null) return;
    const price = arbDecimal(executable, "quote price");
    for (const order of this.state.orders) {
      if (order.instrumentKey !== event.instrumentKey) continue;
      const live = order.status === "pending" || order.status === "partially-filled";
      if (!live || order.liveAt > event.observedAt || order.postOnly) continue;
      if (order.limitPrice === null) { this.aggress(order, event.observedAt); continue; }
      const crosses = order.side === "buy" ? price.lte(order.limitPrice) : price.gte(order.limitPrice);
      if (crosses) this.aggress(order, event.observedAt);
    }
  }

  private matchTrade(event: MarketEvent): void {
    if (event.payload.kind !== "trade") return;
    const price = arbDecimal(event.payload.price, "trade price");
    const volume = arbDecimal(event.payload.quantity, "trade quantity");
    const model = this.state.spec.execution;
    for (const order of this.state.orders) {
      if (order.instrumentKey !== event.instrumentKey) continue;
      if (order.status !== "pending" && order.status !== "partially-filled") continue;
      if (order.liveAt > event.observedAt || order.limitPrice === null) continue;
      if (order.side === "buy" ? price.gt(order.limitPrice) : price.lt(order.limitPrice)) continue;
      let available = volume;
      if (model.queueModel === "trade-through") {
        // Only prints strictly better than the resting price consume it immediately;
        // a print at the order's price may have traded against someone ahead in queue.
        if (order.side === "buy" ? !price.lt(order.limitPrice) : !price.gt(order.limitPrice)) continue;
      } else if (order.queueAhead.gt(0)) {
        const consumed = Decimal.min(order.queueAhead, available);
        order.queueAhead = order.queueAhead.minus(consumed);
        available = available.minus(consumed);
        if (available.lte(0)) continue;
      }
      if (model.queueModel === "depth-share") {
        available = available.times(arbDecimal(model.depthShare ?? "0", "depth share"));
      }
      const allocation = allocateFill(order.quantity.minus(order.filled), available);
      if (allocation.filled.lte(0)) continue;
      this.execute(order, price, allocation.filled, event.observedAt, "maker", "trade");
    }
  }

  private execute(order: WorkingOrder, price: Decimal, quantity: Decimal, at: number, liquidity: "maker" | "taker", reason: "book" | "trade" | "quote" | "remediation"): void {
    if (quantity.lte(0)) return;
    const account = this.account(order.account)!;
    const instrument = this.instrument(order.instrumentKey);
    const multiplier = arbDecimal(instrument.contractMultiplier, "multiplier");
    const costs = executionCosts(price, quantity.times(multiplier), this.state.spec.execution, liquidity);
    const released = order.quantity.isZero() ? ZERO : this.reservedFor(order).times(quantity.div(order.quantity));
    account.reserved = Decimal.max(ZERO, account.reserved.minus(released));
    const signed = order.side === "buy" ? quantity : quantity.negated();
    const position = account.positions.get(order.instrumentKey) ?? {
      instrumentKey: order.instrumentKey, underlying: instrument.underlying, quantity: ZERO,
      multiplier, settlement: instrument.settlementCurrency, marketType: instrument.marketType, averageEntry: price,
    };
    const before = position.quantity;
    const after = before.plus(signed);
    const spot = position.marketType === "spot";
    if (spot) {
      account.cash = account.cash.minus(signed.times(multiplier).times(price));
    }
    // Realized PnL only for the portion that closes existing exposure; a flip realizes
    // the whole prior position and re-bases the remainder at this fill's price.
    const closingQuantity = before.isZero() ? ZERO : Decimal.min(before.abs(), quantity);
    if (closingQuantity.gt(0)) {
      const direction = before.gt(0) ? 1 : -1;
      const realized = price.minus(position.averageEntry).times(closingQuantity).times(multiplier).times(direction);
      account.realized = account.realized.plus(realized);
      if (!spot) account.cash = account.cash.plus(realized);
    }
    if (after.isZero()) {
      position.averageEntry = ZERO;
    } else if (before.gt(0) === after.gt(0)) {
      const added = after.abs().minus(before.abs());
      // Adding to a position moves the average; a partial close leaves it untouched.
      if (added.gt(0)) {
        position.averageEntry = position.averageEntry.times(before.abs()).plus(price.times(added)).div(after.abs());
      }
    } else {
      position.averageEntry = price;
    }
    position.quantity = after;
    account.cash = account.cash.minus(costs.fee);
    account.fees = account.fees.plus(costs.fee);
    order.fees = order.fees.plus(costs.fee);
    order.filled = order.filled.plus(quantity);
    order.status = order.filled.eq(order.quantity) ? "filled" : "partially-filled";
    if (order.filled.eq(order.quantity)) this.releaseReserve(order);
    if (after.isZero()) account.positions.delete(order.instrumentKey);
    else account.positions.set(order.instrumentKey, position);
    // A fill that lands after a cancel request but before its effective time is a
    // genuine late report: keep it and count it instead of discarding the fill.
    if (order.cancelRequestedAt !== null && (order.cancelAt === null || at < order.cancelAt)) order.lateReports += 1;
    this.state.fills.push({
      clientOrderId: order.clientOrderId, instrumentKey: order.instrumentKey, account: order.account,
      side: order.side, price: arbString(price), quantity: arbString(quantity), fee: arbString(costs.fee),
      liquidity, at, reason,
    });
    for (const horizonMs of MARKOUT_HORIZONS_MS) {
      this.state.pendingMarkouts.push({ instrumentKey: order.instrumentKey, at, side: order.side, price, quantity, horizonMs });
    }
  }

  private reservedFor(order: WorkingOrder): Decimal {
    const instrument = this.instrument(order.instrumentKey);
    const price = order.limitPrice ?? this.state.marks[order.instrumentKey] ?? ZERO;
    return price.times(order.quantity).times(arbDecimal(instrument.contractMultiplier, "multiplier"));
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
      const limit = policy.remediationPriceLimit === null ? null : arbDecimal(policy.remediationPriceLimit, "remediation limit");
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
        fees: ZERO, lateReports: 0, queueAhead: ZERO, aggressed: false, remediation: true,
      });
    }
  }

  private refreshExposure(at: number): void {
    let total = ZERO;
    for (const account of this.state.accounts) {
      for (const position of account.positions.values()) total = total.plus(position.quantity.times(position.multiplier).abs());
    }
    // An unconfirmed order can still become a position, so its full remaining size
    // counts against the declared exposure envelope before it fills.
    if (this.state.spec.basket.policy.countPendingExposure) {
      for (const order of this.state.orders) {
        if (order.status !== "pending" && order.status !== "partially-filled") continue;
        const multiplier = arbDecimal(this.instrument(order.instrumentKey).contractMultiplier, "multiplier");
        total = total.plus(order.quantity.minus(order.filled).times(multiplier));
      }
    }
    this.state.maxUnhedgedExposure = Decimal.max(this.state.maxUnhedgedExposure, total);
    const policy = this.state.spec.basket.policy;
    if (total.gt(arbDecimal(policy.maxUnhedgedExposure, "max unhedged exposure"))) this.state.breaches.add(`EXPOSURE_LIMIT:${arbString(total)}`);
    if (total.isZero()) {
      if (this.state.unhedgedSince !== null) {
        this.state.maxNakedTimeMs = Math.max(this.state.maxNakedTimeMs, at - this.state.unhedgedSince);
        this.state.unhedgedSince = null;
      }
      return;
    }
    if (this.state.unhedgedSince === null) this.state.unhedgedSince = at;
    const naked = at - this.state.unhedgedSince;
    this.state.maxNakedTimeMs = Math.max(this.state.maxNakedTimeMs, naked);
    if (naked > policy.maxNakedTimeMs) this.state.breaches.add(`NAKED_TIME_LIMIT:${naked}`);
  }

  private applyFunding(event: MarketEvent): void {
    if (event.payload.kind !== "funding-settlement") return;
    const key = `${event.instrumentKey}:${event.payload.settlementTime}`;
    if (this.state.fundingApplied.has(key)) return;
    this.state.fundingApplied.add(key);
    const rate = arbDecimal(event.payload.rate, "funding rate");
    for (const account of this.state.accounts) {
      const position = account.positions.get(event.instrumentKey);
      // Funding exists only for perpetual/future exposure; spot inventory pays none.
      if (!position || position.quantity.isZero() || position.marketType === "spot" || position.marketType === "option") continue;
      const mark = this.state.marks[event.instrumentKey] ?? position.averageEntry;
      // Recorded settlement only. A positive rate charges longs and credits shorts,
      // so the cash change is the negative of signed notional times the rate.
      const signed = position.quantity.times(position.multiplier).times(mark).times(rate).negated();
      account.cash = account.cash.plus(signed);
      account.funding = account.funding.plus(signed);
    }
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
      position.quantity = position.quantity.div(ratio);
      position.averageEntry = position.averageEntry.times(ratio);
    }
  }

  private applySettlement(event: MarketEvent): void {
    if (event.payload.kind !== "official-settlement") return;
    const key = `${event.instrumentKey}:${event.observedAt}`;
    if (this.state.settlementApplied.has(key)) return;
    this.state.settlementApplied.add(key);
    const price = arbDecimal(event.payload.price, "settlement price");
    for (const account of this.state.accounts) {
      const position = account.positions.get(event.instrumentKey);
      if (!position || position.quantity.isZero()) continue;
      const cash = price.times(position.quantity).times(position.multiplier);
      account.cash = account.cash.plus(cash);
      account.realized = account.realized.plus(cash);
      account.positions.delete(event.instrumentKey);
    }
  }

  private matureMarkouts(at: number): void {
    for (const pending of [...this.state.pendingMarkouts]) {
      if (at < pending.at + pending.horizonMs) continue;
      const mark = this.state.marks[pending.instrumentKey];
      const index = this.state.pendingMarkouts.indexOf(pending);
      if (index >= 0) this.state.pendingMarkouts.splice(index, 1);
      if (!mark) continue;
      const direction = pending.side === "buy" ? 1 : -1;
      // Diagnostic only. It is reported separately and never added to net PnL.
      this.state.markoutSamples.push({
        instrumentKey: pending.instrumentKey, at: pending.at, horizonMs: pending.horizonMs,
        markout: arbString(mark.minus(pending.price).times(direction).times(pending.quantity)), matured: true,
      });
    }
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
        const costs = executionCosts(mark, quantity.times(position.multiplier), this.state.spec.execution, "taker");
        const direction = position.quantity.gt(0) ? 1 : -1;
        const realized = mark.minus(position.averageEntry).times(quantity).times(position.multiplier).times(direction);
        account.realized = account.realized.plus(realized);
        if (position.marketType === "spot") account.cash = account.cash.plus(side === "sell" ? costs.notional : costs.notional.negated());
        else account.cash = account.cash.plus(realized);
        account.cash = account.cash.minus(costs.fee);
        account.fees = account.fees.plus(costs.fee);
        // The modelled terminal close is an explicit taker fill at the last mark.
        this.state.fills.push({
          clientOrderId: `terminal:${position.instrumentKey}:${account.account}`, instrumentKey: position.instrumentKey,
          account: account.account, side, price: arbString(mark), quantity: arbString(quantity),
          fee: arbString(costs.fee), liquidity: "taker", at, reason: "remediation",
        });
        account.positions.delete(position.instrumentKey);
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
        const current = exposure.get(position.underlying) ?? ZERO;
        exposure.set(position.underlying, current.plus(position.quantity.times(position.multiplier)));
        const mark = this.state.marks[position.instrumentKey];
        if (!mark) continue;
        const marked = mark.minus(position.averageEntry).times(position.quantity).times(position.multiplier);
        pricePnl = pricePnl.plus(marked);
        if (position.marketType === "spot") spotValue = spotValue.plus(mark.times(position.quantity).times(position.multiplier));
        else derivativeUnrealized = derivativeUnrealized.plus(marked);
      }
    }
    for (const fill of this.state.fills) {
      if (fill.liquidity !== "taker") continue;
      slippage = slippage.plus(arbDecimal(fill.price, "price").times(arbDecimal(fill.quantity, "quantity")).times(arbDecimal(spec.execution.slippageRate, "slippage")));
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
    // An open position without an observed mark cannot be valued. Treating it as zero
    // would manufacture a PnL, so the report stays unreconciled and names the gap.
    const unmarked = [...this.state.accounts.flatMap((account) => [...account.positions.values()])]
      .filter((position) => !position.quantity.isZero() && this.state.marks[position.instrumentKey] === undefined)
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
            ? `Open position without an observed mark: ${unmarked.join(", ")}. Net PnL is not computed rather than assuming zero.`
            : "Multiple settlement currencies without an FX input: native-currency reports only, and no unified PnL.",
        };
    const falsification = spec.falsification.map((condition) => {
      const observed = condition.metric === "netPnl" ? pnl.netPnl
        : condition.metric === "fundingPnl" ? arbString(funding)
        : condition.metric === "maxUnhedgedExposure" ? arbString(this.state.maxUnhedgedExposure)
        : condition.metric === "nakedTimeMs" ? String(this.state.maxNakedTimeMs)
        : pnl.netPnl === null ? null : arbString(arbDecimal(pnl.netPnl, "net pnl").div(arbDecimal(spec.capital[0]!.amount, "capital")));
      if (observed === null) {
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
    const report: RunReport = {
      runId: spec.specId,
      specId: spec.specId,
      outcomeId: "",
      status: "completed",
      legs,
      accounts,
      residualExposure: residual,
      fundingEvents: this.state.fundingApplied.size,
      pnl,
      markout: [...this.state.markoutSamples],
      risk: { maxUnhedgedExposure: arbString(this.state.maxUnhedgedExposure), nakedTimeMs: this.state.maxNakedTimeMs, breaches: [...this.state.breaches].sort() },
      costs: { fees: arbString(fees), slippage: arbString(slippage), funding: arbString(funding), borrow: arbString(borrowFees) },
      evidence: { provenance, state: this.evidenceState(), unavailable: this.unavailableInputs() },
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
    const reconciled = net.eq(expected);
    return {
      currency, netPnl: arbString(net), pricePnl: arbString(pricePnl), fees: arbString(fees),
      funding: arbString(funding), borrowFees: arbString(borrowFees), cashDelta: arbString(cashDelta),
      positionValueDelta: arbString(positionValueDelta), reconciled, comparable: true,
      note: reconciled ? null : "Cash and position deltas disagree with price PnL minus costs; investigate before trusting the result.",
    };
  }

  private evidenceState(): "observed" | "assumed" | "missing" | "invalid" {
    const states = [this.state.spec.evidence.instruments, this.state.spec.evidence.funding, this.state.spec.evidence.fx, this.state.spec.evidence.depth];
    if (states.includes("invalid")) return "invalid";
    if (states.includes("missing")) return "missing";
    if (states.includes("assumed")) return "assumed";
    return "observed";
  }

  private unavailableInputs(): string[] {
    const spec = this.state.spec;
    const missing: string[] = [];
    if (spec.evidence.funding === "missing") missing.push("funding settlements");
    if (spec.evidence.fx === "missing") missing.push("FX rates");
    if (spec.evidence.depth === "missing") missing.push("order-book depth");
    if (spec.evidence.instruments !== "observed") missing.push("confirmed instrument rules");
    if (this.manifest) {
      if (!this.manifest.coverage.hasDepth) missing.push("recorded depth");
      if (this.manifest.coverage.fundingSettlements === 0) missing.push("funding event history");
    }
    return missing;
  }

  /** Serialize resumable state: a checkpoint restores to this exact prefix. */
  checkpoint(): RunCheckpoint {
    const accounts = this.state.accounts.map((account) => ({
      ...account,
      cash: arbString(account.cash), reserved: arbString(account.reserved), realized: arbString(account.realized),
      fees: arbString(account.fees), funding: arbString(account.funding), borrowFees: arbString(account.borrowFees),
      positions: [...account.positions.values()].map((position) => ({
        ...position, quantity: arbString(position.quantity), multiplier: arbString(position.multiplier), averageEntry: arbString(position.averageEntry),
      })),
      margin: account.margin === null ? null : { required: arbString(account.margin.required), provided: arbString(account.margin.provided) },
    }));
    return {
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
        fills: this.state.fills,
        fundingApplied: [...this.state.fundingApplied].sort(),
        settlementApplied: [...this.state.settlementApplied].sort(),
        maxUnhedgedExposure: arbString(this.state.maxUnhedgedExposure),
        maxNakedTimeMs: this.state.maxNakedTimeMs,
        breaches: [...this.state.breaches].sort(),
      }),
      ledger: canonicalJson({ accounts, marks: Object.fromEntries(Object.entries(this.state.marks).map(([key, value]) => [key, arbString(value)])) }),
      pendingOrders: canonicalJson(this.state.orders.filter((order) => order.status === "pending" || order.status === "partially-filled").map((order) => order.clientOrderId).sort()),
      updatedAt: new Date(this.state.lastObservedAt).toISOString(),
    };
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

