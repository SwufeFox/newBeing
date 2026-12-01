"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, FlaskConical, Play, RefreshCcw, ShieldAlert } from "lucide-react";
import type { RunReport } from "@newbeing/core";
import { ArbitrageStress } from "@/components/arbitrage-stress";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  evidenceLabel, formatArbitrageAmount, formatSignedAmount, legStatusLabel, readArbitrageJson,
  type ArbitrageOpportunity, type ArbitrageOpportunityLeg, type ArbitrageOverview,
} from "@/lib/arbitrage-lab";
import { useCopy } from "@/lib/i18n";
import type { UiLocale } from "@/lib/preferences";

interface ArbitrageCopy {
  title: string; subtitle: string;
  opportunities: string; experiments: string; evidence: string;
  refresh: string; loading: string; empty: string;
  instruments: string; datasets: string;
  run: string; resume: string; runLoading: string;
  reportLoading: string; reportEmpty: string; viewReport: string;
  net: string; pnlUnavailable: string; reconciled: string; notReconciled: string;
  awaitingSettlement: string; settlementMissing: string;
  fees: string; funding: string;
  fundingStates: Record<Exclude<NonNullable<RunReport["evidence"]["funding"]>, "observed">, string>;
  fundingIncomplete: string;
  residual: string; flat: string;
  exposures: string; naked: string; breaches: string;
  grossExposure: string; netExposure: string; potentialExposure: string;
  accounts: string; legs: string;
  markout: string;
  falsification: string; unavailable: string;
  evidenceState: string;
  spreadTitle: string; spreadIntro: string;
  buyAt: string; sellAt: string; grossSpread: string; netSpread: string;
  depth: string; feeBasis: string; feesNotApplied: string; none: string;
  seconds: (ms: number) => string;
}

const COPY: Record<UiLocale, ArbitrageCopy> = {
  en: {
    title: "Arbitrage Lab",
    subtitle: "Multi-leg basis research over recorded events. Results describe the frozen model and its evidence, not a live order path.",
    opportunities: "Opportunities", experiments: "Experiments", evidence: "Evidence",
    refresh: "Refresh", loading: "Reading local arbitrage store…", empty: "Nothing recorded yet.",
    instruments: "Rule versions", datasets: "Event datasets",
    run: "Run frozen experiment", resume: "Resume interrupted run", runLoading: "Running frozen experiment…",
    reportLoading: "Loading run evidence…", reportEmpty: "No run evidence yet.", viewReport: "View saved evidence",
    net: "Net PnL", pnlUnavailable: "Unavailable", reconciled: "Reconciled", notReconciled: "Not reconciled",
    awaitingSettlement: "Awaiting official settlement", settlementMissing: "The recorded events ended without settlement evidence for the open positions.",
    fees: "Fees", funding: "Funding",
    fundingStates: { missing: "Funding not recorded", invalid: "Invalid funding evidence", assumed: "Funding assumed", "not-applicable": "Not applicable" },
    fundingIncomplete: "Funding evidence incomplete",
    residual: "Residual exposure", flat: "Flat",
    exposures: "Maximum unhedged exposure", naked: "Longest naked time", breaches: "Risk breaches",
    grossExposure: "Peak gross exposure", netExposure: "Peak net exposure", potentialExposure: "Peak potential exposure",
    accounts: "Accounts", legs: "Legs",
    markout: "Markout samples (diagnostic; never added to PnL)",
    falsification: "Falsification conditions", unavailable: "Not modelled",
    evidenceState: "Evidence",
    spreadTitle: "Recorded cross-venue spread", spreadIntro: "Executable bid and ask from recorded books, normalized to base units. Paired snapshots were received within 30 seconds of each other.",
    buyAt: "Buy leg", sellAt: "Sell leg", grossSpread: "Gross spread", netSpread: "Spread after fees",
    depth: "Executable depth", feeBasis: "Fee basis", feesNotApplied: "Fees not applied", none: "No recorded book for this pair.",
    seconds: (ms: number) => `${Math.round(ms / 1000)}s`,
  },
  zh: {
    title: "套利实验台",
    subtitle: "基于已记录事件的多腿基差研究。结果只描述冻结的模型与证据，不代表真实下单路径。",
    opportunities: "机会", experiments: "实验", evidence: "证据",
    refresh: "刷新", loading: "正在读取本地套利存储…", empty: "尚无记录。",
    instruments: "规则版本", datasets: "事件数据集",
    run: "运行冻结实验", resume: "恢复中断的运行", runLoading: "正在运行冻结实验…",
    reportLoading: "正在读取运行证据…", reportEmpty: "尚无运行证据。", viewReport: "查看已保存的证据",
    net: "净收益", pnlUnavailable: "暂不可用", reconciled: "已对账", notReconciled: "未对账",
    awaitingSettlement: "等待官方结算", settlementMissing: "记录结束时仍缺少未平仓头寸的结算证据。",
    fees: "费用", funding: "资金费",
    fundingStates: { missing: "未记录资金费", invalid: "资金费证据无效", assumed: "资金费来自假设", "not-applicable": "不适用" },
    fundingIncomplete: "资金费证据不完整",
    residual: "残余敞口", flat: "已平",
    exposures: "最大未对冲敞口", naked: "最长裸露时间", breaches: "风险违规",
    grossExposure: "峰值总敞口", netExposure: "峰值净敞口", potentialExposure: "峰值潜在敞口",
    accounts: "账户", legs: "腿",
    markout: "标记差样本（仅诊断，不计入收益）",
    falsification: "证伪条件", unavailable: "未建模",
    evidenceState: "证据",
    spreadTitle: "已记录跨平台价差", spreadIntro: "取已记录盘口中的可成交买一和卖一，按标的基础单位归一。配对快照的接收时间相差不超过 30 秒。",
    buyAt: "买入腿", sellAt: "卖出腿", grossSpread: "毛价差", netSpread: "扣费后价差",
    depth: "可成交深度", feeBasis: "费用依据", feesNotApplied: "未计入费用", none: "该组合没有已记录盘口。",
    seconds: (ms: number) => `${Math.round(ms / 1000)} 秒`,
  },
};

const STORE_UNAVAILABLE = "Arbitrage store unavailable.";
const SPREADS_UNAVAILABLE = "Recorded spreads are unavailable.";
const REPORT_UNAVAILABLE = "Run evidence is unavailable.";
const RUN_FAILED = "Run failed.";
const MISSING_SETTLEMENT = "MISSING_OFFICIAL_SETTLEMENT:";
const PANELS = ["opportunities", "experiments", "evidence"] as const;

type LoadResult<T> = { data: T } | { error: string };
type RefreshResult<T> = { refreshToken: number; result: LoadResult<T> };
type OverviewRead = { refreshToken: number; data: ArbitrageOverview | null; error: string | null };
type ReportResult = RefreshResult<RunReport> & { runId: string };

async function readOverview(signal: AbortSignal): Promise<ArbitrageOverview> {
  const [instruments, datasets, experiments, runs] = await Promise.all([
    readArbitrageJson<{ items: ArbitrageOverview["instruments"] }>("/api/arbitrage/instruments", { signal }, STORE_UNAVAILABLE),
    readArbitrageJson<{ items: ArbitrageOverview["datasets"] }>("/api/arbitrage/datasets", { signal }, STORE_UNAVAILABLE),
    readArbitrageJson<{ items: ArbitrageOverview["experiments"] }>("/api/arbitrage/experiments", { signal }, STORE_UNAVAILABLE),
    readArbitrageJson<{ items: ArbitrageOverview["runs"] }>("/api/arbitrage/runs", { signal }, STORE_UNAVAILABLE),
  ]);
  return { instruments: instruments.items, datasets: datasets.items, experiments: experiments.items, runs: runs.items };
}

export function ArbitrageLab(): React.JSX.Element {
  const copy = useCopy(COPY);
  const [panel, setPanel] = useState("opportunities");
  const [overviewRead, setOverviewRead] = useState<OverviewRead | null>(null);
  const [spreadRead, setSpreadRead] = useState<RefreshResult<ArbitrageOpportunity[]> | null>(null);
  const [reportRead, setReportRead] = useState<ReportResult | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const tabsRef = useRef<HTMLDivElement>(null);
  const evidenceTabRef = useRef<HTMLButtonElement>(null);

  const reload = useCallback((): void => { setRefreshToken((token) => token + 1); }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const refresh = async (): Promise<void> => {
      try {
        const data = await readOverview(signal);
        if (!signal.aborted) setOverviewRead({ refreshToken, data, error: null });
      } catch (caught) {
        const error = caught instanceof Error ? caught.message : STORE_UNAVAILABLE;
        if (!signal.aborted) setOverviewRead((previous) => ({ refreshToken, data: previous?.data ?? null, error }));
      }
    };
    void refresh();
    return () => controller.abort();
  }, [refreshToken]);

  useEffect(() => {
    const onVisible = (): void => { if (document.visibilityState === "visible") reload(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [reload]);

  const overview = overviewRead?.data ?? null;
  const overviewError = overviewRead?.error ?? null;
  const currentOverview = overviewRead?.refreshToken === refreshToken && overviewRead.error === null ? overview : null;
  const dataset = currentOverview?.datasets[0];
  const spreads: LoadResult<ArbitrageOpportunity[]> | null = spreadRead?.refreshToken === refreshToken ? spreadRead.result
    : currentOverview !== null && dataset === undefined ? { data: [] } : null;
  const datasetId = panel === "opportunities" && (spreads === null || "error" in spreads) ? dataset?.datasetId : undefined;

  useEffect(() => {
    if (datasetId === undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    const readSpreads = async (): Promise<void> => {
      let result: LoadResult<ArbitrageOpportunity[]>;
      try {
        const { items } = await readArbitrageJson<{ items: ArbitrageOpportunity[] }>(
          `/api/arbitrage/opportunities?datasetId=${encodeURIComponent(datasetId)}`, { signal }, SPREADS_UNAVAILABLE,
        );
        result = { data: items };
      } catch (caught) {
        result = { error: caught instanceof Error ? caught.message : SPREADS_UNAVAILABLE };
      }
      if (!signal.aborted) setSpreadRead({ refreshToken, result });
    };
    void readSpreads();
    return () => controller.abort();
  }, [datasetId, refreshToken]);

  const activeRun = overview?.runs.find((run) => run.hasReport && (selectedRunId === null || run.runId === selectedRunId));
  const activeRunId = selectedRunId ?? activeRun?.runId;
  const activeRead = reportRead?.runId === activeRunId ? reportRead : null;
  const report = activeRead && "data" in activeRead.result
    && (activeRun === undefined || activeRun.outcomeId === activeRead.result.data.outcomeId) ? activeRead.result.data : null;
  const reportError = activeRead?.refreshToken === refreshToken && "error" in activeRead.result ? activeRead.result.error : null;
  const shouldReadReport = panel === "evidence" && report === null && reportError === null;
  const runId = shouldReadReport ? activeRunId : undefined;

  useEffect(() => {
    if (runId === undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    const readReport = async (): Promise<void> => {
      let result: LoadResult<RunReport>;
      try {
        const { report } = await readArbitrageJson<{ report?: RunReport }>(
          `/api/arbitrage/runs?runId=${encodeURIComponent(runId)}`, { signal }, REPORT_UNAVAILABLE,
        );
        if (!report) throw new Error(REPORT_UNAVAILABLE);
        result = { data: report };
      } catch (caught) {
        result = { error: caught instanceof Error ? caught.message : REPORT_UNAVAILABLE };
      }
      if (!signal.aborted) setReportRead({ runId, refreshToken, result });
    };
    void readReport();
    return () => controller.abort();
  }, [runId, refreshToken]);

  const showEvidence = (id: string): void => {
    setSelectedRunId(id);
    setPanel("evidence");
    const evidenceTab = evidenceTabRef.current;
    // Move focus out of the Experiments panel when it is about to close.
    if (evidenceTab?.getAttribute("aria-selected") === "false" && tabsRef.current?.contains(document.activeElement)) {
      evidenceTab.focus();
    }
  };

  const runExperiment = async (specId: string, resume: boolean): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const { report } = await readArbitrageJson<{ report?: RunReport }>("/api/arbitrage/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ specId, resume }),
      }, RUN_FAILED);
      if (!report) throw new Error(RUN_FAILED);
      setReportRead({ runId: report.runId, refreshToken, result: { data: report } });
      showEvidence(report.runId);
      reload();
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : RUN_FAILED);
    } finally {
      setBusy(false);
    }
  };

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

      <Tabs className="arbitrage-lab-content" value={panel} onValueChange={setPanel} ref={tabsRef}>
        <TabsList className="arbitrage-lab-tabs" aria-label={copy.title}>
          {PANELS.map((value) => (
            <TabsTrigger key={value} value={value} className="arbitrage-lab-tab" ref={value === "evidence" ? evidenceTabRef : undefined}>
              {copy[value]}
            </TabsTrigger>
          ))}
        </TabsList>

        {overviewError !== null && <LabError message={overviewError} />}
        {actionError !== null && <LabError message={actionError} />}

        <TabsContent value="opportunities" className="arbitrage-lab-panel">
          <div className="arbitrage-lab-grid">
            <div className="arbitrage-lab-card">
              <h2>{copy.spreadTitle}</h2>
              <p className="arbitrage-lab-note">{copy.spreadIntro}</p>
              {spreads === null ? overviewError === null && <p className="arbitrage-lab-note" role="status">{copy.loading}</p>
                : "error" in spreads ? <LabError message={spreads.error} />
                : spreads.data.length === 0 ? <p className="arbitrage-lab-note">{copy.none}</p>
                : <div className="arbitrage-lab-scroll">
                    <table className="derivatives-table">
                      <thead><tr>
                        <th scope="col">{copy.buyAt}</th><th scope="col">{copy.sellAt}</th>
                        <th scope="col">{copy.grossSpread}</th><th scope="col">{copy.netSpread}</th>
                        <th scope="col">{copy.depth}</th><th scope="col">{copy.feeBasis}</th>
                      </tr></thead>
                      <tbody>
                        {spreads.data.map((row) => (
                          <tr key={`${row.buy.instrumentKey}:${row.sell.instrumentKey}`}>
                            <OpportunityLeg leg={row.buy} />
                            <OpportunityLeg leg={row.sell} />
                            <td className="mono">{formatSignedAmount(row.grossSpread)}</td>
                            <td className="mono">{formatSignedAmount(row.netSpread)}</td>
                            <td className="mono">{row.executableUnits}</td>
                            <td className="mono">{row.feeBasis === "fees not applied" ? copy.feesNotApplied : row.feeBasis}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>}
            </div>
            <div className="arbitrage-lab-card">
              <h2>{copy.instruments}</h2>
              {overview === null ? overviewError === null && <p className="arbitrage-lab-note">{copy.loading}</p> : overview.instruments.length === 0 ? <p className="arbitrage-lab-note">{copy.empty}</p> : (
                <div className="arbitrage-lab-scroll">
                  <table className="derivatives-table">
                    <thead><tr><th scope="col">Key</th><th scope="col">Underlying</th><th scope="col">Settlement</th><th scope="col">Effective</th></tr></thead>
                    <tbody>
                      {overview.instruments.map((instrument) => (
                        <tr key={`${instrument.key}@${instrument.version}`}>
                          <td className="mono">{instrument.key}</td>
                          <td>{instrument.underlying}</td>
                          <td className="mono">{instrument.settlementCurrency}</td>
                          <td className="mono">{new Date(instrument.effectiveAt).toISOString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
            <div className="arbitrage-lab-card">
              <h2>{copy.datasets}</h2>
              {overview === null ? overviewError === null && <p className="arbitrage-lab-note">{copy.loading}</p> : overview.datasets.length === 0 ? <p className="arbitrage-lab-note">{copy.empty}</p> : (
                <div className="arbitrage-lab-scroll">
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
                </div>
              )}
            </div>
          </div>
        </TabsContent>

        <TabsContent value="experiments" className="arbitrage-lab-panel">
          <div className="arbitrage-lab-grid">
            <div className="arbitrage-lab-card">
              <h2>{copy.experiments}</h2>
              {busy && <p className="arbitrage-lab-note" role="status">{copy.runLoading}</p>}
              {overview === null ? overviewError === null && <p className="arbitrage-lab-note">{copy.loading}</p> : overview.experiments.length === 0 ? <p className="arbitrage-lab-note">{copy.empty}</p> : (
                <ul className="arbitrage-lab-list">
                  {overview.experiments.map((experiment) => {
                    const savedRun = overview.runs.find((run) => run.specId === experiment.specId && run.hasReport);
                    return (
                      <li key={experiment.specId}>
                        <div>
                          <p className="arbitrage-lab-hypothesis"><FlaskConical size={14} aria-hidden /> {experiment.hypothesis}</p>
                          <p className="arbitrage-lab-note mono">{experiment.specId.slice(0, 20)}… · {new Date(experiment.createdAt).toISOString()}</p>
                        </div>
                        <div className="arbitrage-lab-list-actions">
                          <Button size="sm" icon={<Play size={14} />} aria-disabled={busy} onClick={() => void runExperiment(experiment.specId, false)}>{copy.run}</Button>
                          <Button size="sm" variant="outline" aria-disabled={busy} onClick={() => void runExperiment(experiment.specId, true)}>{copy.resume}</Button>
                          {savedRun && (
                            <Button size="sm" variant="outline" onClick={() => showEvidence(savedRun.runId)}>{copy.viewReport}</Button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </TabsContent>

        <TabsContent value="evidence" className="arbitrage-lab-panel">
          <div className="arbitrage-lab-grid">
            {report !== null ? <>
              <RunEvidence report={report} copy={copy} />
              {panel === "evidence" && <ArbitrageStress key={report.specId} specId={report.specId} refreshToken={refreshToken} />}
            </>
              : reportError !== null ? <LabError message={reportError} />
              : activeRunId !== undefined || (overview === null && overviewError === null)
                ? <p className="arbitrage-lab-note" role="status">{copy.reportLoading}</p>
                : overviewError === null && <p className="arbitrage-lab-note">{copy.reportEmpty}</p>}
          </div>
        </TabsContent>
      </Tabs>
    </main>
  );
}

function LabError({ message }: { message: string }): React.JSX.Element {
  return <p className="arbitrage-lab-error" role="alert"><AlertTriangle size={14} aria-hidden /> {message}</p>;
}

function OpportunityLeg({ leg }: { leg: ArbitrageOpportunityLeg }): React.JSX.Element {
  const observedAt = new Date(leg.observedAt).toISOString();
  return (
    <td className="mono">
      {leg.instrumentKey}<br />
      <span className="arbitrage-lab-note">{leg.price} · {leg.venue}</span><br />
      <time className="arbitrage-lab-note" dateTime={observedAt}>{observedAt}</time>
    </td>
  );
}

function RunEvidence({ report, copy }: { report: RunReport; copy: ArbitrageCopy }): React.JSX.Element {
  const flat = Object.values(report.residualExposure).every((value) => Number(value) === 0);
  const funding = report.evidence.funding ?? (report.fundingEvents > 0 ? "observed" : "missing");
  const exposureByUnderlying = report.risk.exposureByUnderlying;
  const awaitingSettlement = report.status === "awaiting-settlement";
  const settlementInstruments = awaitingSettlement ? report.risk.breaches
    .filter((breach) => breach.startsWith(MISSING_SETTLEMENT))
    .map((breach) => breach.slice(MISSING_SETTLEMENT.length)) : [];
  return (
    <>
      <div className="arbitrage-lab-card">
        <h2>{copy.net}</h2>
        <p className="arbitrage-lab-pnl">{report.pnl.netPnl === null ? copy.pnlUnavailable : formatArbitrageAmount(report.pnl.netPnl, report.pnl.currency)}</p>
        {awaitingSettlement ? (
          <p className="arbitrage-lab-status" data-ok="false" role="status">
            {copy.awaitingSettlement} · {copy.settlementMissing}
            {settlementInstruments.length > 0 && <> <span className="mono">{settlementInstruments.join(", ")}</span></>}
          </p>
        ) : (
          <p className="arbitrage-lab-status" data-ok={report.pnl.reconciled ? "true" : "false"} role="status">
            {report.pnl.reconciled ? copy.reconciled : copy.notReconciled}
            {report.pnl.note === null ? "" : ` — ${report.pnl.note}`}
          </p>
        )}
        <dl className="arbitrage-lab-figures">
          <div><dt>{copy.fees}</dt><dd>{report.pnl.fees}</dd></div>
          <div>
            <dt>{copy.funding}</dt>
            <dd>{funding === "observed" ? report.pnl.funding : report.fundingEvents === 0 ? copy.fundingStates[funding]
              : <>{report.pnl.funding} <span className="arbitrage-lab-note">{funding === "missing" ? copy.fundingIncomplete : copy.fundingStates[funding]}</span></>}</dd>
          </div>
          {exposureByUnderlying === undefined && <>
            <div><dt>{copy.exposures}</dt><dd>{report.risk.maxUnhedgedExposure}</dd></div>
            <div><dt>{copy.naked}</dt><dd>{copy.seconds(report.risk.nakedTimeMs)}</dd></div>
          </>}
        </dl>
        {exposureByUnderlying && Object.entries(exposureByUnderlying).map(([underlying, risk]) => (
          <div key={underlying}>
            <h3 className="arbitrage-lab-note mono">{underlying}</h3>
            <dl className="arbitrage-lab-figures">
              <div><dt>{copy.grossExposure}</dt><dd>{risk.maxGrossExposure} {underlying}</dd></div>
              <div><dt>{copy.netExposure}</dt><dd>{risk.maxUnhedgedExposure} {underlying}</dd></div>
              <div><dt>{copy.potentialExposure}</dt><dd>{risk.maxPotentialExposure} {underlying}</dd></div>
              <div><dt>{copy.naked}</dt><dd>{risk.nakedTimeMs} ms</dd></div>
            </dl>
          </div>
        ))}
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
