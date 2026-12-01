import { NextResponse } from "next/server";
import { recordedOpportunities } from "@newbeing/application";
import { arbitrageDecimalString, arbitrageFailure, arbitrageJson, arbitrageReplayRejection, datasetIdSchema } from "@/lib/arbitrage-http";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Normalized executable spread from recorded book snapshots. This reports what the
 * dataset shows at its last snapshot — not a live quote and not an order suggestion.
 * Fees are applied only when both taker rates are supplied.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try {
    const params = new URL(request.url).searchParams;
    const dataset = datasetIdSchema.safeParse(params.get("datasetId"));
    if (!dataset.success) return arbitrageJson({ error: "Invalid dataset ID." }, 400);
    const buyTakerFee = params.get("buyTakerFee");
    const sellTakerFee = params.get("sellTakerFee");
    const fees = buyTakerFee !== null && sellTakerFee !== null
      ? z.object({ buyTakerFee: arbitrageDecimalString, sellTakerFee: arbitrageDecimalString }).safeParse({ buyTakerFee, sellTakerFee })
      : null;
    const items = recordedOpportunities(dataset.data, fees?.success ? fees.data : undefined);
    return arbitrageJson({ items, datasetId: dataset.data, feeBasis: fees?.success ? "applied" : "not applied" });
  } catch (error) { return arbitrageFailure(error); }
}
