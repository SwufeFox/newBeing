import { NextResponse } from "next/server";
import { z } from "zod";
import { CaptureError, ResearchError, captureArbitrageEvents, derivativeRule, spotRule, type CaptureTarget } from "@newbeing/application";
import { assertNoFixtureSubstitution } from "@newbeing/core";
import { getDerivativeInstrument, getDerivativeQuote } from "@newbeing/market-data/derivatives";
import { arbitrageFailure, arbitrageJson, arbitrageReplayRejection } from "@/lib/arbitrage-http";
import { getWebMarketAdapter, isWebMarketFixture, marketDataSourceLabel } from "@/lib/market-adapter";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const FIXTURE_SOURCE = "Deterministic test fixture";
const captureErrorStatuses: Record<CaptureError["stoppedBy"], number> = {
  "budget-events": 422,
  "budget-bytes": 422,
  "budget-duration": 504,
  cancelled: 499,
  error: 502,
};

const schema = z.object({
  spotSymbol: z.string().regex(/^[A-Z0-9]{2,20}\/[A-Z0-9]{2,20}$/).optional(),
  spotExchange: z.enum(["binance", "coinbaseexchange", "okx", "kraken"]).optional(),
  derivativeInstrumentId: z.string().regex(/^(okx|deribit):(perpetual|future|option):[^\s]+$/).optional(),
  intervalMs: z.number().int().min(250).max(60_000).default(1_000),
  maxEvents: z.number().int().min(2).max(10_000).default(240),
  maxDurationMs: z.number().int().min(1_000).max(600_000).default(30_000),
  maxBytes: z.number().int().min(1_000).max(20_000_000).default(4_000_000),
}).strict().refine((value) => value.spotSymbol !== undefined || value.derivativeInstrumentId !== undefined, {
  message: "A capture needs at least one market data source.",
});

/** Keep metadata and sample reads within the caller's capture budget. */
export async function POST(request: Request): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try {
    const parsed = schema.safeParse(await request.json());
    if (!parsed.success) return arbitrageJson({ error: "Invalid capture request.", issues: parsed.error.issues.map((issue) => issue.message) }, 400);
    const { spotSymbol, spotExchange = "binance", derivativeInstrumentId } = parsed.data;
    const spotSource = spotSymbol === undefined ? null : marketDataSourceLabel(spotExchange);
    const spotProvenance = isWebMarketFixture(spotExchange) ? "test-fixture" : "public-live";
    const outcome = await captureArbitrageEvents({
      targets: async (read) => {
        const targets: CaptureTarget[] = [];
        let derivativeTarget: CaptureTarget | undefined;
        if (derivativeInstrumentId !== undefined) {
          const { value: instrument, receivedAt } = await read(() => getDerivativeInstrument(derivativeInstrumentId));
          const provenance = instrument.source === "fixture" ? "test-fixture" : "public-live";
          if (spotSource !== null) assertNoFixtureSubstitution([spotProvenance, provenance]);
          derivativeTarget = {
            provenance,
            instrument: derivativeRule(instrument, receivedAt),
            derivative: { quote: getDerivativeQuote, instrumentId: instrument.id },
          };
        }
        if (spotSymbol !== undefined) {
          const adapter = getWebMarketAdapter(spotExchange);
          const { getInstrument } = adapter;
          if (!getInstrument) throw new ResearchError("Instrument metadata is unavailable for this connector.", 422);
          const { value: instrument, receivedAt } = await read(() => getInstrument.call(adapter, spotSymbol));
          if (!instrument.active) throw new ResearchError("Instrument is inactive.", 422);
          targets.push({
            provenance: spotProvenance,
            instrument: spotRule({
              venue: spotExchange, nativeId: instrument.nativeId, base: instrument.base, quote: instrument.quote,
              quantityStep: instrument.precision.amount, priceTick: instrument.precision.price,
              minimumQuantity: instrument.limits.amount.min, minimumNotional: instrument.limits.cost.min,
              effectiveAt: receivedAt, observedAt: receivedAt, rawMetadata: instrument,
            }),
            spot: { adapter, symbol: spotSymbol },
          });
        }
        if (derivativeTarget) targets.push(derivativeTarget);
        return targets;
      },
      budget: { maxEvents: parsed.data.maxEvents, maxDurationMs: parsed.data.maxDurationMs, maxBytes: parsed.data.maxBytes },
      now: Date.now,
      intervalMs: parsed.data.intervalMs,
      signal: request.signal,
    });
    return arbitrageJson({
      ...outcome,
      source: spotSource ?? (outcome.manifest.provenance.includes("test-fixture") ? FIXTURE_SOURCE : "native public derivatives API"),
    }, outcome.error === null ? 201 : 502);
  } catch (error) {
    if (error instanceof CaptureError) return arbitrageJson({ error: error.message, stoppedBy: error.stoppedBy }, captureErrorStatuses[error.stoppedBy]);
    return arbitrageFailure(error);
  }
}
