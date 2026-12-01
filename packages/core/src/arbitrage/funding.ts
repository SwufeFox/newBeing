import type { Decimal } from "decimal.js";

type Change = { at: number; value: Decimal };

function recordChange(history: Change[], change: Change, initial?: Decimal): void {
  const last = history.at(-1);
  if (last?.at === change.at) {
    const previous = history.at(-2)?.value ?? initial;
    if (previous?.eq(change.value)) history.pop();
    else last.value = change.value;
  } else if (!(last?.value ?? initial)?.eq(change.value)) {
    history.push(change);
  }
}

function valueAt(history: readonly Change[], at: number, inclusive: boolean): Decimal | undefined {
  let left = 0, right = history.length;
  while (left < right) {
    const middle = left + Math.floor((right - left) / 2);
    const time = history[middle]!.at;
    if (time < at || time === at && inclusive) left = middle + 1;
    else right = middle;
  }
  return history[left - 1]?.value;
}

/** Late settlements can refer to any elapsed instant. Store changes to signed
 * base quantity, and retain price history only across periods of exposure. */
export class FundingJournal {
  readonly settled = new Set<number>();
  readonly problems = new Map<number, { state: "missing" | "invalid"; detail: string }>();
  private readonly positions = new Map<string, Change[]>();
  private readonly prices: Change[] = [];
  private latestPrice: Change | undefined;
  private openPositions = 0;
  private lastCloseAt: number | undefined;

  constructor(private readonly zero: Decimal) {}

  recordPosition(account: string, at: number, baseQuantity: Decimal): void {
    let history = this.positions.get(account);
    if (history === undefined) {
      if (baseQuantity.isZero()) return;
      history = [];
      this.positions.set(account, history);
    }
    const wasFlat = (history.at(-1)?.value ?? this.zero).isZero();
    if (wasFlat && !baseQuantity.isZero()) {
      if (this.openPositions === 0 && this.latestPrice) recordChange(this.prices, this.latestPrice);
      this.openPositions += 1;
    } else if (!wasFlat && baseQuantity.isZero()) {
      this.openPositions -= 1;
      if (this.openPositions === 0) this.lastCloseAt = at;
    }
    recordChange(history, { at, value: baseQuantity }, this.zero);
    if (history.length === 0) this.positions.delete(account);
  }

  recordPrice(at: number, price: Decimal): void {
    this.latestPrice = { at, value: price };
    if (this.openPositions > 0 || this.lastCloseAt === at) {
      recordChange(this.prices, this.latestPrice);
    }
  }

  positionBefore(account: string, at: number): Decimal {
    const history = this.positions.get(account);
    return (history && valueAt(history, at, false)) ?? this.zero;
  }

  priceAt(at: number): Decimal | undefined {
    const price = valueAt(this.prices, at, true);
    return price?.gt(0) ? price : undefined;
  }

  get hasHeldPosition(): boolean {
    return this.positions.size > 0;
  }

  hasPositionBefore(at: number): boolean {
    for (const history of this.positions.values()) {
      const position = valueAt(history, at, false);
      if (position && !position.isZero()) return true;
    }
    return false;
  }
}
