import { record } from "./values.ts";

export function frameCommandError(code: string, message: string) {
  return Object.assign(new Error(message), { code, uncertain: false, executionState: "not_started" });
}

/** A later preflight rejection cannot undo earlier commands in the same action. */
export function partialDispatchError(error: unknown, completedCommands: number, extraDetails?: Record<string, unknown>) {
  if (!completedCommands && !extraDetails) return error;
  const fields = record(error);
  return Object.assign(new Error(error instanceof Error ? error.message : String(error), { cause: error }), {
    code: fields.code ?? "BROWSER_OPERATION_FAILED", retryable: false, uncertain: true, executionState: "unknown",
    details: { ...record(fields.details), completedCommands, ...extraDetails },
  });
}
