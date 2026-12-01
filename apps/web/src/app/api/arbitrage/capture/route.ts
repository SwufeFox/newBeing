import { NextResponse } from "next/server";
import { z } from "zod";
import { captureArbitrageEvents, derivativeRule, spotRule, type CaptureTarget } from "@newbeing/application";
import { getDerivativeInstrument, getDerivativeQuote } from "@newbeing/market-data/derivatives";
import { arbitrageFailure, arbitrageJson, arbitrageReplayRejection } from "@/lib/arbitrage-http";
import { getWebMarketAdapter, marketDataSourceLabel } from "@/lib/market-adapter";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({
  spotSymbol: z.string().regex(/^[A-Z0-9]{2,20}\/[A-Z0-9]{2,20}$/).optional(),
  spotExchange: z.enum(["binance", "coinbaseexchange", "okx", "kraken"]).optional(),
  derivativeInstrumentId: z.string().regex(/^(okx|deribit):(perpetual|future|option):[^\s]+$/).optional(),
  intervalMs: z.number().int().min(250).max(60_000).default(1_000),
  maxEvents: z.number().int().min(2).max(10_000).default(240),
  maxDurationMs: z.number().int().min(1_000).max(600_000).default(30_000),
  maxBytes: z.number().int().min(1_000).max(20_000_000).default(4_000_000),
}).strict().refine((value) => value.spotSymbol !== undefined || value.derivativeInstrumentId !== undefined, {
  message: "A capture needs at least one public source.",
});

/**
 * Bounded public capture. Every sample is a real public read; a failure is returned as
 * an error and never replaced by fixture data. The budget fields are hard stops.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try {
    const parsed = schema.safeParse(await request.json());
    if (!parsed.success) return arbitrageJson({ error: "Invalid capture request.", issues: parsed.error.issues.map((issue) => issue.message) }, 400);
    const startedAt = Date.now();
    const targets: CaptureTarget[] = [];
    if (parsed.data.spotSymbol !== undefined) {
      const exchange = parsed.data.spotExchange ?? "binance";
      const adapter = getWebMarketAdapter(exchange);
      if (!adapter.getInstrument) throw new Error("Instrument metadata is unavailable for this connector.");
      const instrument = await adapter.getInstrument(parsed.data.spotSymbol);
      if (!instrument.active) throw new Error("Instrument is inactive.");
      targets.push({
        instrument: spotRule({
          venue: exchange, nativeId: instrument.nativeId, base: instrument.base, quote: instrument.quote,
          quantityStep: instrument.precision.amount, priceTick: instrument.precision.price,
          minimumQuantity: instrument.limits.amount.min, minimumNotional: instrument.limits.cost.min,
          effectiveAt: startedAt, observedAt: startedAt, rawMetadata: instrument,
        }),
        spot: { adapter, symbol: parsed.data.spotSymbol },
      });
    }
    if (parsed.data.derivativeInstrumentId !== undefined) {
      const instrument = await getDerivativeInstrument(parsed.data.derivativeInstrumentId);
      targets.push({
        instrument: derivativeRule(instrument, startedAt),
        derivative: { quote: getDerivativeQuote, instrumentId: instrument.id },
      });
    }
    const outcome = await captureArbitrageEvents({
      targets,
      budget: { maxEvents: parsed.data.maxEvents, maxDurationMs: parsed.data.maxDurationMs, maxBytes: parsed.data.maxBytes },
      now: Date.now,
      intervalMs: parsed.data.intervalMs,
    });
    return arbitrageJson({
      ...outcome,
      source: parsed.data.spotSymbol !== undefined ? marketDataSourceLabel(parsed.data.spotExchange ?? "binance") : "native public derivatives API",
    }, outcome.error === null ? 201 : 502);
  } catch (error) { return arbitrageFailure(error); }
}
