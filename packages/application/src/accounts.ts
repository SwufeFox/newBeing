import { getAccountOverview, AccountOverviewReplayBlockedError } from "@newbeing/storage";

export interface AccountOverviewBalance {
  asset: string | null;
  role: "base" | "quote" | "asset" | "settlement";
  total: string | null;
  available: string | null;
  reserved: string | null;
}
export interface AccountOverviewPosition {
  symbol: string | null;
  instrumentId: string | null;
  kind: "spot" | "perpetual" | "future" | "option";
  side: "spot" | "long" | "short";
  quantity: string;
  entryPrice: string | null;
  margin: string | null;
  expiry: number | null;
}
export interface AccountOverviewWallet {
  id: string;
  kind: "legacy-spot" | "shared-spot" | "derivatives";
  venue: string | null;
  symbol: string | null;
  settlement: string | null;
  balances: AccountOverviewBalance[];
  positions: AccountOverviewPosition[];
  realizedPnl: string | null;
  feesPaid: string | null;
  pendingOrderCount: number;
  orderCount: number;
  updatedAt: number | null;
}
export interface AccountOverview {
  mode: "paper";
  source: "local-ledger";
  asOf: number;
  wallets: AccountOverviewWallet[];
  summary: { walletCount: number; positionCount: number; pendingOrderCount: number; unassignedPendingOrderCount: number };
}

export class AccountOverviewReplayError extends Error {
  constructor() {
    super("Account overview is unavailable during Replay.");
    this.name = "AccountOverviewReplayError";
  }
}

export function readAccountOverview(dependencies: { now?: () => number } = {}): AccountOverview {
  try {
    return getAccountOverview(dependencies.now);
  } catch (error) {
    if (error instanceof AccountOverviewReplayBlockedError) throw new AccountOverviewReplayError();
    throw error;
  }
}
