import { useEffect, useId, useState, type FormEvent } from "react";
import { AlertTriangle, Play } from "lucide-react";
import { AkField, AkFieldLabel, AkInput } from "@swufefox/ak-ui-react";
import type { ArbitrageStressComparison, ArbitrageStressOutcome, ArbitrageStressResult } from "@newbeing/application";
import { Button } from "@/components/ui/button";
import { formatSignedAmount, readArbitrageJson } from "@/lib/arbitrage-lab";
import { useCopy } from "@/lib/i18n";

const FIELDS = ["makerFeeRate", "takerFeeRate", "orderDelayMs", "bookLiquidityFraction", "sizeMultiplier"] as const;
type Field = (typeof FIELDS)[number];
type Draft = Record<Field | "label", string>;
const EMPTY_DRAFT: Draft = { label: "", makerFeeRate: "", takerFeeRate: "", orderDelayMs: "", bookLiquidityFraction: "", sizeMultiplier: "" };
const ENDPOINT = "/api/arbitrage/stress";

const COPY = {
  en: {
    title: "Stress test",
    dataset: "Frozen dataset",
    fixture: "Test fixture",
    sample: "Sample window (UTC)",
    scope: "Each scenario uses the same sample, instrument versions and starting capital as the baseline.",
    help: "Blank fields inherit the baseline. Enter fee rates as decimals (0.001 = 0.1%). With a book fraction, only increases in recorded size replenish available depth at an existing price.",
    label: "Scenario label",
    recordedSnapshots: "Recorded snapshots",
    fields: {
      makerFeeRate: "Maker fee rate", takerFeeRate: "Taker fee rate", orderDelayMs: "Order delay (ms)",
      bookLiquidityFraction: "Recorded book fraction (0–1)", sizeMultiplier: "Size multiplier (×)",
    },
    run: "Run stress test", running: "Running stress test…", saved: "Scenario saved.",
    loading: "Loading paired comparisons…", unavailable: "Paired comparisons are unavailable.",
    failed: "The stress test could not be run.",
    outcomes: "Paired outcomes", baseline: "Baseline", net: "Net PnL", delta: "Change from baseline", missing: "Unavailable",
    noFills: "No fills", completedLegs: (filled: number, total: number) => `${filled} of ${total} legs fully filled`,
    status: "Status", reconciliation: "Reconciliation", reconciled: "Reconciled", unreconciled: "Unreconciled",
    statusLabels: { completed: "Completed", "awaiting-settlement": "Awaiting official settlement", cancelled: "Cancelled", failed: "Failed" },
    legStatuses: { pending: "Working", "partially-filled": "Partial", filled: "Filled", rejected: "Rejected", cancelled: "Cancelled" },
    evidenceStates: { observed: "Observed", assumed: "Assumed", missing: "Missing", invalid: "Invalid" },
    outcomeId: "Outcome ID", legs: "Legs", filled: "Filled", requested: "Requested",
    naked: "Longest naked time", maxUnhedged: "Maximum unhedged exposure", breaches: "Risk breaches",
    residual: "Residual exposure", flat: "Flat", evidence: "Evidence", provenance: "Provenance", gaps: "Unavailable evidence",
  },
  zh: {
    title: "压力测试",
    fixture: "测试夹具",
    dataset: "冻结数据集",
    sample: "样本窗口（UTC）",
    scope: "情景沿用基准的样本、合约规则版本和初始资金。",
    help: "留空则沿用基线。费率以小数填写（0.001 = 0.1%）。填写盘口比例后，同一价位只有记录挂单量增加时才补充可用深度。",
    label: "情景名称",
    recordedSnapshots: "按记录快照",
    fields: {
      makerFeeRate: "挂单费率", takerFeeRate: "吃单费率", orderDelayMs: "订单延迟（毫秒）",
      bookLiquidityFraction: "可用记录盘口比例（0–1）", sizeMultiplier: "下单量倍率（×）",
    },
    run: "运行压力测试", running: "正在运行压力测试…", saved: "情景已保存。",
    loading: "正在读取配对比较…", unavailable: "暂时无法读取配对比较。",
    failed: "无法运行压力测试。",
    outcomes: "配对结果", baseline: "基准", net: "净收益", delta: "相对基准的变化", missing: "暂不可用",
    noFills: "无成交", completedLegs: (filled: number, total: number) => `${total} 条腿中 ${filled} 条完全成交`,
    status: "状态", reconciliation: "对账", reconciled: "已对账", unreconciled: "未对账",
    statusLabels: { completed: "已完成", "awaiting-settlement": "等待官方结算", cancelled: "已取消", failed: "失败" },
    legStatuses: { pending: "执行中", "partially-filled": "部分成交", filled: "已成交", rejected: "已拒绝", cancelled: "已取消" },
    evidenceStates: { observed: "已观测", assumed: "假设", missing: "缺失", invalid: "无效" },
    outcomeId: "结果 ID", legs: "腿", filled: "已成交量", requested: "请求量",
    naked: "最长裸露时间", maxUnhedged: "最大未对冲敞口", breaches: "风险违规",
    residual: "残余敞口", flat: "已平", evidence: "证据", provenance: "来源", gaps: "缺少的证据",
  },
};
type StressCopy = (typeof COPY)["en"];
type ComparisonRead = { refreshToken: number; comparison: ArbitrageStressComparison | null; error: string | null };

export function ArbitrageStress({ specId, refreshToken }: { specId: string; refreshToken: number }): React.JSX.Element {
  const copy = useCopy(COPY);
  const formId = useId();
  const [open, setOpen] = useState(false);
  const [read, setRead] = useState<ComparisonRead | null>(null);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const comparison = read?.comparison ?? null;
  const current = read?.refreshToken === refreshToken ? read : null;
  const shouldRead = open && current === null && !busy;

  useEffect(() => {
    if (!shouldRead) return;
    const controller = new AbortController();
    const { signal } = controller;
    const load = async (): Promise<void> => {
      try {
        const { comparison } = await readArbitrageJson<{ comparison: ArbitrageStressComparison }>(
          `${ENDPOINT}?specId=${encodeURIComponent(specId)}`, { signal }, copy.unavailable,
        );
        if (!signal.aborted) setRead({ refreshToken, comparison, error: null });
      } catch (caught) {
        const error = caught instanceof Error ? caught.message : copy.unavailable;
        if (!signal.aborted) setRead((previous) => ({ refreshToken, comparison: previous?.comparison ?? null, error }));
      }
    };
    void load();
    return () => controller.abort();
  }, [shouldRead, specId, refreshToken, copy.unavailable]);

  const canRun = open && current?.error === null && comparison !== null && !busy
    && draft.label.trim() !== "" && FIELDS.some((field) => draft[field] !== "");

  async function run(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!canRun || comparison === null) return;
    const scenario: ArbitrageStressResult["scenario"] = { label: draft.label.trim() };
    for (const field of FIELDS) {
      const value = draft[field];
      if (value === "") continue;
      if (field === "orderDelayMs") scenario[field] = Number(value);
      else scenario[field] = value;
    }

    setBusy(true);
    setSaved(false);
    setActionError(null);
    try {
      const { result } = await readArbitrageJson<{ result: ArbitrageStressResult }>(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ specId: comparison.baseline.specId, scenario }),
      }, copy.failed);
      setRead((previous) => {
        if (!previous?.comparison) return previous;
        const scenarios = previous.comparison.scenarios.slice();
        const index = scenarios.findIndex(({ outcome }) => outcome.outcomeId === result.outcome.outcomeId);
        if (index === -1) scenarios.push(result);
        else scenarios[index] = result;
        return { ...previous, comparison: { ...previous.comparison, scenarios } };
      });
      setSaved(true);
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : copy.failed);
    } finally {
      setBusy(false);
    }
  }

  const baselineValues = comparison === null ? null : {
    ...comparison.execution, bookLiquidityFraction: comparison.execution.bookLiquidityFraction ?? copy.recordedSnapshots, sizeMultiplier: "1",
  };
  const scenarios = comparison?.scenarios ?? [];
  const selected = comparison?.selectedScenario;
  const visibleScenarios = selected && !scenarios.some(({ outcome }) => outcome.specId === selected.outcome.specId)
    ? [selected, ...scenarios] : scenarios;

  return (
    <details className="arbitrage-lab-card arbitrage-stress" onToggle={(event) => {
      const expanded = event.currentTarget.open;
      setOpen(expanded);
      if (expanded) setRead((previous) => previous?.error ? null : previous);
    }}>
      <summary><h2>{copy.title}</h2></summary>
      <div className="arbitrage-stress-body">
        {shouldRead && <p className="arbitrage-lab-note" role="status">{copy.loading}</p>}
        {current?.error && <StressError message={current.error} />}
        {comparison && baselineValues && <>
          <p>{copy.scope}</p>
          <dl className="arbitrage-stress-values">
            <div>
              <dt>{copy.dataset}{comparison.baseline.evidence.provenance.includes("test-fixture") ? ` (${copy.fixture})` : ""}</dt>
              <dd className="mono">{comparison.datasetId}</dd>
            </div>
            <div><dt>{copy.sample}</dt><dd className="mono">
              <time>{new Date(comparison.sample.startAt).toISOString()}</time> → <time>{new Date(comparison.sample.endAt).toISOString()}</time>
            </dd></div>
          </dl>
          <form className="arbitrage-stress-form" aria-label={copy.title} aria-describedby={`${formId}-help`} onSubmit={(event) => void run(event)}>
            <p className="arbitrage-lab-note" id={`${formId}-help`}>{copy.help}</p>
            <div className="arbitrage-stress-fields">
              <AkField className="arbitrage-stress-field" required>
                <AkFieldLabel htmlFor={`${formId}-label`}>{copy.label}</AkFieldLabel>
                <AkInput id={`${formId}-label`} maxLength={80} readOnly={busy} value={draft.label} onChange={(event) => {
                  setDraft({ ...draft, label: event.target.value });
                }} />
              </AkField>
              {FIELDS.map((field) => (
                <AkField className="arbitrage-stress-field" key={field}>
                  <AkFieldLabel htmlFor={`${formId}-${field}`}>{copy.fields[field]}</AkFieldLabel>
                  <AkInput id={`${formId}-${field}`} value={draft[field]} onChange={(event) => {
                    setDraft({ ...draft, [field]: event.target.value });
                  }} placeholder={String(baselineValues[field])} readOnly={busy} maxLength={80}
                  inputMode={field === "orderDelayMs" ? "numeric" : "decimal"}
                  pattern={field === "orderDelayMs" ? "[0-9]+" : "-?[0-9]+(?:[.][0-9]+)?"} />
                </AkField>
              ))}
            </div>
            <Button type="submit" variant="action" size="sm" icon={<Play size={14} />} aria-disabled={!canRun}>{copy.run}</Button>
            {busy && <p className="arbitrage-lab-note" role="status">{copy.running}</p>}
            {actionError && <StressError message={actionError} />}
            {saved && <p className="arbitrage-lab-status" data-ok="true" role="status">{copy.saved}</p>}
          </form>
          <section className="arbitrage-stress-comparison" aria-labelledby={`${formId}-outcomes`}>
            <h3 id={`${formId}-outcomes`}>{copy.outcomes}</h3>
            <StressOutcome copy={copy} label={copy.baseline} outcome={comparison.baseline} assumptions={baselineValues} />
            {visibleScenarios.map(({ scenario, outcome, netPnlDelta }) => (
              <StressOutcome key={outcome.outcomeId} copy={copy} label={scenario.label} outcome={outcome} delta={netPnlDelta}
                assumptions={{ ...baselineValues, ...scenario }} />
            ))}
          </section>
        </>}
      </div>
    </details>
  );
}

function StressError({ message }: { message: string }): React.JSX.Element {
  return <p className="arbitrage-lab-error" role="alert"><AlertTriangle size={14} aria-hidden /> {message}</p>;
}

function StressOutcome({ copy, label, outcome, assumptions, delta }: {
  copy: StressCopy; label: string; outcome: ArbitrageStressOutcome; assumptions: Record<Field, string | number>; delta?: string | null;
}): React.JSX.Element {
  const suffix = outcome.currency === null ? "" : ` ${outcome.currency}`;
  const { fillState, legs, residualExposure } = outcome.executionSummary;
  const residual = Object.entries(residualExposure).filter(([, amount]) => Number(amount) !== 0);
  const filledLegs = legs.filter(({ filled, requested }) => filled === requested).length;
  const fillSummary = fillState === "no-fills" ? copy.noFills : copy.completedLegs(filledLegs, legs.length);
  return (
    <details className="arbitrage-stress-outcome">
      <summary><span className="arbitrage-stress-row">
        <span className="arbitrage-stress-label">
          <strong>{label}</strong>
          <small className="arbitrage-lab-note">{fillSummary}</small>
          <small className="arbitrage-lab-note mono">{legs.map((leg) => `${leg.clientOrderId} ${leg.filled}/${leg.requested}`).join(" · ")}</small>
        </span>
        <span className="arbitrage-stress-metric"><small>{copy.net}</small>{outcome.netPnl === null ? copy.missing : `${outcome.netPnl}${suffix}`}</span>
        <span className="arbitrage-stress-metric"><small>{copy.residual}</small>{residual.length === 0
          ? copy.flat : residual.map(([asset, amount]) => `${formatSignedAmount(amount)} ${asset}`).join(" · ")}</span>
        {delta !== undefined && <span className="arbitrage-stress-metric"><small>{copy.delta}</small>{delta === null ? copy.missing : `${formatSignedAmount(delta)}${suffix}`}</span>}
      </span></summary>
      <div className="arbitrage-stress-detail">
        <dl className="arbitrage-stress-values">
          {FIELDS.map((field) => <div key={field}><dt>{copy.fields[field]}</dt><dd className="mono">{assumptions[field]}</dd></div>)}
        </dl>
        <dl className="arbitrage-stress-values">
          <div><dt>{copy.status}</dt><dd>{copy.statusLabels[outcome.status]}</dd></div>
          <div><dt>{copy.reconciliation}</dt><dd className="arbitrage-lab-status" data-ok={outcome.reconciled}>{outcome.reconciled ? copy.reconciled : copy.unreconciled}</dd></div>
          <div><dt>{copy.naked}</dt><dd className="mono">{outcome.nakedTimeMs} ms</dd></div>
          <div><dt>{copy.maxUnhedged}</dt><dd className="mono">{outcome.maxUnhedgedExposure}</dd></div>
          <div><dt>{copy.breaches}</dt><dd className="mono">{outcome.breachCount}</dd></div>
          <div><dt>{copy.evidence}</dt><dd>{copy.evidenceStates[outcome.evidence.state]}</dd></div>
          <div><dt>{copy.provenance}</dt><dd className="mono">{outcome.evidence.provenance.join(", ") || copy.missing}</dd></div>
          {outcome.evidence.unavailable.length > 0 && <div><dt>{copy.gaps}</dt><dd>{outcome.evidence.unavailable.join(", ")}</dd></div>}
          <div><dt>{copy.outcomeId}</dt><dd className="mono">{outcome.outcomeId}</dd></div>
        </dl>
        <h4>{copy.legs}</h4>
        <ul className="arbitrage-stress-legs">
          {outcome.legs.map((leg) => (
            <li key={leg.clientOrderId}>
              <p><strong>{leg.clientOrderId}</strong> <span className="arbitrage-lab-note mono">{leg.instrumentKey}</span></p>
              <dl className="arbitrage-stress-values">
                <div><dt>{copy.filled}</dt><dd className="mono">{leg.filled}</dd></div>
                <div><dt>{copy.requested}</dt><dd className="mono">{leg.requested}</dd></div>
                <div><dt>{copy.status}</dt><dd>{copy.legStatuses[leg.status]}</dd></div>
              </dl>
            </li>
          ))}
        </ul>
      </div>
    </details>
  );
}
