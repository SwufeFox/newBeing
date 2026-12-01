import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import type { MarketEvent } from "@newbeing/core";
import type { ArbitrageStressComparison, ArbitrageStressResult } from "@newbeing/application";

/**
 * Arbitrage Lab browser contract. Runs against the real app with an isolated data
 * directory; it seeds a recorded dataset and a frozen experiment through the same API
 * the UI calls, then checks the three decision views and narrow-screen behaviour.
 */
const T0 = 1_760_000_000_000;
const SPOT_KEY = "binance:BTCUSDT";
const PERP_KEY = "okx:BTC-USDT-SWAP";

// `use.extraHTTPHeaders` sends the same-host Origin the loopback guard requires.
const json = { "Content-Type": "application/json" };

const recordedEvent = (id: string, instrumentKey: string, venue: MarketEvent["venue"], observedAt: number, payload: MarketEvent["payload"]): MarketEvent => ({
  id, kind: payload.kind, instrumentKey, venue, exchangeTime: observedAt, observedAt,
  timePrecisionMs: 1, sequence: null, collectorVersion: "e2e/1.0.0",
  provenance: "test-fixture", quality: "ok", payload,
});

async function importDataset(request: APIRequestContext, events: MarketEvent[]): Promise<string> {
  const response = await request.post("/api/arbitrage/datasets", { headers: json, data: { events } });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json() as { manifest: { datasetId: string } }).manifest.datasetId;
}

async function seed(request: APIRequestContext): Promise<{ specId: string; datasetId: string }> {
  const rule = (key: string, productId: string, venue: "binance" | "okx", extra: Record<string, unknown>) => ({
    key, venue, productId, version: 1, underlying: "BTC", quoteCurrency: "USDT", settlementCurrency: "USDT",
    marginCurrency: null, quantityUnit: "contract", contractMultiplier: "1", quantityStep: "1", priceTick: "0.1",
    minimumQuantity: "1", minimumNotional: null, marketType: "perpetual", funding: null, expiry: null, conversion: null,
    source: { uri: "https://example.invalid/rules", publishedAt: null, observedAt: T0, rawHash: "c".repeat(64), confirmation: "confirmed" },
    effectiveAt: T0, supersededAt: null, ...extra,
  });
  const spot = rule(SPOT_KEY, "BTCUSDT", "binance", { marketType: "spot", quantityUnit: "base" });
  const perp = rule(PERP_KEY, "BTC-USDT-SWAP", "okx", {});
  for (const spec of [spot, perp]) {
    const response = await request.post("/api/arbitrage/instruments", { data: spec, headers: json });
    expect(response.status(), await response.text()).toBeLessThan(300);
  }
  const datasetId = await importDataset(request, [
    recordedEvent("e1", spot.key, "binance", T0, { kind: "book-snapshot", bids: [{ price: "99.9", quantity: "5" }], asks: [{ price: "100", quantity: "5" }] }),
    recordedEvent("e2", perp.key, "okx", T0, { kind: "book-snapshot", bids: [{ price: "101", quantity: "50" }], asks: [{ price: "102", quantity: "50" }] }),
    recordedEvent("e3", spot.key, "binance", T0 + 60_000, { kind: "mark", price: "101" }),
    recordedEvent("e4", perp.key, "okx", T0 + 60_000, { kind: "mark", price: "101" }),
    recordedEvent("e5", spot.key, "binance", T0 + 60_000, { kind: "book-snapshot", bids: [{ price: "101", quantity: "5" }], asks: [{ price: "101.1", quantity: "5" }] }),
    recordedEvent("e6", perp.key, "okx", T0 + 60_000, { kind: "book-snapshot", bids: [{ price: "101.1", quantity: "50" }], asks: [{ price: "101.2", quantity: "50" }] }),
  ]);
  const specId = await freezeExperiment(request, datasetId);
  const runResponse = await request.post("/api/arbitrage/runs", { data: { specId }, headers: json });
  expect(runResponse.status(), await runResponse.text()).toBe(201);
  return { specId, datasetId };
}

async function freezeExperiment(request: APIRequestContext, datasetId: string,
  hypothesis = "E2E: recorded perpetual premium over spot exceeds the round-trip cost.",
): Promise<string> {
  const frozen = await request.post("/api/arbitrage/experiments", {
    headers: json,
    data: {
      hypothesis,
      datasetId,
      instrumentKeys: [SPOT_KEY, PERP_KEY],
      legs: [
        { clientOrderId: "spot", account: "cash", instrumentKey: SPOT_KEY, side: "buy", quantity: "1", orderType: "market", limitPrice: null, postOnly: false },
        { clientOrderId: "perp", account: "margin", instrumentKey: PERP_KEY, side: "sell", quantity: "100", orderType: "market", limitPrice: null, postOnly: false },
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
  return (await frozen.json() as { spec: { specId: string } }).spec.specId;
}

test.describe("Arbitrage Lab", () => {
  test("loads spreads and run evidence on demand, including after refresh", async ({ page, request }) => {
    const { specId, datasetId: initialDataset } = await seed(request);
    const unstarted = await freezeExperiment(request, initialDataset, "E2E: paused research has not been started yet.");
    let reportReads = 0;
    const opportunityReads: Array<string | null> = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname === "/api/arbitrage/runs" && url.searchParams.has("runId")) reportReads++;
      if (url.pathname === "/api/arbitrage/opportunities") opportunityReads.push(url.searchParams.get("datasetId"));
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
    expect(opportunityReads).toHaveLength(1);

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
    await expect(evidencePanel.getByText("Peak gross exposure")).toBeVisible();
    await expect(evidencePanel.getByText("Peak potential exposure")).toBeVisible();
    await expect(evidencePanel.getByText("Funding not recorded")).toBeVisible();
    await expect(evidencePanel.getByText(/Not modelled/).first()).toBeVisible();
    expect(reportReads).toBe(1);

    await experiments.click();
    const resume = experimentsPanel.getByRole("listitem").filter({ hasText: unstarted.slice(0, 20) })
      .getByRole("button", { name: "Resume interrupted run" });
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
    expect(opportunityReads).toHaveLength(1);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);

    const spreadsUnavailable = "Recorded opportunities are temporarily unavailable.";
    await page.route((url) => url.pathname === "/api/arbitrage/opportunities", (route) => route.fulfill({
      status: 503, json: { error: spreadsUnavailable },
    }), { times: 1 });
    const refresh = page.getByRole("button", { name: "Refresh" });
    await refresh.click();
    await expect(opportunitiesPanel.getByRole("alert")).toHaveText(spreadsUnavailable);
    await expect(opportunitiesPanel.getByText("No recorded book for this pair.")).toHaveCount(0);
    expect(opportunityReads).toHaveLength(2);
    await expect(runError).toBeVisible();

    await experiments.click();
    const runResponse = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/arbitrage/runs" && response.request().method() === "POST",
    );
    const runOverview = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === "/api/arbitrage/runs" && !url.search && response.request().method() === "GET";
    });
    await experiment.getByRole("button", { name: "Run frozen experiment" }).click();
    expect((await runResponse).status()).toBe(201);
    await expect(evidence).toBeFocused();
    await expect(evidence).toHaveAttribute("aria-selected", "true");
    await expect(evidencePanel.getByRole("status")).toContainText("Reconciled");
    await expect(runError).toHaveCount(0);
    expect(reportReads).toBe(1);
    expect((await runOverview).status()).toBe(200);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(2);

    const recordedAt = T0 + 120_000;
    const datasetId = await importDataset(request, [
      recordedEvent(randomUUID(), SPOT_KEY, "binance", recordedAt, { kind: "book-snapshot", bids: [{ price: "99", quantity: "5" }], asks: [{ price: "100", quantity: "5" }] }),
      recordedEvent(randomUUID(), PERP_KEY, "okx", recordedAt + 1, { kind: "book-snapshot", bids: [{ price: "107", quantity: "50" }], asks: [{ price: "108", quantity: "50" }] }),
    ]);
    const newSpecId = await freezeExperiment(request, datasetId);
    const refreshedDatasets = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/arbitrage/datasets" && response.request().method() === "GET",
    );
    await refresh.click();
    expect((await refreshedDatasets).status()).toBe(200);
    await expect(evidence).toHaveAttribute("aria-selected", "true");
    await experiments.click();
    // The newly frozen experiment proves the refreshed overview is rendered.
    await expect(experimentsPanel.getByRole("listitem").filter({ hasText: newSpecId.slice(0, 20) })).toBeVisible();
    expect(opportunityReads).toHaveLength(2);
    expect(reportReads).toBe(1);

    await opportunities.click();
    await expect(opportunitiesPanel.getByRole("cell", { name: "+7", exact: true })).toBeVisible();
    expect(opportunityReads.slice(2)).toEqual([datasetId]);
  });

  test("compares recorded-depth stress with the frozen baseline and restores history", async ({ page, request }) => {
    const { specId } = await seed(request);
    const endpoint = "/api/arbitrage/stress";
    const missingSpec = await request.get(endpoint);
    expect(missingSpec.status()).toBe(400);
    expect(missingSpec.headers()["cache-control"]).toBe("no-store");
    const stressReads: Array<string | null> = [];
    page.on("request", (entry) => {
      const url = new URL(entry.url());
      if (url.pathname === endpoint && entry.method() === "GET") stressReads.push(url.searchParams.get("specId"));
    });

    await page.goto("/arbitrage", { waitUntil: "domcontentloaded" });
    const ruleCell = page.getByRole("cell", { name: SPOT_KEY, exact: true });
    await expect(ruleCell).toBeVisible({ timeout: 20_000 });
    const evidence = page.getByRole("tab", { name: "Evidence" });
    const experiments = page.getByRole("tab", { name: "Experiments" });
    await experiments.click();
    // Select the seeded baseline explicitly because other fixture runs share this store.
    const experiment = page.getByRole("tabpanel", { name: "Experiments" }).getByRole("listitem").filter({ hasText: specId.slice(0, 20) });
    await experiment.getByRole("button", { name: "Run frozen experiment" }).click();
    const card = page.locator("details.arbitrage-stress");
    const summary = card.locator(":scope > summary");
    const form = card.getByRole("form", { name: "Stress test" });
    await expect(summary).toHaveText("Stress test");
    await expect(form).toBeHidden();
    expect(stressReads).toEqual([]);

    const { promise: holdRead, resolve: releaseRead } = Promise.withResolvers<void>();
    await page.route((url) => url.pathname === endpoint, async (route) => {
      await holdRead;
      await route.continue();
    }, { times: 1 });
    try {
      await summary.focus();
      await page.keyboard.press("Enter");
      await expect(summary).toBeFocused();
      await expect(card.getByRole("status")).toHaveText("Loading paired comparisons…");
    } finally {
      releaseRead();
    }

    const run = form.getByRole("button", { name: "Run stress test" });
    const fraction = form.getByLabel("Recorded book fraction (0–1)");
    await expect(run).toBeDisabled();
    await expect(fraction).toHaveAttribute("placeholder", "Recorded snapshots");
    await expect(form.getByLabel("Taker fee rate")).toHaveAttribute("placeholder", "0.001");
    await expect(card.getByText("Frozen dataset (Test fixture)", { exact: true })).toBeVisible();
    expect(stressReads).toEqual([specId]);

    const label = `Zero recorded depth ${randomUUID()}`;
    await form.getByLabel("Scenario label").fill(label);
    await fraction.fill("1.1");
    await run.click();
    await expect(form.getByRole("alert")).toContainText("[0, 1]");
    await expect(run).toBeFocused();

    await fraction.fill("0");
    const submission = page.waitForResponse((response) =>
      new URL(response.url()).pathname === endpoint && response.request().method() === "POST",
    );
    await run.click();
    const submitted = await submission;
    expect(submitted.status(), await submitted.text()).toBe(201);
    expect(submitted.headers()["cache-control"]).toBe("no-store");
    const { result } = await submitted.json() as { result: ArbitrageStressResult };
    expect(result.scenario).toEqual({ label, bookLiquidityFraction: "0" });
    expect(result.outcome.evidence.provenance).toContain("test-fixture");
    await expect(form.getByRole("status")).toHaveText("Scenario saved.");
    await expect(form.getByRole("alert")).toHaveCount(0);
    await expect(run).toBeFocused();

    const response = await request.get(`${endpoint}?specId=${encodeURIComponent(result.outcome.specId)}`);
    expect(response.status(), await response.text()).toBe(200);
    expect(response.headers()["cache-control"]).toBe("no-store");
    const { comparison } = await response.json() as { comparison: ArbitrageStressComparison };
    expect(comparison.baseline.specId).toBe(specId);
    expect(comparison.scenarios).toContainEqual(result);
    expect(comparison.selectedScenario).toEqual(result);
    const baselinePerp = comparison.baseline.legs.find((leg) => leg.instrumentKey === PERP_KEY)!;
    expect(Number(baselinePerp.filled)).toBeGreaterThan(0);
    expect(baselinePerp.requested).toBe("100");
    expect(result.outcome.legs.find((leg) => leg.instrumentKey === PERP_KEY)).toMatchObject({ requested: "100", filled: "0" });

    const outcome = (name: string) => card.locator("details.arbitrage-stress-outcome").filter({ has: page.getByText(name, { exact: true }) });
    const baseline = outcome("Baseline");
    const scenario = outcome(label);
    await expect(scenario).toHaveCount(1);
    await expect(baseline.locator("summary")).toContainText("2 of 2 legs fully filled");
    await expect(scenario.locator("summary")).toContainText("No fills");
    await expect(baseline.locator("summary")).toContainText("perp 100/100");
    await expect(scenario.locator("summary")).toContainText("perp 0/100");
    await expect(scenario.locator("summary")).toContainText(/Residual exposure\s*Flat/);
    await baseline.locator("summary").click();
    await scenario.locator("summary").click();
    const baselineLeg = baseline.getByRole("listitem").filter({ hasText: PERP_KEY });
    const scenarioLeg = scenario.getByRole("listitem").filter({ hasText: PERP_KEY });
    await expect(baselineLeg.locator("dd").first()).toHaveText(baselinePerp.filled);
    await expect(scenarioLeg.locator("dd").first()).toHaveText("0");
    await expect(scenarioLeg.getByText("100", { exact: true })).toBeVisible();
    await expect(scenario.getByText("test-fixture", { exact: false })).toBeVisible();

    await summary.click();
    await expect(form).toBeHidden();
    await summary.click();
    await expect(scenario).toBeVisible();
    expect(stressReads).toEqual([specId]);
    await experiments.click();
    await expect(card).toBeHidden();
    expect(stressReads).toEqual([specId]);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(ruleCell).toBeVisible({ timeout: 20_000 });
    await experiments.click();
    const savedExperiment = page.getByRole("tabpanel", { name: "Experiments" }).getByRole("listitem")
      .filter({ hasText: result.outcome.specId.slice(0, 20) });
    await savedExperiment.getByRole("button", { name: "View saved evidence" }).click();
    await expect(evidence).toBeFocused();
    await expect(summary).toBeVisible();
    expect(stressReads).toEqual([specId]);
    await summary.click();
    await expect(scenario).toBeVisible();
    expect(stressReads).toEqual([specId, result.outcome.specId]);
    await scenario.locator("summary").click();
    await expect(scenarioLeg.getByText("100", { exact: true })).toBeVisible();
    await expect.poll(() => page.locator("main.arbitrage-lab").evaluate((lab) => lab.scrollWidth - lab.clientWidth)).toBeLessThanOrEqual(2);
    await expect.poll(() => card.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(2);
  });

  test("keeps the lab out of the shell views and available from navigation", async ({ page }) => {
    await page.goto("/w/markets");
    await expect(page.getByRole("link", { name: /Arbitrage/ })).toBeVisible();
    await page.getByRole("link", { name: /Arbitrage/ }).first().click();
    await expect(page).toHaveURL(/\/arbitrage$/, { timeout: 60_000 });
    await expect(page.getByRole("heading", { name: "Arbitrage Lab" })).toBeVisible({ timeout: 60_000 });
  });
});
