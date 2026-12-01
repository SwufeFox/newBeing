import { NextResponse } from "next/server";
import { z } from "zod";
import { assertArbitrageAvailable, ResearchError } from "@newbeing/application";
import { ArbitrageValidationError } from "@newbeing/core";
import { ArbitrageReplayBlockedError } from "@newbeing/storage";

export function arbitrageJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/** Arbitrage research reads and writes are hidden while a frozen Replay owns the
 *  workspace: a saved experiment could encode future events. */
export function arbitrageReplayRejection(): NextResponse | null {
  try {
    assertArbitrageAvailable();
    return null;
  } catch (error) {
    if (error instanceof ResearchError) return arbitrageJson({ error: error.message }, error.status);
    throw error;
  }
}

export function arbitrageFailure(error: unknown): NextResponse {
  if (error instanceof z.ZodError || error instanceof SyntaxError) {
    return arbitrageJson({ error: "Invalid arbitrage request." }, 400);
  }
  if (error instanceof ArbitrageReplayBlockedError) return arbitrageJson({ error: error.message }, 409);
  if (error instanceof ArbitrageValidationError) return arbitrageJson({ error: error.message }, 422);
  if (error instanceof ResearchError) {
    return arbitrageJson({
      error: error.message,
      ...(error.code === undefined ? {} : { code: error.code }),
      ...(error.nextAction === undefined ? {} : { nextAction: error.nextAction }),
    }, error.status);
  }
  const message = error instanceof Error ? error.message : "Arbitrage request failed.";
  const status = /not found/i.test(message) ? 404 : /cannot be combined|invalid|requires|must be|missing|unavailable/i.test(message) ? 422 : 500;
  return arbitrageJson({ error: message }, status);
}

export const decimalString = z.string().regex(/^-?\d+(?:\.\d+)?$/).max(80);
export const arbitrageDecimalString = decimalString;
export const datasetIdSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const instrumentKeySchema = z.string().min(3).max(120);
