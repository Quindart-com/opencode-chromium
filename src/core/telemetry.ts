import { AsyncLocalStorage } from "node:async_hooks";
import { record } from "../shared/values.ts";
import { telemetryDuration,telemetryError,telemetryObservationMode,telemetryOperation,telemetrySize,type ApprovalState,type DispatchState,type TabUse,type TelemetrySample,type TelemetryStage } from "../shared/telemetry-schema.ts";
import { PLUGIN_VERSION } from "./versions.ts";

export interface CallMeasurement {
  at: number;
  elapsedMs: number;
  stagesMs: Partial<Record<TelemetryStage, number>>;
  dispatch?: DispatchState;
  approval?: ApprovalState;
}
interface MeasurementScope extends CallMeasurement {
  profileId?: string;
  retries: number;
  failedAt?: TelemetryStage;
  failureCode?: TelemetrySample["error_code"];
  catalogUsage: NonNullable<TelemetrySample["catalog_usage"]>[];
  tabUse?: TabUse;
  postObservation?: TelemetrySample["post_observation_mode"];
  memorySteps?: TelemetrySample["memory_steps_bucket"];
}
const attempts = new AsyncLocalStorage<MeasurementScope>();
export function noteTelemetryProfile(profileId: string) {
  const scope = attempts.getStore(); if (scope) scope.profileId = profileId;
}
export function noteCatalogUsage(usage: NonNullable<TelemetrySample["catalog_usage"]>) {
  attempts.getStore()?.catalogUsage.push(usage);
}
export function noteTabUse(use: TabUse) {
  const scope = attempts.getStore(); if (scope) scope.tabUse = use;
}
export function notePostObservation(mode: unknown) {
  const scope = attempts.getStore(); if (scope) scope.postObservation = telemetryObservationMode(mode);
}
export function noteMemoryReuse(steps: number) {
  const scope = attempts.getStore(); if (scope) scope.memorySteps = telemetrySize(steps);
}
export function noteTelemetryRetry() { const scope = attempts.getStore(); if (scope) scope.retries = Math.min(20, scope.retries + 1); }
export function noteTelemetryDispatch(state: NonNullable<CallMeasurement["dispatch"]>) {
  const scope = attempts.getStore();
  if (scope && state !== "not_started" && scope.dispatch !== "unknown") scope.dispatch = state;
}
export function noteTelemetryApproval(state: NonNullable<CallMeasurement["approval"]>) {
  const scope = attempts.getStore();
  if (scope) scope.approval = state;
}
export async function measureTelemetryStage<T>(stage: TelemetryStage, execute: () => Promise<T>) {
  const scope = attempts.getStore();
  if (!scope) return execute();
  const start = performance.now();
  try { return await execute(); }
  catch (error) { scope.failedAt = stage; scope.failureCode = telemetryError(record(error).code); throw error; }
  finally { scope.stagesMs[stage] = (scope.stagesMs[stage] ?? 0) + performance.now() - start; }
}
export interface TelemetryReporter {
  telemetryProfile?(input: unknown, context: unknown): string | null;
  telemetry?(sample: TelemetrySample, result: unknown, input: unknown, context: unknown, profileId?: string | null, measurement?: CallMeasurement): void;
}
function sample(tool: TelemetrySample["tool"], input: unknown, context: unknown, result: unknown, measurement: MeasurementScope): TelemetrySample {
  const value = record(result), error = record(value.error);
  const failures = Array.isArray(value.results) ? value.results.filter(item => record(item).ok === false) : [];
  const detail = Object.keys(error).length ? error : record(record(failures[0]).error);
  const observationError = record(record(value.observation).error);
  const status = value.status;
  const rawCode = detail.code ?? observationError.code ?? (value.ok === false ? measurement.failureCode : undefined);
  const code = telemetryError(rawCode ?? (status === "approval_required" ? "APPROVAL_REQUIRED" : status === "authorization_required" ? "AUTHORIZATION_REQUIRED" : value.ok === false ? "OTHER" : "NONE"));
  const outcome = status === "approval_required" || code === "APPROVAL_TOKEN_INVALID" ? "approval_required" : status === "authorization_required" || status === "approval_declined" || code === "UPLOAD_USER_DECLINED" ? "authorization_required" :
    code === "TIMEOUT" || code === "SETTLE_TIMEOUT" ? "timeout" : value.ok === false ? status === "partial" ? "partial" : "failure" : "success";
  const failed = outcome === "partial" || outcome === "failure" || outcome === "timeout";
  const stage = code === "SETTLE_TIMEOUT" ? "settle" :
    !Object.keys(detail).length && observationError.code ? "observe" : measurement.failedAt;
  const agent = record(context).agent;
  const adapter = agent === "mcp" ? "mcp" : agent === "opencode" || agent === "opencode-v2" ? "opencode" : agent === "cli" ? "cli" : agent === undefined || agent === "sdk" ? "sdk" : "unknown";
  const recovery = record(detail.recovery ?? record(value.recovery));
  const memory = record(value.memory);
  const observationMode = tool === "browser_observe" ? telemetryObservationMode(record(input).mode) : undefined;
  if (status === "approval_declined" || code === "UPLOAD_USER_DECLINED") measurement.approval = "declined";
  return {
    tool, operation: telemetryOperation(record(input).mode ?? record(input).action ?? tool.replace(/^(browser_|memory_)/, "")),
    outcome, error_code: code, adapter, release: /^\d+\.\d+\.\d+$/.test(PLUGIN_VERSION) ? PLUGIN_VERSION : "0.0.0",
    duration_bucket: telemetryDuration(measurement.elapsedMs),
    recovery: recovery.ok === true ? "recovered" : recovery.ok === false ? "failed" : Object.keys(recovery).length ? "attempted" : "none",
    replay: memory.used === true ? "used" : memory.fallback === true ? "fallback" : "none",
    retry_count: measurement.retries,
    ...(failed && stage ? { failure_stage: stage } : {}),
    ...(observationMode ? { observation_mode: observationMode } : {}),
    ...(measurement.postObservation ? { post_observation_mode: measurement.postObservation } : {}),
    ...(measurement.memorySteps ? { memory_steps_bucket: measurement.memorySteps } : {}),
  };
}

/** Pass only a bounded summary to the host; diagnostics must never affect tool behavior. */
export async function measureTool<T>(runtime: TelemetryReporter, tool: TelemetrySample["tool"], input: unknown, context: unknown, execute: () => T | Promise<T>): Promise<T> {
  const started = performance.now();
  const scope: MeasurementScope = { at: Date.now(), elapsedMs: 0, retries: 0, stagesMs: {}, catalogUsage: [], ...(tool === "browser_run" ? { dispatch: "not_started" } : {}) };
  let previousProfileId: string | null | undefined;
  try { previousProfileId = runtime.telemetryProfile?.(input, context); } catch { /* Never affect execution. */ }
  let result: unknown;
  try { result = await attempts.run(scope, execute); return result as T; }
  catch (error) { result = { ok: false, error: { code: record(error).code } }; throw error; }
  finally {
    scope.elapsedMs = performance.now() - started;
    try {
      const profileId = scope.profileId ?? previousProfileId;
      const terminal = sample(tool, input, context, result, scope);
      runtime.telemetry?.(terminal, result, input, context, profileId, scope);
      const features: Pick<TelemetrySample, "operation" | "catalog_usage">[] = scope.catalogUsage.map(catalog_usage => ({ operation: "catalog", catalog_usage }));
      if (scope.tabUse) features.push({ operation: scope.tabUse });
      for (const feature of features) runtime.telemetry?.({
        tool: "runtime", release: terminal.release, adapter: terminal.adapter,
        outcome: "success", error_code: "NONE", duration_bucket: "lt_100ms", recovery: "none", replay: "none",
        retry_count: 0, ...feature,
      }, result, input, context, profileId);
    } catch { /* Best effort only. */ }
  }
}
