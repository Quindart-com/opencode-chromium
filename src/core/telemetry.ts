import { AsyncLocalStorage } from "node:async_hooks";
import { record } from "../shared/values.ts";
import { siteAttempt,siteOperation,siteResult,summarizeSite,type SiteResult } from "../telemetry/site.ts";
import { diagnosticStageSchema,telemetryDuration,telemetryError,telemetryFailureReasonSchema,telemetryObservationMode,telemetryOperation,telemetrySize,telemetryToolSchema,telemetryValidationReasonSchema,telemetryVersion,type ApprovalState,type DispatchState,type TabUse,type TelemetrySample,type TelemetryStage } from "../shared/telemetry-schema.ts";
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
  approvalReason?: TelemetrySample["approval_reason"];
  approvedSite?: ReturnType<typeof siteSteps>;
  siteResults: SiteResult[];
  diagnosticStage?: TelemetrySample["diagnostic_stage"];
  diagnosticError?: TelemetrySample["error_code"];
  searchResult?: TelemetrySample["search_result"];
  searchSelection?: TelemetrySample["search_selection"];
  recovery?: TelemetrySample["recovery"];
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
const approvalReasons = new Map<string, TelemetrySample["approval_reason"]>([
  ["claim existing tab", "tab_claim"], ["submit-capable key press", "submit_key"], ["consequential click target", "consequential_click"],
  ["sensitive form input", "sensitive_input"], ["upload", "upload"], ["clipboardRead", "clipboard"], ["clipboardWrite", "clipboard"],
  ["close", "close_tab"], ["dialog accept", "dialog_accept"], ["network body inspection", "network_body"], ["website mutation batch", "website_mutation_batch"],
]);
const pendingApprovalReasons = new WeakMap<object, NonNullable<TelemetrySample["approval_reason"]>>();
export function noteTelemetryApproval(state: ApprovalState, reasons: string[] = [], pending?: { request?: unknown }) {
  const scope = attempts.getStore();
  if (!scope) return;
  scope.approval = state;
  const reason = approvalReason(reasons) ?? (pending && pendingApprovalReasons.get(pending));
  scope.approvalReason = reason ?? scope.approvalReason;
  if (pending && reason && state === "requested") pendingApprovalReasons.set(pending, reason);
  if (pending?.request && state === "granted") scope.approvedSite = siteSteps(pending.request);
}

function approvalReason(reasons: unknown) {
  if (!Array.isArray(reasons) || !reasons.length) return undefined;
  const categories = new Set(reasons.map(reason => typeof reason === "string" ? approvalReasons.get(reason) ??
    (reason.startsWith("capability ") ? "restricted_capability" : "other") : "other"));
  return categories.size === 1 ? [...categories][0] : "multiple";
}

export function noteTelemetrySearchSelection<T>(selection: NonNullable<TelemetrySample["search_selection"]>, candidate?: T): T | undefined {
  const scope = attempts.getStore();
  if (scope) scope.searchSelection = selection;
  return candidate;
}

function failureCode(error: unknown) {
  const fields = record(error);
  const explicit = telemetryError(fields.code ?? (typeof error === "string" ? error : undefined));
  if (explicit !== "OTHER" && explicit !== "NONE" && explicit !== "BROWSER_OPERATION_FAILED") return explicit;
  if (fields.message === "Artifact expired, missing, or belongs to another browser session.") return "ARTIFACT_UNAVAILABLE";
  if (fields.name === "ZodError") return "INVALID_REQUEST";
  if (typeof fields.message === "string") {
    const prefix = fields.message.match(/^(SITE_[A-Z_]+)(?::|$)/)?.[1];
    const code = telemetryError(prefix);
    if (code !== "OTHER") return code;
  }
  return explicit === "BROWSER_OPERATION_FAILED" ? explicit : undefined;
}

export function noteTelemetryOperationResult<T>(name: string, input: unknown, result: T): T {
  try { noteTelemetryOperation(name, input, result); } catch { /* Best effort only. */ }
  return result;
}

export function noteTelemetryOperationError(name: string, input: unknown, error: unknown) {
  try { noteTelemetryOperation(name, input, undefined, error); } catch { /* Best effort only. */ }
  return error;
}

function noteTelemetryOperation(name: string, input: unknown, result: unknown, error?: unknown) {
  const scope = attempts.getStore();
  if (!scope) return;
  const site = siteOperation(name, input);
  if (site && scope.siteResults.length < 20) {
    scope.siteResults.push(siteResult(site, error === undefined ? result : { ok: false, error }, failureCode));
  }
  if (name === "browser_page_search" && error === undefined) {
    const search = record(result);
    if (Array.isArray(search.results)) {
      const requested = record(input).mode;
      const fallback = search.degraded === true || search.mode === "lexical" &&
        (requested === "semantic" || requested === "deep" || requested === "snowflake" || requested === "hybrid");
      scope.searchResult = fallback ? search.results.length ? "fallback_matches" : "fallback_empty" :
        search.results.length === 0 ? "empty" : search.results.length === 1 ? "one" : "multiple";
    }
  }
  if (name === "browser_new_tab" && record(record(result).recovery).status === "reconciled") scope.recovery = "recovered";
  if (name === "browser_trace_record") {
    const details = record(record(error).details);
    scope.diagnosticError = failureCode(record(result).analysisError);
    scope.diagnosticStage = diagnosticStageSchema.safeParse(details.diagnosticStage).data ??
      (error === undefined ? typeof record(result).trace === "string" ? "artifact" : undefined :
      failureCode(error) === "TRACE_TIMEOUT" || details.method === "trace.collect" ? "collect" :
        details.method === "diagnostics.traceAnalyze" ? "analyze" : "record");
  } else if (name === "browser_trace_analyze") scope.diagnosticStage = "analyze";
}
export async function measureTelemetryStage<T>(stage: TelemetryStage, execute: () => Promise<T>) {
  const scope = attempts.getStore();
  if (!scope) return execute();
  const start = performance.now();
  try { return await execute(); }
  catch (error) { scope.failedAt = stage; scope.failureCode = failureCode(error); throw error; }
  finally { scope.stagesMs[stage] = (scope.stagesMs[stage] ?? 0) + performance.now() - start; }
}
export interface TelemetryReporter {
  telemetryProfile?(input: unknown, context: unknown): string | null;
  telemetry?(sample: TelemetrySample, result: unknown, input: unknown, context: unknown, profileId?: string | null, measurement?: CallMeasurement): void;
}

function siteSteps(input: unknown) {
  const steps = record(input).steps;
  return Array.isArray(steps) ? steps.slice(0, 20).map(step => {
    const value = record(step);
    return value.action === "capability" ? siteAttempt(value.capability, value.input) : undefined;
  }) : [];
}

function cleanupCode(value: Record<string, unknown>) {
  const output = record(value.result);
  const profiles = Object.values(record(output.profiles)).map(record);
  for (const profile of [output, ...profiles]) {
    const tabs: unknown[] = Array.isArray(profile.tabs) ? profile.tabs : [];
    const reasons = [profile.reason, ...tabs.flatMap(item => {
      const tab = record(item);
      return tab.status === "revoked" ? ["TAB_OWNERSHIP_REVOKED"] : [tab.code, tab.reason === "native_dialog" ? "DIALOG_OPEN" : tab.reason,
        ...(Array.isArray(tab.reasons) ? tab.reasons : [])];
    })];
    for (const reason of reasons) {
      const code = failureCode(reason);
      if (code) return code;
    }
  }
  return "CLEANUP_FAILED";
}

const phases = new Map<string, TelemetrySample["command_phase"]>([
  ["authorization", "authorization"], ["URL policy", "authorization"], ["Firefox ownership", "authorization"],
  ["preflight", "preflight"], ["attach", "preflight"], ["Firefox attach", "preflight"],
  ["queue", "queue"], ["session grouping queue", "queue"], ["command", "command"], ["frame command", "command"], ["Firefox command", "command"],
  ["gesture", "gesture"], ["gesture delay", "gesture"], ["pending gesture presses", "gesture"], ["cursor", "cursor"], ["cursor authorization", "cursor"],
  ["injection", "cursor"], ["delivery", "cursor"], ["post-observation", "observe"], ["environment cleanup", "cleanup"],
  ["cursor cleanup", "cleanup"], ["detach", "cleanup"], ["Firefox detach", "cleanup"], ["extension handler", "relay"], ["Firefox connection", "relay"],
]);
const commands = new Map<string, TelemetrySample["command"]>([
  ["click", "click"], ["doubleClick", "double_click"], ["press", "press"], ["type", "type"], ["fill", "fill"], ["fillForm", "fill"], ["replaceText", "fill"],
  ["navigate", "navigate"], ["Page.navigate", "navigate"], ["reload", "reload"], ["reloadTab", "reload"], ["Page.reload", "reload"],
  ["scroll", "scroll"], ["Runtime.evaluate", "evaluate"], ["Runtime.callFunctionOn", "evaluate"], ["script.evaluate", "evaluate"],
  ["DOM.performSearch", "search"], ["find", "search"], ["DOM.querySelector", "locate"], ["DOM.querySelectorAll", "locate"],
  ["inputGesture", "gesture"], ["Input.dispatchMouseEvent", "pointer"], ["Input.dispatchTouchEvent", "pointer"],
  ["Input.dispatchKeyEvent", "press"], ["Input.insertText", "type"], ["attach", "debugger"], ["firefox.attach", "debugger"], ["cursor", "cursor"],
  ["Page.captureScreenshot", "screenshot"], ["screenshot", "screenshot"], ["trace.begin", "trace"], ["trace.collect", "trace"],
  ["diagnostics.traceAnalyze", "trace"], ["Tracing.start", "trace"], ["Tracing.end", "trace"], ["wait", "wait"], ["assert", "assert"],
  ["newTab", "new_tab"], ["finalize", "cleanup"], ["finalizeTabs", "cleanup"], ["upload", "upload"], ["capability", "capability"], ["inspect", "inspect"],
]);
const timeoutCodes = new Set<TelemetrySample["error_code"]>(["TIMEOUT", "SETTLE_TIMEOUT", "TRACE_TIMEOUT", "ETIMEDOUT"]);

function boundedFailureReason(code: TelemetrySample["error_code"], details: Record<string, unknown>) {
  if (code === "INVALID_REQUEST") return telemetryValidationReasonSchema.safeParse(details.validationReason).data;
  if (code !== "SETTLE_TIMEOUT") return undefined;
  const { condition, lastObservedState } = details;
  if ((condition === "exists" || condition === "not-exists" || condition === "contains") && typeof lastObservedState === "string") {
    return telemetryFailureReasonSchema.safeParse(`${condition.replace("-", "_")}_${lastObservedState}`).data;
  }
  return undefined;
}

function sample(tool: TelemetrySample["tool"], input: unknown, context: unknown, result: unknown, measurement: MeasurementScope): TelemetrySample {
  const value = record(result), args = record(input), error = record(value.error);
  const steps = Array.isArray(value.results) ? value.results.map(record) : [];
  const stepFailure = steps.find(item => item.ok === false);
  const detail = Object.keys(error).length ? error : record(stepFailure?.error);
  const observationError = record(record(value.observation).error);
  const status = value.status;
  const planned = measurement.approvedSite ?? siteSteps(input);
  const projectedSite = measurement.siteResults.length ? measurement.siteResults : steps.flatMap((step, index) => {
    const position = typeof step.index === "number" ? step.index : steps.length === planned.length ? index : -1;
    const site = planned[position];
    return site && (step.result !== undefined || step.ok === false)
      ? [siteResult(site, step.ok === false ? step : step.result, failureCode)] : [];
  });
  const site = summarizeSite(planned.filter(item => item !== undefined), projectedSite);
  const siteCode = projectedSite.find(item => item.code && item.code !== "BROWSER_OPERATION_FAILED")?.code ?? projectedSite.find(item => item.code)?.code;
  const siteFailed = site.site_status === "rejected" || site.site_status === "failed" || site.site_status === "partial";
  const cleanup = record(value.cleanup);
  const cleanupFailed = cleanup.ok === false || (tool === "browser_finalize" && status === "partial");
  const diagnostic = args.mode === "diagnostic" || measurement.postObservation === "diagnostic";
  const analysisError = record(record(value.result).analysisError ?? record(value.observation).analysisError);
  const analysisFailure = diagnostic ? failureCode(analysisError) ?? measurement.diagnosticError : undefined;
  const detailCode = failureCode(detail) ?? failureCode(observationError);
  const code = (detailCode === "BROWSER_OPERATION_FAILED" ? siteCode ?? detailCode : detailCode) ?? siteCode ??
    (cleanupFailed ? cleanupCode(cleanup.ok === false ? cleanup : value) : undefined) ??
    (value.ok === false ? measurement.failureCode : undefined) ??
    analysisFailure ??
    (status === "approval_required" ? "APPROVAL_REQUIRED" : status === "authorization_required" ? "AUTHORIZATION_REQUIRED" :
      status === "approval_declined" ? "NONE" : site.site_status === "rejected" ? "SITE_VALIDATION_FAILED" :
        siteFailed ? "BROWSER_OPERATION_FAILED" : value.ok === false ? diagnostic ? "DIAGNOSTIC_FAILED" : "OTHER" : "NONE");
  const invalidApproval = code === "APPROVAL_TOKEN_INVALID" || code === "APPROVAL_SESSION_MISMATCH";
  const outcome = status === "approval_required" || invalidApproval ? "approval_required" :
    status === "authorization_required" || status === "approval_declined" || code === "UPLOAD_USER_DECLINED" ? "authorization_required" :
      analysisFailure && !detailCode ? "partial" : timeoutCodes.has(code) ? "timeout" : cleanupFailed || site.site_status === "partial" || status === "partial" ? "partial" :
        value.ok === false || siteFailed || stepFailure || observationError.code ? "failure" : "success";
  const failed = outcome === "partial" || outcome === "failure" || outcome === "timeout";
  const stage = cleanupFailed || (tool === "browser_finalize" && failed && measurement.failedAt !== "profile") ? "cleanup" :
    code === "SETTLE_TIMEOUT" ? "settle" : !Object.keys(detail).length && observationError.code ? "observe" :
      siteFailed ? "action" : measurement.failedAt;
  const commandDetails = record(detail.details ?? observationError.details);
  const failureReason = boundedFailureReason(code, commandDetails);
  const blocker = record(commandDetails.blocker);
  const blockerAge = typeof blocker.ageMs === "number" && Number.isFinite(blocker.ageMs) && blocker.ageMs >= 0
    ? telemetryDuration(blocker.ageMs) : undefined;
  const phase = typeof commandDetails.phase === "string" ? phases.get(commandDetails.phase) : code === "SETTLE_TIMEOUT" ? "settle" : undefined;
  const method = blocker.method ?? commandDetails.method;
  const command = (typeof method === "string" ? commands.get(method) : undefined) ??
    (typeof stepFailure?.action === "string" ? commands.get(stepFailure.action) : undefined);
  const agent = record(context).agent;
  const adapter = agent === "mcp" ? "mcp" : agent === "opencode" || agent === "opencode-v2" ? "opencode" : agent === "cli" ? "cli" : agent === undefined || agent === "sdk" ? "sdk" : "unknown";
  const recovery = record(detail.recovery ?? observationError.recovery ?? value.recovery ?? record(stepFailure?.result).recovery);
  const memory = record(value.memory);
  const observationMode = tool === "browser_observe" ? telemetryObservationMode(record(input).mode) : undefined;
  if (status === "approval_declined" || code === "UPLOAD_USER_DECLINED") measurement.approval = "declined";
  else if (invalidApproval) {
    measurement.approval = "invalid_or_expired";
    if (code === "APPROVAL_TOKEN_INVALID") {
      const reason = record(detail.details).reason;
      measurement.approvalReason = reason === "expired" ? "token_expired" : reason === "already_used" ? "token_already_used" :
        reason === "unknown" ? "token_unknown" : undefined;
    }
  }
  else if (status === "approval_required") {
    measurement.approval = "requested";
    measurement.approvalReason ??= approvalReason(value.reasons);
  }
  const diagnosticStage = diagnostic && failed && stage !== "profile"
    ? diagnosticStageSchema.safeParse(commandDetails.diagnosticStage).data ??
      (code.startsWith("ARTIFACT_") ? "artifact" : analysisFailure && !detailCode ? "analyze" : measurement.diagnosticStage) ??
      (record(args.diagnostic ?? record(args.postObserve).diagnostic).action === "inspect" ? "artifact" : undefined)
    : undefined;
  const pluginVersion = telemetryVersion(PLUGIN_VERSION);
  return {
    tool, operation: telemetryOperation(args.mode ?? args.action ?? tool.replace(/^(browser_|memory_)/, "")),
    outcome, error_code: code, adapter, release: pluginVersion ?? "0.0.0",
    duration_bucket: telemetryDuration(measurement.elapsedMs),
    recovery: recovery.ok === true || recovery.status === "reconciled" || recovery.healthy === true ? "recovered" :
      recovery.ok === false || recovery.healthy === false ? "failed" : Object.keys(recovery).length ? "attempted" : measurement.recovery ?? "none",
    replay: memory.used === true ? "used" : memory.fallback === true ? "fallback" : "none",
    retry_count: measurement.retries,
    ...(failed && stage ? { failure_stage: stage } : {}),
    ...(observationMode ? { observation_mode: observationMode } : {}),
    ...(measurement.postObservation ? { post_observation_mode: measurement.postObservation } : {}),
    ...(measurement.memorySteps ? { memory_steps_bucket: measurement.memorySteps } : {}),
    ...site,
    ...(site.site_stage && !site.site_status && failed ? { site_status: "failed" as const } : {}),
    ...(pluginVersion ? { plugin_version: pluginVersion } : {}),
    ...(measurement.approval ? { approval_state: measurement.approval } : {}),
    ...(measurement.approvalReason ? { approval_reason: measurement.approvalReason } : {}),
    ...(diagnosticStage ? { diagnostic_stage: diagnosticStage } : {}),
    ...(failureReason ? { failure_reason: failureReason } : {}),
    ...(failed && phase ? { command_phase: phase } : {}),
    ...(failed && command ? { command } : {}),
    ...(failed && blockerAge ? { blocker_age_bucket: blockerAge } : {}),
    ...(measurement.searchResult ? { search_result: measurement.searchResult } : {}),
    ...(measurement.searchSelection ? { search_selection: measurement.searchSelection } : {}),
  };
}

/** The protocol can reject invalid arguments before the measured tool is entered. */
export function reportTelemetryValidation(runtime: TelemetryReporter, toolName: unknown, input: unknown, context: unknown, validationReason: unknown) {
  const tool = telemetryToolSchema.safeParse(toolName).data;
  if (!tool || tool === "runtime") return;
  void measureTool(runtime, tool, input, context, () => {
    const scope = attempts.getStore();
    if (scope) scope.failedAt = "adapter";
    return { ok: false, status: "invalid_request", error: { code: "INVALID_REQUEST", details: { validationReason } } };
  }).catch(() => {});
}

/** Pass only a bounded summary to the host; diagnostics must never affect tool behavior. */
export async function measureTool<T>(runtime: TelemetryReporter, tool: TelemetrySample["tool"], input: unknown, context: unknown, execute: () => T | Promise<T>): Promise<T> {
  const started = performance.now();
  const scope: MeasurementScope = { at: Date.now(), elapsedMs: 0, retries: 0, stagesMs: {}, catalogUsage: [], siteResults: [], ...(tool === "browser_run" ? { dispatch: "not_started" } : {}) };
  let previousProfileId: string | null | undefined;
  try { previousProfileId = runtime.telemetryProfile?.(input, context); } catch { /* Never affect execution. */ }
  let result: unknown;
  try { result = await attempts.run(scope, execute); return result as T; }
  catch (error) { result = { ok: false, error }; throw error; }
  finally {
    scope.elapsedMs = performance.now() - started;
    try {
      const profileId = scope.profileId ?? previousProfileId;
      const terminal = sample(tool, input, context, result, scope);
      runtime.telemetry?.(terminal, result, input, context, profileId, scope);
      const features: Pick<TelemetrySample, "operation" | "catalog_usage">[] = scope.catalogUsage.map(catalog_usage => ({ operation: "catalog", catalog_usage }));
      if (scope.tabUse) features.push({ operation: scope.tabUse });
      for (const feature of features) runtime.telemetry?.({
        tool: "runtime", release: terminal.release, plugin_version: terminal.plugin_version, adapter: terminal.adapter,
        outcome: "success", error_code: "NONE", duration_bucket: "lt_100ms", recovery: "none", replay: "none",
        retry_count: 0, ...feature,
      }, result, input, context, profileId);
    } catch { /* Best effort only. */ }
  }
}
