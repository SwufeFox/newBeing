import type { ExchangeId } from "@newbeing/core";

export const OPENMARKET_IMPORT_GUIDE_URL =
  "https://openmarket.xyz/learn/core/terminal/watchlist#import-from-tradingview";

export const TRADINGVIEW_EXCHANGE_PREFIX: Record<ExchangeId, string> = {
  binance: "BINANCE",
  coinbaseexchange: "COINBASE",
  okx: "OKX",
  kraken: "KRAKEN",
};

/** Format a spot symbol into TradingView's `VENUE:BASEQUOTE` notation. */
export function formatTradingViewSymbol(exchange: ExchangeId, symbol: string): string {
  return `${TRADINGVIEW_EXCHANGE_PREFIX[exchange]}:${symbol.replace("/", "")}`;
}

/** Build the comma-separated TradingView watchlist payload preserving current order. */
export function formatWatchlistForOpenMarket(exchange: ExchangeId, watchlist: readonly string[]): string {
  return watchlist.map((symbol) => formatTradingViewSymbol(exchange, symbol)).join(",");
}

/** Generate the `.txt` download filename for the active venue. */
export function openMarketWatchlistFilename(exchange: ExchangeId): string {
  return `newbeing-${TRADINGVIEW_EXCHANGE_PREFIX[exchange].toLowerCase()}-watchlist.txt`;
}

/** Trigger a client-side UTF-8 `.txt` download and release its object URL. */
export function downloadTextFile(filename: string, contents: string): void {
  const url = URL.createObjectURL(new Blob([contents], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
