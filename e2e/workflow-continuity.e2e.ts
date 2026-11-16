import { expect, test } from "@playwright/test";
import { setTrainingWorkspace } from "./replay-api.js";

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
  await page.goto("/derivatives");
  await page.getByRole("button", { name: accountButton }).click();
  const dialog = page.getByRole("dialog", { name: "Account overview", exact: true });
  const shared = dialog.locator(".account-wallet").filter({ hasText: "Shared spot Paper wallet" });
  await expect(shared).toHaveCount(1);
  if (await shared.getAttribute("open") === null) await shared.locator("summary").click();
  await shared.getByRole("button", { name: "Open wallet", exact: true }).click();
  await page.waitForURL(/\/w\/markets$/);
  await expect(page.getByRole("combobox", { name: "Paper wallet", exact: true })).toHaveValue("shared-spot");
  await expect(page.getByTestId("shared-spot-ticket")).toBeVisible();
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
