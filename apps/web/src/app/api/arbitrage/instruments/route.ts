import { NextResponse } from "next/server";
import {
  arbitrageInstrumentQuerySchema, arbitrageInstrumentSpecSchema, listArbitrageInstruments,
  previewArbitrageInstrument, publishArbitrageInstrument,
} from "@newbeing/application";
import { arbitrageFailure, arbitrageJson, arbitrageReplayRejection } from "@/lib/arbitrage-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try {
    const query = new URL(request.url).searchParams;
    const version = query.get("version");
    const parsed = arbitrageInstrumentQuerySchema.safeParse({
      instrumentKey: query.get("instrumentKey") ?? undefined,
      version: version === null ? undefined : Number(version),
      contentHash: query.get("contentHash") ?? undefined,
    });
    if (!parsed.success) return arbitrageJson({ error: "Invalid instrument rule lookup." }, 400);
    return arbitrageJson(listArbitrageInstruments(parsed.data));
  } catch (error) { return arbitrageFailure(error); }
}

export async function POST(request: Request): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try {
    const parsed = arbitrageInstrumentSpecSchema.safeParse(await request.json());
    if (!parsed.success) return arbitrageJson({ error: "Invalid instrument spec.", issues: parsed.error.issues.map((issue) => issue.path.join(".")) }, 400);
    const { spec, contentHash } = publishArbitrageInstrument(parsed.data);
    return arbitrageJson({ key: spec.key, contentHash }, 201);
  } catch (error) { return arbitrageFailure(error); }
}

export async function PUT(request: Request): Promise<NextResponse> {
  const blocked = arbitrageReplayRejection();
  if (blocked) return blocked;
  try {
    const parsed = arbitrageInstrumentSpecSchema.safeParse(await request.json());
    if (!parsed.success) return arbitrageJson({ error: "Invalid instrument spec." }, 400);
    return arbitrageJson(previewArbitrageInstrument(parsed.data));
  } catch (error) { return arbitrageFailure(error); }
}
