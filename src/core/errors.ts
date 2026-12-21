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

export type ValidationReason = "required_field" | "invalid_type" | "invalid_format" | "invalid_value" | "out_of_range" | "duplicate_id" | "invalid_reference";

export function schemaValidationReason(error: z.ZodError): ValidationReason {
  const code = error.issues[0]?.code;
  if (code === "invalid_type") return "invalid_type";
  if (code === "invalid_format") return "invalid_format";
  if (code === "too_small" || code === "too_big" || code === "not_multiple_of") return "out_of_range";
  return "invalid_value";
}

function fieldPath(path: PropertyKey[]) {
  let result = "";
  for (const part of path) {
    if (typeof part === "number") result += `[${part}]`;
    else if (/^[A-Za-z_$][\w$]*$/.test(String(part))) result += `${result ? "." : ""}${String(part)}`;
    else result += `[${JSON.stringify(String(part))}]`;
  }
  return result || "value";
}

export function errorMessage(error: unknown): string {
  if (error instanceof z.ZodError) {
    return error.issues.map((issue) => `${fieldPath(issue.path)}: ${issue.message}`).join(" | ");
  }
  return error instanceof Error ? error.message : String(error);
}

export function errorProperties(error: unknown): Record<string, unknown> {
  return error !== null && typeof error === "object" ? error as Record<string, unknown> : {};
}

export function classifyError(error: unknown, fields: Record<string, unknown>, disconnectedPattern: RegExp, fallbackCode = "BROWSER_OPERATION_FAILED") {
  const message = errorMessage(error);
  if (error instanceof z.ZodError) return { code: "INVALID_REQUEST", message, interrupted: false };
  const timeout = /timed?\s*out|timeout/i.test(message);
  const disconnected = disconnectedPattern.test(message);
  const validation = /requires |invalid |unsupported |must |missing/i.test(message);
  const code = String(fields.code ?? (timeout ? "TIMEOUT" : validation ? "INVALID_REQUEST" : fallbackCode));
  return { code, message, interrupted: timeout || disconnected };
}

export function errorFlags(fields: Record<string, unknown>, interrupted: boolean) {
  return { retryable: Boolean(fields.retryable ?? interrupted), uncertain: Boolean(fields.uncertain ?? interrupted) };
}

export function errorRecoveryFields(fields: Record<string, unknown>) {
  const details = fields instanceof z.ZodError ? { validationReason: schemaValidationReason(fields) } : fields.details;
  return {
    ...(typeof fields.executionState === "string" ? { executionState: fields.executionState } : {}),
    ...(details ? { details } : {}),
    ...(fields.recovery ? { recovery: fields.recovery } : {}),
  };
}

export function hideValidationReason<T extends { code: string; details?: unknown }>(error: T): T {
  const details = errorProperties(error.details);
  if (error.code !== "INVALID_REQUEST" || !Object.hasOwn(details, "validationReason")) return error;
  const { validationReason, ...visible } = details;
  // Telemetry measures before the envelope is serialized. Keep the reason
  // readable there without repeating the validation message on the wire.
  Object.defineProperty(visible, "validationReason", { value: validationReason });
  Object.defineProperty(error, "details", { value: visible, enumerable: Object.keys(visible).length > 0 });
  return error;
}

export function normalizeError(error: unknown, fallbackCode = "BROWSER_OPERATION_FAILED") {
  const fields = errorProperties(error);
  const { code, message, interrupted } = classifyError(error, fields, /disconnect|closed target|session.+closed|websocket/i, fallbackCode);
  return hideValidationReason({ code, message, ...errorFlags(fields, interrupted), ...errorRecoveryFields(fields) });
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
