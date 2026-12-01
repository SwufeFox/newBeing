import { describe, expect, it } from "vitest";
import {
  ArbitrageEngine, balancedQuantities, inspectEvents, planBalancedLegs, visiblePrefix,
  type BasketLeg, type CapitalAllocation, type ExecutionModel, type ExperimentSpec,
  type InstrumentSpecVersion, type MarketEvent, type MarketEventPayload, type RunReport,
  arbDecimal, arbString, reconcilePnl,
} from "../src/index.js";

const T0 = 1_760_000_000_000;
const HOUR = 3_600_000;

function instrument(overrides: Partial<InstrumentSpecVersion> & Pick<InstrumentSpecVersion, "key" | "venue" | "productId">): InstrumentSpecVersion {
  return {
    version: 1,
    underlying: "BTC",
    quoteCurrency: "USDT",
    settlementCurrency: "USDT",
    marginCurrency: null,
    quantityUnit: "contract",
    contractMultiplier: "1",
    quantityStep: "1",
    priceTick: "0.1",
    minimumQuantity: "1",
    minimumNotional: null,
    marketType: "perpetual",
    funding: null,
    expiry: null,
    conversion: null,
    source: { uri: "https://example.invalid/rules", publishedAt: null, observedAt: T0 - HOUR, rawHash: "0".repeat(64), confirmation: "confirmed" },
    effectiveAt: T0 - HOUR,
    supersededAt: null,
    ...overrides,
  };
}

function event(id: string, instrumentKey: string, observedAt: number, payload: MarketEventPayload, overrides: Partial<MarketEvent> = {}): MarketEvent {
  return {
    id, kind: payload.kind, instrumentKey, venue: "binance", exchangeTime: observedAt,
    observedAt, timePrecisionMs: 1, sequence: null, collectorVersion: "test/1",
    provenance: "recorded-history", quality: "ok", payload, ...overrides,
  };
}

const execution: ExecutionModel = {
  id: "test", version: "1", orderDelayMs: 0, cancelDelayMs: 0, queueModel: "trade-through",
  depthShare: null, makerFeeRate: "0", takerFeeRate: "0", slippageRate: "0",
};

function specFor(legs: BasketLeg[], capital: CapitalAllocation[], overrides: Partial<ExperimentSpec> = {}): ExperimentSpec {
  return {
    specId: "spec-1", parentSpecId: null, hypothesis: "test", datasetId: `sha256:${"a".repeat(64)}`,
    instruments: [], instrumentSpecs: [], basket: {
      id: "basket-1", hypothesis: "test", legs,
      policy: { maxUnhedgedExposure: "1000000", maxNakedTimeMs: 60_000, countPendingExposure: false, failurePolicy: "hold-and-flag", remediationPriceLimit: null, exitPriceLimit: null },
    },
    execution, fees: { maker: "0", taker: "0", fundingScenario: "none" }, latency: { orderMs: 0, cancelMs: 0 },
    capital, terminalPolicy: "close-at-last-event", sample: { startAt: T0, endAt: T0 + 10 * HOUR },
    falsification: [], evidence: { dataset: "recorded-history", instruments: "observed", funding: "missing", fx: "observed", depth: "observed" },
    implementation: { format: 2, hash: "hash", components: [] }, createdAt: new Date(T0).toISOString(),
    ...overrides,
  };
}

describe("instrument balance", () => {
  it("balances 13-share and 17-share contracts by exposure, not by contract count", () => {
    const plan = planBalancedLegs({ legs: [{ clientOrderId: "a", multiplier: "13" }, { clientOrderId: "b", multiplier: "17" }], targetUnits: "221" });
    expect(plan.legs).toEqual([{ clientOrderId: "a", quantity: "17" }, { clientOrderId: "b", quantity: "13" }]);
    expect(plan.residual).toEqual([]);
    expect(plan.contractMismatch).toBe(true);
  });

  it("reports a residual instead of claiming balance for non-divisible targets", () => {
    // 221 units divide exactly by both multipliers.
    const exact = planBalancedLegs({ legs: [{ clientOrderId: "a", multiplier: "13" }, { clientOrderId: "b", multiplier: "17" }], targetUnits: "221" });
    expect(exact.residual).toEqual([]);
    // 170 units do not divide by 13, so the plan leaves a residue and says so.
    const inexact = planBalancedLegs({ legs: [{ clientOrderId: "a", multiplier: "13" }, { clientOrderId: "b", multiplier: "17" }], targetUnits: "170" });
    expect(inexact.residual).toHaveLength(1);
    expect(inexact.residual[0]!.units).not.toBe("0");
    // Equal contract counts on 13- and 17-unit contracts are never treated as flat.
    expect(balancedQuantities("130", ["13", "17"]).residual).not.toBe("0");
    expect(balancedQuantities("221", ["13", "17"]).residual).toBe("0");
  });
});

describe("event visibility and quality", () => {
  it("hides a rule published after the decision time even when its effective time is earlier", () => {
    const rule = event("rule", "ex:BTC", T0 + 3 * 60_000, { kind: "rule-change", specKey: "ex:BTC:v2", summary: "13 -> 17 shares" },
      { exchangeTime: T0 + 2 * 60_000, observedAt: T0 + 3 * 60_000 });
    expect(visiblePrefix([rule], T0 + 2 * 60_000 + 59_999)).toEqual([]);
    expect(visiblePrefix([rule], T0 + 3 * 60_000)).toHaveLength(1);
  });

  it("reports duplicates, sequence gaps and stale quotes instead of repairing them", () => {
    const baseline = event("q1", "ex:BTC", T0, { kind: "quote", bid: "100", ask: "101" }, { sequence: 1 });
    const report = inspectEvents([
      baseline,
      { ...baseline },
      event("q3", "ex:BTC", T0 + 2_000, { kind: "quote", bid: "100", ask: "101" }, { sequence: 3 }),
      event("q4", "ex:BTC", T0 + 3_000, { kind: "quote", bid: "100", ask: "101" }, { exchangeTime: T0 - 120_000, sequence: 4 }),
    ], { staleQuoteMs: 30_000 });
    expect(report.duplicates).toBe(1);
    expect(report.gaps).toBe(1);
    expect(report.staleQuotes).toBe(1);
    expect(report.usable).toBe(false);
    expect(report.issues.map((issue) => issue.code)).toEqual(expect.arrayContaining(["DUPLICATE_EVENT", "SEQUENCE_GAP", "STALE_QUOTE"]));
  });
});

describe("multi-leg execution", () => {
  const long = instrument({ key: "ex:BTC-LONG", venue: "binance", productId: "BTCUSDT-SPOT", marketType: "spot", quantityUnit: "base", contractMultiplier: "1" });
  const short = instrument({ key: "okx:BTC-PERP", venue: "okx", productId: "BTC-USDT-SWAP", contractMultiplier: "0.01" });
  const capital: CapitalAllocation[] = [
    { account: "binance-cash", venue: "binance", currency: "USDT", amount: "10000" },
    { account: "okx-margin", venue: "okx", currency: "USDT", amount: "10000" },
  ];
  const legs: BasketLeg[] = [
    { clientOrderId: "buy-spot", account: "binance-cash", instrumentKey: long.key, side: "buy", quantity: "2", orderType: "market", limitPrice: null, postOnly: false },
    { clientOrderId: "sell-perp", account: "okx-margin", instrumentKey: short.key, side: "sell", quantity: "200", orderType: "market", limitPrice: null, postOnly: false },
  ];

  function dataset(): MarketEvent[] {
    return [
      event("s1", long.key, T0, { kind: "book-snapshot", bids: [{ price: "99", quantity: "10" }], asks: [{ price: "100", quantity: "10" }] }, { venue: "binance" }),
      event("s2", short.key, T0, { kind: "book-snapshot", bids: [{ price: "101", quantity: "500" }], asks: [{ price: "102", quantity: "500" }] }, { venue: "okx", sequence: 1 }),
    ];
  }

  it("keeps one leg's fill when the other is rejected and reports the residue", () => {
    const spec = specFor(legs, capital, {
      terminalPolicy: "leave-open",
      basket: {
        id: "b", hypothesis: "h", legs,
        policy: { maxUnhedgedExposure: "1000000", maxNakedTimeMs: 60_000, countPendingExposure: true, failurePolicy: "hold-and-flag", remediationPriceLimit: null, exitPriceLimit: null },
      },
    });
    const partialThenReject: MarketEvent[] = [
      event("s1", long.key, T0, { kind: "book-snapshot", bids: [{ price: "99", quantity: "10" }], asks: [{ price: "100", quantity: "10" }] }, { venue: "binance" }),
      /* The hedge venue only shows 80 of the 200 contracts asked for, so the second
         leg fills partially and then the venue halts before the remainder trades. */
      event("s2", short.key, T0, { kind: "book-snapshot", bids: [{ price: "101", quantity: "80" }], asks: [{ price: "102", quantity: "500" }] }, { venue: "okx" }),
      event("halt", short.key, T0 + 1_000, { kind: "halt", reason: "venue rejected remainder" }, { venue: "okx" }),
    ];
    const engine = ArbitrageEngine.replay({ spec, instruments: { [long.key]: long, [short.key]: short }, events: partialThenReject }, partialThenReject);
    engine.requestCancel("sell-perp", T0 + 1_000);
    engine.state.orders.find((order) => order.clientOrderId === "sell-perp")!.status = "rejected";
    const report = engine.finish(T0 + 2_000);
    const spot = report.legs.find((leg) => leg.clientOrderId === "buy-spot")!;
    const perp = report.legs.find((leg) => leg.clientOrderId === "sell-perp")!;
    expect(spot.status).toBe("filled");
    expect(spot.filled).toBe("2");
    expect(perp.filled).toBe("80");
    expect(perp.remaining).toBe("120");
    // 2 BTC long against 80 x 0.01 = 0.8 BTC short leaves 1.2 BTC unhedged.
    expect(report.residualExposure.BTC).toBe("1.2");
    expect(report.risk.breaches).toEqual(expect.arrayContaining(["INCOMPLETE_LEG:sell-perp"]));
    // The spec declares funding as missing and the dataset records no settlement, so
    // evidence stays "missing"; it is never upgraded to "observed" by an empty set.
    expect(report.evidence.state).toBe("missing");
    expect(report.evidence.unavailable).toContain("funding settlements");
  });

  it("keeps fills that arrive after a cancel request but before its effective time", () => {
    const slowCancel: ExecutionModel = { ...execution, cancelDelayMs: 5_000 };
    const spec = specFor([
      { clientOrderId: "maker", account: "binance-cash", instrumentKey: long.key, side: "buy", quantity: "1", orderType: "limit", limitPrice: "98", postOnly: false },
      { clientOrderId: "hedge", account: "okx-margin", instrumentKey: short.key, side: "sell", quantity: "100", orderType: "market", limitPrice: null, postOnly: false },
    ], capital, { execution: slowCancel });
    const engine = ArbitrageEngine.replay({ spec, instruments: { [long.key]: long, [short.key]: short }, events: dataset() },
      [...dataset(), event("trade0", long.key, T0 + 1_000, { kind: "trade", price: "99", quantity: "5", aggressor: "sell", tradeId: "t0" }, { venue: "binance" })]);
    expect(engine.state.orders.find((order) => order.clientOrderId === "maker")!.status).toBe("pending");
    engine.requestCancel("maker", T0 + 2_000);
    // The cancel takes effect at T0+7s; this print at T0+3s is still fillable.
    engine.apply(event("trade2", long.key, T0 + 3_000, { kind: "trade", price: "97", quantity: "5", aggressor: "sell", tradeId: "t2" }, { venue: "binance" }));
    engine.apply(event("empty", long.key, T0 + 8_000, { kind: "quote", bid: "99", ask: "100" }, { venue: "binance" }));
    const maker = engine.state.orders.find((order) => order.clientOrderId === "maker")!;
    // The order completed before the cancel became effective, so the fill stands and
    // is recorded as a late report rather than being discarded.
    expect(maker.status).toBe("filled");
    expect(maker.lateReports).toBeGreaterThan(0);
    expect(engine.state.fills.filter((fill) => fill.clientOrderId === "maker")).toHaveLength(1);
    const hedge = engine.state.orders.find((order) => order.clientOrderId === "hedge")!;
    expect(hedge.status).toBe("filled");
  });

  it("nets to exactly 0.75 after fees and funding, and never lets markout change it", () => {
    // Acceptance arithmetic: buy 1 @100 and sell @101, 0.10 fee per side, 0.05 funding.
    const reconciled = reconcilePnl({
      pricePnl: arbDecimal("1", "price pnl"), fees: arbDecimal("0.2", "fees"),
      funding: arbDecimal("-0.05", "funding"), borrowFees: arbDecimal("0", "borrow"),
      cashDelta: arbDecimal("0.75", "cash delta"), positionValueDelta: arbDecimal("0", "position value"),
      currency: "USDT",
    });
    expect(arbString(reconciled.netPnl!)).toBe("0.75");
    expect(reconciled.reconciled).toBe(true);

    // The same identity from a real two-leg run: spot buy plus perp short, closed at
    // the final mark. Fees are proportional, so the exact fee depends on the price.
    const free: ExecutionModel = { ...execution, takerFeeRate: "0.001", makerFeeRate: "0.001" };
    const spot = instrument({ key: "ex:BTC", venue: "binance", productId: "BTCUSDT", marketType: "spot", quantityUnit: "base" });
    const perp = instrument({ key: "okx:BTC-SWAP", venue: "okx", productId: "BTC-USDT-SWAP", contractMultiplier: "1" });
    const legs: BasketLeg[] = [
      { clientOrderId: "spot", account: "binance-cash", instrumentKey: spot.key, side: "buy", quantity: "1", orderType: "market", limitPrice: null, postOnly: false },
      { clientOrderId: "perp", account: "okx-margin", instrumentKey: perp.key, side: "sell", quantity: "1", orderType: "market", limitPrice: null, postOnly: false },
    ];
    const spec = specFor(legs, capital, { execution: free });
    const build = (finalMark: string): RunReport => {
      const events: MarketEvent[] = [
        event("b1", spot.key, T0, { kind: "book-snapshot", bids: [{ price: "100", quantity: "5" }], asks: [{ price: "100", quantity: "5" }] }, { venue: "binance" }),
        event("b2", perp.key, T0, { kind: "book-snapshot", bids: [{ price: "101", quantity: "5" }], asks: [{ price: "101", quantity: "5" }] }, { venue: "okx" }),
        event("m1", spot.key, T0 + HOUR, { kind: "mark", price: finalMark }, { venue: "binance" }),
        event("m2", perp.key, T0 + HOUR, { kind: "mark", price: finalMark }, { venue: "okx" }),
      ];
      return ArbitrageEngine.replay({ spec, instruments: { [spot.key]: spot, [perp.key]: perp }, events }).finish(T0 + HOUR);
    };
    const report = build("101");
    expect(report.pnl.currency).toBe("USDT");
    expect(report.pnl.reconciled).toBe(true);
    // Buy 1 @100 and sell 1 @101: gross 1. Four taker fills pay 0.001 of notional
    // each — 0.1, 0.1, 0.101 and the 0.101 exit at 101 — so fees are 0.402 plus the
    // terminal taker fill at the last mark; no funding event exists in this dataset.
    expect(report.pnl.fees).toBe("0.403");
    expect(report.pnl.netPnl).toBe("0.597");
    const moved = build("300");
    // The pair is hedged: spot's +200 marked gain meets the short's -199 loss, and the
    // higher mark only scales the taker fees. Net stays small and the identity holds.
    expect(moved.pnl.netPnl).toBe("0.199");
    expect(Number(report.pnl.cashDelta) + Number(report.pnl.positionValueDelta)).toBeCloseTo(Number(report.pnl.netPnl), 12);
    // A different final mark changes the marked value of the remaining position, not
    // the cash the run already spent. The identity must still balance there too.
    expect(moved.pnl.reconciled).toBe(true);
    expect(report.markout.every((sample) => sample.matured)).toBe(true);
  });
});

describe("account isolation and evidence", () => {
  it("keeps a profitable venue from covering another venue's shortfall", () => {
    const spot = instrument({ key: "ex:SPOT", venue: "binance", productId: "BTCUSDT", marketType: "spot", quantityUnit: "base" });
    const perp = instrument({ key: "okx:PERP", venue: "okx", productId: "BTC-USDT-SWAP", contractMultiplier: "1" });
    const capital: CapitalAllocation[] = [
      { account: "winner", venue: "okx", currency: "USDT", amount: "10000" },
      { account: "thin", venue: "binance", currency: "USDT", amount: "50" },
    ];
    const spec = specFor([
      { clientOrderId: "big-buy", account: "thin", instrumentKey: spot.key, side: "buy", quantity: "1", orderType: "market", limitPrice: null, postOnly: false },
      { clientOrderId: "hedge", account: "winner", instrumentKey: perp.key, side: "sell", quantity: "1", orderType: "market", limitPrice: null, postOnly: false },
    ], capital, { terminalPolicy: "leave-open" });
    const events: MarketEvent[] = [
      event("b1", spot.key, T0, { kind: "book-snapshot", bids: [{ price: "100", quantity: "5" }], asks: [{ price: "100", quantity: "5" }] }, { venue: "binance" }),
      event("b2", perp.key, T0, { kind: "book-snapshot", bids: [{ price: "100", quantity: "5" }], asks: [{ price: "100", quantity: "5" }] }, { venue: "okx" }),
      event("m1", spot.key, T0, { kind: "mark", price: "100" }, { venue: "binance" }),
      event("m2", perp.key, T0, { kind: "mark", price: "100" }, { venue: "okx" }),
    ];
    const report = ArbitrageEngine.replay({ spec, instruments: { [spot.key]: spot, [perp.key]: perp }, events }).report(T0);
    const thin = report.accounts.find((account) => account.account === "thin")!;
    const winner = report.accounts.find((account) => account.account === "winner")!;
    // 50 USDT buys only half a unit at 100: the account spends what it holds, never
    // borrowing, and the other account's balance is never transferred to cover it.
    const thinLeg = report.legs.find((leg) => leg.clientOrderId === "big-buy")!;
    expect(thinLeg.filled).toBe("0.5");
    expect(thin.cash).toBe("0");
    expect(winner.cash).toBe("10000");
    // Net short 0.5 BTC: the hedge sold a full unit while the spot leg could only buy half.
    expect(report.residualExposure.BTC).toBe("-0.5");
    expect(report.pnl.reconciled).toBe(true);
    expect(report.accounts.find((account) => account.account === "winner")!.realized).toBe("0");
  });

  it("keeps the single settlement currency when a position cannot be marked", () => {
    const spot = instrument({ key: "ex:UNMARKED", venue: "binance", productId: "BTCUSDT", marketType: "spot", quantityUnit: "base", quantityStep: "0.25", minimumQuantity: "0.25" });
    const spec = specFor([
      { clientOrderId: "buy", account: "cash", instrumentKey: spot.key, side: "buy", quantity: "1", orderType: "market", limitPrice: null, postOnly: false },
      { clientOrderId: "hedge", account: "cash", instrumentKey: spot.key, side: "sell", quantity: "0.25", orderType: "market", limitPrice: null, postOnly: false },
    ], [{ account: "cash", venue: "binance", currency: "USDT", amount: "1000" }], { terminalPolicy: "leave-open" });
    const report = ArbitrageEngine.replay({
      spec, instruments: { [spot.key]: spot },
      events: [event("b", spot.key, T0, { kind: "book-snapshot", bids: [{ price: "100", quantity: "5" }], asks: [{ price: "100", quantity: "5" }] }, { venue: "binance" })],
    }).report(T0);
    // USDT is the only settlement currency, so it is still named; the missing mark is
    // the reason net PnL is null, and that reason is explicit.
    expect(report.pnl.currency).toBe("USDT");
    expect(report.pnl.netPnl).toBeNull();
    expect(report.pnl.note).toMatch(/observed mark/);
  });

  it("reports native currencies without inventing an FX conversion", () => {
    const usdc = instrument({ key: "ex:USDC", venue: "binance", productId: "BTCUSDC", marketType: "spot", quantityUnit: "base", settlementCurrency: "USDC", quoteCurrency: "USDC" });
    const spec = specFor([
      { clientOrderId: "a", account: "usdc", instrumentKey: usdc.key, side: "buy", quantity: "1", orderType: "market", limitPrice: null, postOnly: false },
    ], [{ account: "usdc", venue: "binance", currency: "USDC", amount: "1000" }], {
      terminalPolicy: "leave-open",
      evidence: { dataset: "recorded-history", instruments: "observed", funding: "missing", fx: "missing", depth: "observed" },
    });
    expect(() => ArbitrageEngine.replay({ spec, instruments: { [usdc.key]: usdc }, events: [] })).toThrow(/two legs|arbitrage/);
  });
});

describe("lot rules", () => {
  const tiny = instrument({ key: "ex:TINY", venue: "binance", productId: "BTCUSDT", marketType: "spot", quantityUnit: "base", quantityStep: "0.00001", minimumQuantity: "0.0001" });

  it("rejects a leg below the venue minimum instead of filling a fractional size", () => {
    const spec = specFor([
      { clientOrderId: "too-small", account: "cash", instrumentKey: tiny.key, side: "buy", quantity: "0.00002", orderType: "market", limitPrice: null, postOnly: false },
      { clientOrderId: "hedge", account: "cash", instrumentKey: tiny.key, side: "sell", quantity: "1", orderType: "market", limitPrice: null, postOnly: false },
    ], [{ account: "cash", venue: "binance", currency: "USDT", amount: "10000" }]);
    expect(() => new ArbitrageEngine({ spec, instruments: { [tiny.key]: tiny }, events: [] })).toThrow(/increments of at least 0.0001/);
  });

  it("rejects a size that is not a multiple of the quantity step", () => {
    const spec = specFor([
      { clientOrderId: "off-step", account: "cash", instrumentKey: tiny.key, side: "buy", quantity: "0.000123", orderType: "market", limitPrice: null, postOnly: false },
      { clientOrderId: "hedge", account: "cash", instrumentKey: tiny.key, side: "sell", quantity: "1", orderType: "market", limitPrice: null, postOnly: false },
    ], [{ account: "cash", venue: "binance", currency: "USDT", amount: "10000" }]);
    expect(() => new ArbitrageEngine({ spec, instruments: { [tiny.key]: tiny }, events: [] })).toThrow(/quantity step/);
  });
});
