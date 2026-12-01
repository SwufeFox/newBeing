import type { NextResponse } from "next/server";
import { z } from "zod";
import { arbitrageStressScenarioSchema, getArbitrageStress, runArbitrageStress } from "@newbeing/application";
import { arbitrageFailure, arbitrageJson, arbitrageReplayRejection } from "@/lib/arbitrage-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const specIdSchema = z.string().min(1).max(160);
const stressRequestSchema = z.object({ specId: specIdSchema, scenario: arbitrageStressScenarioSchema }).strict();

export async function GET(request: Request): Promise<NextResponse> {
  try {
    const blocked = arbitrageReplayRejection();
    if (blocked) return blocked;
    const parsed = specIdSchema.safeParse(new URL(request.url).searchParams.get("specId"));
    if (!parsed.success) return arbitrageJson({ error: "Invalid stress baseline spec ID." }, 400);
    return arbitrageJson({ comparison: getArbitrageStress(parsed.data) });
  } catch (error) { return arbitrageFailure(error); }
}

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const blocked = arbitrageReplayRejection();
    if (blocked) return blocked;
    const parsed = stressRequestSchema.safeParse(await request.json());
    if (!parsed.success) return arbitrageJson({ error: "Invalid stress scenario request." }, 400);
    return arbitrageJson({ result: runArbitrageStress(parsed.data.specId, parsed.data.scenario) }, 201);
  } catch (error) { return arbitrageFailure(error); }
}
