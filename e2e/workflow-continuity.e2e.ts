import { expect, test } from "@playwright/test";
import type { AccountOverview } from "@newbeing/application";
import { queueTraining, reloadTraining, seedTraining, setTrainingWorkspace, trainingCandles } from "./replay-api.js";

const accountButton = "Account overview and market connections";

test.beforeEach(async ({ request }) => {
  await setTrainingWorkspace(request);
});

test("workspace switches retain panel choices, sweep drafts and chart alignment", async ({ page }) => {
  await page.goto("/w/markets");
  await expect(page.getByRole("region", { name: "Interactive market chart" })).toBeVisible();
  await page.getByRole("tab", { name: "Recent trades", exact: true }).click();
  await page.getByRole("tab", { name: "Orders", exact: true }).click();
  const original = await page.getByRole("region", { name: "Interactive market chart" }).boundingBox();
  expect(original).not.toBeNull();

  await page.getByTestId("workspace-research").click();
  await page.getByRole("tab", { name: "Sweep", exact: true }).click();
  const from = page.getByRole("spinbutton", { name: /^from$/i });
  const to = page.getByRole("spinbutton", { name: /^to$/i });
  await from.fill("7");
  await to.fill("29");
  const research = await page.getByRole("region", { name: "Interactive market chart" }).boundingBox();
  expect(research).not.toBeNull();
  expect(Math.abs(research!.x - original!.x)).toBeLessThan(2);

  await page.getByTestId("workspace-terminal").click();
  await expect(page.getByRole("tab", { name: "Orders", exact: true })).toHaveAttribute("data-state", "active");
  await expect(page.getByRole("tab", { name: "Recent trades", exact: true })).toHaveAttribute("data-state", "active");
  await page.getByTestId("workspace-research").click();
  await expect(page.getByRole("tab", { name: "Sweep", exact: true })).toHaveAttribute("data-state", "active");
  await expect(from).toHaveValue("7");
  await expect(to).toHaveValue("29");
  await page.getByTestId("workspace-research").click();
  await expect(from).toHaveValue("7");
});

test("account overview reports the local ledger and explains public market connections", async ({ page }) => {
  await page.goto("/w/markets");
  const trigger = page.getByRole("button", { name: accountButton });
  const read = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/accounts");
  await trigger.click();
  const response = await read;
  expect(response.status()).toBe(200);
  const overview = await response.json();
  const dialog = page.getByRole("dialog", { name: "Account overview", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("Exchange accounts are not connected", { exact: true })).toBeVisible();
  await expect(dialog.locator(".account-overview-summary dd").first()).toHaveText(String(overview.summary.walletCount));
  await dialog.getByRole("tab", { name: "Market connections", exact: true }).click();
  await expect(dialog.locator(".account-connector-list").getByText("Binance Spot", { exact: true })).toBeVisible();
  await expect(dialog.getByText("OKX: USDT linear perpetual contracts", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Deribit: dated futures and options", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("account handoff from Derivatives opens the matching shared wallet", async ({ page, request, baseURL }) => {
  if (!baseURL) throw new Error("Missing test base URL.");
  const headers = { Origin: baseURL };
  const opened = await request.post("/api/spot", { headers, data: { action: "open", exchange: "binance", quote: "USDT" } });
  expect(opened.ok()).toBeTruthy();
  const { account } = await opened.json() as { account: { id: string } };
  await page.goto("/derivatives");
  const accountsRead = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/accounts");
  await page.getByRole("button", { name: accountButton }).click();
  const accountsResponse = await accountsRead;
  expect(accountsResponse.status()).toBe(200);
  const overview = await accountsResponse.json() as AccountOverview;
  const wallet = overview.wallets.find((candidate) => candidate.id === account.id);
  if (!wallet) throw new Error("Opened shared wallet is missing from the account overview.");
  expect(wallet).toMatchObject({ kind: "shared-spot", venue: "binance", settlement: "USDT" });
  const recordedSymbol = wallet.symbol?.endsWith("/USDT") ? wallet.symbol
    : wallet.positions.find((position) => position.symbol?.endsWith("/USDT"))?.symbol;
  const dialog = page.getByRole("dialog", { name: "Account overview", exact: true });
  const shared = dialog.locator(".account-wallet").filter({ hasText: "Shared spot Paper wallet" });
  await expect(shared).toHaveCount(1);
  if (await shared.getAttribute("open") === null) await shared.locator("summary").click();
  await shared.getByRole("button", { name: "Open wallet", exact: true }).click();
  if (!recordedSymbol) {
    await shared.getByRole("region", { name: "Choose a market for this wallet", exact: true }).getByRole("button", { name: "BTC/USDT", exact: true }).click();
  }
  await page.waitForURL(/\/w\/markets$/);
  await expect(page.getByRole("combobox", { name: "Exchange", exact: true })).toHaveValue("binance");
  await expect(page.getByRole("combobox", { name: "Search market [/]", exact: true })).toHaveValue(recordedSymbol ?? "BTC/USDT");
  await expect(page.getByRole("combobox", { name: "Paper wallet", exact: true })).toHaveValue("shared-spot");
  await page.getByTestId("shared-spot-ticket").and(page.locator('[data-loaded="true"]')).waitFor({ state: "visible" });
  await expect(page.getByText(account.id, { exact: true })).toBeVisible();
});

test("account failures remain actionable and Replay never reads ordinary wallets", async ({ page }) => {
  await page.goto("/w/markets");
  await page.route("**/api/accounts", (route) => route.fulfill({ status: 503, json: { error: "Local ledger temporarily unavailable" } }));
  await page.getByRole("button", { name: accountButton }).click();
  const dialog = page.getByRole("dialog", { name: "Account overview", exact: true });
  await expect(dialog.getByRole("alert")).toContainText("Account records could not be loaded.");
  await expect(dialog.locator(".account-wallet")).toHaveCount(0);
  await page.unroute("**/api/accounts");
  await dialog.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(dialog.locator(".account-overview-summary")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByTestId("workspace-replay").click();
  let accountReads = 0;
  page.on("request", (request) => { if (new URL(request.url()).pathname === "/api/accounts") accountReads += 1; });
  await page.getByRole("button", { name: accountButton }).click();
  await expect(dialog.getByText("Paper accounts are hidden during Replay", { exact: true })).toBeVisible();
  await expect(dialog.locator(".account-wallet")).toHaveCount(0);
  expect(accountReads).toBe(0);
  await dialog.getByRole("button", { name: "Return to Markets", exact: true }).click();
  await expect(page).toHaveURL(/\/w\/markets$/);
});

test("a denied clipboard write never reports an order ID as copied", async ({ page, request, baseURL }) => {
  if (!baseURL) throw new Error("Missing test base URL.");
  const clientOrderId = `copy-proof-${Date.now()}`;
  const response = await request.post("/api/paper", { headers: { Origin: baseURL }, data: { exchange: "binance", symbol: "BTC/USDT", side: "buy", quantity: 0.001, mode: "paper", clientOrderId } });
  expect(response.ok()).toBeTruthy();
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => { throw new DOMException("Clipboard denied", "NotAllowedError"); } } });
  });
  await page.goto("/w/markets");
  await page.getByRole("tab", { name: "Orders", exact: true }).click();
  const copy = page.getByRole("button", { name: clientOrderId, exact: true });
  await copy.click();
  await expect(page.getByRole("alert").filter({ hasText: "Copy failed." })).toBeVisible();
  await expect(copy).not.toContainText("COPIED");
});

test.describe("Replay workspace handoff", () => {
  test.use({ extraHTTPHeaders: { origin: new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3100").origin } });

  test("Derivatives keeps Replay orders and returns directly to Replay on Back", async ({ page, request }) => {
    test.skip(process.env.PLAYWRIGHT_API_STUBS === "1", "This handoff needs the real Replay ledger and server candle fixtures.");
    const candles = await trainingCandles(request);
    const seeded = await seedTraining(request, candles[600]!);
    const queued = await queueTraining(request, seeded, { side: "buy", type: "market", quantity: 0.001 });
    let resumeNavigation!: () => void;
    const navigationGate = new Promise<void>((resolve) => { resumeNavigation = resolve; });
    await page.route((url) => url.pathname === "/derivatives", async (route) => {
      await navigationGate;
      await route.continue();
    });

    try {
      await page.goto("/w/replay");
      await expect(page.getByTestId("replay-step")).toBeEnabled();
      await page.getByTestId("workspace-derivatives").click();
      await expect(page.locator(".workspace-transition-status")).toBeVisible();
      resumeNavigation();
      await page.waitForURL(/\/derivatives$/);

      await page.goBack();
      await page.waitForURL(/\/w\/replay$/);
      await expect(page.getByTestId("replay-step")).toBeEnabled();
      const resumed = await reloadTraining(request, seeded.session.id);
      expect(resumed.session.status).toBe("active");
      expect(resumed.session.cursor).toBe(queued.snapshot.session.cursor);
      expect(resumed.execution.fills).toEqual(queued.snapshot.execution.fills);
      expect(resumed.orders.find((order) => order.clientOrderId === queued.orderId)).toMatchObject({ status: "submitted", fillPrice: null });
    } finally {
      resumeNavigation();
    }
  });
});
