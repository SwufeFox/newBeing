import { Decimal } from "decimal.js";
import type { CapitalAllocation, ExecutionModel, ExperimentSpec, RunReport } from "./types.js";
import { canonicalJson } from "../canonical.js";

/** Arbitrage money/quantity arithmetic. Same precision class as the Paper ledger,
 *  but every call takes and returns decimal strings so native currency units are
 *  never round-tripped through binary floating point. */
const ArbDecimal = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_HALF_UP });
export const ARB_PRECISION = { quantityDecimals: 12, moneyDecimals: 12, rounding: "half-up", priceDecimals: 12 } as const;

export class ArbitrageValidationError extends Error {}

export function arbDecimal(value: string, name: string): Decimal {
  if (typeof value !== "string" || value.length === 0 || value.length > 80 || !/^-?\d+(?:\.\d+)?$/.test(value)) {
    throw new ArbitrageValidationError(`${name} must be a decimal string.`);
  }
  const parsed = new ArbDecimal(value);
  if (!parsed.isFinite()) throw new ArbitrageValidationError(`${name} must be finite.`);
  if (parsed.decimalPlaces() > ARB_PRECISION.priceDecimals) throw new ArbitrageValidationError(`${name} exceeds ${ARB_PRECISION.priceDecimals} decimal places.`);
  return parsed;
}

export function arbPositive(value: string, name: string): Decimal {
  const parsed = arbDecimal(value, name);
  if (parsed.lte(0)) throw new ArbitrageValidationError(`${name} must be positive.`);
  return parsed;
}

/** Fixed-point string, never exponent notation and never a float. */
export function arbString(value: Decimal): string {
  const fixed = value.toFixed(ARB_PRECISION.moneyDecimals);
  const trimmed = fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed;
  return trimmed === "-0" ? "0" : trimmed;
}

/** Paired PnL is available only after both runs reconcile in the same currency. */
export function arbitrageNetPnlDelta(baseline: RunReport, scenario: RunReport): string | null {
  const before = baseline.pnl;
  const after = scenario.pnl;
  if (baseline.status !== "completed" || scenario.status !== "completed" ||
    !before.reconciled || !after.reconciled || !before.comparable || !after.comparable ||
    baseline.evidence.state === "invalid" || scenario.evidence.state === "invalid" ||
    before.currency === null || before.currency !== after.currency || before.netPnl === null || after.netPnl === null) return null;
  return arbString(new ArbDecimal(after.netPnl).minus(before.netPnl));
}

export function arbMul(left: Decimal, right: Decimal): Decimal { return left.times(right); }

/** Base-asset equivalent of a contract quantity under one instrument spec's multiplier. */
export function baseEquivalent(quantity: Decimal, contractMultiplier: Decimal): Decimal {
  return quantity.times(contractMultiplier);
}

export interface LegBalance {
  /** Contract or base units held, signed: positive long, negative short. */
  quantity: Decimal;
  multiplier: Decimal;
}

/** Net base-asset exposure of a set of legs, grouped by underlying. */
export function netExposure(legs: readonly { underlying: string; quantity: Decimal; multiplier: Decimal }[]): Map<string, Decimal> {
  const exposure = new Map<string, Decimal>();
  for (const leg of legs) {
    const current = exposure.get(leg.underlying) ?? new ArbDecimal(0);
    exposure.set(leg.underlying, current.plus(baseEquivalent(leg.quantity, leg.multiplier)));
  }
  return exposure;
}

export interface SizingPlan { legs: { clientOrderId: string; quantity: string }[]; residual: { underlying: string; units: string }[]; contractMismatch: boolean }

/**
 * Match two legs by base-asset exposure instead of by contract count or notional.
 * A leg pair whose multipliers differ needs different contract counts to be flat;
 * equal contract counts leave a residual that must be reported, not hidden.
 */
export function planBalancedLegs(input: {
  legs: readonly { clientOrderId: string; multiplier: string; targetUnits?: string }[];
  targetUnits: string;
}): SizingPlan {
  arbPositive(input.targetUnits, "target units");
  if (input.legs.length !== 2) throw new ArbitrageValidationError("Balanced planning requires exactly two legs.");
  const target = arbDecimal(input.targetUnits, "target units");
  const plan = input.legs.map((leg) => {
    const multiplier = arbPositive(leg.multiplier, "contract multiplier");
    const exact = target.div(multiplier);
    return { clientOrderId: leg.clientOrderId, multiplier, exact };
  });
  // Whole contracts only when the instrument trades in contracts; both sides are
  // floored so the plan never silently over-hedges the declared target.
  const quantities = plan.map((entry) => entry.exact.toDecimalPlaces(ARB_PRECISION.quantityDecimals, Decimal.ROUND_DOWN));
  const contractMismatch = plan[0]!.multiplier.toString() !== plan[1]!.multiplier.toString();
  const achievedA = quantities[0]!.times(plan[0]!.multiplier);
  const achievedB = quantities[1]!.times(plan[1]!.multiplier);
  const residual = achievedA.minus(achievedB);
  return {
    legs: quantities.map((quantity, index) => ({ clientOrderId: plan[index]!.clientOrderId, quantity: arbString(quantity) })),
    residual: residual.isZero() ? [] : [{ underlying: "target", units: arbString(residual.abs()) }],
    contractMismatch,
  };
}

/** Fill allocation that never invents liquidity: consume only the quantity present at a price. */
export function allocateFill(requested: Decimal, available: Decimal): { filled: Decimal; remaining: Decimal } {
  if (requested.lte(0) || available.lte(0)) return { filled: new ArbDecimal(0), remaining: requested };
  const filled = Decimal.min(requested, available);
  return { filled, remaining: requested.minus(filled) };
}

export interface ExecutionCosts { notional: Decimal; fee: Decimal; slippage: Decimal }
type ExecutionRates = Pick<ExecutionModel, "makerFeeRate" | "takerFeeRate" | "slippageRate">;
export type ParsedExecutionRates = { [Field in keyof ExecutionRates]: Decimal };

function validateExecutionSize(price: Decimal, quantity: Decimal): void {
  arbPositive(price.toString(), "price");
  if (quantity.lte(0)) throw new ArbitrageValidationError("Execution quantity must be positive.");
}

function executionNotional(price: Decimal, quantity: Decimal, rate: Decimal, slippageRate: Decimal): Decimal {
  if (rate.lt(0) || rate.gt(0.1)) throw new ArbitrageValidationError("Fee rate must be within [0, 0.1].");
  if (slippageRate.lt(0) || slippageRate.gt(0.1)) throw new ArbitrageValidationError("Slippage rate must be within [0, 0.1].");
  return price.times(quantity);
}

export function executionCosts(price: Decimal, quantity: Decimal, model: ExecutionRates, liquidity: "maker" | "taker"): ExecutionCosts {
  validateExecutionSize(price, quantity);
  const rate = arbDecimal(liquidity === "maker" ? model.makerFeeRate : model.takerFeeRate, "fee rate");
  const slippageRate = arbDecimal(model.slippageRate, "slippage rate");
  const notional = executionNotional(price, quantity, rate, slippageRate);
  return { notional, fee: notional.times(rate), slippage: liquidity === "taker" ? notional.times(slippageRate) : new ArbDecimal(0) };
}

/** Fill accounting uses prepared rates and records slippage separately in its report. */
export function executionFillCosts(price: Decimal, quantity: Decimal, model: ParsedExecutionRates, liquidity: "maker" | "taker"): Pick<ExecutionCosts, "notional" | "fee"> {
  validateExecutionSize(price, quantity);
  const rate = liquidity === "maker" ? model.makerFeeRate : model.takerFeeRate;
  const notional = executionNotional(price, quantity, rate, model.slippageRate);
  return { notional, fee: notional.times(rate) };
}

/** Implementation fingerprint of everything that can change a run's arithmetic.
 *  A label or a single file is insufficient: engine, models, normalization and fees
 *  each alter the result, so each contributes its canonical descriptor. */
export function implementationDescriptor(parts: {
  engineVersion: string;
  eventReplay: string;
  matching: string;
  normalization: string;
  fees: string;
}): string {
  return canonicalJson({ format: "newbeing-arbitrage-impl-v1", ...parts });
}

/** Stable experiment identity: everything declared before the run, nothing after. */
export function experimentSpecId(spec: Omit<ExperimentSpec, "specId">): string {
  return canonicalJson(spec);
}

/** Run identity binds the spec, the event cursor range and the produced report. */
export function runOutcomeId(specId: string, report: unknown): string {
  return canonicalJson(["arbitrage-run-1", specId, report]);
}

/** Reconcile a single-currency result: cash plus marked position change must equal net PnL.
 *  Markout is a diagnostic and is deliberately excluded from this identity. */
export function reconcilePnl(input: {
  pricePnl: Decimal;
  fees: Decimal;
  funding: Decimal;
  borrowFees: Decimal;
  cashDelta: Decimal;
  positionValueDelta: Decimal;
  currency: string | null;
}): { netPnl: Decimal | null; reconciled: boolean; note: string | null } {
  const net = input.pricePnl.minus(input.fees).plus(input.funding).minus(input.borrowFees);
  const observed = input.cashDelta.plus(input.positionValueDelta);
  if (input.currency === null) return { netPnl: null, reconciled: false, note: "No common currency: native-currency reports only." };
  const reconciled = net.eq(observed);
  return { netPnl: net, reconciled, note: reconciled ? null : "Cash and position deltas do not match net PnL; investigate before trusting the result." };
}

/** Capital available to a leg is its own account's cash; profits elsewhere never transfer. */
export function accountAffordable(allocation: CapitalAllocation, required: Decimal): { affordable: boolean; shortfall: Decimal } {
  const available = arbDecimal(allocation.amount, "account capital");
  const shortfall = Decimal.max(new ArbDecimal(0), required.minus(available));
  return { affordable: shortfall.isZero(), shortfall };
}
