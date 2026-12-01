import { NextResponse } from "next/server";
import { z } from "zod";
import { listInstrumentSpecs } from "@newbeing/application";
import { instrumentContentHash, saveInstrumentSpec } from "@newbeing/storage";
import type { InstrumentSpecVersion } from "@newbeing/core";
import { arbitrageFailure, arbitrageJson, arbitrageReplayRejection, decimalString } from "@/lib/arbitrage-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const specSchema = z.object({
  key: z.string().min(3).max(160),
  venue: z.enum(["binance", "okx", "deribit", "coinbaseexchange", "kraken"]),
  productId: z.string().min(1).max(120),
  version: z.number().int().min(1).max(1_000),
  underlying: z.string().regex(/^[A-Z0-9]{1,20}$/),
  quoteCurrency: z.string().regex(/^[A-Z0-9]{1,20}$/),
  settlementCurrency: z.string().regex(/^[A-Z0-9]{1,20}$/),
  marginCurrency: z.string().regex(/^[A-Z0-9]{1,20}$/).nullable(),
  quantityUnit: z.enum(["base", "contract"]),
  contractMultiplier: decimalString,
  quantityStep: decimalString,
  priceTick: decimalString,
  minimumQuantity: decimalString,
  minimumNotional: decimalString.nullable(),
  marketType: z.enum(["spot", "perpetual", "future", "option"]),
  funding: z.object({ rate: decimalString, intervalMs: z.number().int().positive(), settlements: z.array(z.number().int().nonnegative()).nullable() }).nullable(),
  expiry: z.object({ at: z.number().int().nonnegative(), settlement: z.enum(["cash", "physical"]), officialPrice: decimalString.nullable() }).nullable(),
  conversion: z.object({ kind: z.enum(["split", "reverse-split", "rebase", "contract-conversion"]), ratio: decimalString, effectiveAt: z.number().int().nonnegative() }).nullable(),
  source: z.object({
    uri: z.string().min(1).max(500),
    publishedAt: z.number().int().nonnegative().nullable(),
    observedAt: z.number().int().nonnegative(),
    rawHash: z.string().regex(/^[a-f0-9]{64}$/),
    confirmation: z.enum(["confirmed", "unconfirmed", "conflicted"]),
  }),
  effectiveAt: z.number().int().nonnegative(),
  supersededAt: z.number().int().nonnegative().nullable(),
}).strict();

export async function GET(): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try { return arbitrageJson({ items: listInstrumentSpecs() }); }
  catch (error) { return arbitrageFailure(error); }
}

export async function POST(request: Request): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try {
    const parsed = specSchema.safeParse(await request.json());
    if (!parsed.success) return arbitrageJson({ error: "Invalid instrument spec.", issues: parsed.error.issues.map((issue) => issue.path.join(".")) }, 400);
    const spec: InstrumentSpecVersion = parsed.data;
    const stored = saveInstrumentSpec(spec);
    return arbitrageJson({ ...stored, contentHash: stored.contentHash }, 201);
  } catch (error) { return arbitrageFailure(error); }
}

export async function PUT(request: Request): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try {
    const parsed = specSchema.safeParse(await request.json());
    if (!parsed.success) return arbitrageJson({ error: "Invalid instrument spec." }, 400);
    const spec: InstrumentSpecVersion = parsed.data;
    // Dry hash preview: lets a caller compare a candidate rule with a frozen
    // reference before publishing it as a new version.
    return arbitrageJson({ key: spec.key, contentHash: instrumentContentHash(spec) });
  } catch (error) { return arbitrageFailure(error); }
}
