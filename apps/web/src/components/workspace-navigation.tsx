"use client";

import Link from "next/link";
import type { MouseEvent } from "react";
import { useCopy } from "@/lib/i18n";
import { ARBITRAGE_PATH, WORKSPACE_PATH, type WorkspaceId } from "@/lib/workspace-routes";

export type WorkbenchView = WorkspaceId | "derivatives" | "arbitrage";
const COPY = {
  en: { label: "Workspace navigation", workflow: "Research workflow", terminal: "Markets", research: "Research", replay: "Replay", derivatives: "Derivatives", arbitrage: "Arbitrage", shortcut: (label: string, key: string) => `${label} workspace, shortcut ${key}` },
  zh: { label: "工作区导航", workflow: "研究工作流", terminal: "行情", research: "研究", replay: "回放", derivatives: "衍生品", arbitrage: "套利", shortcut: (label: string, key: string) => `${label}工作区，快捷键 ${key}` },
};
const VIEWS: readonly WorkbenchView[] = ["terminal", "research", "replay", "derivatives", "arbitrage"];

/** One navigation grammar on spot, research, Replay and derivatives. */
export function WorkspaceNavigation({ active, mobile = false, onNavigate }: {
  active: WorkbenchView;
  mobile?: boolean;
  onNavigate?: (view: WorkbenchView) => void;
}): React.JSX.Element {
  const copy = useCopy(COPY);
  const navigate = (event: MouseEvent<HTMLAnchorElement>, view: WorkbenchView): void => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    if (onNavigate) {
      event.preventDefault();
      onNavigate(view);
    }
  };
  return (
    <nav className={mobile ? "mobile-mode-nav" : "nav-cockpit workspace-nav"} aria-label={copy.label}>
      <div className="workspace-flow-sequence" role="group" aria-label={copy.workflow}>
        {VIEWS.map((view, index) => (
          <Link
            key={view}
            href={view === "derivatives" ? "/derivatives" : view === "arbitrage" ? ARBITRAGE_PATH : WORKSPACE_PATH[view]}
            data-testid={mobile ? undefined : `workspace-${view}`}
            aria-current={active === view ? "page" : undefined}
            aria-label={mobile ? copy[view] : copy.shortcut(copy[view], String(index + 1))}
            className={`${mobile ? "mobile-mode-link" : "workspace-tab"}${active === view ? " active" : ""}`}
            onClick={(event) => navigate(event, view)}
          >
            {copy[view]}
          </Link>
        ))}
      </div>
    </nav>
  );
}
