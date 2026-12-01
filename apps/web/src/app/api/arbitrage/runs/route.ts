import { NextResponse } from "next/server";
import { z } from "zod";
import { getRunReport, listRuns, runFrozenExperiment } from "@newbeing/application";
import { arbitrageFailure, arbitrageJson, arbitrageReplayRejection } from "@/lib/arbitrage-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try {
    const runId = new URL(request.url).searchParams.get("runId");
    if (runId === null) return arbitrageJson({ items: listRuns() });
    const report = getRunReport(runId);
    if (!report) return arbitrageJson({ error: "Run not found." }, 404);
    return arbitrageJson({ report });
  } catch (error) { return arbitrageFailure(error); }
}

const runSchema = z.object({
  specId: z.string().min(1).max(160),
  resume: z.boolean().default(false),
  checkpointEvery: z.number().int().positive().max(100_000).optional(),
  stopAfterEvents: z.number().int().positive().max(1_000_000).optional(),
}).strict();

export async function POST(request: Request): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try {
    const parsed = runSchema.safeParse(await request.json());
    if (!parsed.success) return arbitrageJson({ error: "Invalid run request." }, 400);
    const report = runFrozenExperiment(parsed.data.specId, {
      resume: parsed.data.resume,
      ...(parsed.data.checkpointEvery === undefined ? {} : { checkpointEvery: parsed.data.checkpointEvery }),
      ...(parsed.data.stopAfterEvents === undefined ? {} : { stopAfterEvents: parsed.data.stopAfterEvents }),
    });
    return arbitrageJson({ report }, 201);
  } catch (error) { return arbitrageFailure(error); }
}
