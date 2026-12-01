import { createHash } from "node:crypto";
import { and, desc, eq, gt, gte, isNotNull, isNull, lt, sql } from "drizzle-orm";
import type { ArbitrageStressAssumptions, ExperimentSpec, FillRecord, InstrumentSpecVersion, RunCheckpoint, RunReport } from "@newbeing/core";
import { canonicalJson } from "@newbeing/core";
import { withArbitrageWrite } from "./arbitrage-write.js";
import { getDatabase, type NewBeingDatabase } from "./db.js";
import { arbitrageExperiments, arbitrageRunFillEvidence, arbitrageRunFills, arbitrageRuns, instrumentSpecs } from "./schema.js";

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

export class ArbitrageParentSpecNotFoundError extends Error {
  constructor() {
    super("Parent experiment spec not found.");
    this.name = "ArbitrageParentSpecNotFoundError";
  }
}

/** Return the first publication time of this exact frozen spec. */
export function publishFrozenExperimentSpec(spec: ExperimentSpec): string {
  return withArbitrageWrite((db) => {
    if (spec.parentSpecId !== null && !db.select({ specId: arbitrageExperiments.specId }).from(arbitrageExperiments)
      .where(eq(arbitrageExperiments.specId, spec.parentSpecId)).get()) {
      throw new ArbitrageParentSpecNotFoundError();
    }
    return publishExperimentSpec(db, spec, true);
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

export function saveRunCheckpoint(checkpoint: RunCheckpoint, status: "running" | "paused" = "running"): void {
  withArbitrageWrite((db) => {
    const { eventCursor } = checkpoint;
    const position = eventCursor === null ? -1 : Number(eventCursor);
    if (eventCursor !== null && (!Number.isSafeInteger(position) || position < 0 || String(position) !== eventCursor)) {
      throw new RangeError("A checkpoint cursor must be a nonnegative event index or null.");
    }
    const payload = canonicalJson(checkpoint);
    const storedPosition = sql`coalesce(cast(case when json_valid(${arbitrageRuns.checkpoint})
      then json_extract(${arbitrageRuns.checkpoint}, '$.eventCursor') end as integer), -1)`;
    db.insert(arbitrageRuns).values({
      runId: checkpoint.runId, specId: checkpoint.specId, outcomeId: "", status,
      checkpoint: payload, report: null, createdAt: checkpoint.updatedAt,
    }).onConflictDoUpdate({
      target: arbitrageRuns.runId,
      set: {
        checkpoint: payload,
        // A concurrent progress save at the same event does not clear a deliberate pause.
        status: sql`case when ${arbitrageRuns.status} = 'paused' and ${storedPosition} = ${position} then 'paused' else ${status} end`,
      },
      setWhere: sql`${isNull(arbitrageRuns.report)} and ${storedPosition} <= ${position}`,
    }).run();
  });
}

/** Publish a finished run once. Re-publishing identical output is a no-op; different
 *  output under one run ID would mean the frozen inputs were not actually frozen. */
export function saveRunReport(report: RunReport, fills?: readonly FillRecord[]): void {
  withArbitrageWrite((db) => publishRunReport(db, report, fills));
}

function publishRunReport(db: NewBeingDatabase, report: RunReport, fills?: readonly FillRecord[]): void {
  const { runId } = report;
  const payload = canonicalJson(report);
  const existing = db.select({ report: arbitrageRuns.report }).from(arbitrageRuns).where(eq(arbitrageRuns.runId, runId)).get();
  if (existing?.report != null) {
    if (existing.report !== payload) throw new Error("Run output drift detected; the run ID already holds different results.");
    if (fills !== undefined) {
      const evidence = db.select({ digest: arbitrageRunFillEvidence.digest }).from(arbitrageRunFillEvidence)
        .where(eq(arbitrageRunFillEvidence.runId, runId)).get();
      if (evidence && evidence.digest !== fillDigest(fills)) {
        throw new Error("Run fill evidence drift detected; the run ID already holds different fills.");
      }
    }
    return;
  }
  if (existing) {
    // A published report supersedes any partial checkpoint.
    db.update(arbitrageRuns).set({ status: report.status, report: payload, outcomeId: report.outcomeId, checkpoint: null })
      .where(eq(arbitrageRuns.runId, runId)).run();
  } else {
    db.insert(arbitrageRuns).values({
      runId, specId: report.specId, outcomeId: report.outcomeId, status: report.status,
      checkpoint: null, report: payload, createdAt: report.createdAt,
    }).run();
  }
  if (fills !== undefined) {
    const insert = fills.length > 0 ? db.$client.prepare("INSERT INTO arbitrage_run_fills (run_id, sequence, payload) VALUES (?, ?, ?)") : undefined;
    const digest = fillDigest(fills, insert && ((sequence, fill) => { insert.run(runId, sequence, fill); }));
    db.insert(arbitrageRunFillEvidence).values({ runId, digest }).run();
  }
}

function fillDigest(fills: readonly FillRecord[], write?: (sequence: number, payload: string) => void): string {
  const hash = createHash("sha256");
  for (let sequence = 0; sequence < fills.length; sequence++) {
    const payload = canonicalJson(fills[sequence]!);
    hash.update(payload, "utf8").update("\n");
    write?.(sequence, payload);
  }
  return hash.digest("hex");
}

/** Publish the child and its result together. A retry keeps its first publication time. */
export function saveArbitrageStressRun(
  spec: ExperimentSpec & { parentSpecId: string; stressScenario: ArbitrageStressAssumptions },
  report: RunReport,
  fills?: readonly FillRecord[],
): string {
  if (report.specId !== spec.specId || report.runId !== spec.specId) throw new Error("A stress run requires its own experiment spec.");
  return withArbitrageWrite((db) => {
    const createdAt = publishExperimentSpec(db, spec, true);
    publishRunReport(db, report, fills);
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

function arbitragePageSize(limit = 20): number {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Page size must be a positive integer.");
  return Math.min(limit, 200);
}

/** Sequences are zero-based. A cursor is the last returned sequence. */
export function getArbitrageRunFills(runId: string, options: { cursor?: number; limit?: number } = {}): {
  items: Array<FillRecord & { sequence: number }> | null;
  nextCursor: number | null;
} {
  const { cursor } = options;
  if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0)) {
    throw new RangeError("Fill cursor must be a nonnegative integer.");
  }
  const size = arbitragePageSize(options.limit);
  const db = getDatabase();
  const evidence = db.select({ runId: arbitrageRunFillEvidence.runId }).from(arbitrageRunFillEvidence)
    .where(eq(arbitrageRunFillEvidence.runId, runId)).get();
  if (!evidence) return { items: null, nextCursor: null };

  const rows = db.select({ sequence: arbitrageRunFills.sequence, payload: arbitrageRunFills.payload }).from(arbitrageRunFills)
    .where(and(eq(arbitrageRunFills.runId, runId), gt(arbitrageRunFills.sequence, cursor ?? -1)))
    .orderBy(arbitrageRunFills.sequence).limit(size + 1).all();
  const hasNext = rows.length > size;
  if (hasNext) rows.pop();
  return {
    items: rows.map(({ sequence, payload }) => ({ ...JSON.parse(payload) as FillRecord, sequence })),
    nextCursor: hasNext ? rows.at(-1)!.sequence : null,
  };
}

export class InvalidArbitrageStressCursorError extends Error {
  constructor() {
    super("Stress cursor must reference a completed stress scenario for this parent experiment.");
    this.name = "InvalidArbitrageStressCursorError";
  }
}

export interface ArbitrageStressRunPage {
  items: Array<{ scenario: ArbitrageStressAssumptions; createdAt: string; report: RunReport }>;
  nextCursor: string | null;
}

export function listArbitrageStressRuns(parentSpecId: string, options: { cursor?: string; limit?: number } = {}): ArbitrageStressRunPage {
  const size = arbitragePageSize(options.limit);
  const db = getDatabase();
  const { specId, createdAt, payload } = arbitrageExperiments;
  const scope = and(eq(arbitrageExperiments.parentSpecId, parentSpecId), isNotNull(arbitrageRuns.report),
    sql`json_type(${payload}, '$.stressScenario') = 'object'`);
  let after;
  if (options.cursor !== undefined) {
    const anchor = db.select({ createdAt }).from(arbitrageExperiments)
      .innerJoin(arbitrageRuns, eq(arbitrageRuns.runId, specId))
      .where(and(scope, eq(specId, options.cursor))).get();
    if (!anchor) throw new InvalidArbitrageStressCursorError();
    after = sql`(${createdAt}, ${specId}) < (${anchor.createdAt}, ${options.cursor})`;
  }
  const rows = db.select({
    specId, createdAt, scenario: sql<string>`json_extract(${payload}, '$.stressScenario')`, report: arbitrageRuns.report,
  }).from(arbitrageExperiments)
    .innerJoin(arbitrageRuns, eq(arbitrageRuns.runId, specId))
    .where(and(scope, after))
    .orderBy(desc(createdAt), desc(specId)).limit(size + 1).all();
  const hasNext = rows.length > size;
  if (hasNext) rows.pop();
  return {
    items: rows.map(({ scenario, createdAt, report }) => ({
      scenario: JSON.parse(scenario) as ArbitrageStressAssumptions,
      createdAt,
      report: JSON.parse(report!) as RunReport,
    })),
    nextCursor: hasNext ? rows.at(-1)!.specId : null,
  };
}
