import { z } from "zod";
import { harnessClients } from "./harnesses.ts";

export const telemetryToolSchema = z.enum(["browser_run", "browser_observe", "browser_session", "browser_finalize", "memory_status", "memory_query", "memory_search", "runtime"]);
export const funnelOperationSchema = z.enum(["setup_completed", "extension_connected", "first_tool_call", "install_returned"]);
export const telemetryHarnessTargetSchema = z.enum([...harnessClients, "multiple", "browser_only"]);
export const installAgeBucketSchema = z.enum(["d7_plus", "d30_plus"]);
export const tabUseSchema = z.enum(["tab_reuse", "tab_pickup", "tab_reclaim"]);
const runtimeOperationSchema = z.enum(["host_start", "unclean_exit", "extension_install", "extension_update", "decision", "registry_consent", "catalog", "embedding", "embedding_state", "memory_state", ...tabUseSchema.options, ...funnelOperationSchema.options]);
const observationModeSchema = z.enum(["read", "search", "inspect", "visual", "extract", "events", "downloads", "screenshot", "raw-snapshot", "capabilities", "artifact", "diagnostic"]);
const operationSchema = z.enum(["run", "observe", "session", "finalize", "status", "query", ...observationModeSchema.options, "open", "new-tab", "claim-tab", "reclaim-tab", "release-tab", "name", "configure", "unknown", ...runtimeOperationSchema.options]);
const errorSchema = z.enum(["NONE", "OTHER", "TIMEOUT", "SETTLE_TIMEOUT", "TAB_UNHEALTHY", "STALE_OBSERVATION", "INVALID_REQUEST", "BROWSER_OPERATION_FAILED", "NO_BROWSER_PROFILE", "PROFILE_SELECTION_REQUIRED", "PROFILE_NOT_FOUND", "PROFILE_DISCONNECTED", "TARGET_NOT_FOUND", "TARGET_OBSTRUCTED", "AMBIGUOUS_TARGET", "STALE_TARGET", "ELEMENT_NOT_INTERACTABLE", "NODE_NOT_FOUND", "TAB_NOT_FOUND", "TAB_NOT_CONTROLLED", "TAB_ALREADY_OWNED", "BROWSER_HOST_UNRESPONSIVE", "BROWSER_HOST_ACCESS_DENIED", "NATIVE_HOST_DISCONNECTED", "CONNECTION_CLOSED", "VERSION_MISMATCH", "URL_POLICY_DENIED", "FILE_POLICY_DENIED", "UPLOAD_CONFIRMATION_REQUIRED", "UPLOAD_USER_DECLINED", "AUTHORIZATION_REQUIRED", "APPROVAL_REQUIRED", "APPROVAL_TOKEN_INVALID", "CAPABILITY_NOT_FOUND", "GUARDED_TAB", "NOT_SUPPORTED", "RESULT_TOO_LARGE", "RUNTIME_ADMISSION_FAILED"]);
export const telemetryStageSchema = z.enum(["profile", "action", "settle", "observe", "cleanup", "adapter"]);
export type TelemetryStage = z.output<typeof telemetryStageSchema>;
export const dispatchStateSchema = z.enum(["not_started", "acknowledged", "unknown"]);
export const approvalStateSchema = z.enum(["requested", "granted", "declined", "invalid_or_expired"]);
export type DispatchState = z.output<typeof dispatchStateSchema>;
export type ApprovalState = z.output<typeof approvalStateSchema>;
export const telemetryOutcomeSchema = z.enum(["success", "partial", "failure", "timeout", "approval_required", "authorization_required", "unclean_exit"]);
export const telemetryEmbeddingModelSchema = z.enum(["snowflake-arctic-embed-xs", "snowflake-arctic-embed-m", "embeddinggemma-300m", "qwen3-0.6b-retrieval", "other"]);
const sizeBucketSchema = z.enum(["zero", "one", "2_5", "6_16", "gte_17"]);
export const telemetrySampleSchema = z.strictObject({
  tool: telemetryToolSchema,
  operation: operationSchema,
  outcome: telemetryOutcomeSchema,
  error_code: errorSchema,
  duration_bucket: z.enum(["lt_100ms", "lt_500ms", "lt_2s", "lt_10s", "lt_30s", "gte_30s"]),
  adapter: z.enum(["mcp", "opencode", "sdk", "cli", "unknown"]),
  release: z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}$/),
  recovery: z.enum(["none", "attempted", "recovered", "failed"]),
  replay: z.enum(["none", "used", "fallback"]),
  retry_count: z.number().int().min(0).max(20),
  failure_stage: telemetryStageSchema.optional(),
  observation_mode: observationModeSchema.optional(),
  post_observation_mode: observationModeSchema.optional(),
  memory_steps_bucket: sizeBucketSchema.optional(),
  memory_enabled: z.enum(["enabled", "disabled"]).optional(),
  embedding_enabled: z.enum(["enabled", "disabled"]).optional(),
  embedding_source: z.enum(["search", "memory"]).optional(),
  embedding_model: telemetryEmbeddingModelSchema.optional(),
  embedding_size_bucket: sizeBucketSchema.optional(),
  embedding_error: z.enum(["load_failed", "inference_failed"]).optional(),
  decision_provider: z.enum(["jev", "luna", "none"]).optional(),
  decision_route: z.enum(["jev", "luna_openai", "luna_openrouter", "none"]).optional(),
  decision_input: z.enum(["text", "image"]).optional(),
  decision_result: z.enum(["selected", "abstained", "timeout", "skipped", "unavailable", "cache", "failed", "cancelled"]).optional(),
  registry_consent: z.enum(["reads_enabled", "reads_disabled", "contribution_enabled", "contribution_disabled"]).optional(),
  catalog_usage: z.enum(["resolve_hit", "resolve_miss", "read", "page_hit", "page_miss", "page_read", "page_save", "page_share", "page_share_pending"]).optional(),
  harness_target: telemetryHarnessTargetSchema.optional(),
  install_age_bucket: installAgeBucketSchema.optional(),
});
export type TelemetrySample = z.output<typeof telemetrySampleSchema>;
export type RuntimeTelemetryOperation = z.output<typeof runtimeOperationSchema>;
export type TabUse = z.output<typeof tabUseSchema>;
const browserVersionSchema = z.string().regex(/^\d{1,4}(?:\.\d{1,6}){0,3}$/);
export const telemetryDimensionsSchema = telemetrySampleSchema.extend({
  browser_family: z.enum(["chromium", "firefox", "edge", "opera", "unknown"]),
  browser_major: z.number().int().min(0).max(9999),
  os_family: z.enum(["windows", "macos", "linux", "other"]),
  decision_tokens_bucket: z.enum(["zero", "lt_1k", "lt_10k", "lt_100k", "gte_100k"]).optional(),
  decision_cost_bucket: z.enum(["zero", "lt_0_01", "lt_0_10", "lt_1", "gte_1"]).optional(),
});
// Older hosts can still send this field. Discard it before forwarding any event.
const incomingDimensions = telemetryDimensionsSchema.extend({ browser_version: browserVersionSchema.optional() })
  .transform(({ browser_version: _version, ...dimensions }) => dimensions);
export const telemetryBatchSchema = z.strictObject({
  schema_version: z.literal(1),
  events: z.array(z.strictObject({ dimensions: incomingDimensions, count: z.number().int().min(1).max(1000000) })).min(1).max(25),
});
export type TelemetryDimensions = z.output<typeof telemetryDimensionsSchema>;
export function telemetryEnvironment(environment?: { browserName?: string | null; browserVersion?: string | null } | null) {
  const name = environment?.browserName ?? "";
  const browser_family: TelemetryDimensions["browser_family"] =
    /firefox|librewolf|waterfox/i.test(name) ? "firefox" : /edge/i.test(name) ? "edge" : /opera/i.test(name) ? "opera" : /chrom|brave|vivaldi/i.test(name) ? "chromium" : "unknown";
  const browser_version = browserVersionSchema.safeParse(environment?.browserVersion).data;
  const browser_major = Number(browser_version?.split(".")[0] ?? 0);
  return { browser_family, browser_major };
}
export function telemetryOperation(value: unknown): TelemetrySample["operation"] { return operationSchema.safeParse(value).data ?? "unknown"; }
export function telemetryError(value: unknown): TelemetrySample["error_code"] { return errorSchema.safeParse(value).data ?? "OTHER"; }
export function telemetryObservationMode(value: unknown) { return observationModeSchema.safeParse(value).data; }
export function telemetryDuration(ms: number): TelemetrySample["duration_bucket"] {
  return ms < 100 ? "lt_100ms" : ms < 500 ? "lt_500ms" : ms < 2000 ? "lt_2s" : ms < 10000 ? "lt_10s" : ms < 30000 ? "lt_30s" : "gte_30s";
}
export function telemetrySize(value: number): z.output<typeof sizeBucketSchema> {
  return value <= 0 ? "zero" : value === 1 ? "one" : value <= 5 ? "2_5" : value <= 16 ? "6_16" : "gte_17";
}
