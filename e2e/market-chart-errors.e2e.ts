import { expect, test } from "@playwright/test";
import { installApiMocks } from "./api-mocks.js";

test("initial candle failure stays offline until a manual retry returns its fixture source", async ({ page }) => {
  await installApiMocks(page);
  const { promise: retryReady, resolve: releaseRetry } = Promise.withResolvers<void>();
  const failure = "Candle endpoint unavailable for this request.";
  let candleRequests = 0;
  await page.route("**/api/market?**", async (route) => {
    if (new URL(route.request().url()).searchParams.get("kind") !== "candles") return route.fallback();
    candleRequests += 1;
    if (candleRequests === 1) {
      await route.fulfill({ status: 502, json: { error: failure } });
      return;
    }
    await retryReady;
    await route.fallback();
  });
  await page.clock.install();
  await page.goto("/w/markets");
  const chart = page.getByTestId("market-chart");
  const stream = chart.locator(".stream-indicator");
  const footer = chart.locator(".chart-footer");
  await expect(chart.getByRole("alert")).toContainText("Market candles are unavailable.");
  await expect(stream).toHaveText("Offline");
  await expect(stream).toHaveClass(/stream-unavailable/);
  await expect(stream.locator("svg.lucide-wifi-off")).toBeVisible();
  await expect(footer).toContainText("Market candles are unavailable.");
  await expect(footer).not.toContainText("awaiting candle source");
  await chart.getByText("Error details", { exact: true }).click();
  await expect(chart.getByText(failure, { exact: true })).toBeVisible();
  await expect(chart.getByRole("status")).toHaveCount(0);

  await chart.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.poll(() => candleRequests).toBe(2);
  await expect(chart.getByRole("alert")).toHaveCount(0);
  await expect(chart.getByRole("status")).toContainText("Loading BINANCE history");
  await expect(stream).toHaveText("Connecting…");
  await expect(stream).toHaveClass(/stream-connecting/);
  await expect(stream.locator("svg.lucide-radio")).toBeVisible();
  await expect(footer).toContainText("UTC · awaiting candle source");
  await page.clock.fastForward(7_000);
  await expect(chart.getByRole("status")).toContainText("BINANCE has not answered yet — still waiting.");
  await expect(stream).toHaveText("Connecting…");
  await expect(footer).not.toContainText("Market candles are unavailable.");

  releaseRetry();
  await expect(stream).toHaveText("TEST FIXTURE");
  await expect(footer).toContainText("UTC · TEST FIXTURE");
  await expect(chart.getByRole("alert")).toHaveCount(0);
  await expect(chart.getByRole("status")).toHaveCount(0);
  await expect(chart.locator(".chart-meta-left b")).toHaveCount(5);
  await expect(chart).not.toContainText("Realtime");
  await expect(chart).not.toContainText("public spot data");
  expect(candleRequests).toBe(2);
});
