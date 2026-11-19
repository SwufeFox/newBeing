import { describe, expect, it } from "vitest";
import {
  OPENMARKET_IMPORT_GUIDE_URL,
  formatTradingViewSymbol,
  formatWatchlistForOpenMarket,
  openMarketWatchlistFilename,
} from "../src/lib/watchlist-export.js";

describe("watchlist-export", () => {
  it("formats individual spot pairs with TradingView venue prefixes", () => {
    expect(formatTradingViewSymbol("binance", "BTC/USDT")).toBe("BINANCE:BTCUSDT");
    expect(formatTradingViewSymbol("coinbaseexchange", "ETH/USD")).toBe("COINBASE:ETHUSD");
    expect(formatTradingViewSymbol("okx", "SOL/USDT")).toBe("OKX:SOLUSDT");
    expect(formatTradingViewSymbol("kraken", "ADA/USD")).toBe("KRAKEN:ADAUSD");
  });

  it("preserves current watchlist order and handles an empty list", () => {
    expect(formatWatchlistForOpenMarket("binance", ["SOL/USDT", "BTC/USDT", "ETH/USDT"])).toBe(
      "BINANCE:SOLUSDT,BINANCE:BTCUSDT,BINANCE:ETHUSDT",
    );
    expect(formatWatchlistForOpenMarket("okx", ["ETH/USDT", "BTC/USDT"])).toBe("OKX:ETHUSDT,OKX:BTCUSDT");
    expect(formatWatchlistForOpenMarket("coinbaseexchange", ["BTC/USD", "SOL/USD"])).toBe(
      "COINBASE:BTCUSD,COINBASE:SOLUSD",
    );
    expect(formatWatchlistForOpenMarket("kraken", ["XRP/USD", "BTC/USD"])).toBe("KRAKEN:XRPUSD,KRAKEN:BTCUSD");
    expect(formatWatchlistForOpenMarket("binance", [])).toBe("");
  });

  it("generates venue-specific .txt filenames", () => {
    expect(openMarketWatchlistFilename("binance")).toBe("newbeing-binance-watchlist.txt");
    expect(openMarketWatchlistFilename("coinbaseexchange")).toBe("newbeing-coinbase-watchlist.txt");
    expect(openMarketWatchlistFilename("okx")).toBe("newbeing-okx-watchlist.txt");
    expect(openMarketWatchlistFilename("kraken")).toBe("newbeing-kraken-watchlist.txt");
  });

  it("points to the OpenMarket TradingView import documentation", () => {
    expect(OPENMARKET_IMPORT_GUIDE_URL).toBe(
      "https://openmarket.xyz/learn/core/terminal/watchlist#import-from-tradingview",
    );
  });
});
