import { expect, test } from "@playwright/test";

/**
 * Arbitrage Lab browser contract. Runs against the real app with an isolated data
 * directory; it seeds a recorded dataset and a frozen experiment through the same API
 * the UI calls, then checks the three decision views and narrow-screen behaviour.
 */
const T0 = 1_760_000_000_000;

// `use.extraHTTPHeaders` sends the same-host Origin the loopback guard requires.
const json = { "Content-Type": "application/json" };

async function seed(request: import("@playwright/test").APIRequestContext): Promise<string> {
  const rule = (key: string, productId: string, venue: "binance" | "okx", extra: Record<string, unknown>) => ({
    key, venue, productId, version: 1, underlying: "BTC", quoteCurrency: "USDT", settlementCurrency: "USDT",
    marginCurrency: null, quantityUnit: "contract", contractMultiplier: "1", quantityStep: "1", priceTick: "0.1",
    minimumQuantity: "1", minimumNotional: null, marketType: "perpetual", funding: null, expiry: null, conversion: null,
    source: { uri: "https://example.invalid/rules", publishedAt: null, observedAt: T0, rawHash: "c".repeat(64), confirmation: "confirmed" },
    effectiveAt: T0, supersededAt: null, ...extra,
  });
  const spot = rule("binance:BTCUSDT", "BTCUSDT", "binance", { marketType: "spot", quantityUnit: "base" });
  const perp = rule("okx:BTC-USDT-SWAP", "BTC-USDT-SWAP", "okx", {});
  for (const spec of [spot, perp]) {
    const response = await request.post("/api/arbitrage/instruments", { data: spec, headers: json });
    expect(response.status(), await response.text()).toBeLessThan(300);
  }
  const event = (id: string, instrumentKey: string, venue: "binance" | "okx", observedAt: number, payload: Record<string, unknown>) => ({
    id, kind: payload.kind, instrumentKey, venue, exchangeTime: observedAt, observedAt,
    timePrecisionMs: 1, sequence: null, collectorVersion: "e2e/1.0.0",
    provenance: "test-fixture", quality: "ok", payload,
  });
  const importResponse = await request.post("/api/arbitrage/datasets", {
    headers: json,
    data: {
      events: [
        event("e1", spot.key, "binance", T0, { kind: "book-snapshot", bids: [{ price: "99.9", quantity: "5" }], asks: [{ price: "100", quantity: "5" }] }),
        event("e2", perp.key, "okx", T0, { kind: "book-snapshot", bids: [{ price: "101", quantity: "50" }], asks: [{ price: "102", quantity: "50" }] }),
        event("e3", spot.key, "binance", T0 + 60_000, { kind: "mark", price: "101" }),
        event("e4", perp.key, "okx", T0 + 60_000, { kind: "mark", price: "101" }),
        event("e5", spot.key, "binance", T0 + 60_000, { kind: "book-snapshot", bids: [{ price: "101", quantity: "5" }], asks: [{ price: "101.1", quantity: "5" }] }),
        event("e6", perp.key, "okx", T0 + 60_000, { kind: "book-snapshot", bids: [{ price: "101.1", quantity: "50" }], asks: [{ price: "101.2", quantity: "50" }] }),
      ],
    },
  });
  expect(importResponse.status(), await importResponse.text()).toBe(201);
  const datasetId = (await importResponse.json() as { manifest: { datasetId: string } }).manifest.datasetId;
  const frozen = await request.post("/api/arbitrage/experiments", {
    headers: json,
    data: {
      hypothesis: "E2E: recorded perpetual premium over spot exceeds the round-trip cost.",
      datasetId,
      instrumentKeys: [spot.key, perp.key],
      legs: [
        { clientOrderId: "spot", account: "cash", instrumentKey: spot.key, side: "buy", quantity: "1", orderType: "market", limitPrice: null, postOnly: false },
        { clientOrderId: "perp", account: "margin", instrumentKey: perp.key, side: "sell", quantity: "100", orderType: "market", limitPrice: null, postOnly: false },
      ],
      policy: { maxUnhedgedExposure: "10", maxNakedTimeMs: 60_000, countPendingExposure: true, failurePolicy: "hold-and-flag", remediationPriceLimit: null, exitPriceLimit: null },
      execution: { id: "e2e", version: "1", orderDelayMs: 0, cancelDelayMs: 0, queueModel: "trade-through", depthShare: null, makerFeeRate: "0", takerFeeRate: "0.001", slippageRate: "0" },
      capital: [
        { account: "cash", venue: "binance", currency: "USDT", amount: "10000" },
        { account: "margin", venue: "okx", currency: "USDT", amount: "10000" },
      ],
      terminalPolicy: "close-at-last-event",
      falsification: [{ code: "EDGE_BELOW_COST", description: "net must not exceed 5", metric: "netPnl", comparator: ">", threshold: "5" }],
      evidence: { dataset: "test-fixture", instruments: "observed", funding: "missing", fx: "missing", depth: "observed" },
      parentSpecId: null,
      sample: null,
    },
  });
  expect(frozen.status(), await frozen.text()).toBe(201);
  const specId = (await frozen.json() as { spec: { specId: string } }).spec.specId;
  const runResponse = await request.post("/api/arbitrage/runs", { data: { specId }, headers: json });
  expect(runResponse.status(), await runResponse.text()).toBe(201);
  return specId;
}

test.describe("Arbitrage Lab", () => {
  test("opens run evidence on demand and preserves it after an action failure", async ({ page, request }) => {
    const specId = await seed(request);
    let reportReads = 0;
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname === "/api/arbitrage/runs" && url.searchParams.has("runId")) reportReads++;
    });
    await page.goto("/arbitrage", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: "Arbitrage Lab" })).toBeVisible({ timeout: 60_000 });

    const opportunities = page.getByRole("tab", { name: "Opportunities" });
    const experiments = page.getByRole("tab", { name: "Experiments" });
    const evidence = page.getByRole("tab", { name: "Evidence" });
    const opportunitiesPanel = page.getByRole("tabpanel", { name: "Opportunities" });
    const experimentsPanel = page.getByRole("tabpanel", { name: "Experiments" });
    const evidencePanel = page.getByRole("tabpanel", { name: "Evidence" });
    await expect(page.getByRole("tablist")).toHaveAttribute("aria-label", "Arbitrage Lab");
    await expect(opportunities).toHaveAttribute("aria-selected", "true");
    await expect(opportunitiesPanel.getByRole("heading", { name: "Recorded cross-venue spread" })).toBeVisible();
    await expect(opportunitiesPanel.getByText("Fees not applied").first()).toBeVisible();

    await opportunities.focus();
    await page.keyboard.press("ArrowRight");
    await expect(experiments).toBeFocused();
    await expect(experiments).toHaveCSS("outline-style", "solid");
    await expect(experiments).toHaveAttribute("aria-selected", "true");
    await expect(opportunities).toHaveAttribute("aria-selected", "false");
    await expect(experimentsPanel).toHaveAttribute("id", (await experiments.getAttribute("aria-controls"))!);
    const experiment = experimentsPanel.getByRole("listitem").filter({ hasText: specId.slice(0, 20) });
    await expect(experiment.getByText("recorded perpetual premium", { exact: false })).toBeVisible();
    expect(reportReads).toBe(0);

    await page.keyboard.press("ArrowRight");
    await expect(evidence).toHaveAttribute("aria-selected", "true");
    await expect(evidencePanel.getByRole("status")).toContainText("Reconciled");
    await expect(evidencePanel.getByText("EDGE_BELOW_COST")).toBeVisible();
    await expect(evidencePanel.getByText(/Not modelled/).first()).toBeVisible();
    expect(reportReads).toBe(1);

    await experiments.click();
    const resume = experiment.getByRole("button", { name: "Resume interrupted run" });
    await resume.click();
    const runError = page.getByRole("alert").filter({ hasText: "No resumable checkpoint exists for this experiment." });
    await expect(runError).toBeVisible();
    await expect(resume).toBeFocused();
    await evidence.click();
    await expect(evidencePanel.getByText("EDGE_BELOW_COST")).toBeVisible();
    expect(reportReads).toBe(1);

    await page.setViewportSize({ width: 390, height: 844 });
    await opportunities.click();
    await expect(opportunitiesPanel.getByText("Fees not applied").first()).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);

    const spreadsUnavailable = "Recorded opportunities are temporarily unavailable.";
    await page.route((url) => url.pathname === "/api/arbitrage/opportunities", (route) => route.fulfill({
      status: 503, json: { error: spreadsUnavailable },
    }), { times: 1 });
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(opportunitiesPanel.getByRole("alert")).toHaveText(spreadsUnavailable);
    await expect(opportunitiesPanel.getByText("No recorded book for this pair.")).toHaveCount(0);
    await expect(runError).toBeVisible();

    await experiments.click();
    const runResponse = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/arbitrage/runs" && response.request().method() === "POST",
    );
    await experiment.getByRole("button", { name: "Run frozen experiment" }).click();
    expect((await runResponse).status()).toBe(201);
    await expect(evidence).toBeFocused();
    await expect(evidence).toHaveAttribute("aria-selected", "true");
    await expect(evidencePanel.getByRole("status")).toContainText("Reconciled");
    await expect(runError).toHaveCount(0);
    expect(reportReads).toBe(1);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
  });

  test("keeps the lab out of the shell views and available from navigation", async ({ page }) => {
    await page.goto("/w/markets");
    await expect(page.getByRole("link", { name: /Arbitrage/ })).toBeVisible();
    await page.getByRole("link", { name: /Arbitrage/ }).first().click();
    await expect(page).toHaveURL(/\/arbitrage$/, { timeout: 60_000 });
    await expect(page.getByRole("heading", { name: "Arbitrage Lab" })).toBeVisible({ timeout: 60_000 });
  });
});
