import { NextResponse } from "next/server";
import { z } from "zod";
import type { MarketEvent } from "@newbeing/core";
import { listEventDatasets, loadEventDataset, recoverEventDatasets, saveEventDataset } from "@newbeing/storage";
import { arbitrageFailure, arbitrageJson, arbitrageReplayRejection, datasetIdSchema } from "@/lib/arbitrage-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_IMPORT_EVENTS = 200_000;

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
  payload: z.record(z.string(), z.unknown()),
}).strict();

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

/** Import a recorded event file. Events are validated and hashed; an unusable
 *  stream is rejected rather than partially published. */
export async function POST(request: Request): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try {
    const body: unknown = await request.json();
    const parsed = z.object({ events: z.array(eventSchema).min(1).max(MAX_IMPORT_EVENTS) }).strict().safeParse(body);
    if (!parsed.success) return arbitrageJson({ error: "Invalid event import.", issues: parsed.error.issues.slice(0, 5).map((issue) => issue.path.join(".")) }, 400);
    const manifest = saveEventDataset(parsed.data.events as unknown as MarketEvent[]);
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
