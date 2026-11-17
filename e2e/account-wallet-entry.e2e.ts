import { expect, test } from "@playwright/test";
import type { AccountOverview } from "@newbeing/application";
import { SPOT_EXECUTION_POLICY, type SpotAccount } from "@newbeing/core";
import { installApiMocks } from "./api-mocks.js";

// Represents an explicitly opened, empty local Paper wallet. This browser test
// exercises entry and market selection; real ledger creation is verified separately.
const account: SpotAccount = {
  version: 1, id: "paper:shared-spot:v1:binance:USDT", exchange: "binance", quote: "USDT", feeRate: 0.001,
  policy: SPOT_EXECUTION_POLICY, balances: { USDT: { total: 10_000, reserved: 0 } }, positions: {}, orders: [], fills: [], ledger: [],
};
const overview: AccountOverview = {
  mode: "paper", source: "local-ledger", asOf: Date.UTC(2026, 10, 16),
  wallets: [{ id: account.id, kind: "shared-spot", venue: "binance", symbol: null, settlement: "USDT",
    balances: [{ asset: "USDT", role: "quote", total: "10000", available: "10000", reserved: "0" }],
    positions: [], realizedPnl: "0", feesPaid: "0", pendingOrderCount: 0, orderCount: 0, updatedAt: null }],
  summary: { walletCount: 1, positionCount: 0, pendingOrderCount: 0, unassignedPendingOrderCount: 0 },
};
const markets = [
  { symbol: "BTC/USDT", base: "BTC", quote: "USDT", active: true },
  { symbol: "SOL/USDT", base: "SOL", quote: "USDT", active: true },
];

for (const entry of ["Markets", "Derivatives"] as const) {
  test(`empty Binance wallet remains accessible from Coinbase ETH/USD via ${entry}`, async ({ page }) => {
    const mock = await installApiMocks(page);
    mock.workspace.symbol = "ETH/USDT";
    await page.route("**/api/accounts", (route) => route.fulfill({ json: overview }));
    await page.route(/\/api\/spot(?:\?|$)/, (route) => {
      const url = new URL(route.request().url());
      return route.fulfill({ json: { account: url.searchParams.get("exchange") === account.exchange && url.searchParams.get("quote") === account.quote ? account : null, policy: SPOT_EXECUTION_POLICY } });
    });
    let failSearch = true;
    await page.route("**/api/markets?**", (route) => {
      const url = new URL(route.request().url());
      expect(url.searchParams.get("exchange")).toBe("binance");
      const query = (url.searchParams.get("q") ?? "").toUpperCase();
      return failSearch ? route.fulfill({ status: 502, json: { error: "Market search temporarily unavailable" } })
        : route.fulfill({ json: { items: markets.filter((item) => item.symbol.includes(query)), source: "Deterministic test fixture" } });
    });
    if (entry === "Derivatives") {
      await page.route("**/api/derivatives/**", (route) => route.continue());
    }
    await page.goto("/w/markets");
    await expect(page.getByRole("combobox", { name: "Search market [/]", exact: true })).toHaveValue("ETH/USDT");
    await page.getByRole("banner").getByLabel("Exchange", { exact: true }).selectOption("coinbaseexchange");
    await expect(page.getByRole("combobox", { name: "Search market [/]", exact: true })).toHaveValue("ETH/USD");
    if (entry === "Derivatives") await page.goto("/derivatives");
    const accountsRead = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/accounts");
    await page.getByRole("button", { name: "Account overview and market connections", exact: true }).click();
    expect((await accountsRead).status()).toBe(200);
    const dialog = page.getByRole("dialog", { name: "Account overview", exact: true });
    const wallet = dialog.locator(".account-wallet");
    const openWallet = wallet.getByRole("button", { name: "Open wallet", exact: true });
    await expect(openWallet).toBeVisible();
    await openWallet.click();
    const chooser = wallet.getByRole("region", { name: "Choose a market for this wallet", exact: true });
    const search = chooser.getByRole("searchbox", { name: "Search wallet markets", exact: true });
    await expect(search).toBeFocused();
    await expect(chooser.getByRole("alert")).toContainText("Wallet markets could not be loaded.");
    failSearch = false;
    await chooser.getByRole("button", { name: "Try again", exact: true }).click();
    const selected = markets[1]!;
    await expect(chooser.getByRole("button", { name: selected.symbol, exact: true })).toBeVisible();
    await search.fill("NO_SUCH_WALLET_MARKET");
    await expect(chooser.getByRole("status")).toHaveText("No matching markets. Try another search.");
    await expect(chooser.locator(".account-wallet-market-options button")).toHaveCount(0);
    await chooser.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(chooser).toHaveCount(0);
    await expect(openWallet).toBeFocused();
    await openWallet.click();
    await expect(search).toHaveValue("");
    await chooser.getByRole("button", { name: selected.symbol, exact: true }).click();
    await expect(dialog).toBeHidden();
    await page.waitForURL(/\/w\/markets$/);
    await expect(page.getByRole("banner").getByLabel("Exchange", { exact: true })).toHaveValue("binance");
    await expect(page.getByRole("combobox", { name: "Search market [/]", exact: true })).toHaveValue(selected.symbol);
    await expect(page.getByRole("combobox", { name: "Paper wallet", exact: true })).toHaveValue("shared-spot");
    await expect(page.getByRole("tab", { name: "Positions", exact: true })).toHaveAttribute("data-state", "active");
    await expect(page.getByTestId("shared-spot-ticket")).toContainText("Shared spot · binance · USDT");
    await expect(page.getByTestId("shared-spot-ticket")).toHaveAttribute("data-loaded", "true");
  });
}
