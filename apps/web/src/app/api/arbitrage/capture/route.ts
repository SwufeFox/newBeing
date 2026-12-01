import { NextResponse } from "next/server";
import { CaptureError, arbitrageCaptureSchema, captureArbitrageDataset } from "@newbeing/application";
import { getDerivativeInstrument, getDerivativeQuote } from "@newbeing/market-data/derivatives";
import { arbitrageFailure, arbitrageJson, arbitrageReplayRejection } from "@/lib/arbitrage-http";
import { getWebMarketAdapter, isWebMarketFixture, marketDataSourceLabel } from "@/lib/market-adapter";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const captureErrorStatuses: Record<CaptureError["stoppedBy"], number> = {
  "budget-events": 422,
  "budget-bytes": 422,
  "budget-duration": 504,
  cancelled: 499,
  error: 502,
};

/** Keep metadata and sample reads within the caller's capture budget. */
export async function POST(request: Request): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try {
    const parsed = arbitrageCaptureSchema.safeParse(await request.json());
    if (!parsed.success) return arbitrageJson({ error: "Invalid capture request.", issues: parsed.error.issues.map((issue) => issue.message) }, 400);
    const outcome = await captureArbitrageDataset(parsed.data, {
      signal: request.signal,
      spot: { getAdapter: getWebMarketAdapter, isFixture: isWebMarketFixture, sourceLabel: marketDataSourceLabel },
      derivatives: { getInstrument: getDerivativeInstrument, getQuote: getDerivativeQuote },
    });
    return arbitrageJson(outcome, outcome.error === null ? 201 : 502);
  } catch (error) {
    if (error instanceof CaptureError) return arbitrageJson({ error: error.message, stoppedBy: error.stoppedBy }, captureErrorStatuses[error.stoppedBy]);
    return arbitrageFailure(error);
  }
}
