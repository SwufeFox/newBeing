import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { closeDatabaseForTests, getAccountOverview, getDatabase, saveWorkspaceState } from "../src/index.js";
import { createSpotAccount, DEFAULT_WORKSPACE_STATE } from "@newbeing/core";

let directory: string;
const previousDirectory = process.env.NEWBEING_DATA_DIR;
beforeEach(() => {
  closeDatabaseForTests();
  directory = mkdtempSync(path.join(tmpdir(), "newbeing-account-overview-"));
  process.env.NEWBEING_DATA_DIR = directory;
});
afterEach(() => {
  closeDatabaseForTests();
  if (previousDirectory === undefined) delete process.env.NEWBEING_DATA_DIR; else process.env.NEWBEING_DATA_DIR = previousDirectory;
  rmSync(directory, { recursive: true, force: true });
});

describe("read-only account overview", () => {
  it("returns an empty overview without seeding any wallet", () => {
    expect(getAccountOverview(() => 123)).toEqual({
      mode: "paper", source: "local-ledger", asOf: 123, wallets: [],
      summary: { walletCount: 0, positionCount: 0, pendingOrderCount: 0, unassignedPendingOrderCount: 0 },
    });
    expect(getDatabase().get<{ count: number }>(sql`SELECT COUNT(*) AS count FROM paper_accounts`)?.count).toBe(0);
    expect(getDatabase().get<{ count: number }>(sql`SELECT COUNT(*) AS count FROM spot_accounts`)?.count).toBe(0);
    expect(getDatabase().get<{ count: number }>(sql`SELECT COUNT(*) AS count FROM derivatives_accounts`)?.count).toBe(0);
  });

  it("keeps ambiguous legacy ownership unknown and excludes Replay wallets", () => {
    const db = getDatabase();
    db.run(sql`INSERT INTO paper_accounts (id, quote_balance, base_balance, average_entry_price, cost_basis, realized_pnl, fee_rate, updated_at) VALUES ('legacy-unresolved', 42.5, 2, NULL, NULL, 1.25, 0.001, 77)`);
    db.run(sql`INSERT INTO paper_accounts (id, quote_balance, base_balance, average_entry_price, cost_basis, realized_pnl, fee_rate, updated_at) VALUES ('paper:replay:session:BTC:USDT', 100, 1, 20, NULL, 0, 0.001, 88)`);
    db.run(sql`INSERT INTO paper_orders (client_order_id, account_id, symbol, side, quantity, status, fill_price, fee, created_at) VALUES ('unbound-intent', NULL, 'BTC/USDT', 'buy', 1, 'unknown', NULL, 0, '2026-01-01T00:00:00.000Z')`);

    const overview = getAccountOverview(() => 999);
    expect(overview.wallets).toHaveLength(1);
    expect(overview.wallets.some((wallet) => wallet.id.startsWith("paper:replay:"))).toBe(false);
    expect(overview.wallets.find((wallet) => wallet.id === "legacy-unresolved")).toMatchObject({
      venue: null, symbol: null, balances: [
        { asset: null, role: "base", total: "2", available: null },
        { asset: null, role: "quote", total: "42.5", available: null },
      ],
    });
    expect(overview.summary.unassignedPendingOrderCount).toBe(1);
    expect(overview.summary.pendingOrderCount).toBe(1);
  });

  it("projects balances, positions and counts from all normal wallet kinds without exposing histories", () => {
    const db = getDatabase();
    db.run(sql`INSERT INTO paper_accounts (id, quote_balance, base_balance, average_entry_price, cost_basis, realized_pnl, fee_rate, updated_at) VALUES ('paper:binance-spot:BTC:USDT', 90, 2, 10, 20, 3, 0.001, 100)`);
    db.run(sql`INSERT INTO paper_orders (client_order_id, account_id, symbol, side, quantity, status, fill_price, fee, created_at) VALUES ('legacy-order', 'paper:binance-spot:BTC:USDT', 'BTC/USDT', 'buy', 1, 'submitted', NULL, 0, '2026-01-01T00:00:00.000Z')`);
    const spotState = { id: "paper:shared-spot:v1:okx:USDT", exchange: "okx", quote: "USDT", balances: { USDT: { total: 100, reserved: 10 }, BTC: { total: 2, reserved: 0 } }, positions: { "BTC/USDT": { costBasis: 20, realizedPnl: 4 } }, orders: [{ status: "unknown" }, { status: "filled" }], fills: [{ secret: "not returned" }], ledger: [{ secret: "not returned" }] };
    db.run(sql`INSERT INTO spot_accounts (id, payload) VALUES (${spotState.id}, ${JSON.stringify(spotState)})`);
    const derivativesId = "derivatives:okx:USDT";
    const derivativesState = { id: derivativesId, venue: "okx", settle: "USDT", available: "80.25", initialBalance: "100", feeRate: "0.001", realizedPnl: "2.5", feesPaid: "0.3", positions: [{ instrumentId: "okx:perpetual:BTC-USDT-SWAP", kind: "perpetual", side: "long", quantity: "2", entryPrice: "10", margin: "5", expiry: null }], policy: {} };
    db.run(sql`INSERT INTO derivatives_accounts (id, payload) VALUES (${derivativesId}, ${JSON.stringify(derivativesState)})`);
    db.run(sql`INSERT INTO derivatives_orders (account_id, sequence, client_order_id, instrument_id, payload) VALUES (${derivativesId}, 1, 'filled-order', 'okx:perpetual:BTC-USDT-SWAP', '{}')`);

    const overview = getAccountOverview();
    expect(overview.summary).toEqual({ walletCount: 3, positionCount: 3, pendingOrderCount: 2, unassignedPendingOrderCount: 0 });
    expect(overview.wallets.find((wallet) => wallet.kind === "legacy-spot")).toMatchObject({ pendingOrderCount: 1, orderCount: 1, positions: [{ quantity: "2", entryPrice: "10" }], balances: [{ available: null }, { available: null }] });
    const shared = overview.wallets.find((wallet) => wallet.kind === "shared-spot")!;
    expect(shared).toMatchObject({ venue: "okx", pendingOrderCount: 1, orderCount: 2, positions: [{ symbol: "BTC/USDT", quantity: "2", entryPrice: "10" }] });
    expect(shared).not.toHaveProperty("orders");
    expect(shared).not.toHaveProperty("fills");
    expect(shared).not.toHaveProperty("ledger");
    expect(overview.wallets.find((wallet) => wallet.kind === "derivatives")).toMatchObject({
      balances: [{ asset: "USDT", total: null, available: "80.25", reserved: null }],
      positions: [{ instrumentId: "okx:perpetual:BTC-USDT-SWAP", quantity: "2", entryPrice: "10", margin: "5" }],
      orderCount: 1,
    });
  });

  it("keeps Coinbase identity, decimal availability and closed positions accurate", () => {
    const account = createSpotAccount("coinbaseexchange", "USD");
    account.balances = { USD: { total: 0.3, reserved: 0.1 }, BTC: { total: 0, reserved: 0 }, ETH: { total: 0, reserved: 0 } };
    account.positions = { "BTC/USD": { costBasis: 0, realizedPnl: 0.1 }, "ETH/USD": { costBasis: 0, realizedPnl: 0.2 } };
    getDatabase().run(sql`INSERT INTO spot_accounts (id, payload) VALUES (${account.id}, ${JSON.stringify(account)})`);
    const overview = getAccountOverview();
    expect(overview.wallets[0]).toMatchObject({ venue: "coinbaseexchange", positions: [], realizedPnl: "0.3" });
    expect(overview.wallets[0]!.balances.find((balance) => balance.asset === "USD")).toMatchObject({ total: "0.3", reserved: "0.1", available: "0.2" });
    expect(overview.summary.positionCount).toBe(0);
  });

  it("rejects ordinary overview reads during Replay", () => {
    saveWorkspaceState({ ...DEFAULT_WORKSPACE_STATE, activeWorkspace: "replay" });
    expect(() => getAccountOverview()).toThrow("unavailable during Replay");
    expect(getDatabase().get<{ count: number }>(sql`SELECT COUNT(*) AS count FROM paper_accounts`)?.count).toBe(0);
  });
});
