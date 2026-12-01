import { createHash } from "node:crypto";
import { and, desc, eq, gte, isNotNull, isNull, lt, sql } from "drizzle-orm";
import type { ArbitrageStressAssumptions, ExperimentSpec, InstrumentSpecVersion, RunCheckpoint, RunReport } from "@newbeing/core";
import { canonicalJson } from "@newbeing/core";
import { withArbitrageWrite } from "./arbitrage-write.js";
import { getDatabase, type NewBeingDatabase } from "./db.js";
import { arbitrageExperiments, arbitrageRuns, instrumentSpecs } from "./schema.js";

export function instrumentContentHash(spec: InstrumentSpecVersion): string {
  return createHash("sha256").update(canonicalJson(spec), "utf8").digest("hex");
}

/** Instrument rules are content-addressed and write-once: a corrected rule is a new
 *  version, never an edit that silently changes an existing experiment's inputs. */
export function saveInstrumentSpec(spec: InstrumentSpecVersion): { key: string; contentHash: string } {
  return withArbitrageWrite((db) => insertInstrumentSpec(db, spec));
}

function insertInstrumentSpec(db: NewBeingDatabase, spec: InstrumentSpecVersion): { key: string; contentHash: string } {
  if (!spec.key || !spec.venue || !spec.productId) throw new Error("Instrument spec requires a key, venue and product ID.");
  if (spec.key !== `${spec.venue}:${spec.productId}`) throw new Error("An instrument key must be venue:productId without a version suffix.");
  if (!/^[A-Z0-9]{1,20}$/.test(spec.underlying) || !/^[A-Z0-9]{1,20}$/.test(spec.settlementCurrency) || !/^[A-Z0-9]{1,20}$/.test(spec.quoteCurrency)) {
    throw new Error("Instrument currencies and underlying must be uppercase asset codes.");
  }
  if (!/^\d+(?:\.\d+)?$/.test(spec.contractMultiplier) || Number(spec.contractMultiplier) <= 0) throw new Error("Contract multiplier must be a positive decimal string.");
  // A rule effective before it was received is legitimate; it stays invisible to
  // decisions until `observedAt`, which the engine enforces from the event stream.
  const payload = canonicalJson(spec);
  const contentHash = createHash("sha256").update(payload, "utf8").digest("hex");
  const rowKey = revisionRowKey(spec.key, spec.version);
  const existing = db.select().from(instrumentSpecs).where(eq(instrumentSpecs.key, rowKey)).get();
  if (existing && existing.contentHash !== contentHash) {
    throw new Error(`Instrument rule revision ${rowKey} already exists with different content; publish a new version instead of rewriting history.`);
  }
  if (existing) {
    readInstrumentRevision(existing);
  } else {
    db.insert(instrumentSpecs).values({
      key: rowKey, contentHash, payload, venue: spec.venue, underlying: spec.underlying,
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

function readInstrumentRevision(row: Pick<typeof instrumentSpecs.$inferSelect, "key" | "contentHash" | "payload">): InstrumentSpecVersion {
  const spec = JSON.parse(row.payload) as InstrumentSpecVersion;
  if (revisionRowKey(spec.key, spec.version) !== row.key || instrumentContentHash(spec) !== row.contentHash) {
    throw new Error(`Instrument rule revision ${row.key} failed its content integrity check.`);
  }
  return spec;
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
  return withArbitrageWrite((db) => {
    const latest = instrumentRevisions(db, candidate.key)[0];
    if (latest && ruleSemantics(latest) === ruleSemantics(candidate)) {
      return { key: latest.key, contentHash: instrumentContentHash(latest), version: latest.version, reused: true };
    }
    const version = (latest?.version ?? 0) + 1;
    return { ...insertInstrumentSpec(db, { ...candidate, version }), version, reused: false };
  });
}

function instrumentRevisions(db: NewBeingDatabase, key: string): InstrumentSpecVersion[] {
  const prefix = `${key}@`;
  // In the primary key's binary order, `A` is the next character after `@`.
  return db.select().from(instrumentSpecs)
    .where(and(gte(instrumentSpecs.key, prefix), lt(instrumentSpecs.key, `${key}A`))).all()
    .filter((row) => !row.key.slice(prefix.length).includes("@"))
    .map(readInstrumentRevision)
    .sort((left, right) => right.version - left.version);
}

/** Highest revision visible and effective at the selected local observation time. */
export function getInstrumentSpec(key: string, visibleAt?: number): InstrumentSpecVersion | undefined {
  const revisions = instrumentRevisions(getDatabase(), key);
  if (visibleAt === undefined) return revisions[0];
  return revisions.find((spec) => spec.source.observedAt <= visibleAt && spec.effectiveAt <= visibleAt &&
    (spec.supersededAt === null || visibleAt < spec.supersededAt));
}

/** Resolve the immutable revision a frozen experiment recorded. */
export function getInstrumentSpecByHash(key: string, contentHash: string): InstrumentSpecVersion | undefined {
  const rows = getDatabase().select().from(instrumentSpecs).where(eq(instrumentSpecs.contentHash, contentHash)).all();
  for (const row of rows) {
    const spec = readInstrumentRevision(row);
    if (spec.key === key) return spec;
  }
  return undefined;
}

/** Exact revision, for re-reading a rule at the version an event or spec referenced. */
export function getInstrumentSpecVersion(key: string, version: number): InstrumentSpecVersion | undefined {
  const row = getDatabase().select().from(instrumentSpecs).where(eq(instrumentSpecs.key, revisionRowKey(key, version))).get();
  return row ? readInstrumentRevision(row) : undefined;
}

export function listInstrumentSpecs(limit = 50): Array<{ key: string; venue: string; underlying: string; settlementCurrency: string; effectiveAt: number; version: number }> {
  return getDatabase().select().from(instrumentSpecs).orderBy(desc(instrumentSpecs.createdAt)).limit(Math.max(1, Math.min(200, limit))).all()
    .map((row) => {
      const payload = readInstrumentRevision(row);
      return {
        key: payload.key, venue: row.venue, underlying: row.underlying,
        settlementCurrency: row.settlementCurrency, effectiveAt: row.effectiveAt, version: payload.version,
      };
    });
}

/** Freeze an experiment already bound by the caller to a dataset and instrument hashes. */
export function saveExperimentSpec(spec: ExperimentSpec): string {
  return withArbitrageWrite((db) => {
    publishExperimentSpec(db, spec);
    return spec.specId;
  });
}

function publishExperimentSpec(db: NewBeingDatabase, spec: ExperimentSpec, reuseCreatedAt = false): string {
  if (!spec.specId || !/^sha256:[a-f0-9]{64}$/.test(spec.datasetId)) throw new Error("An experiment requires a spec ID and an immutable event dataset.");
  const existing = db.select().from(arbitrageExperiments).where(eq(arbitrageExperiments.specId, spec.specId)).get();
  const published = reuseCreatedAt && existing ? { ...spec, createdAt: existing.createdAt } : spec;
  const { createdAt } = published;
  const payload = canonicalJson(published);
  if (existing) {
    if (existing.payload !== payload) throw new Error("An experiment spec ID is write-once; changed inputs require a new spec.");
  } else {
    db.insert(arbitrageExperiments).values({
      specId: spec.specId, parentSpecId: spec.parentSpecId, datasetId: spec.datasetId,
      hypothesis: spec.hypothesis, payload, createdAt,
    }).run();
  }
  return createdAt;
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

export interface StoredRun { runId: string; specId: string; outcomeId: string; status: string; createdAt: string; hasReport: boolean }

export function saveRunCheckpoint(checkpoint: RunCheckpoint): void {
  const payload = canonicalJson(checkpoint);
  withArbitrageWrite((db) => {
    db.insert(arbitrageRuns).values({
      runId: checkpoint.runId, specId: checkpoint.specId, outcomeId: "", status: "running",
      checkpoint: payload, report: null, createdAt: checkpoint.updatedAt,
    }).onConflictDoUpdate({
      target: arbitrageRuns.runId, set: { checkpoint: payload }, setWhere: isNull(arbitrageRuns.report),
    }).run();
  });
}

/** Publish a finished run once. Re-publishing identical output is a no-op; different
 *  output under one run ID would mean the frozen inputs were not actually frozen. */
export function saveRunReport(report: RunReport): void {
  withArbitrageWrite((db) => publishRunReport(db, report));
}

function publishRunReport(db: NewBeingDatabase, report: RunReport): void {
  const payload = canonicalJson(report);
  const existing = db.select({ report: arbitrageRuns.report }).from(arbitrageRuns).where(eq(arbitrageRuns.runId, report.runId)).get();
  if (existing) {
    if (existing.report !== null && existing.report !== payload) throw new Error("Run output drift detected; the run ID already holds different results.");
    // A published report supersedes any partial checkpoint.
    db.update(arbitrageRuns).set({ status: report.status, report: payload, outcomeId: report.outcomeId, checkpoint: null }).where(eq(arbitrageRuns.runId, report.runId)).run();
    return;
  }
  db.insert(arbitrageRuns).values({
    runId: report.runId, specId: report.specId, outcomeId: report.outcomeId, status: report.status,
    checkpoint: null, report: payload, createdAt: report.createdAt,
  }).run();
}

/** Publish the child and its result together. A retry keeps its first publication time. */
export function saveArbitrageStressRun(spec: ExperimentSpec & { parentSpecId: string; stressScenario: ArbitrageStressAssumptions }, report: RunReport): string {
  if (report.specId !== spec.specId || report.runId !== spec.specId) throw new Error("A stress run requires its own experiment spec.");
  return withArbitrageWrite((db) => {
    const createdAt = publishExperimentSpec(db, spec, true);
    publishRunReport(db, report);
    return createdAt;
  });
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
  return getDatabase().select({
    runId: arbitrageRuns.runId, specId: arbitrageRuns.specId, outcomeId: arbitrageRuns.outcomeId,
    status: arbitrageRuns.status, createdAt: arbitrageRuns.createdAt,
    hasReport: sql<number>`${arbitrageRuns.report} IS NOT NULL`.mapWith(Boolean),
  }).from(arbitrageRuns).orderBy(desc(arbitrageRuns.createdAt)).limit(Math.max(1, Math.min(100, limit))).all();
}

export function listArbitrageStressRuns(parentSpecId: string): Array<{ scenario: ArbitrageStressAssumptions; createdAt: string; report: RunReport }> {
  return getDatabase().select({
    scenario: sql<string>`json_extract(${arbitrageExperiments.payload}, '$.stressScenario')`,
    createdAt: arbitrageExperiments.createdAt,
    report: arbitrageRuns.report,
  }).from(arbitrageExperiments)
    .innerJoin(arbitrageRuns, eq(arbitrageRuns.runId, arbitrageExperiments.specId))
    .where(and(eq(arbitrageExperiments.parentSpecId, parentSpecId), isNotNull(arbitrageRuns.report),
      sql`json_type(${arbitrageExperiments.payload}, '$.stressScenario') = 'object'`))
    .orderBy(desc(arbitrageExperiments.createdAt), desc(arbitrageExperiments.specId)).limit(20).all()
    .map(({ scenario, createdAt, report }) => ({
      scenario: JSON.parse(scenario) as ArbitrageStressAssumptions,
      createdAt,
      report: JSON.parse(report!) as RunReport,
    }));
}
