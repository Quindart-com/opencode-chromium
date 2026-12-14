import { z } from "zod";

export interface RuntimeErrorOptions {
  code?: string;
  retryable?: boolean;
  uncertain?: boolean;
  cause?: unknown;
  details?: unknown;
}

export class BrowserRuntimeError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly uncertain: boolean;
  readonly details: unknown;
  constructor(message: string | undefined, { code = "BROWSER_OPERATION_FAILED", retryable = false, uncertain = false, cause, details }: RuntimeErrorOptions = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "BrowserRuntimeError";
    this.code = code;
    this.retryable = retryable;
    this.uncertain = uncertain;
    this.details = details;
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof z.ZodError) {
    return error.issues.map((issue) => `${issue.path.join(".") || "value"}: ${issue.message}`).join("; ");
  }
  return error instanceof Error ? error.message : String(error);
}

export function errorProperties(error: unknown): Record<string, unknown> {
  return error !== null && typeof error === "object" ? error as Record<string, unknown> : {};
}

export function classifyError(error: unknown, fields: Record<string, unknown>, disconnectedPattern: RegExp, fallbackCode = "BROWSER_OPERATION_FAILED") {
  const message = errorMessage(error);
  const timeout = /timed?\s*out|timeout/i.test(message);
  const disconnected = disconnectedPattern.test(message);
  const validation = error instanceof z.ZodError || /requires |invalid |unsupported |must |missing/i.test(message);
  const code = String(fields.code ?? (timeout ? "TIMEOUT" : validation ? "INVALID_REQUEST" : fallbackCode));
  return { code, message, interrupted: timeout || disconnected };
}

export function errorFlags(fields: Record<string, unknown>, interrupted: boolean) {
  return { retryable: Boolean(fields.retryable ?? interrupted), uncertain: Boolean(fields.uncertain ?? interrupted) };
}

export function errorRecoveryFields(fields: Record<string, unknown>) {
  return {
    ...(typeof fields.executionState === "string" ? { executionState: fields.executionState } : {}),
    ...(fields.details ? { details: fields.details } : {}),
    ...(fields.recovery ? { recovery: fields.recovery } : {}),
  };
}

export function normalizeError(error: unknown, fallbackCode = "BROWSER_OPERATION_FAILED") {
  const fields = errorProperties(error);
  const { code, message, interrupted } = classifyError(error, fields, /disconnect|closed target|session.+closed|websocket/i, fallbackCode);
  return { code, message, ...errorFlags(fields, interrupted), ...errorRecoveryFields(fields) };
}

export function errorResult<T extends object>(sessionId: string | null, error: unknown, extra: T = {} as T) {
  const detail = normalizeError(error);
  return {
    ok: false,
    status: detail.code.toLowerCase(),
    sessionId,
    error: detail,
    ...extra,
  };
}
