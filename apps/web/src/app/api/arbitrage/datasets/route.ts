import { NextResponse } from "next/server";
import { z } from "zod";
import { listEventDatasets, loadEventDataset } from "@newbeing/application";
import { assertNoFixtureSubstitution, datasetProvenance } from "@newbeing/core";
import { recoverEventDatasets, saveEventDataset } from "@newbeing/storage";
import { arbitrageFailure, arbitrageJson, arbitrageReplayRejection, datasetIdSchema, decimalString } from "@/lib/arbitrage-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_IMPORT_EVENTS = 200_000;
const nonnegativeDecimal = decimalString.refine((value) => !value.startsWith("-"));
const positiveDecimal = nonnegativeDecimal.refine((value) => /[1-9]/.test(value));
const bookLevel = z.object({ price: positiveDecimal, quantity: nonnegativeDecimal }).strict();
const payloadSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("book-snapshot"), bids: z.array(bookLevel), asks: z.array(bookLevel) }).strict(),
  z.object({ kind: z.literal("book-delta"), side: z.enum(["bid", "ask"]), price: positiveDecimal, quantity: nonnegativeDecimal }).strict(),
  z.object({ kind: z.literal("trade"), price: positiveDecimal, quantity: positiveDecimal, aggressor: z.enum(["buy", "sell", "unknown"]), tradeId: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("quote"), bid: positiveDecimal.nullable(), ask: positiveDecimal.nullable() }).strict(),
  z.object({ kind: z.literal("mark"), price: positiveDecimal }).strict(),
  z.object({ kind: z.literal("index"), price: positiveDecimal }).strict(),
  z.object({ kind: z.literal("funding-settlement"), rate: decimalString, amount: decimalString, currency: z.string().min(1), settlementTime: z.number().int().nonnegative() }).strict(),
  z.object({ kind: z.literal("rule-change"), specKey: z.string().min(1), summary: z.string() }).strict(),
  z.object({ kind: z.literal("halt"), reason: z.string() }).strict(),
  z.object({ kind: z.literal("resume"), reason: z.string() }).strict(),
  z.object({ kind: z.literal("official-settlement"), price: nonnegativeDecimal, currency: z.string().min(1) }).strict(),
]);

const eventSchema = z.object({
  id: z.string().min(1).max(160),
  kind: z.enum(["book-snapshot", "book-delta", "trade", "quote", "mark", "index", "funding-settlement", "rule-change", "halt", "resume", "official-settlement"]),
  instrumentKey: z.string().min(3).max(160),
  venue: z.enum(["binance", "okx", "deribit", "coinbaseexchange", "kraken"]),
  exchangeTime: z.number().int().nonnegative().nullable(),
  observedAt: z.number().int().nonnegative(),
  timePrecisionMs: z.number().int().nonnegative().nullable(),
  sequence: z.number().int().nonnegative().nullable(),
  collectorVersion: z.string().min(1).max(80),
  provenance: z.enum(["public-live", "recorded-history", "test-fixture", "simulated-fill", "shadow-quote"]),
  quality: z.enum(["ok", "stale", "suspect"]),
  payload: payloadSchema,
}).strict().refine(({ kind, payload }) => kind === payload.kind, { path: ["payload", "kind"] });

export async function GET(request: Request): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try {
    const id = new URL(request.url).searchParams.get("datasetId");
    if (id === null) return arbitrageJson({ items: listEventDatasets() });
    const parsed = datasetIdSchema.safeParse(id);
    if (!parsed.success) return arbitrageJson({ error: "Invalid dataset ID." }, 400);
    const dataset = loadEventDataset(id);
    return arbitrageJson({ manifest: dataset.manifest, events: dataset.events.length });
  } catch (error) { return arbitrageFailure(error); }
}

/** Import a recorded stream and retain its quality report for inspection. */
export async function POST(request: Request): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try {
    const body: unknown = await request.json();
    const parsed = z.object({ events: z.array(eventSchema).min(1).max(MAX_IMPORT_EVENTS) }).strict().safeParse(body);
    if (!parsed.success) return arbitrageJson({ error: "Invalid event import.", issues: parsed.error.issues.slice(0, 5).map((issue) => issue.path.join(".")) }, 400);
    assertNoFixtureSubstitution(datasetProvenance(parsed.data.events));
    const manifest = saveEventDataset(parsed.data.events);
    if (!manifest.quality.usable) {
      // The dataset is still stored for inspection, but the caller is told it cannot
      // back a run: nothing is "repaired" on import.
      return arbitrageJson({ manifest, warning: "Dataset contains invalid events and cannot back an experiment." }, 201);
    }
    return arbitrageJson({ manifest }, 201);
  } catch (error) { return arbitrageFailure(error); }
}

export async function PATCH(): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try { return arbitrageJson(recoverEventDatasets()); }
  catch (error) { return arbitrageFailure(error); }
}
