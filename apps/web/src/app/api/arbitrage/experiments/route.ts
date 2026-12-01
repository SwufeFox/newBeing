import { NextResponse } from "next/server";
import { z } from "zod";
import { freezeExperiment, listExperimentSpecs } from "@newbeing/application";
import { arbitrageFailure, arbitrageJson, arbitrageReplayRejection, datasetIdSchema, decimalString, instrumentKeySchema } from "@/lib/arbitrage-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const legSchema = z.object({
  clientOrderId: z.string().min(1).max(80),
  account: z.string().min(1).max(80),
  instrumentKey: instrumentKeySchema,
  side: z.enum(["buy", "sell"]),
  quantity: decimalString,
  orderType: z.enum(["limit", "market"]),
  limitPrice: decimalString.nullable(),
  postOnly: z.boolean(),
}).strict();

const draftSchema = z.object({
  hypothesis: z.string().min(10).max(1_000),
  datasetId: datasetIdSchema,
  instrumentKeys: z.array(instrumentKeySchema).min(1).max(8),
  legs: z.array(legSchema).min(2).max(8),
  policy: z.object({
    maxUnhedgedExposure: decimalString,
    maxNakedTimeMs: z.number().int().nonnegative(),
    countPendingExposure: z.boolean(),
    failurePolicy: z.enum(["complete-missing", "unwind-unhedged", "hold-and-flag"]),
    remediationPriceLimit: decimalString.nullable(),
    exitPriceLimit: decimalString.nullable(),
  }).strict(),
  execution: z.object({
    id: z.string().min(1).max(80),
    version: z.string().min(1).max(40),
    orderDelayMs: z.number().int().nonnegative(),
    cancelDelayMs: z.number().int().nonnegative(),
    queueModel: z.enum(["trade-through", "queue-position", "depth-share"]),
    depthShare: decimalString.nullable(),
    makerFeeRate: decimalString,
    takerFeeRate: decimalString,
    slippageRate: decimalString,
  }).strict(),
  capital: z.array(z.object({
    account: z.string().min(1).max(80),
    venue: z.enum(["binance", "okx", "deribit", "coinbaseexchange", "kraken"]),
    currency: z.string().regex(/^[A-Z0-9]{1,20}$/),
    amount: decimalString,
  }).strict()).min(1).max(8),
  terminalPolicy: z.enum(["close-at-last-event", "leave-open", "official-settlement"]),
  falsification: z.array(z.object({
    code: z.string().min(1).max(60),
    description: z.string().min(1).max(300),
    metric: z.enum(["netPnl", "fundingPnl", "maxUnhedgedExposure", "nakedTimeMs", "costRatio"]),
    comparator: z.enum([">", ">=", "<", "<="]),
    threshold: decimalString,
  }).strict()).max(10),
  evidence: z.object({
    dataset: z.enum(["public-live", "recorded-history", "test-fixture", "simulated-fill", "shadow-quote"]),
    instruments: z.enum(["observed", "assumed", "missing", "invalid"]),
    funding: z.enum(["observed", "assumed", "missing", "invalid"]),
    fx: z.enum(["observed", "assumed", "missing", "invalid"]),
    depth: z.enum(["observed", "assumed", "missing", "invalid"]),
  }).strict(),
  parentSpecId: z.string().min(1).max(160).nullable().optional(),
  sample: z.object({ startAt: z.number().int().nonnegative(), endAt: z.number().int().nonnegative() }).strict().nullable().optional(),
}).strict();

export async function GET(): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try { return arbitrageJson({ items: listExperimentSpecs() }); }
  catch (error) { return arbitrageFailure(error); }
}

export async function POST(request: Request): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try {
    const parsed = draftSchema.safeParse(await request.json());
    if (!parsed.success) return arbitrageJson({ error: "Invalid experiment draft.", issues: parsed.error.issues.slice(0, 8).map((issue) => `${issue.path.join(".")}: ${issue.message}`) }, 400);
    const spec = freezeExperiment({
      ...parsed.data,
      parentSpecId: parsed.data.parentSpecId ?? null,
      sample: parsed.data.sample ?? null,
    });
    return arbitrageJson({ spec }, 201);
  } catch (error) { return arbitrageFailure(error); }
}
