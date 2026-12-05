import type { UsageReport } from "../../../src/shared/decision-catalog.ts";
import { browser } from "wxt/browser";
import type { VersionStatus } from "../../version-status";
export { formatBytes } from "../../../src/shared/values";

export type DecisionSettings = {
  provider: "off" | "jev" | "openai-decisions"; route: "typesafe" | "openrouter" | "openai";
  textModel?: string; imageModelOverride?: string; model?: string | null; imageModel?: string | null;
  shareText: boolean; shareImages: boolean; keyEnv: string; ready?: boolean; credentialConfigured?: boolean;
  credentialRoutes?: string[];
  usage?: UsageReport;
  efficiency?: { skipped: number; cacheHits: number; coalesced: number; budgetSkipped: number; called: number;
    lastSkipReason: string | null; cacheEntries: number; inFlight: number };
};

export type NativeStatus = VersionStatus & {
  state?: string;
  hostName?: string;
  error?: string | null;
  lastChecked?: string | null;
};

export type Profile = {
  profileId?: string;
  profileIdMasked?: string;
  profileLabel: string | null;
};

export type SemanticModel = {
  id: string;
  label: string;
  description?: string;
  role?: "adaptive" | "deep";
  default?: boolean;
  parameters?: string;
  dimensions?: number;
  contextLength?: string;
  embedding?: { id?: string };
  reranker?: { id?: string };
  benchmark?: { label?: string; value?: string | number };
  cache?: { cached?: boolean };
  supportedDimensions?: number[];
  defaultDimensions?: number;
  nativeDimensions?: number;
  supportedDtypes?: string[];
};

export type SemanticState = {
  settings?: {
    enabled?: boolean;
    modelId?: string;
    deepModelId?: string;
    embeddingDims?: number;
    strategyPreference?: string;
    agentResultCount?: number;
    agentResultDetail?: string;
  };
  models?: SemanticModel[];
  catalogStatus?: "builtin" | "custom" | "invalid_custom_catalog";
  load?: {
    state?: string;
    modelId?: string;
    progress?: number;
    component?: string;
    error?: string;
  };
  cache?: { kind?: string };
};

export type MemoryStatus = {
  supported?: boolean;
  capabilities?: { profileStatistics?: boolean };
  observedAt?: string;
  health: string;
  enabled: boolean;
  paused?: boolean;
  counts: {
    signatures: number;
    chains: number;
    failure_contexts: number;
    confirmed_total: number;
    failed_total: number;
    actions_v2?: number;
    chains_v2?: number;
    executions_v2?: number;
    failed_executions_v2?: number;
    negative_actions_v2?: number;
    usage_events?: number;
    unindexed_actions?: number;
    unindexed_chains?: number;
  };
  memory_hits: number;
  embedding_attempts?: number;
  embedding_failures?: number;
  embedding_queue_drops?: number;
  last_embedding_error?: string | null;
  last_reindex_at?: string | null;
  embedding_profile?: string | null;
  quota_bytes: number;
  bytes_used: number;
  power_user: boolean;
  purge_days: number;
  usage?: {
    search_queries: number;
    matches_returned: number;
    replay_attempts: number;
    replay_successes: number;
    replay_failures: number;
    /** Legacy name for the skipped-replay count. */
    replay_fallbacks: number;
    steps_reused: number;
    replay_success_rate: number | null;
    /** Absent on native hosts older than the reason-level replay metrics. */
    replay_rejections?: number;
    replay_rejections_by_reason?: Record<string, number>;
  };
  recent_daily?: Array<{ confirmed: number; failed: number }>;
};

export type MemoryProfiles = {
  currentProfileId: string | null;
  profiles: Array<{ profileId: string; profileLabel?: string | null; browserName?: string | null; connected: boolean }>;
};

export type MemoryResponse<T> =
  | { ok: true; result: T }
  | { ok: false; error?: string };

export async function sendMessage<T>(message: object): Promise<T> {
  return (await browser.runtime.sendMessage(message)) as T;
}
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function responseError(response: { error?: unknown } | null | undefined): string | null {
  if (!response?.error) return null;
  return String(response.error);
}

export async function memoryCall<T>(method: string, params: object = {}): Promise<T> {
  const response = await sendMessage<MemoryResponse<T>>({ type: "MEMORY_CALL", method, params });
  if (!response?.ok) throw new Error(response?.error ?? `${method} failed`);
  if (response.result && typeof response.result === "object" && "error" in response.result && response.result.error) throw new Error(String(response.result.error));
  return response.result;
}

export const MB = 1024 * 1024;

const SHARED_TTL_MS = 2000;
const sharedRequests = new Map<string, { promise: Promise<unknown>; settledAt: number | null }>();
/** Identical read-only requests made close together share one background round trip. Failures are never cached. */
export function sendMessageShared<T>(message: { type: string } & object, ttlMs = SHARED_TTL_MS): Promise<T> {
  const key = JSON.stringify(message);
  const found = sharedRequests.get(key);
  if (ttlMs <= 0 && found?.settledAt !== null) sharedRequests.delete(key);
  else if (found && (found.settledAt === null || Date.now() - found.settledAt < ttlMs)) return found.promise as Promise<T>;
  const entry: { promise: Promise<unknown>; settledAt: number | null } = { promise: Promise.resolve(), settledAt: null };
  const evict = () => { if (sharedRequests.get(key) === entry) sharedRequests.delete(key); };
  entry.promise = sendMessage<T>(message).then(value => {
    // An error reply is a failure too: a retry must reach the background again.
    if (value && typeof value === "object" && "error" in value && (value as { error?: unknown }).error) evict(); else entry.settledAt = Date.now();
    return value;
  }, error => { evict(); throw error; });
  sharedRequests.set(key, entry);
  return entry.promise as Promise<T>;
}
export function clearSharedMessages(): void { sharedRequests.clear(); }
