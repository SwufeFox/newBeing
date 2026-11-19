import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { installApiMocks } from "./api-mocks.js";

const EXPECTED_BINANCE_PAYLOAD =
  "BINANCE:BTCUSDT,BINANCE:ETHUSDT,BINANCE:BNBUSDT,BINANCE:SOLUSDT,BINANCE:XRPUSDT";

test("desktop watchlist export dialog previews, downloads, copies, translates and disables cleanly", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installApiMocks(page);
  await page.goto("/");

  const watchlist = page.locator(".watchlist-panel");
  await expect(watchlist).toBeVisible();

  // Pressing Escape in the inline add input closes only the add row and returns focus to "+".
  const addToggle = watchlist.getByRole("button", { name: "Add a symbol" });
  await addToggle.click();
  const addInput = watchlist.getByRole("textbox", { name: "Symbol to add" });
  await expect(addInput).toBeFocused();
  await addInput.press("Escape");
  await expect(addInput).toHaveCount(0);
  await expect(addToggle).toBeFocused();

  const trigger = watchlist.getByRole("button", { name: /Export for OpenMarket/ });
  await expect(trigger).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");

  // Trigger stays docked inside the bottom of the watchlist panel with no vertical clipping.
  const layoutFit = await Promise.all([watchlist.boundingBox(), trigger.boundingBox(), trigger.locator(".watchlist-export-trigger-label").evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }))]);
  const [panelBox, triggerBox, labelMetrics] = layoutFit;
  expect(panelBox).not.toBeNull();
  expect(triggerBox).not.toBeNull();
  expect(triggerBox!.y + triggerBox!.height).toBeLessThanOrEqual(panelBox!.y + panelBox!.height + 1);
  expect(triggerBox!.y).toBeGreaterThan(panelBox!.y + panelBox!.height - 60);
  expect(labelMetrics.scrollHeight).toBeLessThanOrEqual(labelMetrics.clientHeight + 1);
  expect(labelMetrics.scrollWidth).toBeLessThanOrEqual(labelMetrics.clientWidth + 1);

  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");

  const dialog = page.getByRole("dialog", { name: "Export for OpenMarket", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Binance Spot");
  await expect(dialog).toContainText("BINANCE:");
  await expect(dialog).toContainText("newbeing-binance-watchlist.txt");
  await expect(dialog.locator(".watchlist-export-preview")).toHaveText(EXPECTED_BINANCE_PAYLOAD);

  const guideLink = dialog.getByRole("link", { name: "OpenMarket import guide" });
  await expect(guideLink).toHaveAttribute(
    "href",
    "https://openmarket.xyz/learn/core/terminal/watchlist#import-from-tradingview",
  );
  await expect(guideLink).toHaveAttribute("target", "_blank");
  await expect(guideLink).toHaveAttribute("rel", "noopener noreferrer");

  // Primary download action keeps focus and triggers the exact UTF-8 .txt download.
  const downloadBtn = dialog.getByRole("button", { name: "Download .txt", exact: true });
  await expect(downloadBtn).toBeFocused();
  const downloadPromise = page.waitForEvent("download");
  await downloadBtn.click();
  await expect(dialog.getByRole("button", { name: "Downloaded", exact: true })).toBeVisible();
  await expect(dialog.getByRole("status")).toContainText("Downloaded newbeing-binance-watchlist.txt (5 symbols).");
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("newbeing-binance-watchlist.txt");
  const downloadedPath = await download.path();
  expect(downloadedPath).not.toBeNull();
  expect(readFileSync(downloadedPath!, "utf8")).toBe(EXPECTED_BINANCE_PAYLOAD);

  // Clipboard success and rejection feedback are both explicitly announced in the status region.
  await page.evaluate(() => {
    const win = window as unknown as { __copiedText?: string; __clipFail?: boolean };
    win.__copiedText = "";
    win.__clipFail = false;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          if (win.__clipFail) throw new DOMException("Clipboard denied", "NotAllowedError");
          win.__copiedText = text;
        },
      },
    });
  });

  const copyBtn = dialog.getByRole("button", { name: "Copy symbols", exact: true });
  await copyBtn.click();
  await expect(dialog.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
  await expect(dialog.getByRole("status")).toContainText("Copied 5 symbols to clipboard.");
  expect(await page.evaluate(() => (window as unknown as { __copiedText?: string }).__copiedText)).toBe(EXPECTED_BINANCE_PAYLOAD);

  await page.evaluate(() => {
    (window as unknown as { __clipFail?: boolean }).__clipFail = true;
  });
  await dialog.getByRole("button", { name: /Copied|Copy symbols/ }).click();
  await expect(dialog.getByRole("status")).toContainText(
    "Clipboard access denied. Click the file contents above and press Ctrl+C / Cmd+C.",
  );

  // Escape closes the dialog and returns focus to the docked export trigger.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();

  // Switch interface language to Chinese and verify copy + zero overflow.
  await page.getByRole("button", { name: "Workstation settings", exact: true }).click();
  const settingsDialog = page.getByRole("dialog", { name: "WORKSTATION SETTINGS", exact: true });
  await settingsDialog.getByRole("button", { name: /简体中文/ }).click();
  const zhSettingsDialog = page.getByRole("dialog", { name: "工作台设置", exact: true });
  await zhSettingsDialog.getByRole("button", { name: "Close dialog", exact: true }).click();
  await expect(zhSettingsDialog).toBeHidden();

  const zhTrigger = watchlist.getByRole("button", { name: /导出至 OpenMarket/ });
  await expect(zhTrigger).toBeVisible();
  await zhTrigger.click();
  const zhDialog = page.getByRole("dialog", { name: "导出至 OpenMarket", exact: true });
  await expect(zhDialog).toBeVisible();
  await expect(zhDialog).toContainText("导入到 OpenMarket");
  await expect(zhDialog.getByRole("link", { name: "查看 OpenMarket 导入说明" })).toBeVisible();
  const overflow = await zhDialog.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await page.keyboard.press("Escape");
  await expect(zhDialog).toBeHidden();

  // Removing every symbol disables the footer trigger cleanly.
  const removeButtons = watchlist.locator(".watch-remove");
  while ((await removeButtons.count()) > 0) {
    await removeButtons.first().click();
  }
  await expect(zhTrigger).toBeDisabled();
});

test("mobile drawer opens export dialog with touch-sized controls and keeps drawer open on Escape", async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await installApiMocks(page);
  await page.goto("/");

  const drawerToggle = page.getByRole("button", { name: "Open watchlist drawer" });
  await drawerToggle.click();

  const drawer = page.locator(".left-rail");
  await expect(drawer).toBeVisible();
  const trigger = drawer.getByRole("button", { name: /Export for OpenMarket/ });
  await expect(trigger).toBeVisible();

  const triggerBox = await trigger.boundingBox();
  expect(triggerBox).not.toBeNull();
  expect(triggerBox!.height).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Export for OpenMarket", exact: true });
  await expect(dialog).toBeVisible();

  const dialogMetrics = await dialog.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return {
      fitsWidth: rect.width <= window.innerWidth && el.scrollWidth <= el.clientWidth + 1,
      fitsHeight: rect.height <= window.innerHeight,
    };
  });
  expect(dialogMetrics.fitsWidth).toBe(true);
  expect(dialogMetrics.fitsHeight).toBe(true);

  for (const control of [
    dialog.getByRole("button", { name: "Close dialog", exact: true }),
    dialog.getByRole("button", { name: "Download .txt", exact: true }),
    dialog.getByRole("button", { name: "Copy symbols", exact: true }),
    dialog.getByRole("button", { name: "Close", exact: true }),
  ]) {
    await expect.poll(() => control.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  }

  // Pressing Escape closes only the export dialog, keeping the mobile drawer open and restoring focus to the trigger.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(drawer).toBeVisible();
  await expect(trigger).toBeFocused();

  await context.close();
});
