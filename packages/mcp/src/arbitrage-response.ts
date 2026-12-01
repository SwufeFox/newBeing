import { CaptureError, ResearchError } from "@newbeing/application";
import { ArbitrageValidationError, logEvent } from "@newbeing/core";
import { ArbitrageReplayBlockedError } from "@newbeing/storage";
import * as z from "zod/v4";

export function arbitrageResult(value: unknown): { content: Array<{ type: "text"; text: string }>; structuredContent: Record<string, unknown> } {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: { result: value } };
}

interface FailureDetails {
  code: string;
  message: string;
  retryable: boolean;
  nextAction: string;
}

function failureDetails(error: unknown): FailureDetails {
  if (error instanceof ResearchError) {
    return {
      code: error.code ?? (error.status === 404 ? "ARBITRAGE_NOT_FOUND" : error.status === 422 ? "ARBITRAGE_VALIDATION_FAILED" : "ARBITRAGE_CONFLICT"),
      message: error.message,
      retryable: error.retryable ?? false,
      nextAction: error.nextAction ?? (error.status === 404
        ? "List saved arbitrage datasets, experiments or runs and retry with a saved ID."
        : "Review the frozen inputs and current workspace state before retrying."),
    };
  }
  if (error instanceof ArbitrageReplayBlockedError) {
    return {
      code: "ARBITRAGE_REPLAY_BLOCKED",
      message: error.message,
      retryable: true,
      nextAction: "Leave Replay before using arbitrage tools.",
    };
  }
  if (error instanceof ArbitrageValidationError || error instanceof z.ZodError) {
    return {
      code: "ARBITRAGE_VALIDATION_FAILED",
      message: error.message,
      retryable: false,
      nextAction: "Correct the invalid arbitrage inputs and try again.",
    };
  }
  if (error instanceof CaptureError) {
    return {
      code: `ARBITRAGE_CAPTURE_${error.stoppedBy.replaceAll("-", "_").toUpperCase()}`,
      message: error.message,
      retryable: true,
      nextAction: "Review the capture targets, provider availability and configured budget before retrying.",
    };
  }
  if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT") {
    return {
      code: "ARBITRAGE_DATASET_NOT_FOUND",
      message: "The recorded dataset or one of its event chunks is missing.",
      retryable: false,
      nextAction: "Use a verified saved dataset ID or import the original event stream again.",
    };
  }
  return {
    code: "ARBITRAGE_OPERATION_FAILED",
    message: error instanceof Error ? error.message : "The arbitrage operation failed.",
    retryable: false,
    nextAction: "Check the saved inputs and workspace state before retrying.",
  };
}

export function arbitrageFailure(error: unknown): { content: Array<{ type: "text"; text: string }>; structuredContent: Record<string, unknown>; isError: true } {
  const details = failureDetails(error);
  logEvent("warn", "mcp.arbitrage_failed", { code: details.code, message: details.message });
  const envelope = { schemaVersion: 1, ok: false, error: details };
  return { content: [{ type: "text", text: JSON.stringify(envelope) }], structuredContent: envelope, isError: true };
}
