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
const legacyErrorSchema = z.enum(["NONE", "OTHER", "TIMEOUT", "SETTLE_TIMEOUT", "TAB_UNHEALTHY", "STALE_OBSERVATION", "INVALID_REQUEST", "BROWSER_OPERATION_FAILED", "NO_BROWSER_PROFILE", "PROFILE_SELECTION_REQUIRED", "PROFILE_NOT_FOUND", "PROFILE_DISCONNECTED", "TARGET_NOT_FOUND", "TARGET_OBSTRUCTED", "AMBIGUOUS_TARGET", "STALE_TARGET", "ELEMENT_NOT_INTERACTABLE", "NODE_NOT_FOUND", "TAB_NOT_FOUND", "TAB_NOT_CONTROLLED", "TAB_ALREADY_OWNED", "BROWSER_HOST_UNRESPONSIVE", "BROWSER_HOST_ACCESS_DENIED", "NATIVE_HOST_DISCONNECTED", "CONNECTION_CLOSED", "VERSION_MISMATCH", "URL_POLICY_DENIED", "FILE_POLICY_DENIED", "UPLOAD_CONFIRMATION_REQUIRED", "UPLOAD_USER_DECLINED", "AUTHORIZATION_REQUIRED", "APPROVAL_REQUIRED", "APPROVAL_TOKEN_INVALID", "CAPABILITY_NOT_FOUND", "GUARDED_TAB", "NOT_SUPPORTED", "RESULT_TOO_LARGE", "RUNTIME_ADMISSION_FAILED"]);
const errorSchema = z.enum([
  ...legacyErrorSchema.options,
  "SITE_APIS_UPDATE_REQUIRED", "SITE_CATALOG_MISMATCH", "SITE_DEMAND_POLICY_TOO_LARGE", "SITE_DEMAND_POLICY_UNAVAILABLE",
  "SITE_DESTINATION_CHANGED", "SITE_HANDLE_MISMATCH", "SITE_INVALID_ARGUMENT", "SITE_INVALID_WITHDRAWAL",
  "SITE_OPERATION_MISSING", "SITE_PAGE_CHANGED", "SITE_PRIVATE_DEFINITION", "SITE_PRIVATE_HOST", "SITE_PROPOSAL_NOT_APPROVED",
  "SITE_PROVIDER_MISMATCH", "SITE_PROVIDER_THROTTLED", "SITE_PROVIDER_UNAVAILABLE", "SITE_RECEIPT_MISMATCH",
  "SITE_REFERENCE_MISMATCH", "SITE_REGISTRY_DISABLED", "SITE_REGISTRY_UNAVAILABLE", "SITE_REGISTRY_UNCONFIGURED",
  "SITE_RESOURCE_MISMATCH", "SITE_RESPONSE_TOO_LARGE", "SITE_REVOKED_OR_MISSING", "SITE_SCHEMA_MISMATCH", "SITE_SESSION_REQUIRED",
  "SITE_SOURCE_MISMATCH", "SITE_STALE_REVISION", "SITE_TAB_REQUIRED", "SITE_TAB_UNAVAILABLE", "SITE_TASK_UNSUPPORTED",
  "SITE_TASK_UNSUPPORTED_OR_AMBIGUOUS", "SITE_UNSUPPORTED_RESOURCE", "SITE_UPDATE_PENDING", "SITE_VALIDATION_FAILED",
  "SITE_WRITE_APPROVAL_REQUIRED", "SITE_WRITE_IN_PROGRESS", "SITE_WRITE_UNCERTAIN", "SITE_WRITE_CONFLICT", "SITE_WRITE_CONTROL_MISSING", "SITE_WRITE_NOT_RUN",
  "TRACE_TIMEOUT", "TRACE_EMPTY", "TRACE_BUSY", "TRACE_INVALID_ARTIFACT", "TRACE_RECORD_FAILED", "TRACE_COLLECT_FAILED", "TRACE_ANALYZE_FAILED", "TRACE_ARTIFACT_FAILED",
  "DIAGNOSTIC_FAILED", "ARTIFACT_UNAVAILABLE", "ARTIFACT_EXPIRED", "ARTIFACT_TOO_LARGE", "ARTIFACT_READ_FAILED", "ARTIFACT_WRITE_FAILED",
  "CLEANUP_FAILED", "CURSOR_CLEANUP_FAILED", "STATE_NOT_SAVED", "DETACH_FAILED", "DEBUGGER_STILL_ATTACHED",
  "SETUP_FAILED", "EMBEDDING_LOAD_FAILED", "EMBEDDING_INFERENCE_FAILED", "HOST_EXIT_UNOBSERVED",
  "TAB_ACTIVATION_FAILED", "TAB_CLAIM_APPROVAL_INVALID", "TAB_CLAIM_APPROVAL_REQUIRED", "TAB_CLAIM_CHANGED",
  "TAB_CLAIM_EXTENSION_UPDATE_REQUIRED", "TAB_CLAIM_PROFILE_MISMATCH", "TAB_CLAIM_RESTRICTED", "TAB_CLAIM_STORAGE_UNAVAILABLE",
  "TAB_CLEANUP_UNAVAILABLE", "TAB_CREATION_CLEANUP_FAILED", "TAB_CREATION_CLEANUP_SKIPPED", "TAB_GROUP_UNAVAILABLE",
  "TAB_NOT_OWNED", "TAB_NOT_VISIBLE", "TAB_OWNERSHIP_BUSY", "TAB_OWNERSHIP_REVOKED", "TAB_OWNERSHIP_STORAGE_UNAVAILABLE",
  "TAB_RECLAIM_APPROVAL_REQUIRED", "TARGET_DISABLED", "TARGET_HIDDEN", "TARGET_INERT", "TARGET_NOT_FOCUSABLE",
  "APPROVAL_SESSION_MISMATCH", "UPLOAD_NOT_AUTHORIZED", "UPLOAD_REQUEST_UNAVAILABLE", "VIEWPORT_UNAVAILABLE", "WINDOW_FOCUS_FAILED",
  "ACCESS_DENIED", "CHALLENGE_REQUIRED", "DEBUGGER_DETACHED", "DIALOG_OPEN", "FILE_POLICY_BLOCKED", "FRAME_NOT_FOUND",
  "FRAME_OBSTRUCTED", "FRAME_TARGET_REQUIRED", "INPUT_VERIFICATION_FAILED", "INVALID_SELECTOR", "NAVIGATION_FAILED",
  "NAVIGATION_NO_DOCUMENT", "PAGE_PROTECTION_SUSPECTED", "PROFILE_LABEL_AMBIGUOUS", "PROFILE_SWITCH_REQUIRES_NEW_SESSION",
  "PROVIDER_THROTTLED", "SETTLE_NO_DOCUMENT", "SETTLE_UNVERIFIED", "STALE_CONTEXT", "THROTTLED", "UNSUPPORTED_ACTION",
  "UNSUPPORTED_CAPABILITY", "UNSUPPORTED_FRAME", "URL_POLICY_BLOCKED",
  "LADYBIRD_DISCONNECTED", "LADYBIRD_SCREENSHOT_FAILED", "LADYBIRD_WEBDRIVER_ERROR",
  "EACCES", "EPERM", "ENOENT", "EEXIST", "EBUSY", "ENOSPC", "EIO", "EMFILE", "ENFILE",
  "ECONNREFUSED", "ECONNRESET", "ENETUNREACH", "EPIPE", "ETIMEDOUT",
]);
export const telemetryStageSchema = z.enum(["profile", "action", "settle", "observe", "cleanup", "adapter"]);
export type TelemetryStage = z.output<typeof telemetryStageSchema>;
export const dispatchStateSchema = z.enum(["not_started", "acknowledged", "unknown"]);
export const approvalStateSchema = z.enum(["requested", "granted", "declined", "invalid_or_expired"]);
export type DispatchState = z.output<typeof dispatchStateSchema>;
export type ApprovalState = z.output<typeof approvalStateSchema>;
export const telemetryOutcomeSchema = z.enum(["success", "partial", "failure", "timeout", "approval_required", "authorization_required", "unclean_exit"]);
export const telemetryEmbeddingModelSchema = z.enum(["snowflake-arctic-embed-xs", "snowflake-arctic-embed-m", "embeddinggemma-300m", "qwen3-0.6b-retrieval", "other"]);
const sizeBucketSchema = z.enum(["zero", "one", "2_5", "6_16", "gte_17"]);
const versionSchema = z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}$/);
const extensionVersionSchema = z.string().regex(/^\d{1,5}(?:\.\d{1,5}){0,3}$/);
export const siteStageSchema = z.enum(["discover", "test", "save", "call", "submit", "read", "mixed"]);
export const setupStageSchema = z.enum(["runtime", "harness_config", "native_host_plan", "apply", "native_host_register", "restart", "marketplace"]);
const durationBucketSchema = z.enum(["lt_100ms", "lt_500ms", "lt_2s", "lt_10s", "lt_30s", "gte_30s"]);
export const telemetryValidationReasonSchema = z.enum([
  "required_field", "invalid_type", "invalid_format", "invalid_value", "out_of_range", "duplicate_id", "invalid_reference",
]);
export const telemetryFailureReasonSchema = z.enum([
  ...telemetryValidationReasonSchema.options,
  "exists_present", "exists_absent", "exists_text_mismatch", "exists_unknown",
  "not_exists_present", "not_exists_absent", "not_exists_text_mismatch", "not_exists_unknown",
  "contains_present", "contains_absent", "contains_text_mismatch", "contains_unknown",
]);
const diagnosticsFields = {
  plugin_version: versionSchema.optional(),
  extension_version: extensionVersionSchema.optional(),
  host_version: versionSchema.optional(),
  site_stage: siteStageSchema.optional(),
  site_status: z.enum(["validated", "rejected", "pending", "ready", "read", "dry_run", "verified", "already_present", "partial", "failed"]).optional(),
  site_destination: z.enum(["registry"]).optional(),
  site_batch_size: sizeBucketSchema.optional(),
  site_batch_completed: sizeBucketSchema.optional(),
  site_batch_unresolved: sizeBucketSchema.optional(),
  approval_state: approvalStateSchema.optional(),
  approval_reason: z.enum(["tab_claim", "submit_key", "consequential_click", "sensitive_input", "upload", "clipboard", "close_tab",
    "dialog_accept", "restricted_capability", "network_body", "website_mutation_batch", "multiple", "other",
    "token_expired", "token_already_used", "token_unknown"]).optional(),
  setup_stage: setupStageSchema.optional(),
  diagnostic_stage: z.enum(["record", "collect", "artifact", "analyze"]).optional(),
  failure_reason: telemetryFailureReasonSchema.optional(),
  command_phase: z.enum(["authorization", "preflight", "queue", "command", "gesture", "cursor", "dispatch", "settle", "observe", "cleanup", "relay"]).optional(),
  command: z.enum(["click", "double_click", "press", "type", "fill", "navigate", "reload", "scroll", "evaluate", "trace", "screenshot", "locate",
    "wait", "assert", "new_tab", "cleanup", "upload", "capability", "inspect", "search", "gesture", "pointer", "debugger", "cursor"]).optional(),
  blocker_age_bucket: durationBucketSchema.optional(),
  search_result: z.enum(["empty", "one", "multiple", "fallback_empty", "fallback_matches"]).optional(),
  search_selection: z.enum(["top_ranked", "explicit_index", "ambiguous", "missing"]).optional(),
  exit_phase: z.enum(["running", "shutdown_started", "unknown"]).optional(),
  embedding_reason: z.enum(["cache", "download", "runtime", "inference", "unknown"]).optional(),
};
export const diagnosticStageSchema = diagnosticsFields.diagnostic_stage.unwrap();
export const telemetrySampleSchema = z.strictObject({
  tool: telemetryToolSchema,
  operation: operationSchema,
  outcome: telemetryOutcomeSchema,
  error_code: errorSchema,
  duration_bucket: durationBucketSchema,
  adapter: z.enum(["mcp", "opencode", "sdk", "cli", "unknown"]),
  release: versionSchema,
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
  decision_provider: z.enum(["jev", "luna", "onejev_local", "none"]).optional(),
  decision_route: z.enum(["jev", "luna_openai", "luna_openrouter", "local", "none"]).optional(),
  decision_input: z.enum(["text", "image"]).optional(),
  decision_result: z.enum(["selected", "abstained", "timeout", "skipped", "unavailable", "cache", "failed", "cancelled"]).optional(),
  registry_consent: z.enum(["reads_enabled", "reads_disabled", "contribution_enabled", "contribution_disabled"]).optional(),
  catalog_usage: z.enum(["resolve_hit", "resolve_miss", "read", "page_hit", "page_miss", "page_read", "page_save", "page_share", "page_share_pending"]).optional(),
  harness_target: telemetryHarnessTargetSchema.optional(),
  install_age_bucket: installAgeBucketSchema.optional(),
  ...diagnosticsFields,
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
export function legacyTelemetryDimensions(dimensions: TelemetryDimensions) {
  const legacy = { ...dimensions, error_code: legacyErrorSchema.safeParse(dimensions.error_code).data ?? "OTHER" as const };
  for (const key of Object.keys(diagnosticsFields) as (keyof typeof diagnosticsFields)[]) delete legacy[key];
  return legacy;
}
export function telemetryVersion(value: unknown) { return versionSchema.safeParse(value).data; }
export function telemetryExtensionVersion(value: unknown) { return extensionVersionSchema.safeParse(value).data; }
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
