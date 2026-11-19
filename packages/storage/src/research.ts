import { createHash } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import type { BacktestResult, BacktestSweepResult, Candle, WorkspaceState } from "@newbeing/core";
import { getDatabase } from "./db.js";
import { experiments, savedEvaluations, savedSweeps, workspaceStates } from "./schema.js";
import { canonicalJson, loadDatasetSnapshot } from "./snapshots.js";
import { getWorkspaceState } from "./workspace.js";

/** Version 2 binds deterministic inputs and full outputs, excluding publication metadata. */
export function outcomeIdentity(result: BacktestResult): string {
  const { resultId: _id, createdAt: _at, rerunOf: _parent, reproduction: _ref, candleSource: _source, candleCache: _cache, ...computation } = result;
  return createHash("sha256").update(canonicalJson(["outcome-2", computation])).digest("hex");
}

/** Reconstructs result ranges for current and pre-segment walk-forward sweeps. */
export function researchSweepRunSegments(sweep: BacktestSweepResult): Map<string, { start: number; end: number }> {
  const segments = new Map<string, { start: number; end: number }>();
  const report = sweep.walkForward;
  if (!report) return segments;
  for (const run of sweep.runs) {
    if (run.segment) segments.set(run.resultId, { start: run.segment.start, end: run.segment.end });
  }
  if (sweep.runs.some((run) => !run.segment)) {
    if (sweep.runs.some((run) => Boolean(run.segment)) || sweep.runs.length !== sweep.values.length * 4 + 4) return segments;
    const { train50, train60, train70, train80, total } = report.boundaries;
    let offset = 0;
    for (const [trainEnd, validationEnd] of [[train50, train60], [train60, train70], [train70, train80]] as const) {
      for (let candidate = 0; candidate < sweep.values.length; candidate++) {
        segments.set(sweep.runs[offset++]!.resultId, { start: 0, end: trainEnd });
      }
      segments.set(sweep.runs[offset++]!.resultId, { start: trainEnd, end: validationEnd });
    }
    for (let candidate = 0; candidate < sweep.values.length; candidate++) {
      segments.set(sweep.runs[offset++]!.resultId, { start: 0, end: train80 });
    }
    segments.set(sweep.runs[offset]!.resultId, { start: train80, end: total });
  }
  return segments;
}

function matchesCandleRange(parent: readonly Candle[], segment: readonly Candle[], start: number, end: number): boolean {
  return segment.length === end - start && segment.every((candle, index) => {
    const expected = parent[start + index]!;
    return candle.timestamp === expected.timestamp && candle.open === expected.open &&
      candle.high === expected.high && candle.low === expected.low &&
      candle.close === expected.close && candle.volume === expected.volume;
  });
}

/** Legacy input-only outcome IDs are accepted only when reading originals for comparison. */
export function validateResearchSweep(results: readonly BacktestResult[], sweep: BacktestSweepResult, allowLegacy = false): void {
  const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
  const fail = () => { throw new Error("Sweep result bindings mismatch."); };
  if ((sweep.outcomeVersion !== 2 && !(allowLegacy && sweep.outcomeVersion === undefined)) ||
      (sweep.mode !== undefined && sweep.mode !== (sweep.walkForward ? "walk-forward" : "full-sample")) ||
      !sweep.values.length || sweep.values.length > 40 || sweep.runs.length !== results.length || (!sweep.walkForward && sweep.values.length !== results.length) ||
      new Set(sweep.values).size !== sweep.values.length || new Set(results.map((r) => r.resultId)).size !== results.length ||
      !Object.hasOwn(sweep.parameters, sweep.parameter) || typeof sweep.parameters[sweep.parameter] !== "number" ||
      !sweep.reproduction || sweep.reproduction.format !== 1 || sweep.reproduction.snapshotId !== sweep.datasetId) fail();
  const snapshot = loadDatasetSnapshot(sweep.datasetId);
  if (snapshot.exchange !== sweep.exchange || snapshot.symbol !== sweep.symbol || snapshot.timeframe !== sweep.timeframe || snapshot.candles.length !== sweep.bars) fail();
  if (sweep.walkForward && sweep.runs.some((run) => !run.segment) &&
      (!allowLegacy || sweep.runs.some((run) => Boolean(run.segment)) || sweep.runs.length !== sweep.values.length * 4 + 4)) fail();
  const legacySegments = researchSweepRunSegments(sweep);
  const validatedSegments = new Set<string>();
  results.forEach((result, index) => {
    const run = sweep.runs[index]!;
    const value = sweep.walkForward ? result.parameters[sweep.parameter] as number : sweep.values[index]!;
    if (sweep.walkForward) {
      if (!run.segment && !legacySegments.has(run.resultId)) fail();
      if (run.segment) {
        if (!Number.isInteger(run.segment.start) || !Number.isInteger(run.segment.end) || run.segment.start < 0 || run.segment.end - run.segment.start < 2 || run.segment.end > snapshot.candles.length || run.segment.reproduction.snapshotId !== run.segment.datasetId) fail();
        const segmentKey = `${run.segment.datasetId}:${run.segment.start}:${run.segment.end}`;
        if (!validatedSegments.has(segmentKey)) {
          const segmentSnapshot = loadDatasetSnapshot(run.segment.datasetId);
          if (segmentSnapshot.exchange !== sweep.exchange || segmentSnapshot.symbol !== sweep.symbol || segmentSnapshot.timeframe !== sweep.timeframe ||
              !matchesCandleRange(snapshot.candles, segmentSnapshot.candles, run.segment.start, run.segment.end)) fail();
          validatedSegments.add(segmentKey);
        }
      } else if (!allowLegacy || result.datasetId !== sweep.datasetId) fail();
    }
    if (!Number.isFinite(value) || run.value !== value || run.resultId !== result.resultId ||
        result.datasetId !== (sweep.walkForward ? run.segment?.datasetId ?? sweep.datasetId : sweep.datasetId) || result.exchange !== sweep.exchange || result.symbol !== sweep.symbol || result.timeframe !== sweep.timeframe ||
        result.strategyId !== sweep.strategyId || result.strategyVersion !== sweep.strategyVersion || result.engineVersion !== sweep.engineVersion ||
        !same(result.parameters, { ...sweep.parameters, [sweep.parameter]: value }) || !same(result.assumptions, sweep.config) ||
        !same(result.metrics, run.metrics) || !result.reproduction ||
        !same(result.reproduction, sweep.walkForward ? run.segment?.reproduction ?? sweep.reproduction : sweep.reproduction) ||

        (sweep.outcomeVersion === 2 && run.outcomeId !== outcomeIdentity(result))) fail();
  });
  if (sweep.walkForward) {
    const report = sweep.walkForward;
    const selectionMetric = report.selectionMetric ?? "totalReturn";
    if (report.selectionMetric !== undefined && report.selectionMetric !== "totalReturn" && report.selectionMetric !== "sharpeRatio") fail();
    const expectedSelectionRule = selectionMetric === "sharpeRatio" ? "training-sharpeRatio-desc/parameter-value-asc" : "training-totalReturn-desc/parameter-value-asc";
    const total = snapshot.candles.length;
    const expected = { train50: Math.floor(0.5 * total), train60: Math.floor(0.6 * total), train70: Math.floor(0.7 * total), train80: Math.floor(0.8 * total), total };
    const maxTrainingDrawdown = report.selectionConstraints?.maxTrainingDrawdown;
    if (report.selectionConstraints !== undefined) {
      const constraints = report.selectionConstraints;
      if (Object.keys(constraints).length !== 1 || typeof constraints.maxTrainingDrawdown !== "number" || !Number.isFinite(constraints.maxTrainingDrawdown) || constraints.maxTrainingDrawdown < 0 || constraints.maxTrainingDrawdown > 1) fail();
    }
    if (report.mode !== "walk-forward" || report.selectionRule !== expectedSelectionRule ||
        !same(report.boundaries, expected) || report.folds.length !== 3 ||
        expected.train50 < 2 || expected.train60 - expected.train50 < 2 || expected.train70 - expected.train60 < 2 || expected.train80 - expected.train70 < 2 || total - expected.train80 < 2 ||
        results.length !== sweep.values.length * 4 + 4) fail();

    const segmentForRun = (run: BacktestSweepResult["runs"][number]) => run.segment ?? legacySegments.get(run.resultId);
    const allowedSegments = new Set([
      `0:${expected.train50}`, `0:${expected.train60}`, `0:${expected.train70}`, `0:${expected.train80}`,
      `${expected.train50}:${expected.train60}`, `${expected.train60}:${expected.train70}`,
      `${expected.train70}:${expected.train80}`, `${expected.train80}:${total}`,
    ]);
    if (sweep.runs.some((run) => {
      const segment = segmentForRun(run);
      return !segment || !allowedSegments.has(`${segment.start}:${segment.end}`);
    })) fail();
    const runById = new Map(sweep.runs.map((run) => [run.resultId, run]));
    const candles = snapshot.candles;
    const selectTrainingWinner = (end: number) => {
      const candidates = sweep.runs.filter((run) => {
        const segment = segmentForRun(run);
        return segment?.start === 0 && segment.end === end;
      });
      const candidateValues = candidates.map((run) => run.value).sort((a, b) => a - b);
      const expectedValues = [...sweep.values].sort((a, b) => a - b);
      if (candidates.length !== expectedValues.length || !same(candidateValues, expectedValues)) fail();
      const selectionScore = (run: BacktestSweepResult["runs"][number]) => selectionMetric === "sharpeRatio" ? run.metrics.sharpeRatio : run.metrics.totalReturn;
      const eligibleCandidates = candidates.filter((run) => {
        const score = selectionScore(run);
        return score !== null && Number.isFinite(score) && (maxTrainingDrawdown === undefined || run.metrics.maxDrawdown <= maxTrainingDrawdown);
      });
      if (eligibleCandidates.length === 0) fail();
      return [...eligibleCandidates].sort((a, b) => selectionScore(b)! - selectionScore(a)! || a.value - b.value)[0]!;
    };
    const folds = [
      { trainEnd: expected.train50, validationStart: expected.train50, validationEnd: expected.train60 },
      { trainEnd: expected.train60, validationStart: expected.train60, validationEnd: expected.train70 },
      { trainEnd: expected.train70, validationStart: expected.train70, validationEnd: expected.train80 },
    ];
    for (let index = 0; index < folds.length; index++) {
      const fold = report.folds[index]!;
      const boundary = folds[index]!;
      const selectedTraining = runById.get(fold.trainingResultId);
      const validation = runById.get(fold.validationResultId);
      const winner = selectTrainingWinner(boundary.trainEnd);
      const validationRuns = sweep.runs.filter((run) => {
        const segment = segmentForRun(run);
        return segment?.start === boundary.validationStart && segment.end === boundary.validationEnd;
      });
      if (fold.trainEnd !== boundary.trainEnd || fold.validationStart !== boundary.validationStart || fold.validationEnd !== boundary.validationEnd ||
          fold.trainStartTimestamp !== candles[0]!.timestamp || fold.trainEndTimestamp !== candles[boundary.trainEnd - 1]!.timestamp ||
          fold.validationStartTimestamp !== candles[boundary.validationStart]!.timestamp || fold.validationEndTimestamp !== candles[boundary.validationEnd - 1]!.timestamp ||
          !selectedTraining || !validation || validationRuns.length !== 1 ||
          selectedTraining.resultId !== winner.resultId || selectedTraining.value !== fold.candidateValue ||
          validation.resultId !== validationRuns[0]!.resultId || validation.value !== fold.candidateValue ||
          !same(fold.trainingMetrics, selectedTraining.metrics) || !same(fold.validationMetrics, validation.metrics)) fail();
    }
    const finalWinner = selectTrainingWinner(expected.train80);
    const finalTest = runById.get(report.finalTestResultId);
    const finalTestRuns = sweep.runs.filter((run) => {
      const segment = segmentForRun(run);
      return segment?.start === expected.train80 && segment.end === total;
    });
    if (report.finalTrainingStartTimestamp !== candles[0]!.timestamp || report.finalTrainingEndTimestamp !== candles[expected.train80 - 1]!.timestamp ||
        report.finalTestStartTimestamp !== candles[expected.train80]!.timestamp || report.finalTestEndTimestamp !== candles[total - 1]!.timestamp ||
        report.finalCandidateValue !== finalWinner.value || report.finalTrainingResultId !== finalWinner.resultId ||
        !same(report.finalTrainingMetrics, finalWinner.metrics) || !finalTest || finalTestRuns.length !== 1 ||
        finalTest.resultId !== finalTestRuns[0]!.resultId || finalTest.value !== report.finalCandidateValue || !same(report.finalTestMetrics, finalTest.metrics)) fail();
  }
}

/** Publish results only after the immutable input is available and verified.
 * A sweep and all of its full run results commit in one SQLite transaction. */
export interface SavedEvaluationRecord { evaluationId: string; request: string; report: string; createdAt: number }

export function getSavedEvaluation(evaluationId: string): SavedEvaluationRecord | undefined {
  return getDatabase().select().from(savedEvaluations).where(eq(savedEvaluations.evaluationId, evaluationId)).get();
}

export function listSavedEvaluations(limit = 20): SavedEvaluationRecord[] {
  return getDatabase().select().from(savedEvaluations).orderBy(desc(savedEvaluations.createdAt)).limit(Math.max(1, Math.min(100, limit))).all();
}

function validateResultSnapshots(results: readonly BacktestResult[]): void {
  const verifiedSnapshots = new Map<string, { exchange: string; symbol: string; timeframe: string }>();
  for (const result of results) {
    if (!result.reproduction || result.reproduction.snapshotId !== result.datasetId) throw new Error("Research result requires its original snapshot.");
    let identity = verifiedSnapshots.get(result.datasetId);
    if (!identity) {
      const snapshot = loadDatasetSnapshot(result.datasetId);
      identity = { exchange: snapshot.exchange, symbol: snapshot.symbol, timeframe: snapshot.timeframe };
      verifiedSnapshots.set(result.datasetId, identity);
    }
    if (identity.exchange !== result.exchange || identity.symbol !== result.symbol || identity.timeframe !== result.timeframe) throw new Error("Research snapshot identity mismatch.");
  }
}

export function saveResearchResults(results: readonly BacktestResult[], sweep?: BacktestSweepResult, open?: { expected: ReturnType<typeof getWorkspaceState>; state: WorkspaceState }, evaluation?: { evaluationId: string; request: string; report: string; createdAt: number }): void {
  if (sweep) validateResearchSweep(results, sweep);
  else validateResultSnapshots(results);
  getDatabase().transaction((tx) => {
    const current = getWorkspaceState();
    if (current.state.activeWorkspace === "replay") throw new Error("Research publication is disabled during Replay.");
    const navigate = open && current.updatedAt === open.expected.updatedAt && canonicalJson(current.state) === canonicalJson(open.expected.state);
    for (const result of results) tx.insert(experiments).values({ resultId: result.resultId, datasetId: result.datasetId, symbol: result.symbol, timeframe: result.timeframe, strategyId: result.strategyId, strategyVersion: result.strategyVersion, assumptions: canonicalJson(result.assumptions), result: canonicalJson(result), createdAt: Date.parse(result.createdAt) }).run();
    if (sweep) tx.insert(savedSweeps).values({ sweepId: sweep.sweepId, result: canonicalJson(sweep), createdAt: sweep.createdAt }).run();
    if (evaluation) tx.insert(savedEvaluations).values(evaluation).run();
    if (navigate) {
      const payload = JSON.stringify(open.state);
      const updatedAt = Math.max(Date.now(), current.updatedAt + 1);
      tx.insert(workspaceStates).values({ id: 1, payload, updatedAt }).onConflictDoUpdate({ target: workspaceStates.id, set: { payload, updatedAt } }).run();
    }
  }, { behavior: "immediate" });
}
export function getSavedSweep(sweepId: string): BacktestSweepResult | undefined {
  const row = getDatabase().select().from(savedSweeps).where(eq(savedSweeps.sweepId, sweepId)).get();
  return row ? JSON.parse(row.result) as BacktestSweepResult : undefined;
}
export function listSavedSweeps(limit = 20): BacktestSweepResult[] {
  return getDatabase().select().from(savedSweeps).orderBy(desc(savedSweeps.createdAt)).limit(Math.max(1, Math.min(100, limit))).all().map((row) => JSON.parse(row.result) as BacktestSweepResult);
}
