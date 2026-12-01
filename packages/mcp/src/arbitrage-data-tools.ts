import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import {
  arbitrageCaptureSchema, arbitrageDatasetIdSchema, arbitrageEventImportSchema, arbitrageInstrumentQuerySchema,
  arbitrageInstrumentSpecSchema, captureArbitrageDataset, getArbitrageDataset, importArbitrageDataset,
  listArbitrageInstruments, publishArbitrageInstrument,
} from "@newbeing/application";
import { arbitrageFailure, arbitrageResult } from "./arbitrage-response.js";

export function registerArbitrageDataTools(server: McpServer): void {
  const capture = arbitrageCaptureSchema.shape;
  server.registerTool("capture_arbitrage_dataset", {
    title: "Capture a bounded arbitrage event dataset",
    description: "Record labeled public spot depth, native derivatives quotes and marks, or both. Supply spot_symbol and/or derivative_instrument_id. The event, duration and byte budgets stop the capture, and a partial capture returns its saved manifest with the stopping reason and any provider error. A non-production process can opt in to derivative fixture data with NEWBEING_MARKET_DATA_FIXTURE=1.",
    inputSchema: z.strictObject({
      spot_symbol: capture.spotSymbol,
      spot_exchange: capture.spotExchange,
      derivative_instrument_id: capture.derivativeInstrumentId,
      interval_ms: capture.intervalMs,
      max_events: capture.maxEvents,
      max_duration_ms: capture.maxDurationMs,
      max_bytes: capture.maxBytes,
    }).refine(({ spot_symbol, derivative_instrument_id }) => spot_symbol !== undefined || derivative_instrument_id !== undefined, {
      message: "A capture needs at least one market data source.",
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (input, { mcpReq }) => {
    try {
      return arbitrageResult(await captureArbitrageDataset({
        spotSymbol: input.spot_symbol,
        spotExchange: input.spot_exchange,
        derivativeInstrumentId: input.derivative_instrument_id,
        intervalMs: input.interval_ms,
        maxEvents: input.max_events,
        maxDurationMs: input.max_duration_ms,
        maxBytes: input.max_bytes,
      }, { signal: mcpReq.signal }));
    } catch (error) { return arbitrageFailure(error); }
  });

  server.registerTool("import_arbitrage_dataset", {
    title: "Import an immutable arbitrage event dataset",
    description: "Publish up to 200,000 MarketEvent JSON objects. Use camelCase event keys, real UTC millisecond times and source provenance. Set unavailable exchangeTime, timePrecisionMs and sequence to null. The event kind must match the payload kind; numeric market values are decimal strings. Inspect the returned manifest for quality and coverage before freezing an experiment.",
    inputSchema: arbitrageEventImportSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ events }) => {
    try { return arbitrageResult(importArbitrageDataset(events)); }
    catch (error) { return arbitrageFailure(error); }
  });

  server.registerTool("get_arbitrage_dataset", {
    title: "Read a verified arbitrage dataset manifest",
    description: "Verify a saved event dataset by dataset_id and return its manifest, event count and event kinds by instrument. Use its provenance, quality and observed coverage to choose research inputs.",
    inputSchema: z.strictObject({ dataset_id: arbitrageDatasetIdSchema }),
    annotations: { readOnlyHint: true },
  }, ({ dataset_id }) => {
    try { return arbitrageResult(getArbitrageDataset(dataset_id)); }
    catch (error) { return arbitrageFailure(error); }
  });

  const rule = arbitrageInstrumentQuerySchema.shape;
  server.registerTool("list_arbitrage_instruments", {
    title: "List or read immutable arbitrage instrument rules",
    description: "Call with no arguments to list recent rule summaries. With instrument_key, read its latest saved revision or select an exact revision by version or content_hash. A full rule includes quantity units, contract multiplier, minimums, steps, effective time and source.",
    inputSchema: z.strictObject({ instrument_key: rule.instrumentKey, version: rule.version, content_hash: rule.contentHash }),
    annotations: { readOnlyHint: true },
  }, ({ instrument_key, version, content_hash }) => {
    try { return arbitrageResult(listArbitrageInstruments({ instrumentKey: instrument_key, version, contentHash: content_hash })); }
    catch (error) { return arbitrageFailure(error); }
  });

  server.registerTool("publish_arbitrage_instrument", {
    title: "Publish an immutable arbitrage instrument rule",
    description: "Publish a source-backed InstrumentSpecVersion JSON object with an explicit version, decimal rules, time fields and source identity. Use the venue-native product ID in the instrument key. Publish corrections under a new version.",
    inputSchema: z.strictObject({ spec: arbitrageInstrumentSpecSchema }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ spec }) => {
    try { return arbitrageResult(publishArbitrageInstrument(spec)); }
    catch (error) { return arbitrageFailure(error); }
  });
}
