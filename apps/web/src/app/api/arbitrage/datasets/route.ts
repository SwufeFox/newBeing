import { NextResponse } from "next/server";
import {
  arbitrageDatasetIdSchema, arbitrageEventImportSchema, getArbitrageDataset, importArbitrageDataset,
  listEventDatasets, recoverArbitrageDatasets,
} from "@newbeing/application";
import { arbitrageFailure, arbitrageJson, arbitrageReplayRejection } from "@/lib/arbitrage-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try {
    const id = new URL(request.url).searchParams.get("datasetId");
    if (id === null) return arbitrageJson({ items: listEventDatasets() });
    const parsed = arbitrageDatasetIdSchema.safeParse(id);
    if (!parsed.success) return arbitrageJson({ error: "Invalid dataset ID." }, 400);
    return arbitrageJson(getArbitrageDataset(parsed.data, { includeCoverage: false }));
  } catch (error) { return arbitrageFailure(error); }
}

/** Import a recorded stream and retain its quality report for inspection. */
export async function POST(request: Request): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try {
    const parsed = arbitrageEventImportSchema.safeParse(await request.json());
    if (!parsed.success) return arbitrageJson({ error: "Invalid event import.", issues: parsed.error.issues.slice(0, 5).map((issue) => issue.path.join(".")) }, 400);
    return arbitrageJson(importArbitrageDataset(parsed.data.events), 201);
  } catch (error) { return arbitrageFailure(error); }
}

export async function PATCH(): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try { return arbitrageJson(recoverArbitrageDatasets()); }
  catch (error) { return arbitrageFailure(error); }
}
