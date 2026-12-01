import { describe, expect, it } from "vitest";
import {
  ArbitrageEngine, ArbitrageValidationError, balancedQuantities, inspectEvents, planBalancedLegs, visiblePrefix,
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
    provenance: "test-fixture", quality: "ok", payload, ...overrides,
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
    falsification: [], evidence: { dataset: "test-fixture", instruments: "observed", funding: "missing", fx: "observed", depth: "observed" },
    implementation: { format: 2, hash: "hash", components: [] }, createdAt: new Date(T0).toISOString(),
    ...overrides,
  };
}

const fundedCash: CapitalAllocation[] = [{ account: "cash", venue: "binance", currency: "USDT", amount: "1000" }];

function marketLeg(clientOrderId: string, instrumentKey: string, side: BasketLeg["side"], quantity: string): BasketLeg {
  return { clientOrderId, account: "cash", instrumentKey, side, quantity, orderType: "market", limitPrice: null, postOnly: false };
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

  it("keeps both leg fills when a partially filled order is cancelled and reports the residue", () => {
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
    engine.apply(event("cancel", short.key, T0 + 2_000, { kind: "halt", reason: "cancellation effective" }, { venue: "okx" }));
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
    expect(engine.state.fills.filter((fill) => fill.clientOrderId === "maker")).toMatchObject([{ price: "98", reason: "trade", sourceEventId: "trade2" }]);
    const hedge = engine.state.orders.find((order) => order.clientOrderId === "hedge")!;
    expect(hedge.status).toBe("filled");
  });

  it.each([true, false])("uses working orders only for potential exposure (limit enabled: %s)", (countPending) => {
    const rule = instrument({ key: "binance:PENDING", venue: "binance", productId: "PENDING" });
    const spec = specFor([marketLeg("first", rule.key, "buy", "1"), marketLeg("second", rule.key, "sell", "2")], fundedCash, {
      execution: { ...execution, cancelDelayMs: 2 }, terminalPolicy: "leave-open",
    });
    spec.basket.policy.countPendingExposure = countPending;
    spec.basket.policy.maxUnhedgedExposure = "1";
    spec.basket.policy.maxNakedTimeMs = 1;
    const engine = ArbitrageEngine.replay({ spec, instruments: { [rule.key]: rule }, events: [] });
    engine.requestCancel("first", T0 + 1);
    engine.requestCancel("second", T0 + 2);
    const mark = (offset: number) => event(`mark-${offset}`, rule.key, T0 + offset, { kind: "mark", price: "100" });

    engine.apply(mark(2));
    const beforeCancel = engine.report(T0 + 2).risk;
    expect(beforeCancel).toEqual({
      maxUnhedgedExposure: "0", nakedTimeMs: 0, breaches: countPending ? ["EXPOSURE_LIMIT:2"] : [],
      exposureByUnderlying: { BTC: { maxGrossExposure: "0", maxUnhedgedExposure: "0", maxPotentialExposure: "2", nakedTimeMs: 0 } },
    });
    engine.apply(mark(3));
    engine.apply(mark(4));
    engine.apply(mark(10));
    const report = engine.report(T0 + 10);
    expect(report.legs.map((leg) => leg.status)).toEqual(["cancelled", "cancelled"]);
    expect(report.risk).toEqual(beforeCancel);
  });

  it.each([0, 90_000])("measures actual BTC net exposure until the hedge fills after %ims", (stagger) => {
    const spec = specFor(legs, capital, { terminalPolicy: "leave-open" });
    const [first, second] = dataset();
    const hedge = { ...second!, observedAt: T0 + stagger };
    const engine = ArbitrageEngine.replay({ spec, instruments: { [long.key]: long, [short.key]: short }, events: [first!, hedge] });
    const report = engine.finish(T0 + stagger + HOUR);
    expect(report.residualExposure).toEqual({ BTC: "0" });
    expect(report.risk).toMatchObject({
      maxUnhedgedExposure: "2", nakedTimeMs: stagger,
      exposureByUnderlying: { BTC: { maxGrossExposure: "4", maxUnhedgedExposure: "2", maxPotentialExposure: "2", nakedTimeMs: stagger } },
    });
    expect(report.risk.breaches.filter((breach) => breach.startsWith("NAKED_TIME_LIMIT"))).toEqual(stagger ? ["NAKED_TIME_LIMIT:90000"] : []);
  });

  it("retains the actual duration through terminal close in each underlying's own units", () => {
    const btc = instrument({ key: "binance:BTC", venue: "binance", productId: "BTC" });
    const eth = instrument({ key: "binance:ETH", venue: "binance", productId: "ETH", underlying: "ETH" });
    const spec = specFor([marketLeg("btc", btc.key, "buy", "1"), marketLeg("eth", eth.key, "sell", "3")], fundedCash);
    const engine = ArbitrageEngine.replay({ spec, instruments: { [btc.key]: btc, [eth.key]: eth }, events: [
      event("btc-quote", btc.key, T0, { kind: "quote", bid: "99", ask: "100" }),
      event("eth-quote", eth.key, T0 + 5, { kind: "quote", bid: "100", ask: "101" }),
      event("btc-mark", btc.key, T0 + 10, { kind: "mark", price: "100" }),
      event("eth-mark", eth.key, T0 + 15, { kind: "mark", price: "100" }),
    ] });
    const report = engine.finish(T0 + 30);
    expect(report.risk).toMatchObject({
      maxUnhedgedExposure: "3", nakedTimeMs: 30,
      exposureByUnderlying: {
        BTC: { maxGrossExposure: "1", maxUnhedgedExposure: "1", maxPotentialExposure: "1", nakedTimeMs: 30 },
        ETH: { maxGrossExposure: "3", maxUnhedgedExposure: "3", maxPotentialExposure: "3", nakedTimeMs: 25 },
      },
    });
    expect(engine.state.fills.slice(2)).toMatchObject([
      { reason: "remediation", sourceEventId: "btc-mark" }, { reason: "remediation", sourceEventId: "eth-mark" },
    ]);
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
    const spot = instrument({ key: "ex:SPOT", venue: "binance", productId: "BTCUSDT", marketType: "spot", quantityUnit: "base", quantityStep: "0.5" });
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

  it.each([
    { term: "quantity", quantity: "0" },
    { term: "capital", capital: "-1" },
    { term: "maker fee", makerFee: "0.11" },
    { term: "order delay", delay: -1 },
    { term: "exposure limit", exposure: "-1" },
  ])("rejects invalid $term before any market event", ({ quantity, capital, makerFee, delay, exposure }) => {
    const spec = specFor([
      marketLeg("buy", tiny.key, "buy", quantity ?? "1"), marketLeg("sell", tiny.key, "sell", "1"),
    ], [{ ...fundedCash[0]!, amount: capital ?? "1000" }], {
      execution: { ...execution, makerFeeRate: makerFee ?? "0", orderDelayMs: delay ?? 0 },
    });
    spec.basket.policy.maxUnhedgedExposure = exposure ?? "1";
    expect(() => new ArbitrageEngine({ spec, instruments: { [tiny.key]: tiny }, events: [] })).toThrow(ArbitrageValidationError);
  });
});

describe("position accounting", () => {
  it.each([
    { marketType: "spot", side: "buy", cashAfterAdd: "690" },
    { marketType: "perpetual", side: "buy", cashAfterAdd: "1000" },
    { marketType: "perpetual", side: "sell", cashAfterAdd: "1000" },
  ] as const)("realizes only opposing quantity in a $marketType $side position", ({ marketType, side, cashAfterAdd }) => {
    const rule = instrument({ key: "binance:POSITION", venue: "binance", productId: "POSITION", marketType, quantityUnit: marketType === "spot" ? "base" : "contract" });
    const opposite = side === "buy" ? "sell" : "buy";
    const [addPrice, partialPrice, flipPrice, exitPrice] = side === "buy"
      ? ["110", "120", "130", "90"] as const
      : ["90", "80", "70", "110"] as const;
    const legs: BasketLeg[] = [
      marketLeg("entry", rule.key, side, "2"),
      marketLeg("add", rule.key, side, "1"),
      { ...marketLeg("partial", rule.key, opposite, "1"), orderType: "limit", limitPrice: partialPrice },
      { ...marketLeg("flip", rule.key, opposite, "3"), orderType: "limit", limitPrice: flipPrice },
      { ...marketLeg("exit", rule.key, side, "1"), orderType: "limit", limitPrice: exitPrice },
    ];
    const spec = specFor(legs, fundedCash, { terminalPolicy: "leave-open" });
    const book = (id: string, offset: number, price: string, quantity: string): MarketEvent => event(id, rule.key, T0 + offset, {
      kind: "book-snapshot", bids: [{ price, quantity }], asks: [{ price, quantity }],
    });
    const engine = ArbitrageEngine.replay({ spec, instruments: { [rule.key]: rule }, events: [
      book("initial", 0, "100", "2"), book("add", 1, addPrice, "1"),
      event("mark", rule.key, T0 + 2, { kind: "mark", price: addPrice }),
    ] });
    const added = engine.report(T0 + 2);
    expect(added.accounts[0]).toMatchObject({ cash: cashAfterAdd, realized: "0", positions: [{ quantity: side === "buy" ? "3" : "-3" }] });
    expect(added.pnl).toMatchObject({ netPnl: "20", pricePnl: "20", reconciled: true });

    engine.apply(book("partial", 3, partialPrice, "1"));
    const partial = engine.report(T0 + 3);
    expect(partial.accounts[0]).toMatchObject({ realized: "16.666666666667", positions: [{ quantity: side === "buy" ? "2" : "-2" }] });
    expect(partial.pnl).toMatchObject({ netPnl: "30", reconciled: true });

    engine.apply(book("flip", 4, flipPrice, "3"));
    expect(engine.report(T0 + 4).accounts[0]).toMatchObject({ realized: "70", positions: [{ quantity: side === "buy" ? "-1" : "1" }] });
    engine.apply(book("exit", 5, exitPrice, "1"));
    const closed = engine.finish(T0 + 5);
    expect(closed.accounts[0]).toMatchObject({ cash: "1110", realized: "110", positions: [] });
    expect(closed.pnl).toMatchObject({ netPnl: "110", pricePnl: "110", reconciled: true });
  });

  it.each(["official-settlement", "leave-open", "close-at-last-event"] as const)("records official cash and realized PnL with terminal policy %s", (terminalPolicy) => {
    const spot = instrument({ key: "binance:SPOT", venue: "binance", productId: "SPOT", marketType: "spot", quantityUnit: "base" });
    const future = instrument({ key: "binance:FUTURE", venue: "binance", productId: "FUTURE", marketType: "future", contractMultiplier: "2" });
    const legs = [marketLeg("spot", spot.key, "buy", "2"), marketLeg("future", future.key, "sell", "3")];
    const spec = specFor(legs, fundedCash, { terminalPolicy });
    const engine = ArbitrageEngine.replay({ spec, instruments: { [spot.key]: spot, [future.key]: future }, events: [
      event("open-spot", spot.key, T0, { kind: "quote", bid: "99", ask: "100" }),
      event("open-future", future.key, T0, { kind: "quote", bid: "100", ask: "101" }),
      event("wrong-currency", future.key, T0 + 1, { kind: "official-settlement", price: "1", currency: "USDC" }),
      event("settle-future", future.key, T0 + 1, { kind: "official-settlement", price: "90", currency: "USDT" }),
    ] });
    const afterFutureSettlement = engine.report(T0 + 1);
    expect(afterFutureSettlement.accounts[0]).toMatchObject({ cash: "860", realized: "60", positions: [{ instrumentKey: spot.key }] });

    engine.apply(event("settle-spot", spot.key, T0 + 2, { kind: "official-settlement", price: "110", currency: "USDT" }));
    const closed = engine.finish(T0 + 2);
    expect(closed.status).toBe("completed");
    expect(closed.accounts[0]).toMatchObject({ cash: "1080", realized: "80", positions: [] });
    expect(closed.pnl).toMatchObject({ netPnl: "80", pricePnl: "80", reconciled: true });
  });

  it("reports every open instrument awaiting its own official settlement", () => {
    const first = instrument({ key: "binance:FIRST", venue: "binance", productId: "FIRST", marketType: "future" });
    const second = instrument({ key: "binance:SECOND", venue: "binance", productId: "SECOND", marketType: "future" });
    const legs = [marketLeg("long", first.key, "buy", "1"), marketLeg("short", second.key, "sell", "1")];
    const spec = specFor(legs, fundedCash, { terminalPolicy: "official-settlement" });
    spec.evidence.funding = "observed";
    const engine = ArbitrageEngine.replay({ spec, instruments: { [first.key]: first, [second.key]: second }, events: [
      event("too-early", first.key, T0, { kind: "official-settlement", price: "99", currency: "USDT" }),
      event("open-first", first.key, T0 + 1, { kind: "quote", bid: "99", ask: "100" }),
      event("open-second", second.key, T0 + 1, { kind: "quote", bid: "100", ask: "101" }),
      event("wrong-currency", first.key, T0 + 2, { kind: "official-settlement", price: "110", currency: "USDC" }),
      event("other-instrument", "binance:OTHER", T0 + 2, { kind: "official-settlement", price: "110", currency: "USDT" }),
      event("first-mark", first.key, T0 + 3, { kind: "mark", price: "110" }),
      event("second-mark", second.key, T0 + 3, { kind: "mark", price: "95" }),
    ] });
    const pending = engine.finish(T0 + 3);
    expect(pending.status).toBe("awaiting-settlement");
    expect(pending.accounts[0]).toMatchObject({ cash: "1000", realized: "0" });
    expect(pending.accounts[0]?.positions).toHaveLength(2);
    expect(pending.pnl).toMatchObject({ netPnl: "15", cashDelta: "0", positionValueDelta: "15" });
    expect(pending.risk.breaches).toEqual(expect.arrayContaining([
      `MISSING_OFFICIAL_SETTLEMENT:${first.key}`, `MISSING_OFFICIAL_SETTLEMENT:${second.key}`,
    ]));
    expect(pending.evidence).toMatchObject({ state: "missing", unavailable: expect.arrayContaining([`official settlement for ${first.key}`, `official settlement for ${second.key}`]) });
  });
});

describe("recorded funding settlements", () => {
  const swap = instrument({ key: "binance:SWAP", venue: "binance", productId: "SWAP", contractMultiplier: "0.5",
    conversion: { kind: "split", ratio: "2", effectiveAt: T0 + 70_000 } });
  const other = instrument({ key: "binance:OTHER-SWAP", venue: "binance", productId: "OTHER-SWAP" });
  const instruments = { [swap.key]: swap, [other.key]: other };
  const legs = [marketLeg("short", swap.key, "sell", "2"), marketLeg("other", other.key, "buy", "1")];
  const settlementTime = T0 + 60_000;

  function fundingSpec(): ExperimentSpec {
    const spec = specFor(legs, fundedCash, { terminalPolicy: "leave-open", falsification: [
      { code: "funding", description: "Reject a nonnegative funding result", metric: "fundingPnl", comparator: ">=", threshold: "0" },
    ] });
    spec.evidence.funding = "observed";
    return spec;
  }

  function settlement(id: string, offset: number, currency = "USDT", rate = "0.01"): MarketEvent {
    return event(id, swap.key, T0 + offset, { kind: "funding-settlement", rate, amount: "999", currency, settlementTime });
  }

  function open(offset: number): MarketEvent {
    return event("open", swap.key, T0 + offset, { kind: "quote", bid: "100", ask: "101" });
  }

  it.each([60_000, 90_000])("applies zero when the short opens at %ims after the recorded sample starts", (offset) => {
    const spec = fundingSpec();
    const engine = ArbitrageEngine.replay({ spec, instruments, events: [open(offset), settlement("late", 100_000)] });
    const report = engine.finish(T0 + 100_000);
    expect(report).toMatchObject({ fundingEvents: 1, pnl: { funding: "0" }, evidence: { funding: "observed" } });
    expect(report.falsification[0]).toMatchObject({ observed: "0", triggered: true, state: "observed" });
  });

  it("uses the earlier signed base position and latest then-visible price after conversion and official close", () => {
    const spec = fundingSpec();
    spec.evidence.funding = "missing";
    const events = [
      open(0),
      event("early-mark", swap.key, T0 + 1, { kind: "mark", price: "100" }),
      settlement("future-time", 10_000),
      event("settlement-index", swap.key, T0 + 50_000, { kind: "index", price: "120" }),
      event("convert", swap.key, T0 + 70_000, { kind: "rule-change", specKey: swap.key, summary: "split" }),
      event("close", swap.key, T0 + 80_000, { kind: "official-settlement", price: "100", currency: "USDT" }),
      event("newer-mark", swap.key, T0 + 90_000, { kind: "mark", price: "999" }),
      settlement("wrong-currency", 99_000, "USDC"),
      settlement("late", 100_000), settlement("duplicate", 101_000),
    ];
    const engine = ArbitrageEngine.replay({ spec, instruments, events }, events.slice(0, -2));
    const prior = engine.report(T0 + 99_000);
    expect(prior).toMatchObject({ fundingEvents: 0, evidence: { funding: "invalid" } });
    expect(prior.accounts[0]).toMatchObject({ funding: "0", positions: [] });
    expect(prior.falsification[0]).toMatchObject({ observed: null, triggered: false, state: "invalid" });
    engine.apply(events[8]!);
    engine.apply(events[9]!);
    const report = engine.finish(T0 + 101_000);
    expect(report).toMatchObject({ fundingEvents: 1, pnl: { funding: "1.2", reconciled: true }, evidence: { funding: "observed" } });
    expect(report.accounts[0]).toMatchObject({ funding: "1.2", positions: [] });
    expect(report.risk.breaches).toEqual(expect.arrayContaining([
      `INVALID_FUNDING_SETTLEMENT_TIME:${swap.key}:${settlementTime}`, `FUNDING_CURRENCY_MISMATCH:${swap.key}:${settlementTime}`,
      `DUPLICATE_FUNDING_SETTLEMENT:${swap.key}:${settlementTime}`,
    ]));
    expect(report.outcomeId).toBe(ArbitrageEngine.replay({ spec, instruments, events }).finish(T0 + 101_000).outcomeId);
  });

  it("reports funding as missing for the applied prefix and detects an actual zero rate", () => {
    const spec = fundingSpec();
    const events = [open(0), settlement("zero", 60_000, "USDT", "0")];
    const engine = ArbitrageEngine.replay({ spec, instruments, events }, events.slice(0, 1));
    const prefix = engine.report(T0 + 59_999);
    expect(prefix).toMatchObject({ fundingEvents: 0, pnl: { funding: "0" }, evidence: { funding: "missing" } });
    expect(prefix.falsification[0]).toMatchObject({ observed: null, triggered: false, state: "missing" });
    engine.apply(events[1]!);
    const report = engine.finish(settlementTime);
    expect(report).toMatchObject({ fundingEvents: 1, pnl: { funding: "0" }, evidence: { funding: "observed" } });
    expect(report.falsification[0]).toMatchObject({ observed: "0", triggered: true });
  });

  it("leaves an unpriced funding record unavailable even if a price arrives before receipt", () => {
    const spec = fundingSpec();
    const engine = ArbitrageEngine.replay({ spec, instruments, events: [
      open(0), event("newer-mark", swap.key, T0 + 90_000, { kind: "mark", price: "100" }), settlement("late", 100_000),
    ] });
    const report = engine.finish(T0 + 100_000);
    expect(report).toMatchObject({ pnl: { funding: "0", reconciled: true }, evidence: { funding: "missing" } });
    expect(report.risk.breaches).toContain(`MISSING_FUNDING_PRICE:${swap.key}:${settlementTime}`);
    expect(report.falsification[0]).toMatchObject({ observed: null, triggered: false, state: "missing" });
  });

  it("keeps the recorded subtotal when another held derivative or scheduled settlement is missing", () => {
    const spec = fundingSpec();
    const missedTime = T0 + 90_000;
    const withSchedule = { ...swap, funding: { rate: "0.01", intervalMs: 30_000, settlements: [settlementTime, missedTime] } };
    const engine = ArbitrageEngine.replay({ spec, instruments: { ...instruments, [swap.key]: withSchedule }, events: [
      open(0), event("open-other", other.key, T0, { kind: "quote", bid: "99", ask: "100" }),
      event("mark", swap.key, T0 + 1, { kind: "mark", price: "100" }), settlement("observed", 60_000),
    ] });
    const report = engine.finish(missedTime);
    expect(report).toMatchObject({ fundingEvents: 1, pnl: { funding: "1" }, evidence: { funding: "missing" } });
    expect(report.evidence.unavailable).toEqual(expect.arrayContaining([
      `funding settlements for ${other.key}`, `funding settlement for ${swap.key}:${missedTime}`,
    ]));
    expect(report.falsification[0]).toMatchObject({ observed: null, triggered: false, state: "missing" });
  });
});

describe("shared execution liquidity", () => {
  const rule = instrument({ key: "binance:DEPTH", venue: "binance", productId: "DEPTH" });
  const legs = [marketLeg("first", rule.key, "buy", "2"), marketLeg("second", rule.key, "buy", "2")];

  it("uses each book level once until an update reveals additional depth", () => {
    const spec = specFor(legs, fundedCash, { terminalPolicy: "leave-open" });
    const engine = ArbitrageEngine.replay({ spec, instruments: { [rule.key]: rule }, events: [
      event("book", rule.key, T0, { kind: "book-snapshot", bids: [], asks: [{ price: "100", quantity: "3" }] }),
    ] });
    expect(engine.report(T0).legs.map((leg) => leg.filled)).toEqual(["2", "1"]);

    engine.apply(event("mark", rule.key, T0 + 1, { kind: "mark", price: "100" }));
    engine.apply(event("other-delta", rule.key, T0 + 2, { kind: "book-delta", side: "bid", price: "99", quantity: "10" }));
    engine.apply(event("unchanged-delta", rule.key, T0 + 3, { kind: "book-delta", side: "ask", price: "100", quantity: "3" }));
    expect(engine.report(T0 + 3).legs.map((leg) => leg.filled)).toEqual(["2", "1"]);

    engine.apply(event("extra-depth", rule.key, T0 + 4, { kind: "book-delta", side: "ask", price: "100", quantity: "4" }));
    expect(engine.report(T0 + 4).legs.map((leg) => leg.filled)).toEqual(["2", "2"]);
  });

  it("shares a cumulative fraction of recorded depth across legs and absolute updates", () => {
    const stressLegs = legs.map((leg) => ({ ...leg, quantity: "3" }));
    const spec = specFor(stressLegs, fundedCash, {
      execution: { ...execution, cancelDelayMs: 2 }, terminalPolicy: "leave-open",
    });
    const snapshot = (offset: number, quantity: string): MarketEvent => event(`snapshot-${offset}`, rule.key, T0 + offset, {
      kind: "book-snapshot", bids: [], asks: [{ price: "100", quantity }],
    });
    const delta = (offset: number, quantity: string): MarketEvent => event(`delta-${offset}`, rule.key, T0 + offset, {
      kind: "book-delta", side: "ask", price: "100", quantity,
    });
    const events = [snapshot(0, "7"), snapshot(1, "7"), delta(2, "7"), delta(3, "6"), delta(4, "7"), snapshot(5, "8")];
    const stressed = { ...spec, execution: { ...spec.execution, bookLiquidityFraction: "0.5" } };
    const baseline = ArbitrageEngine.replay({ spec, instruments: { [rule.key]: rule }, events });
    expect(baseline.report(T0 + 5).legs.map((leg) => leg.filled)).toEqual(["3", "3"]);

    const input = { spec: stressed, instruments: { [rule.key]: rule }, events };
    const engine = ArbitrageEngine.replay(input, events.slice(0, 5));
    expect(engine.report(T0 + 4).legs.map((leg) => leg.filled)).toEqual(["3", "0"]);

    engine.apply(events[5]!);
    expect(engine.state.fills).toEqual(ArbitrageEngine.replay(input).state.fills);
    expect(engine.report(T0 + 5).legs.map((leg) => leg.filled)).toEqual(["3", "1"]);

    engine.requestCancel("second", T0 + 6);
    engine.apply(delta(7, "10"));
    engine.apply(delta(8, "12"));
    expect(engine.report(T0 + 8).legs[1]).toMatchObject({ filled: "2", status: "cancelled", lateReports: 1 });
  });

  it("uses observed crossing depth and maker queues when aggressive capacity is zero", () => {
    const first = marketLeg("queued", rule.key, "buy", "1");
    const second = marketLeg("crossing", rule.key, "buy", "1");
    const spec = specFor([
      { ...first, orderType: "limit", limitPrice: "99", postOnly: true },
      { ...second, orderType: "limit", limitPrice: "100", postOnly: true },
      marketLeg("aggressive", rule.key, "buy", "1"),
    ], fundedCash, {
      execution: { ...execution, bookLiquidityFraction: "0", queueModel: "queue-position" }, terminalPolicy: "leave-open",
    });
    const engine = ArbitrageEngine.replay({ spec, instruments: { [rule.key]: rule }, events: [
      event("book", rule.key, T0, { kind: "book-snapshot", bids: [{ price: "99", quantity: "2" }], asks: [{ price: "100", quantity: "5" }] }),
    ] });
    expect(engine.report(T0).legs[1]).toMatchObject({ status: "rejected", reasons: ["POST_ONLY_WOULD_CROSS"] });

    engine.apply(event("queue", rule.key, T0 + 1, { kind: "trade", price: "99", quantity: "2", aggressor: "sell", tradeId: "queue" }));
    expect(engine.state.fills).toHaveLength(0);
    engine.apply(event("fill", rule.key, T0 + 2, { kind: "trade", price: "99", quantity: "1", aggressor: "sell", tradeId: "fill" }));
    expect(engine.state.fills).toMatchObject([{ clientOrderId: "queued", quantity: "1", liquidity: "maker", reason: "trade" }]);
  });

  it.each(["-0.01", "1.01", "NaN"])("rejects an invalid book liquidity fraction %s", (bookLiquidityFraction) => {
    const spec = specFor(legs, fundedCash, { execution: { ...execution, bookLiquidityFraction } });
    expect(() => ArbitrageEngine.replay({ spec, instruments: { [rule.key]: rule }, events: [] })).toThrow(/book liquidity fraction/i);
  });

  it.each(["trade-through", "queue-position", "depth-share"] as const)("shares each recorded print under %s without replaying its volume", (queueModel) => {
    const makerLegs = legs.map((leg): BasketLeg => ({ ...leg, orderType: "limit", limitPrice: "100", postOnly: true }));
    const spec = specFor(makerLegs, fundedCash, { execution: { ...execution, queueModel, depthShare: "0.75" }, terminalPolicy: "leave-open" });
    const engine = ArbitrageEngine.replay({ spec, instruments: { [rule.key]: rule }, events: [
      event("book", rule.key, T0, { kind: "book-snapshot", bids: [{ price: "100", quantity: "2" }], asks: [{ price: "101", quantity: "5" }] }),
    ] });
    const print = (id: string, offset: number, tradeId: string, quantity: string): MarketEvent => event(id, rule.key, T0 + offset, {
      kind: "trade", price: queueModel === "trade-through" ? "99" : "100", quantity, aggressor: "sell", tradeId,
    });
    if (queueModel === "queue-position") {
      engine.apply(print("queue-1", 1, "queue-1", "1"));
      engine.apply(print("queue-1-copy", 2, "queue-1", "1"));
      engine.apply(print("queue-2", 3, "queue-2", "1"));
      expect(engine.state.fills).toHaveLength(0);
    }

    engine.apply(print("fill", 4, "print-1", "3"));
    expect(engine.state.fills.map(({ clientOrderId, quantity, liquidity }) => [clientOrderId, quantity, liquidity])).toEqual([
      ["first", "2", "maker"], ["second", "1", "maker"],
    ]);
    engine.apply(event("other-event", rule.key, T0 + 5, { kind: "mark", price: "100" }));
    engine.apply(print("fill-copy", 6, "print-1", "3"));
    expect(engine.report(T0 + 6).legs.map((leg) => leg.filled)).toEqual(["2", "1"]);
  });

  it.each(["trade-through", "queue-position", "depth-share"] as const)("prices both passive sides at their limits under %s", (queueModel) => {
    const makerRule = { ...rule, contractMultiplier: "0.5" };
    const spec = specFor([
      { ...marketLeg("bid", rule.key, "buy", "2"), orderType: "limit", limitPrice: "100", postOnly: true },
      { ...marketLeg("ask", rule.key, "sell", "2"), orderType: "limit", limitPrice: "102", postOnly: true },
    ], fundedCash, {
      execution: { ...execution, queueModel, depthShare: "0.75", makerFeeRate: "0.01" }, terminalPolicy: "leave-open",
    });
    const engine = ArbitrageEngine.replay({ spec, instruments: { [rule.key]: makerRule }, events: [
      event("book", rule.key, T0, { kind: "book-snapshot", bids: [{ price: "100", quantity: "1" }], asks: [{ price: "102", quantity: "1" }] }),
      event("sell-through", rule.key, T0 + 1, { kind: "trade", price: "99", quantity: "3", aggressor: "sell", tradeId: "1" }),
      event("buy-through", rule.key, T0 + 2, { kind: "trade", price: "103", quantity: "3", aggressor: "buy", tradeId: "2" }),
      event("mark", rule.key, T0 + 3, { kind: "mark", price: "101" }),
    ] });
    const report = engine.finish(T0 + 30_002);

    expect(engine.state.fills).toMatchObject([
      { clientOrderId: "bid", price: "100", quantity: "2", fee: "1", liquidity: "maker", reason: "trade", sourceEventId: "sell-through" },
      { clientOrderId: "ask", price: "102", quantity: "2", fee: "1.02", liquidity: "maker", reason: "trade", sourceEventId: "buy-through" },
    ]);
    expect(report.accounts[0]).toMatchObject({ cash: "999.98", realized: "2", positions: [] });
    expect(report.pnl).toMatchObject({ netPnl: "-0.02", pricePnl: "2", fees: "2.02", reconciled: true });
    expect(report.markout).toMatchObject([{ markout: "1" }, { markout: "1" }]);
  });
});

describe("quotes, cash limits and markout", () => {
  it("only executes market orders at the requested quote side and keeps the valuation mark", () => {
    const rule = instrument({ key: "binance:QUOTE", venue: "binance", productId: "QUOTE" });
    const legs = [marketLeg("buy", rule.key, "buy", "1"), marketLeg("sell", rule.key, "sell", "1")];
    const spec = specFor(legs, fundedCash, { terminalPolicy: "leave-open" });
    const engine = ArbitrageEngine.replay({ spec, instruments: { [rule.key]: rule }, events: [
      event("index", rule.key, T0, { kind: "index", price: "99" }),
      event("mark", rule.key, T0 + 1, { kind: "mark", price: "100" }),
    ] });
    expect(engine.state.fills).toHaveLength(0);

    engine.apply(event("bid-only", rule.key, T0 + 2, { kind: "quote", bid: "90", ask: null }));
    const bid = engine.report(T0 + 2);
    expect(bid.legs.map((leg) => leg.filled)).toEqual(["0", "1"]);
    expect(bid.pnl).toMatchObject({ netPnl: "-10", reconciled: true });

    engine.apply(event("ask-only", rule.key, T0 + 3, { kind: "quote", bid: null, ask: "110" }));
    expect(engine.state.fills.map(({ side, price, reason }) => [side, price, reason])).toEqual([
      ["sell", "90", "quote"], ["buy", "110", "quote"],
    ]);
    expect(engine.state.fills.map((fill) => fill.sourceEventId)).toEqual(["bid-only", "ask-only"]);
    expect(engine.report(T0 + 3).risk.breaches).toContain(`QUOTE_ONLY_FILL:${rule.key}`);
  });

  it("waits for sized book depth when the liquidity fraction is explicitly configured", () => {
    const rule = instrument({ key: "binance:SIZED", venue: "binance", productId: "SIZED" });
    const legs = [marketLeg("buy", rule.key, "buy", "1"), marketLeg("sell", rule.key, "sell", "1")];
    const spec = specFor(legs, fundedCash, { execution: { ...execution, bookLiquidityFraction: "1" }, terminalPolicy: "leave-open" });
    const engine = ArbitrageEngine.replay({ spec, instruments: { [rule.key]: rule }, events: [
      event("quote", rule.key, T0, { kind: "quote", bid: "99", ask: "100" }),
    ] });
    expect(engine.state.fills).toHaveLength(0);
    engine.apply(event("book", rule.key, T0 + 1, {
      kind: "book-snapshot", bids: [{ price: "98", quantity: "1" }], asks: [{ price: "101", quantity: "1" }],
    }));
    expect(engine.state.fills).toMatchObject([
      { side: "buy", price: "101", quantity: "1", reason: "book" },
      { side: "sell", price: "98", quantity: "1", reason: "book" },
    ]);
  });

  it("attributes delayed book fills to the snapshot or delta that supplied each level", () => {
    const rule = instrument({ key: "binance:DELAYED", venue: "binance", productId: "DELAYED" });
    const spec = specFor([marketLeg("buy", rule.key, "buy", "2"), marketLeg("sell", rule.key, "sell", "1")], fundedCash, {
      execution: { ...execution, orderDelayMs: 10 }, terminalPolicy: "leave-open",
    });
    const engine = ArbitrageEngine.replay({ spec, instruments: { [rule.key]: rule }, events: [
      event("snapshot", rule.key, T0, { kind: "book-snapshot", bids: [{ price: "99", quantity: "1" }],
        asks: [{ price: "101", quantity: "1" }, { price: "102", quantity: "1" }] }),
      event("delta", rule.key, T0 + 5, { kind: "book-delta", side: "ask", price: "100", quantity: "1" }),
      event("activation", rule.key, T0 + 10, { kind: "mark", price: "100" }),
    ] });
    expect(engine.state.fills).toMatchObject([
      { reason: "book", price: "100", at: T0 + 10, sourceEventId: "delta" },
      { reason: "book", price: "101", at: T0 + 10, sourceEventId: "snapshot" },
      { reason: "book", price: "99", at: T0 + 10, sourceEventId: "snapshot" },
    ]);
  });

  it("uses index observations for valuation without letting them drive a modeled terminal fill", () => {
    const rule = instrument({ key: "binance:TERMINAL", venue: "binance", productId: "TERMINAL" });
    const legs = [marketLeg("first", rule.key, "buy", "1"), marketLeg("second", rule.key, "buy", "1")];
    const spec = specFor(legs, fundedCash);
    const quote = event("open", rule.key, T0, { kind: "quote", bid: "99", ask: "100" });
    const mark = event("mark", rule.key, T0 + 1, { kind: "mark", price: "110" });
    const index = event("index", rule.key, T0 + 2, { kind: "index", price: "125" });
    const instruments = { [rule.key]: rule };

    const indexOnly = ArbitrageEngine.replay({ spec, instruments, events: [quote, index] }).finish(T0 + 2);
    expect(indexOnly.accounts[0]).toMatchObject({ cash: "1000", positions: [{ quantity: "2" }] });
    expect(indexOnly.pnl).toMatchObject({ netPnl: "50", positionValueDelta: "50" });
    expect(indexOnly.risk.breaches).toContain(`MISSING_MARK_FOR_TERMINAL_CLOSE:${rule.key}`);

    const marked = ArbitrageEngine.replay({ spec, instruments, events: [quote, mark, index] }).finish(T0 + 2);
    expect(marked.accounts[0]).toMatchObject({ cash: "1020", positions: [] });
    expect(marked.pnl).toMatchObject({ netPnl: "20", positionValueDelta: "0" });
    expect(marked.risk.breaches).toContain(`MODELLED_TERMINAL_CLOSE:${rule.key}`);
  });

  it.each([
    { source: "book-snapshot", cash: "25.75", fee: "1.25" },
    { source: "quote", cash: "25.75", fee: "1.25" },
    { source: "trade", cash: "24.225", fee: "2.525" },
  ] as const)("rounds a spot fill from $source down to the affordable lot including fees", ({ source, cash, fee }) => {
    const spot = instrument({ key: "binance:CASH", venue: "binance", productId: "CASH", marketType: "spot", quantityUnit: "base", quantityStep: "0.25" });
    const other = instrument({ key: "binance:OTHER", venue: "binance", productId: "OTHER", marketType: "spot", quantityUnit: "base" });
    const buy = marketLeg("buy", spot.key, "buy", "1");
    const legs = [source === "trade" ? { ...buy, orderType: "limit" as const, limitPrice: "101" } : buy, marketLeg("other", other.key, "sell", "1")];
    const spec = specFor(legs, [{ ...fundedCash[0]!, amount: "52" }], {
      execution: { ...execution, makerFeeRate: "0.1", takerFeeRate: "0.05" }, terminalPolicy: "leave-open",
    });
    const payload: MarketEventPayload = source === "book-snapshot"
      ? { kind: source, bids: [], asks: [{ price: "100", quantity: "5" }] }
      : source === "trade"
        ? { kind: source, price: "100", quantity: "5", aggressor: "sell", tradeId: "print" }
        : { kind: source, bid: "99", ask: "100" };
    const engine = ArbitrageEngine.replay({ spec, instruments: { [spot.key]: spot, [other.key]: other }, events: [event("liquidity", spot.key, T0, payload)] });
    const report = engine.report(T0);
    expect(report.legs[0]).toMatchObject({ status: "partially-filled", filled: "0.25", remaining: "0.75", fees: fee });
    expect(report.accounts[0]?.cash).toBe(cash);

    if (source === "quote") {
      engine.apply(event("cash-from-sale", other.key, T0 + 1, { kind: "quote", bid: "100", ask: null }));
      engine.apply(event("spot-mark", spot.key, T0 + 2, { kind: "mark", price: "100" }));
      expect(engine.report(T0 + 2).legs[0]?.filled).toBe("0.25");

      engine.apply(event("new-quote", spot.key, T0 + 3, { kind: "quote", bid: "99", ask: "100" }));
      expect(engine.report(T0 + 3).legs[0]?.filled).toBe("1");
    }
  });

  it("computes markout per equivalent base unit instead of per contract", () => {
    const rule = instrument({ key: "binance:MULTIPLIER", venue: "binance", productId: "MULTIPLIER", contractMultiplier: "0.1" });
    const legs = [marketLeg("long", rule.key, "buy", "20"), marketLeg("short", rule.key, "sell", "20")];
    const spec = specFor(legs, fundedCash, { terminalPolicy: "leave-open" });
    const engine = ArbitrageEngine.replay({ spec, instruments: { [rule.key]: rule }, events: [
      event("book", rule.key, T0, { kind: "book-snapshot", bids: [{ price: "100", quantity: "20" }], asks: [{ price: "105", quantity: "20" }] }),
    ] });
    expect(engine.report(T0).markout).toHaveLength(0);
    engine.apply(event("mark", rule.key, T0 + 30_000, { kind: "mark", price: "110" }));
    const report = engine.finish(T0 + 30_000);
    expect(report.markout).toMatchObject([{ horizonMs: 30_000, markout: "10" }, { horizonMs: 30_000, markout: "-20" }]);
    expect(report.pnl).toMatchObject({ netPnl: "-10", reconciled: true });
  });
});
