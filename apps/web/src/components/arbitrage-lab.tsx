"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, FlaskConical, Play, RefreshCcw, ShieldAlert } from "lucide-react";
import type { RunReport } from "@newbeing/core";
import { Button } from "@/components/ui/button";
import {
  evidenceLabel, formatArbitrageAmount, formatSignedAmount, legStatusLabel,
  type ArbitrageOpportunity, type ArbitrageOverview, type ArbitrageRunRow,
} from "@/lib/arbitrage-lab";
import { useCopy } from "@/lib/i18n";
import type { UiLocale } from "@/lib/preferences";

interface ArbitrageCopy {
  title: string; subtitle: string;
  opportunities: string; experiments: string; evidence: string;
  refresh: string; loading: string; empty: string;
  instruments: string; datasets: string; runs: string;
  run: string; resume: string;
  hypothesis: string; net: string; reconciled: string; notReconciled: string;
  fees: string; funding: string; fundingMissing: string;
  residual: string; flat: string;
  exposures: string; naked: string; breaches: string;
  accounts: string; legs: string;
  markout: string;
  falsification: string; unavailable: string;
  evidenceState: string; confirming: string;
  spreadTitle: string; spreadIntro: string;
  buyAt: string; sellAt: string; grossSpread: string; netSpread: string;
  depth: string; ruleBasis: string; none: string;
  seconds: (ms: number) => string;
}

const COPY: Record<UiLocale, ArbitrageCopy> = {
  en: {
    title: "Arbitrage Lab",
    subtitle: "Multi-leg basis research over recorded events. Results describe the frozen model and its evidence, not a live order path.",
    opportunities: "Opportunities", experiments: "Experiments", evidence: "Evidence",
    refresh: "Refresh", loading: "Reading local arbitrage store…", empty: "Nothing recorded yet.",
    instruments: "Rule versions", datasets: "Event datasets", runs: "Runs",
    run: "Run frozen experiment", resume: "Resume interrupted run",
    hypothesis: "Hypothesis", net: "Net PnL", reconciled: "Reconciled", notReconciled: "Not reconciled",
    fees: "Fees", funding: "Funding", fundingMissing: "Funding not recorded",
    residual: "Residual exposure", flat: "Flat",
    exposures: "Maximum unhedged exposure", naked: "Longest naked time", breaches: "Risk breaches",
    accounts: "Accounts", legs: "Legs",
    markout: "Markout samples (diagnostic; never added to PnL)",
    falsification: "Falsification conditions", unavailable: "Not modelled",
    evidenceState: "Evidence", confirming: "Confirming",
    spreadTitle: "Recorded cross-venue spread", spreadIntro: "Best executable bid/ask at the dataset's last recorded book snapshot, normalized to base units.",
    buyAt: "Buy leg", sellAt: "Sell leg", grossSpread: "Gross spread", netSpread: "Spread after fees",
    depth: "Executable depth", ruleBasis: "Rule basis", none: "No recorded book for this pair.",
    seconds: (ms: number) => `${Math.round(ms / 1000)}s`,
  },
  zh: {
    title: "套利实验台",
    subtitle: "基于已记录事件的多腿基差研究。结果只描述冻结的模型与证据，不代表真实下单路径。",
    opportunities: "机会", experiments: "实验", evidence: "证据",
    refresh: "刷新", loading: "正在读取本地套利存储…", empty: "尚无记录。",
    instruments: "规则版本", datasets: "事件数据集", runs: "运行",
    run: "运行冻结实验", resume: "恢复中断的运行",
    hypothesis: "假设", net: "净收益", reconciled: "已对账", notReconciled: "未对账",
    fees: "费用", funding: "资金费", fundingMissing: "未记录资金费",
    residual: "残余敞口", flat: "已平",
    exposures: "最大未对冲敞口", naked: "最长裸露时间", breaches: "风险违规",
    accounts: "账户", legs: "腿",
    markout: "标记差样本（仅诊断，不计入收益）",
    falsification: "证伪条件", unavailable: "未建模",
    evidenceState: "证据", confirming: "确认中",
    spreadTitle: "已记录跨平台价差", spreadIntro: "取自数据集最后一笔盘口快照的可成交买一/卖一，按标的基础单位归一。",
    buyAt: "买入腿", sellAt: "卖出腿", grossSpread: "毛价差", netSpread: "扣费后价差",
    depth: "可成交深度", ruleBasis: "规则依据", none: "该组合没有已记录盘口。",
    seconds: (ms: number) => `${Math.round(ms / 1000)} 秒`,
  },
};

async function readOverview(signal: AbortSignal): Promise<ArbitrageOverview> {
  const responses = await Promise.all([
    fetch("/api/arbitrage/instruments", { cache: "no-store", signal }),
    fetch("/api/arbitrage/datasets", { cache: "no-store", signal }),
    fetch("/api/arbitrage/experiments", { cache: "no-store", signal }),
    fetch("/api/arbitrage/runs", { cache: "no-store", signal }),
  ]);
  for (const response of responses) {
    if (!response.ok) throw new Error((await response.json().catch(() => ({})) as { error?: string }).error ?? "Arbitrage store unavailable.");
  }
  const [instruments, datasets, experiments, runs] = await Promise.all(responses.map((response) => response.json())) as [
    { items: ArbitrageOverview["instruments"] }, { items: ArbitrageOverview["datasets"] },
    { items: ArbitrageOverview["experiments"] }, { items: ArbitrageOverview["runs"] },
  ];
  return { instruments: instruments.items, datasets: datasets.items, experiments: experiments.items, runs: runs.items };
}

type Panel = "opportunities" | "experiments" | "evidence";

export function ArbitrageLab(): React.JSX.Element {
  const copy = useCopy(COPY);
  const [panel, setPanel] = useState<Panel>("opportunities");
  const [overview, setOverview] = useState<ArbitrageOverview | null>(null);
  const [opportunities, setOpportunities] = useState<ArbitrageOpportunity[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selectedRun, setSelectedRun] = useState<RunReport | null>(null);
  /* Reading the store is an external-system sync, not derived state: every load runs
     from the effect below, and a post-run refresh just asks it to run again. */
  const [refreshToken, setRefreshToken] = useState(0);

  const reload = useCallback((): void => { setRefreshToken((token) => token + 1); }, []);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const refresh = async (): Promise<void> => {
      try {
        const next = await readOverview(controller.signal);
        if (cancelled) return;
        setOverview(next);
        const dataset = next.datasets[0];
        if (!dataset) { setOpportunities([]); setError(null); return; }
        const response = await fetch(`/api/arbitrage/opportunities?datasetId=${encodeURIComponent(dataset.datasetId)}`, { cache: "no-store", signal: controller.signal });
        if (cancelled) return;
        const payload = await response.json() as { items?: ArbitrageOpportunity[] };
        setOpportunities(response.ok ? payload.items ?? [] : []);
        setError(null);
      } catch (caught) {
        if (cancelled || controller.signal.aborted) return;
        setError(caught instanceof Error ? caught.message : "Arbitrage store unavailable.");
      }
    };
    void refresh();
    const onVisible = (): void => { if (document.visibilityState === "visible") void refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      controller.abort();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refreshToken]);

  const runExperiment = useCallback(async (specId: string, resume: boolean): Promise<void> => {
    setBusy(true);
    try {
      const response = await fetch("/api/arbitrage/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ specId, resume }),
      });
      const payload = await response.json() as { report?: RunReport; error?: string };
      if (!response.ok || !payload.report) throw new Error(payload.error ?? "Run failed.");
      setSelectedRun(payload.report);
      setPanel("evidence");
      reload();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Run failed.");
    } finally {
      setBusy(false);
    }
  }, [reload]);

  const latest = useMemo<ArbitrageRunRow | undefined>(() => overview?.runs.find((run) => run.report !== null), [overview]);
  const report = selectedRun ?? latest?.report ?? null;

  return (
    <main className="arbitrage-lab" aria-labelledby="arbitrage-lab-title">
      <header className="arbitrage-lab-header">
        <div>
          <p className="eyebrow">{copy.opportunities} / {copy.experiments} / {copy.evidence}</p>
          <h1 id="arbitrage-lab-title">{copy.title}</h1>
          <p className="arbitrage-lab-subtitle">{copy.subtitle}</p>
        </div>
        <div className="arbitrage-lab-actions">
          <Button variant="outline" size="sm" icon={<RefreshCcw size={14} />} onClick={reload}>{copy.refresh}</Button>
        </div>
      </header>

      <nav className="arbitrage-lab-tabs" role="tablist" aria-label={copy.title}>
        {(["opportunities", "experiments", "evidence"] as const).map((value) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={panel === value}
            className="arbitrage-lab-tab"
            onClick={() => setPanel(value)}
          >
            {copy[value]}
          </button>
        ))}
      </nav>

      {error !== null && <p className="arbitrage-lab-error" role="alert"><AlertTriangle size={14} aria-hidden /> {error}</p>}

      {panel === "opportunities" && (
        <section className="arbitrage-lab-grid" aria-label={copy.opportunities}>
          <div className="arbitrage-lab-card">
            <h2>{copy.spreadTitle}</h2>
            <p className="arbitrage-lab-note">{copy.spreadIntro}</p>
            {opportunities === null
              ? <p className="arbitrage-lab-note">{copy.loading}</p>
              : opportunities.length === 0 ? <p className="arbitrage-lab-note">{copy.none}</p>
              : <div className="arbitrage-lab-scroll">
                  <table className="derivatives-table">
                    <thead><tr>
                      <th scope="col">{copy.buyAt}</th><th scope="col">{copy.sellAt}</th>
                      <th scope="col">{copy.grossSpread}</th><th scope="col">{copy.netSpread}</th>
                      <th scope="col">{copy.depth}</th><th scope="col">{copy.ruleBasis}</th>
                    </tr></thead>
                    <tbody>
                      {opportunities.map((row) => (
                        <tr key={`${row.buy.instrumentKey}:${row.sell.instrumentKey}`}>
                          <td className="mono">{row.buy.instrumentKey}<br /><span className="arbitrage-lab-note">{row.buy.price} · {row.buy.venue}</span></td>
                          <td className="mono">{row.sell.instrumentKey}<br /><span className="arbitrage-lab-note">{row.sell.price} · {row.sell.venue}</span></td>
                          <td className="mono">{formatSignedAmount(row.grossSpread)}</td>
                          <td className="mono">{formatSignedAmount(row.netSpread)}</td>
                          <td className="mono">{row.executableUnits}</td>
                          <td className="mono">{row.ruleBasis}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>}
          </div>
          <div className="arbitrage-lab-card">
            <h2>{copy.instruments}</h2>
            {overview === null ? <p className="arbitrage-lab-note">{copy.loading}</p> : overview.instruments.length === 0 ? <p className="arbitrage-lab-note">{copy.empty}</p> : (
              <table className="derivatives-table">
                <thead><tr><th scope="col">Key</th><th scope="col">Underlying</th><th scope="col">Settlement</th><th scope="col">Effective</th></tr></thead>
                <tbody>
                  {overview.instruments.map((instrument) => (
                    <tr key={instrument.key}>
                      <td className="mono">{instrument.key}</td>
                      <td>{instrument.underlying}</td>
                      <td className="mono">{instrument.settlementCurrency}</td>
                      <td className="mono">{new Date(instrument.effectiveAt).toISOString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <div className="arbitrage-lab-card">
            <h2>{copy.datasets}</h2>
            {overview === null ? <p className="arbitrage-lab-note">{copy.loading}</p> : overview.datasets.length === 0 ? <p className="arbitrage-lab-note">{copy.empty}</p> : (
              <table className="derivatives-table">
                <thead><tr><th scope="col">Dataset</th><th scope="col">Events</th><th scope="col">Range</th></tr></thead>
                <tbody>
                  {overview.datasets.map((dataset) => (
                    <tr key={dataset.datasetId}>
                      <td className="mono">{dataset.datasetId.slice(0, 18)}…</td>
                      <td className="mono">{dataset.events}</td>
                      <td className="mono">{new Date(dataset.startAt).toISOString()} → {new Date(dataset.endAt).toISOString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>
      )}

      {panel === "experiments" && (
        <section className="arbitrage-lab-grid" aria-label={copy.experiments}>
          <div className="arbitrage-lab-card">
            <h2>{copy.experiments}</h2>
            {overview === null ? <p className="arbitrage-lab-note">{copy.loading}</p> : overview.experiments.length === 0 ? <p className="arbitrage-lab-note">{copy.empty}</p> : (
              <ul className="arbitrage-lab-list">
                {overview.experiments.map((experiment) => (
                  <li key={experiment.specId}>
                    <div>
                      <p className="arbitrage-lab-hypothesis"><FlaskConical size={14} aria-hidden /> {experiment.hypothesis}</p>
                      <p className="arbitrage-lab-note mono">{experiment.specId.slice(0, 20)}… · {new Date(experiment.createdAt).toISOString()}</p>
                    </div>
                    <div className="arbitrage-lab-list-actions">
                      <Button size="sm" icon={<Play size={14} />} disabled={busy} onClick={() => void runExperiment(experiment.specId, false)}>{copy.run}</Button>
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => void runExperiment(experiment.specId, true)}>{copy.resume}</Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      )}

      {panel === "evidence" && (
        <section className="arbitrage-lab-grid" aria-label={copy.evidence}>
          {report === null ? <p className="arbitrage-lab-note">{copy.empty}</p> : <RunEvidence report={report} copy={copy} />}
        </section>
      )}
    </main>
  );
}

function RunEvidence({ report, copy }: { report: RunReport; copy: ArbitrageCopy }): React.JSX.Element {
  const flat = Object.values(report.residualExposure).every((value) => Number(value) === 0);
  return (
    <>
      <div className="arbitrage-lab-card">
        <h2>{copy.net}</h2>
        <p className="arbitrage-lab-pnl">{formatArbitrageAmount(report.pnl.netPnl, report.pnl.currency)}</p>
        <p className="arbitrage-lab-status" data-ok={report.pnl.reconciled ? "true" : "false"} role="status">
          {report.pnl.reconciled ? copy.reconciled : copy.notReconciled}
          {report.pnl.note === null ? "" : ` — ${report.pnl.note}`}
        </p>
        <dl className="arbitrage-lab-figures">
          <div><dt>{copy.fees}</dt><dd>{report.pnl.fees}</dd></div>
          <div><dt>{copy.funding}</dt><dd>{report.fundingEvents === 0 ? copy.fundingMissing : report.pnl.funding}</dd></div>
          <div><dt>{copy.exposures}</dt><dd>{report.risk.maxUnhedgedExposure}</dd></div>
          <div><dt>{copy.naked}</dt><dd>{copy.seconds(report.risk.nakedTimeMs)}</dd></div>
        </dl>
      </div>

      <div className="arbitrage-lab-card">
        <h2>{copy.legs}</h2>
        <div className="arbitrage-lab-scroll">
          <table className="derivatives-table">
            <thead><tr><th scope="col">Leg</th><th scope="col">Requested</th><th scope="col">Filled</th><th scope="col">Remaining</th><th scope="col">Status</th><th scope="col">Late</th></tr></thead>
            <tbody>
              {report.legs.map((leg) => (
                <tr key={leg.clientOrderId}>
                  <td className="mono">{leg.clientOrderId}</td>
                  <td className="mono">{leg.requested}</td>
                  <td className="mono">{leg.filled}</td>
                  <td className="mono">{leg.remaining}</td>
                  <td>{legStatusLabel(leg.status)}{leg.reasons.length === 0 ? "" : ` · ${leg.reasons.join(", ")}`}</td>
                  <td className="mono">{leg.lateReports}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="arbitrage-lab-note">
          {copy.residual}: {flat ? copy.flat : Object.entries(report.residualExposure).map(([underlying, units]) => `${formatSignedAmount(units)} ${underlying}`).join(" · ")}
        </p>
      </div>

      <div className="arbitrage-lab-card">
        <h2>{copy.accounts}</h2>
        <div className="arbitrage-lab-scroll">
          <table className="derivatives-table">
            <thead><tr><th scope="col">Account</th><th scope="col">Cash</th><th scope="col">Realized</th><th scope="col">Fees</th><th scope="col">Funding</th><th scope="col">Risk</th></tr></thead>
            <tbody>
              {report.accounts.map((account) => (
                <tr key={account.id}>
                  <td className="mono">{account.account} · {account.currency}</td>
                  <td className="mono">{account.cash}</td>
                  <td className="mono">{account.realized}</td>
                  <td className="mono">{account.fees}</td>
                  <td className="mono">{account.funding}</td>
                  <td>{account.riskState === "normal" ? "—" : account.riskState}{account.margin === null ? ` · ${copy.unavailable}` : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="arbitrage-lab-card">
        <h2>{copy.falsification}</h2>
        <ul className="arbitrage-lab-falsification">
          {report.falsification.map((condition) => (
            <li key={condition.code} className={condition.triggered ? "triggered" : undefined}>
              <span className="mono">{condition.code}</span> · {condition.state} · {condition.observed === null ? copy.unavailable : condition.observed} — {condition.detail}
            </li>
          ))}
        </ul>
      </div>

      <details className="arbitrage-lab-card arbitrage-lab-raw">
        <summary>{copy.evidenceState}: {evidenceLabel(report.evidence.state)} · {report.evidence.provenance.join(", ") || copy.unavailable}</summary>
        {report.evidence.unavailable.length > 0 && <p className="arbitrage-lab-note">{copy.unavailable}: {report.evidence.unavailable.join(", ")}</p>}
        {report.risk.breaches.length > 0 && <p className="arbitrage-lab-breaches"><ShieldAlert size={14} aria-hidden /> {copy.breaches}: {report.risk.breaches.join(", ")}</p>}
        <p className="arbitrage-lab-note">{copy.markout} · {report.markout.length}</p>
      </details>
    </>
  );
}
