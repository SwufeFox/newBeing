import { ArbitrageValidationError } from "./math.js";
import type { EventQualityIssue, EventQualityReport, MarketEvent, Provenance } from "./types.js";

/** Decision visibility: an event is readable only once the local collector has
 *  received it. A rule effective at 10:00 but published at 10:02 and received at
 *  10:03 is invisible to any decision taken before 10:03. */
export function visiblePrefix<T extends { observedAt: number }>(events: readonly T[], decisionAt: number): readonly T[] {
  return events.filter((event) => event.observedAt <= decisionAt);
}

export function assertEventVisible(event: MarketEvent, decisionAt: number): void {
  if (event.observedAt > decisionAt) throw new Error("Event is not yet visible at this decision time; future data cannot be read.");
}

export interface QualityOptions {
  /** Quote older than this many ms is flagged stale. */
  staleQuoteMs: number;
  /** Events whose local receive time is this far before exchange time are suspect. */
  maxClockSkewMs?: number;
}

/**
 * Validate an ordered event stream: duplicates, writer-order regressions, sequence
 * gaps, snapshot resets, stale quotes and missing precision. Nothing is repaired —
 * each problem is reported with the event that carries it.
 */
export function inspectEvents(events: readonly MarketEvent[], options: QualityOptions): EventQualityReport {
  const issues: EventQualityIssue[] = [];
  const seen = new Set<string>();
  const sequences = new Map<string, number>();
  let gaps = 0, duplicates = 0, outOfOrder = 0, snapshotResets = 0, staleQuotes = 0, invalid = 0;
  let previousObservedAt = -Infinity;

  for (const event of events) {
    if (seen.has(event.id)) {
      duplicates += 1;
      issues.push({ code: "DUPLICATE_EVENT", eventId: event.id, detail: "Event ID repeats an earlier event.", state: "invalid" });
      invalid += 1;
      continue;
    }
    seen.add(event.id);
    if (event.observedAt < previousObservedAt) {
      outOfOrder += 1;
      issues.push({ code: "OUT_OF_ORDER", eventId: event.id, detail: "Local receive time regresses.", state: "invalid" });
    }
    previousObservedAt = Math.max(previousObservedAt, event.observedAt);
    if (event.timePrecisionMs === null) {
      issues.push({ code: "UNKNOWN_PRECISION", eventId: event.id, detail: "The source states no time precision; none is inferred.", state: "missing" });
    }
    if (event.sequence !== null) {
      const stream = `${event.instrumentKey}:${event.kind}`;
      const previous = sequences.get(stream);
      if (previous !== undefined && event.sequence !== previous + 1) {
        const skipped = event.sequence - previous - 1;
        if (skipped > 0) {
          gaps += 1;
          issues.push({ code: "SEQUENCE_GAP", eventId: event.id, detail: `Sequence jumped by ${skipped}.`, state: "missing" });
        } else {
          outOfOrder += 1;
          issues.push({ code: "OUT_OF_ORDER", eventId: event.id, detail: "Sequence repeats or regresses within one stream.", state: "invalid" });
        }
      }
      sequences.set(stream, event.sequence);
    }
    if (event.payload.kind === "book-snapshot") {
      snapshotResets += 1;
      if (event.sequence !== null) sequences.set(`${event.instrumentKey}:book-delta`, event.sequence);
    }
    if (event.payload.kind === "quote") {
      const reference = event.exchangeTime ?? event.observedAt;
      if (event.observedAt - reference > options.staleQuoteMs) {
        staleQuotes += 1;
        issues.push({ code: "STALE_QUOTE", eventId: event.id, detail: `Quote arrived ${event.observedAt - reference}ms after its own timestamp.`, state: "invalid" });
        invalid += 1;
        continue;
      }
    }
    const skew = options.maxClockSkewMs;
    if (skew !== undefined && event.exchangeTime !== null && event.observedAt - event.exchangeTime > skew) {
      issues.push({ code: "STALE_QUOTE", eventId: event.id, detail: `Receive time exceeds exchange time by ${event.observedAt - event.exchangeTime}ms.`, state: "invalid" });
      invalid += 1;
    }
  }
  return {
    events: events.length,
    issues,
    gaps,
    duplicates,
    outOfOrder,
    snapshotResets,
    staleQuotes,
    invalid,
    usable: issues.every((issue) => issue.state !== "invalid"),
  };
}

/** A dataset may only claim recorded history when no fixture event is inside it. */
export function datasetProvenance(events: readonly MarketEvent[]): readonly Provenance[] {
  const found = new Set<Provenance>();
  for (const event of events) found.add(event.provenance);
  return [...found].sort();
}

/** Fixture data is never a substitute for a failure: this is the only place a
 *  fixture may enter a real run, and the caller must label the result. */
export function assertNoFixtureSubstitution(provenance: readonly Provenance[]): void {
  if (provenance.includes("test-fixture") && provenance.some((source) => source !== "test-fixture")) {
    throw new ArbitrageValidationError("A dataset cannot mix fixture events with other sources.");
  }
}
