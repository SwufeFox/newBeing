"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Wallet } from "lucide-react";
import type { AccountOverviewWallet } from "@newbeing/application";
import { AccountOverviewDialog } from "@/components/account-overview";
import { Button } from "@/components/ui/button";
import { EXCHANGE_IDS } from "@/lib/exchanges";
import { useCopy } from "@/lib/i18n";
import { WORKSPACE_PATH } from "@/lib/workspace-routes";
import { useWorkspaceStore } from "@/store/workspace";

const COPY = {
  en: { label: "Accounts", title: "Account overview and market connections" },
  zh: { label: "账户", title: "账户总览与行情连接" },
};

/** Keep account inspection available without replacing the current chart or draft. */
export function AccountAccess({ onOpenMarkets }: { onOpenMarkets?: () => void }): React.JSX.Element {
  const copy = useCopy(COPY);
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const openMarkets = (): void => {
    setOpen(false);
    if (onOpenMarkets) onOpenMarkets();
    else router.push(WORKSPACE_PATH.terminal);
  };
  const openWallet = (wallet: AccountOverviewWallet): void => {
    if (wallet.kind === "derivatives") {
      setOpen(false);
      router.push("/derivatives");
      return;
    }
    const exchange = EXCHANGE_IDS.find((id) => id === wallet.venue);
    const store = useWorkspaceStore.getState();
    const symbol = wallet.symbol ?? wallet.positions.find((position) => position.symbol)?.symbol
      ?? (wallet.settlement && store.symbol.endsWith(`/${wallet.settlement}`) ? store.symbol : null);
    if (!exchange || !symbol) return;
    const mode = wallet.kind === "shared-spot" ? "shared-spot" : "legacy";
    setOpen(false);
    if (onOpenMarkets) {
      onOpenMarkets();
      store.setExchange(exchange);
      store.setSymbol(symbol);
      store.setPaperAccountMode(mode);
      store.setDockTab("positions");
    } else {
      const query = new URLSearchParams({ exchange, symbol, account: mode });
      router.push(`${WORKSPACE_PATH.terminal}?${query}`);
    }
  };
  return <>
    <Button variant="outline" size="sm" className="account-access" title={copy.title} aria-label={copy.title} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)} icon={<Wallet size={13} aria-hidden="true" />}>{copy.label}</Button>
    <AccountOverviewDialog open={open} onOpenChange={setOpen} onOpenWallet={openWallet} onReturnToMarkets={openMarkets} />
  </>;
}
