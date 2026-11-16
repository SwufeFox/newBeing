import { sql } from "drizzle-orm";
import { decimal as ledgerDecimal } from "@newbeing/core";
import { getDatabase } from "./db.js";

type LegacyRow = {
  id: string;
  quoteBalance: number;
  baseBalance: number;
  averageEntryPrice: number | null;
  realizedPnl: number;
  updatedAt: number;
};
type OrderCounts = { accountId: string | null; orderCount: number; pendingOrderCount: number };
type SpotRow = { id: string; payloadExchange: string | null; quote: string | null; balances: string | null; positions: string | null };
type EmbeddedCounts = { id: string; orderCount: number; pendingOrderCount: number };
type DerivativesRow = { id: string; venue: string | null; settle: string | null; available: string | null; realizedPnl: string | null; feesPaid: string | null; positions: string | null; orderCount: number; pendingOrderCount: number };

export class AccountOverviewReplayBlockedError extends Error {
  constructor() {
    super("Ordinary Paper account overview is unavailable during Replay.");
    this.name = "AccountOverviewReplayBlockedError";
  }
}

const pendingStatuses = "'created', 'submitted', 'unknown'";
const knownExchanges: Record<string, string> = {
  "binance-spot": "binance",
  "coinbase-spot": "coinbaseexchange",
  "okx-spot": "okx",
  "kraken-spot": "kraken",
};
function legacyIdentity(id: string): { venue: string | null; base: string | null; quote: string | null } {
  const parts = id.split(":");
  const venue = parts[1] ? knownExchanges[parts[1]] ?? null : null;
  if (parts[0] === "paper" && parts.length === 4 && venue && /^[A-Z0-9]{2,20}$/.test(parts[2]!) && /^[A-Z0-9]{2,20}$/.test(parts[3]!)) {
    return { venue, base: parts[2]!, quote: parts[3]! };
  }
  return { venue: parts[0] === "paper" && parts.length === 3 ? venue : null, base: null, quote: null };
}
function decimal(value: number | null | undefined): string | null {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : null;
}
function jsonObject<T>(value: string | null): T {
  if (!value) throw new Error("Account record is missing its balances or positions.");
  const parsed: unknown = JSON.parse(value);
  if (parsed === null || typeof parsed !== "object") throw new Error("Invalid account record.");
  return parsed as T;
}

/** Read all existing Paper wallets from one SQLite snapshot without creating accounts or loading order/fill history. */
export function getAccountOverview(now: () => number = Date.now) {
  const db = getDatabase();
  return db.transaction(() => {
    const workspace = db.get<{ payload: string }>(sql`SELECT payload FROM workspace_states WHERE id = 1`);
    if (workspace && (JSON.parse(workspace.payload) as { activeWorkspace?: unknown }).activeWorkspace === "replay") {
      throw new AccountOverviewReplayBlockedError();
    }

    const legacy = db.all<LegacyRow>(sql`SELECT id, quote_balance AS quoteBalance, base_balance AS baseBalance, average_entry_price AS averageEntryPrice, realized_pnl AS realizedPnl, updated_at AS updatedAt FROM paper_accounts WHERE id NOT LIKE 'paper:replay:%' ORDER BY id`);
    const legacyCounts = db.all<OrderCounts>(sql`
      SELECT account_id AS accountId, COUNT(*) AS orderCount,
        SUM(CASE WHEN status IN (${sql.raw(pendingStatuses)}) THEN 1 ELSE 0 END) AS pendingOrderCount
      FROM paper_orders GROUP BY account_id`);
    const legacyCountMap = new Map(legacyCounts.map((row) => [row.accountId, row]));
    const unboundPending = legacyCountMap.get(null)?.pendingOrderCount ?? 0;

    const spot = db.all<SpotRow>(sql`
      SELECT id, json_extract(payload, '$.exchange') AS payloadExchange,
        json_extract(payload, '$.quote') AS quote,
        json_extract(payload, '$.balances') AS balances,
        json_extract(payload, '$.positions') AS positions
      FROM spot_accounts ORDER BY id`);
    const spotCounts = db.all<EmbeddedCounts>(sql`
      SELECT s.id, COUNT(o.key) AS orderCount,
        SUM(CASE WHEN json_extract(o.value, '$.status') IN (${sql.raw(pendingStatuses)}) THEN 1 ELSE 0 END) AS pendingOrderCount
      FROM spot_accounts s LEFT JOIN json_each(s.payload, '$.orders') o GROUP BY s.id`);
    const spotCountMap = new Map(spotCounts.map((row) => [row.id, row]));

    const derivatives = db.all<DerivativesRow>(sql`
      SELECT a.id, json_extract(a.payload, '$.venue') AS venue,
        json_extract(a.payload, '$.settle') AS settle,
        json_extract(a.payload, '$.available') AS available,
        json_extract(a.payload, '$.realizedPnl') AS realizedPnl,
        json_extract(a.payload, '$.feesPaid') AS feesPaid,
        json_extract(a.payload, '$.positions') AS positions,
        (SELECT COALESCE(MAX(sequence), 0) FROM derivatives_orders o WHERE o.account_id = a.id) AS orderCount,
        0 AS pendingOrderCount
      FROM derivatives_accounts a ORDER BY a.id`);

    const wallets = [
      ...legacy.map((row) => {
        const identity = legacyIdentity(row.id);
        const counts = legacyCountMap.get(row.id);
        const unavailable = unboundPending > 0 || (counts?.pendingOrderCount ?? 0) > 0;
        return {
          id: row.id, kind: "legacy-spot" as const, venue: identity.venue,
          symbol: identity.base && identity.quote ? `${identity.base}/${identity.quote}` : null,
          settlement: identity.quote,
          balances: [
            { asset: identity.base, role: "base" as const, total: decimal(row.baseBalance), available: unavailable ? null : decimal(row.baseBalance), reserved: null },
            { asset: identity.quote, role: "quote" as const, total: decimal(row.quoteBalance), available: unavailable ? null : decimal(row.quoteBalance), reserved: null },
          ],
          positions: row.baseBalance > 0 ? [{ symbol: identity.base && identity.quote ? `${identity.base}/${identity.quote}` : null, instrumentId: null, kind: "spot" as const, side: "spot" as const, quantity: String(row.baseBalance), entryPrice: decimal(row.averageEntryPrice), margin: null, expiry: null }] : [],
          realizedPnl: decimal(row.realizedPnl), feesPaid: null,
          pendingOrderCount: counts?.pendingOrderCount ?? 0, orderCount: counts?.orderCount ?? 0, updatedAt: row.updatedAt,
        };
      }),
      ...spot.map((row) => {
        const balances = jsonObject<Record<string, { total?: number; reserved?: number }>>(row.balances);
        const positions = jsonObject<Record<string, { costBasis?: number; realizedPnl?: number }>>(row.positions);
        const counts = spotCountMap.get(row.id);
        const realized = Object.values(positions).map((position) => position.realizedPnl);
        return {
          id: row.id, kind: "shared-spot" as const,
          venue: row.payloadExchange && Object.values(knownExchanges).includes(row.payloadExchange) && row.id === `paper:shared-spot:v1:${row.payloadExchange}:${row.quote}` ? row.payloadExchange : null,
          symbol: null, settlement: row.quote,
          balances: Object.entries(balances).sort(([a], [b]) => a.localeCompare(b)).map(([asset, balance]) => {
            const total = decimal(balance.total);
            const reserved = decimal(balance.reserved);
            const available = total !== null && reserved !== null ? ledgerDecimal(balance.total!).minus(reserved).toString() : null;
            return { asset, role: asset === row.quote ? "quote" as const : "asset" as const, total, available, reserved };
          }),
          positions: Object.entries(positions).sort(([a], [b]) => a.localeCompare(b)).flatMap(([symbol, position]) => {
            const holding = balances[symbol.split("/")[0] ?? ""]?.total;
            const quantity = decimal(holding);
            if (quantity === null) throw new Error("Shared spot position has no known asset balance.");
            if (holding === 0) return [];
            return [{
              symbol, instrumentId: null, kind: "spot" as const, side: "spot" as const, quantity,
              entryPrice: decimal(position.costBasis) === null ? null : ledgerDecimal(position.costBasis!).div(quantity).toString(),
              margin: null, expiry: null,
            }];
          }),
          realizedPnl: realized.every((value) => typeof value === "number" && Number.isFinite(value))
            ? realized.reduce((sum, value) => sum.plus(value!), ledgerDecimal(0)).toString() : null,
          feesPaid: null,
          pendingOrderCount: counts?.pendingOrderCount ?? 0, orderCount: counts?.orderCount ?? 0, updatedAt: null,
        };
      }),
      ...derivatives.map((row) => {
        const positions = jsonObject<Array<{ instrumentId: string; kind: "perpetual" | "future" | "option"; side: "long" | "short"; quantity: string; entryPrice: string; margin: string; expiry: number | null }>>(row.positions);
        if (!Array.isArray(positions)) throw new Error("Invalid derivatives positions.");
        return {
          id: row.id, kind: "derivatives" as const,
          venue: row.venue && ["okx", "deribit"].includes(row.venue) && row.id === `derivatives:${encodeURIComponent(row.venue)}:${encodeURIComponent(row.settle ?? "")}` ? row.venue : null,
          symbol: null, settlement: row.settle,
          balances: [{ asset: row.settle, role: "settlement" as const, total: null, available: row.available, reserved: null }],
          positions: positions.map((position) => {
            if (!position || !["perpetual", "future", "option"].includes(position.kind) || !["long", "short"].includes(position.side) || typeof position.instrumentId !== "string" || typeof position.quantity !== "string") {
              throw new Error("Incomplete derivatives position.");
            }
            return { symbol: null, instrumentId: position.instrumentId, kind: position.kind, side: position.side, quantity: position.quantity, entryPrice: position.entryPrice ?? null, margin: position.margin ?? null, expiry: position.expiry ?? null };
          }),
          realizedPnl: row.realizedPnl, feesPaid: row.feesPaid,
          pendingOrderCount: row.pendingOrderCount, orderCount: row.orderCount, updatedAt: null,
        };
      }),
    ];
    const normalWallets = wallets.filter((wallet) => !wallet.id.startsWith("paper:replay:"));
    return {
      mode: "paper" as const,
      source: "local-ledger" as const,
      asOf: now(),
      wallets: normalWallets,
      summary: {
        walletCount: normalWallets.length,
        positionCount: normalWallets.reduce((total, wallet) => total + wallet.positions.length, 0),
        pendingOrderCount: normalWallets.reduce((total, wallet) => total + wallet.pendingOrderCount, unboundPending),
        unassignedPendingOrderCount: unboundPending,
      },
    };
  });
}
