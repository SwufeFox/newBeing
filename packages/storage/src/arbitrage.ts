import { createHash } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import type { ExperimentSpec, InstrumentSpecVersion, RunCheckpoint, RunReport } from "@newbeing/core";
import { canonicalJson } from "@newbeing/core";
import { getDatabase } from "./db.js";
import { arbitrageExperiments, arbitrageRuns, instrumentSpecs } from "./schema.js";

export function instrumentContentHash(spec: InstrumentSpecVersion): string {
  return createHash("sha256").update(canonicalJson(spec), "utf8").digest("hex");
}

/** Instrument rules are content-addressed and write-once: a corrected rule is a new
 *  version, never an edit that silently changes an existing experiment's inputs. */
export function saveInstrumentSpec(spec: InstrumentSpecVersion): { key: string; contentHash: string } {
  if (!spec.key || !spec.venue || !spec.productId) throw new Error("Instrument spec requires a key, venue and product ID.");
  if (spec.key !== `${spec.venue}:${spec.productId}`) throw new Error("An instrument key must be venue:productId without a version suffix.");
  if (!/^[A-Z0-9]{1,20}$/.test(spec.underlying) || !/^[A-Z0-9]{1,20}$/.test(spec.settlementCurrency) || !/^[A-Z0-9]{1,20}$/.test(spec.quoteCurrency)) {
    throw new Error("Instrument currencies and underlying must be uppercase asset codes.");
  }
  if (!/^\d+(?:\.\d+)?$/.test(spec.contractMultiplier) || Number(spec.contractMultiplier) <= 0) throw new Error("Contract multiplier must be a positive decimal string.");
  // A rule effective before it was received is legitimate; it stays invisible to
  // decisions until `observedAt`, which the engine enforces from the event stream.
  const contentHash = instrumentContentHash(spec);
  const db = getDatabase();
  const rowKey = revisionRowKey(spec.key, spec.version);
  const existing = db.select().from(instrumentSpecs).where(eq(instrumentSpecs.key, rowKey)).get();
  if (existing && existing.contentHash !== contentHash) {
    throw new Error(`Instrument rule revision ${rowKey} already exists with different content; publish a new version instead of rewriting history.`);
  }
  if (!existing) {
    db.insert(instrumentSpecs).values({
      key: rowKey, contentHash, payload: canonicalJson(spec), venue: spec.venue, underlying: spec.underlying,
      settlementCurrency: spec.settlementCurrency, effectiveAt: spec.effectiveAt, observedAt: spec.source.observedAt,
      createdAt: new Date().toISOString(),
    }).run();
  }
  return { key: spec.key, contentHash };
}

/** Row key for one revision: the product key plus its version. */
function revisionRowKey(key: string, version: number): string {
  return `${key}@${version}`;
}

/** Everything that changes how a rule behaves. Observation metadata is excluded: a
 *  second capture of the same rule at another time is evidence about the same rule. */
function ruleSemantics(spec: InstrumentSpecVersion): string {
  const { key: _key, version: _version, source: _source, effectiveAt: _effectiveAt, ...rest } = spec;
  // `source` says where the rule was read and `effectiveAt` when we first saw it;
  // neither changes behaviour. A scheduled change lives in `conversion.effectiveAt`
  // or `expiry.at`, which stay in.
  return canonicalJson(rest);
}

/**
 * Publish the rule an exchange currently reports. An unchanged rule is reused, so a
 * capture does not churn versions; a changed rule becomes the next version instead of
 * overwriting a revision an existing experiment already froze.
 */
export function publishInstrumentRule(candidate: InstrumentSpecVersion): { key: string; contentHash: string; version: number; reused: boolean } {
  const db = getDatabase();
  const revisions = db.select().from(instrumentSpecs).all()
    .map((row) => JSON.parse(row.payload) as InstrumentSpecVersion)
    .filter((spec) => spec.key === candidate.key)
    .sort((left, right) => right.version - left.version);
  const matching = revisions.find((spec) => ruleSemantics(spec) === ruleSemantics(candidate));
  if (matching) return { key: matching.key, contentHash: instrumentContentHash(matching), version: matching.version, reused: true };
  const version = (revisions[0]?.version ?? 0) + 1;
  const spec: InstrumentSpecVersion = { ...candidate, version };
  const stored = saveInstrumentSpec(spec);
  return { ...stored, version, reused: false };
}

/** Newest revision of one product rule. A frozen experiment stores the exact content
 *  hash it bound, so a later revision cannot be substituted silently. */
export function getInstrumentSpec(key: string): InstrumentSpecVersion | undefined {
  const rows = getDatabase().select().from(instrumentSpecs).all()
    .map((row) => JSON.parse(row.payload) as InstrumentSpecVersion)
    .filter((spec) => spec.key === key)
    .sort((left, right) => right.version - left.version);
  return rows[0];
}

/** Exact revision, for re-reading a rule at the version an event or spec referenced. */
export function getInstrumentSpecVersion(key: string, version: number): InstrumentSpecVersion | undefined {
  const row = getDatabase().select().from(instrumentSpecs).where(eq(instrumentSpecs.key, revisionRowKey(key, version))).get();
  return row ? JSON.parse(row.payload) as InstrumentSpecVersion : undefined;
}

export function listInstrumentSpecs(limit = 50): Array<{ key: string; venue: string; underlying: string; settlementCurrency: string; effectiveAt: number; version: number }> {
  return getDatabase().select().from(instrumentSpecs).orderBy(desc(instrumentSpecs.createdAt)).limit(Math.max(1, Math.min(200, limit))).all()
    .map((row) => {
      const payload = JSON.parse(row.payload) as InstrumentSpecVersion;
      return {
        key: payload.key, venue: row.venue, underlying: row.underlying,
        settlementCurrency: row.settlementCurrency, effectiveAt: row.effectiveAt, version: payload.version,
      };
    });
}

/** Freeze an experiment. The caller supplies a spec already bound to a dataset and
 *  instrument hashes; this refuses to publish one whose references do not verify. */
export function saveExperimentSpec(spec: ExperimentSpec): string {
  if (!spec.specId || !/^sha256:[a-f0-9]{64}$/.test(spec.datasetId)) throw new Error("An experiment requires a spec ID and an immutable event dataset.");
  const db = getDatabase();
  const existing = db.select().from(arbitrageExperiments).where(eq(arbitrageExperiments.specId, spec.specId)).get();
  const payload = canonicalJson(spec);
  if (existing) {
    if (existing.payload !== payload) throw new Error("An experiment spec ID is write-once; changed inputs require a new spec.");
    return spec.specId;
  }
  db.insert(arbitrageExperiments).values({
    specId: spec.specId, parentSpecId: spec.parentSpecId, datasetId: spec.datasetId,
    hypothesis: spec.hypothesis, payload, createdAt: spec.createdAt,
  }).run();
  return spec.specId;
}

export function getExperimentSpec(specId: string): ExperimentSpec | undefined {
  const row = getDatabase().select().from(arbitrageExperiments).where(eq(arbitrageExperiments.specId, specId)).get();
  return row ? JSON.parse(row.payload) as ExperimentSpec : undefined;
}

export function listExperimentSpecs(limit = 20): Array<{ specId: string; hypothesis: string; datasetId: string; createdAt: string; parentSpecId: string | null }> {
  return getDatabase().select({
    specId: arbitrageExperiments.specId, hypothesis: arbitrageExperiments.hypothesis,
    datasetId: arbitrageExperiments.datasetId, createdAt: arbitrageExperiments.createdAt,
    parentSpecId: arbitrageExperiments.parentSpecId,
  }).from(arbitrageExperiments).orderBy(desc(arbitrageExperiments.createdAt)).limit(Math.max(1, Math.min(100, limit))).all();
}

export interface StoredRun { runId: string; specId: string; outcomeId: string; status: string; createdAt: string; report: RunReport | null }

export function saveRunCheckpoint(checkpoint: RunCheckpoint): void {
  const db = getDatabase();
  db.insert(arbitrageRuns).values({
    runId: checkpoint.runId, specId: checkpoint.specId, outcomeId: "", status: "running",
    checkpoint: canonicalJson(checkpoint), report: null, createdAt: checkpoint.updatedAt,
  }).onConflictDoUpdate({ target: arbitrageRuns.runId, set: { checkpoint: canonicalJson(checkpoint) } }).run();
}

/** Publish a finished run once. Re-publishing identical output is a no-op; different
 *  output under one run ID would mean the frozen inputs were not actually frozen. */
export function saveRunReport(report: RunReport): void {
  const db = getDatabase();
  const payload = canonicalJson(report);
  const existing = db.select().from(arbitrageRuns).where(eq(arbitrageRuns.runId, report.runId)).get();
  if (existing) {
    if (existing.report !== null && existing.report !== payload) throw new Error("Run output drift detected; the run ID already holds different results.");
    // A published report supersedes any partial checkpoint: resuming it would replay
    // a prefix whose fills are already accounted for in the report.
    db.update(arbitrageRuns).set({ status: report.status, report: payload, outcomeId: report.outcomeId, checkpoint: null }).where(eq(arbitrageRuns.runId, report.runId)).run();
    return;
  }
  db.insert(arbitrageRuns).values({
    runId: report.runId, specId: report.specId, outcomeId: report.outcomeId, status: report.status,
    checkpoint: null, report: payload, createdAt: report.createdAt,
  }).run();
}

export function getRunReport(runId: string): RunReport | undefined {
  const row = getDatabase().select().from(arbitrageRuns).where(eq(arbitrageRuns.runId, runId)).get();
  return row?.report ? JSON.parse(row.report) as RunReport : undefined;
}

export function getRunCheckpoint(runId: string): RunCheckpoint | undefined {
  const row = getDatabase().select().from(arbitrageRuns).where(eq(arbitrageRuns.runId, runId)).get();
  return row?.checkpoint ? JSON.parse(row.checkpoint) as RunCheckpoint : undefined;
}

export function listRuns(limit = 20): StoredRun[] {
  return getDatabase().select().from(arbitrageRuns).orderBy(desc(arbitrageRuns.createdAt)).limit(Math.max(1, Math.min(100, limit))).all()
    .map((row) => ({
      runId: row.runId, specId: row.specId, outcomeId: row.outcomeId, status: row.status, createdAt: row.createdAt,
      report: row.report ? JSON.parse(row.report) as RunReport : null,
    }));
}
