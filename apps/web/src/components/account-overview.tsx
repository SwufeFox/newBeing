"use client";

import { useEffect, useId, useRef, useState } from "react";
import { AkDialog } from "@swufefox/ak-ui-react";
import type { AccountOverview, AccountOverviewWallet } from "@newbeing/application";
import type { ConnectorMetadata, MarketSymbol } from "@newbeing/market-data/types";
import { ArrowUpRight, LoaderCircle, RefreshCw, Wallet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useCopy } from "@/lib/i18n";
import { EXCHANGE_IDS, EXCHANGE_LABELS } from "@/lib/exchanges";
import { useWorkspaceStore } from "@/store/workspace";
import { useShallow } from "zustand/react/shallow";

const COPY = {
  en: {
    title: "Account overview", accounts: "Accounts", connections: "Market connections", close: "Close", refresh: "Refresh", retry: "Try again",
    loading: "Reading local accounts…", failure: "Account records could not be loaded.", connectionFailure: "Market connection information could not be loaded.",
    privateStatus: "Exchange accounts are not connected",
    privateNote: "These are your local Paper wallets. Public market data does not grant access to your exchange balances, deposits or orders.",
    unitsNote: "Amounts stay in their original asset. No combined net worth or currency conversion is estimated; derivatives show available collateral, not current market value.",
    replay: "Paper accounts are hidden during Replay", replayHint: "Return to Markets to inspect your normal wallets without exposing them inside a frozen session.", returnMarkets: "Return to Markets",
    empty: "No Paper wallets yet", emptyHint: "Use a Paper wallet in Markets, or explicitly open an account in Derivatives. Opening this overview never creates or credits an account.",
    wallets: "Wallets", positions: "Open positions", pending: "Orders to reconcile", unknown: "Not available", unknownIdentity: "Unidentified legacy account", noPositions: "No open positions",
    kind: { "legacy-spot": "Per-pair Paper wallet", "shared-spot": "Shared spot Paper wallet", derivatives: "Derivatives Paper wallet" },
    role: { base: "Base asset", quote: "Quote asset", asset: "Asset", settlement: "Collateral" },
    total: "Ledger balance", available: "Available", reserved: "Reserved", asset: "Asset", side: "Side", quantity: "Quantity", entry: "Entry price", margin: "Allocated margin",
    realized: "Realized PnL", fees: "Fees paid", orders: "Recorded orders", snapshot: "Read at", openWallet: "Open wallet", openDerivatives: "Open Derivatives",
    chooseMarket: "Choose a market for this wallet", marketHint: "Only markets from this wallet’s venue and settlement asset are shown.", marketSearch: "Search wallet markets", marketLoading: "Loading wallet markets…", marketEmpty: "No matching markets. Try another search.", marketFailure: "Wallet markets could not be loaded.", cancel: "Cancel",
    pendingHint: "An unresolved order can make available funds uncertain. Inspect its status before submitting another order.",
    unassigned: "Some interrupted orders have no recorded account owner. Their count is included above; affected availability stays unknown.",
    unitUnknown: "currency unknown", spotTitle: "Public spot market data", supported: "Supported", metadataNote: "This is the supported connection list. Availability depends on the venue and your network; it is not an authenticated account connection.",
    spotTransport: "CCXT on this machine reads public candles, quotes, order books and recent trades. Binance chart candles can also refresh through its public WebSocket.",
    derivativesTitle: "Public derivatives market data", okx: "OKX: USDT linear perpetual contracts", deribit: "Deribit: dated futures and options",
    nativeTransport: "Native public exchange APIs supply contract terms, quotes and candles. The derivatives Paper ledger is local and separate from spot wallets.",
    notConnected: "Private balances and live execution are unavailable. No exchange credentials are configured.",
    capability: { fetchOHLCV: "Candles", fetchTicker: "Quotes", fetchOrderBook: "Order book", fetchTrades: "Trades" },
    direction: { spot: "Spot", long: "Long", short: "Short" }, details: "Details",
  },
  zh: {
    title: "账户总览", accounts: "我的 Paper 账户", connections: "行情连接", close: "关闭", refresh: "刷新", retry: "重试",
    loading: "正在读取本机账户…", failure: "暂时无法读取账户记录。", connectionFailure: "暂时无法读取行情连接信息。",
    privateStatus: "真实交易所账户尚未接入",
    privateNote: "这里展示本机 Paper 钱包。接通公开行情，不代表已经登录交易所，也不会读取你的真实余额、充值或订单。",
    unitsNote: "金额按资产原币列示，不估算跨币种总净值。衍生品列出可用保证金，不将其当作当前持仓市值。",
    replay: "回放期间隔离普通 Paper 账户", replayHint: "返回行情后再查看普通钱包，避免在冻结回放中暴露其他账户信息。", returnMarkets: "返回行情",
    empty: "还没有 Paper 钱包", emptyHint: "可以在行情页使用模拟钱包，或在衍生品页明确开立账户。查看总览不会创建账户或增加余额。",
    wallets: "钱包", positions: "当前持仓", pending: "待核对委托", unknown: "未提供", unknownIdentity: "归属未记录的旧账户", noPositions: "暂无持仓",
    kind: { "legacy-spot": "币对独立 Paper 钱包", "shared-spot": "共享现货 Paper 钱包", derivatives: "衍生品 Paper 账户" },
    role: { base: "基础资产", quote: "计价资产", asset: "资产", settlement: "保证金" },
    total: "账面余额", available: "可用", reserved: "冻结", asset: "资产", side: "方向", quantity: "数量", entry: "入场价格", margin: "已分配保证金",
    realized: "已实现盈亏", fees: "已付手续费", orders: "历史委托数", snapshot: "读取时间", openWallet: "查看钱包", openDerivatives: "进入衍生品",
    chooseMarket: "选择此钱包的交易市场", marketHint: "仅显示此钱包所属交易所、且计价资产与结算资产一致的市场。", marketSearch: "搜索钱包市场", marketLoading: "正在读取钱包市场…", marketEmpty: "没有匹配的市场，请尝试其他搜索词。", marketFailure: "暂时无法读取钱包市场。", cancel: "取消",
    pendingHint: "待核对委托可能影响可用资金。再次提交前，请先检查原委托的状态。",
    unassigned: "部分中断委托未记录所属账户，已计入上方待核对数量；受影响的可用资金保持未知。",
    unitUnknown: "币种未记录", spotTitle: "公开现货行情", supported: "已支持", metadataNote: "这是已支持的连接列表。当前是否可达取决于交易所和网络，不代表已经连接私人账户。",
    spotTransport: "本机服务端通过 CCXT 读取公开 K 线、报价、盘口与近期成交。Binance 图表还可通过公开 WebSocket 刷新 K 线。",
    derivativesTitle: "公开衍生品行情", okx: "OKX：USDT 线性永续合约", deribit: "Deribit：交割合约与期权",
    nativeTransport: "通过交易所原生公开接口读取合约规格、报价与 K 线。衍生品 Paper 账本保存在本机，与现货钱包分开。",
    notConnected: "目前不提供私有账户余额读取或实盘交易，也未配置交易所凭据。",
    capability: { fetchOHLCV: "K 线", fetchTicker: "报价", fetchOrderBook: "盘口", fetchTrades: "成交" },
    direction: { spot: "现货", long: "多头", short: "空头" }, details: "诊断信息",
  },
};

async function getJson(url: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, { signal, cache: "no-store" });
  const data: unknown = await response.json();
  if (!response.ok) {
    throw new Error(typeof data === "object" && data !== null && "error" in data && typeof data.error === "string" ? data.error : `HTTP ${response.status}`);
  }
  return data;
}

function isOverview(data: unknown): data is AccountOverview {
  if (typeof data !== "object" || data === null || !("wallets" in data) || !Array.isArray(data.wallets) || !("summary" in data)) return false;
  const summary = data.summary;
  return typeof summary === "object" && summary !== null && "walletCount" in summary && typeof summary.walletCount === "number"
    && data.wallets.every((wallet: unknown) => typeof wallet === "object" && wallet !== null && "id" in wallet && typeof wallet.id === "string" && "balances" in wallet && Array.isArray(wallet.balances) && "positions" in wallet && Array.isArray(wallet.positions));
}

type OpenWallet = (wallet: AccountOverviewWallet, symbol: string | null) => void;
type WalletMarket = Pick<MarketSymbol, "symbol" | "base" | "quote">;

function WalletMarketChooser({ venue, settlement, onChoose, onCancel }: {
  venue: string;
  settlement: string;
  onChoose: (symbol: string) => void;
  onCancel: () => void;
}): React.JSX.Element {
  const copy = useCopy(COPY);
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ query: string; revision: number; items: WalletMarket[]; source: string; error: boolean } | null>(null);
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ exchange: venue, q: query });
      void getJson(`/api/markets?${params}`, controller.signal).then((data) => {
        if (typeof data !== "object" || data === null || !("items" in data) || !Array.isArray(data.items) || !("source" in data) || typeof data.source !== "string") throw new Error("Invalid market search response.");
        const items = data.items.filter((item: unknown): item is WalletMarket => typeof item === "object" && item !== null
          && "symbol" in item && typeof item.symbol === "string" && "base" in item && typeof item.base === "string" && "quote" in item && item.quote === settlement
          && item.symbol.endsWith(`/${settlement}`));
        if (!controller.signal.aborted) setResult({ query, revision, items, source: data.source, error: false });
      }).catch(() => {
        if (!controller.signal.aborted) setResult({ query, revision, items: [], source: "", error: true });
      });
    }, 180);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [venue, settlement, query, revision]);
  const current = result?.query === query && result.revision === revision ? result : null;
  return <section className="account-wallet-market-chooser" aria-labelledby={`${id}-title`}>
    <h3 id={`${id}-title`}>{copy.chooseMarket}</h3>
    <p id={`${id}-hint`}>{copy.marketHint}</p>
    <label htmlFor={`${id}-search`}>{copy.marketSearch}</label>
    <input ref={input} id={`${id}-search`} className="nb-input" type="search" value={query} onChange={(event) => { setResult(null); setQuery(event.target.value); }} aria-describedby={`${id}-hint`} />
    {!current ? <p role="status" className="account-overview-status"><LoaderCircle className="spin" size={14} aria-hidden="true" />{copy.marketLoading}</p>
      : current.error ? <div role="alert" className="degraded-panel"><p>{copy.marketFailure}</p><Button variant="outline" size="sm" onClick={() => setRevision((value) => value + 1)}>{copy.retry}</Button></div>
      : <><p role="status">{current.items.length === 0 ? copy.marketEmpty : current.source}</p><div className="account-wallet-market-options">{current.items.map((item) => <Button key={item.symbol} variant="outline" size="sm" onClick={() => onChoose(item.symbol)}>{item.symbol}</Button>)}</div></>}
    <Button variant="outline" size="sm" onClick={onCancel}>{copy.cancel}</Button>
  </section>;
}

function WalletOpenAction({ wallet, onOpenWallet }: { wallet: AccountOverviewWallet; onOpenWallet: OpenWallet }): React.JSX.Element | null {
  const copy = useCopy(COPY);
  const [currentSymbol, currentVenue, workspaceReady] = useWorkspaceStore(useShallow((state) => [state.symbol, state.exchange, state.workspaceReady]));
  const trigger = useRef<HTMLDivElement>(null);
  const [choosing, setChoosing] = useState(false);
  const venue = EXCHANGE_IDS.find((id) => id === wallet.venue);
  const matchesSettlement = (candidate: string | null): boolean => Boolean(candidate && wallet.settlement && candidate.endsWith(`/${wallet.settlement}`));
  const recordedSymbol = wallet.symbol && (wallet.kind === "legacy-spot" || matchesSettlement(wallet.symbol)) ? wallet.symbol
    : wallet.positions.find((position) => matchesSettlement(position.symbol))?.symbol ?? null;
  const symbol = recordedSymbol ?? (workspaceReady && wallet.kind === "shared-spot" && wallet.settlement && currentVenue === venue && currentSymbol.endsWith(`/${wallet.settlement}`) ? currentSymbol : null);
  if (wallet.kind !== "derivatives" && (!venue || (wallet.kind === "legacy-spot" ? !symbol : !wallet.settlement))) return null;
  return <div ref={trigger}>
    <Button variant="outline" size="sm" icon={<ArrowUpRight size={13} aria-hidden="true" />} aria-expanded={choosing} onClick={() => {
      if (wallet.kind === "derivatives" || symbol) onOpenWallet(wallet, symbol);
      else setChoosing(true);
    }}>{wallet.kind === "derivatives" ? copy.openDerivatives : copy.openWallet}</Button>
    {choosing && venue && wallet.settlement && <WalletMarketChooser venue={venue} settlement={wallet.settlement} onChoose={(selected) => onOpenWallet(wallet, selected)} onCancel={() => {
      setChoosing(false);
      trigger.current?.querySelector("button")?.focus();
    }} />}
  </div>;
}

function AccountContents({ onOpenWallet }: { onOpenWallet?: OpenWallet | undefined }): React.JSX.Element {
  const copy = useCopy(COPY);
  const [revision, setRevision] = useState(0);
  const [account, setAccount] = useState<{ data: AccountOverview | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: true });
  const [connections, setConnections] = useState<{ data: ConnectorMetadata[] | null; error: boolean }>({ data: null, error: false });
  useEffect(() => {
    const controller = new AbortController();
    void getJson("/api/accounts", controller.signal).then((data) => {
      if (!isOverview(data)) throw new Error("Invalid account overview response.");
      if (!controller.signal.aborted) setAccount({ data, error: null, loading: false });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setAccount({ data: null, error: error instanceof Error ? error.message : "Account read failed.", loading: false });
    });
    void getJson("/api/connectors", controller.signal).then((data) => {
      if (typeof data !== "object" || data === null || !("connectors" in data) || !Array.isArray(data.connectors)) throw new Error("Invalid connector response.");
      const items = (data.connectors as ConnectorMetadata[]).filter((item) => EXCHANGE_IDS.includes(item.id));
      if (!controller.signal.aborted) setConnections({ data: items, error: false });
    }).catch(() => {
      if (!controller.signal.aborted) setConnections({ data: null, error: true });
    });
    return () => controller.abort();
  }, [revision]);

  const refresh = (): void => {
    setAccount({ data: null, error: null, loading: true });
    setConnections({ data: null, error: false });
    setRevision((value) => value + 1);
  };
  const data = account.data;
  return (
    <Tabs defaultValue="accounts" className="account-overview-content">
      <div className="account-overview-toolbar">
        <TabsList aria-label={copy.title}>
          <TabsTrigger value="accounts">{copy.accounts}</TabsTrigger>
          <TabsTrigger value="connections">{copy.connections}</TabsTrigger>
        </TabsList>
        <Button variant="outline" size="sm" disabled={account.loading} onClick={refresh} icon={<RefreshCw size={13} aria-hidden="true" />}>{copy.refresh}</Button>
      </div>
      <TabsContent value="accounts">
        <p className="account-overview-boundary"><strong>{copy.privateStatus}</strong><span>{copy.privateNote}</span></p>
        {account.loading && <p role="status" className="account-overview-status"><LoaderCircle className="spin" size={14} aria-hidden="true" />{copy.loading}</p>}
        {account.error && <div role="alert" className="degraded-panel account-overview-error"><strong>{copy.failure}</strong><Button variant="outline" size="sm" onClick={refresh}>{copy.retry}</Button><details><summary>{copy.details}</summary><p>{account.error}</p></details></div>}
        {data && <>
          <dl className="account-overview-summary">
            <div><dt>{copy.wallets}</dt><dd>{data.summary.walletCount}</dd></div>
            <div><dt>{copy.positions}</dt><dd>{data.summary.positionCount}</dd></div>
            <div><dt>{copy.pending}</dt><dd>{data.summary.pendingOrderCount}</dd></div>
          </dl>
          {data.summary.unassignedPendingOrderCount > 0 && <p role="status" className="degraded-panel">{copy.unassigned}</p>}
          {data.wallets.length === 0 && <div className="empty-state account-overview-empty"><Wallet size={24} aria-hidden="true" /><strong>{copy.empty}</strong><span>{copy.emptyHint}</span></div>}
          <div className="account-overview-wallets">
            {data.wallets.map((wallet) => {
              const venue = EXCHANGE_IDS.find((id) => id === wallet.venue);
              const venueName = venue ? EXCHANGE_LABELS[venue] : wallet.venue === "deribit" ? "Deribit" : copy.unknownIdentity;
              return (
                <details key={wallet.id} className="account-wallet" open={wallet.positions.length > 0 || wallet.pendingOrderCount > 0 || data.wallets.length <= 2}>
                  <summary className="account-wallet-heading"><span><strong>{venueName}{wallet.symbol ? ` · ${wallet.symbol}` : ""}</strong><small>{copy.kind[wallet.kind]}{wallet.settlement ? ` · ${wallet.settlement}` : ""}</small></span><span className="account-wallet-count">{wallet.positions.length} {copy.positions}</span></summary>
                  <div className="account-wallet-body">
                    {wallet.pendingOrderCount > 0 && <p role="status" className="degraded-panel">{wallet.pendingOrderCount} {copy.pending}. {copy.pendingHint}</p>}
                    <div className="table-scroll"><table className="data-table account-balances-table">
                      <thead><tr><th>{copy.asset}</th><th>{copy.total}</th><th>{copy.available}</th><th>{copy.reserved}</th></tr></thead>
                      <tbody>{wallet.balances.map((balance, index) => <tr key={`${balance.asset}-${index}`}><th scope="row">{balance.asset ?? copy.unknown}<small>{copy.role[balance.role]}</small></th><td>{balance.total ?? "—"}</td><td>{balance.available ?? "—"}</td><td>{balance.reserved ?? "—"}</td></tr>)}</tbody>
                    </table></div>
                    {wallet.positions.length > 0 && <div className="account-position-list">{wallet.positions.map((position, index) => <div key={position.instrumentId ?? position.symbol ?? index} className="account-position"><strong>{position.symbol ?? position.instrumentId ?? copy.unknownIdentity}</strong><span>{copy.direction[position.side]} · {position.quantity}</span><small>{copy.entry}: {position.entryPrice ?? "—"}{position.margin !== null ? ` · ${copy.margin}: ${position.margin}` : ""}</small></div>)}</div>}
                    <dl className="account-wallet-facts"><div><dt>{copy.realized}</dt><dd>{wallet.realizedPnl ?? "—"} {wallet.realizedPnl !== null ? wallet.settlement ?? copy.unitUnknown : ""}</dd></div><div><dt>{copy.fees}</dt><dd>{wallet.feesPaid ?? "—"} {wallet.feesPaid !== null ? wallet.settlement ?? copy.unitUnknown : ""}</dd></div><div><dt>{copy.orders}</dt><dd>{wallet.orderCount}</dd></div></dl>
                    {onOpenWallet && <WalletOpenAction wallet={wallet} onOpenWallet={onOpenWallet} />}
                  </div>
                </details>
              );
            })}
          </div>
          <p className="account-overview-timestamp">{copy.snapshot} {new Date(data.asOf).toLocaleString()}</p>
        </>}
      </TabsContent>
      <TabsContent value="connections">
        <div className="account-connections">
          <section><h3>{copy.spotTitle}</h3><p>{copy.spotTransport}</p><p className="account-connections-note">{copy.metadataNote}</p>
            {connections.error ? <div role="alert" className="degraded-panel"><p>{copy.connectionFailure}</p><Button variant="outline" size="sm" onClick={refresh}>{copy.retry}</Button></div> : connections.data === null ? <p role="status" className="account-overview-status"><LoaderCircle className="spin" size={14} aria-hidden="true" />{copy.loading}</p> : <ul className="account-connector-list">{connections.data.map((connector) => <li key={connector.id}><strong>{EXCHANGE_LABELS[connector.id]}</strong><span>{copy.supported} · CCXT</span><small>{(Object.keys(copy.capability) as Array<keyof typeof copy.capability>).filter((key) => connector.capabilities[key]).map((key) => copy.capability[key]).join(" / ")}</small></li>)}</ul>}
          </section>
          <section><h3>{copy.derivativesTitle}</h3><ul className="account-native-connections"><li>{copy.okx}</li><li>{copy.deribit}</li></ul><p>{copy.nativeTransport}</p></section>
          <p className="account-overview-boundary"><strong>{copy.privateStatus}</strong><span>{copy.notConnected}</span></p>
        </div>
      </TabsContent>
    </Tabs>
  );
}

export function AccountOverviewDialog({ open, onOpenChange, onOpenWallet, onReturnToMarkets }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenWallet?: OpenWallet;
  onReturnToMarkets?: () => void;
}): React.JSX.Element {
  const copy = useCopy(COPY);
  const replay = useWorkspaceStore((state) => state.activeWorkspace === "replay");
  return (
    <AkDialog open={open} onOpenChange={onOpenChange} title={copy.title} aria-label={copy.title} size="lg" tokens={{ "--ak-dialog-w": "58rem", "--ak-dialog-max-h": "88dvh" }} className="account-overview" footer={<div className="account-overview-footer"><p>{copy.unitsNote}</p><Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>{copy.close}</Button></div>}>
      {open && (replay ? <div className="account-overview-empty" role="status"><strong>{copy.replay}</strong><p>{copy.replayHint}</p>{onReturnToMarkets && <Button onClick={onReturnToMarkets}>{copy.returnMarkets}</Button>}</div> : <AccountContents onOpenWallet={onOpenWallet} />)}
    </AkDialog>
  );
}
