import type { UsageReport } from "../../../src/shared/decision-catalog.ts";
import type { ProviderSettings } from "../../../native-host/src/decisions/settings.ts";
import type { MemoryStore } from "../../../native-host/src/memory/index.ts";
import type { LoadState,SemanticModel as HostModel,SemanticSettings } from "../../../native-host/src/semantic-types.ts";
import { browser } from "wxt/browser";
import type { VersionStatus } from "../../version-status";
export { formatBytes } from "../../../src/shared/values";

export type DecisionSettings = ProviderSettings & {
  model?: string | null; imageModel?: string | null; ready?: boolean; credentialConfigured?: boolean;
  credentialRoutes?: string[];
  local?: { available: boolean; state: string; modelDir?: string | null; threads?: number; detail?: string };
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

export type SemanticModel = Pick<HostModel, "id" | "label"> &
  Partial<Pick<HostModel, "description" | "default" | "parameters" | "dimensions" | "contextLength">> &
  Pick<HostModel["embedding"], "supportedDimensions" | "defaultDimensions" | "nativeDimensions"> & {
  role?: "adaptive" | "deep";
  embedding?: { id?: string };
  reranker?: { id?: string };
  benchmark?: { label?: string; value?: string | number };
  cache?: { cached?: boolean };
  supportedDtypes?: string[];
};

export type SemanticState = {
  settings?: Partial<Omit<SemanticSettings, "version" | "strategy">>;
  models?: SemanticModel[];
  catalogStatus?: "builtin" | "custom" | "invalid_custom_catalog";
  load?: { [K in "state" | "modelId" | "progress" | "component" | "error"]?: NonNullable<LoadState[K]> };
  cache?: { kind?: string };
};

type HostMemoryStatus = ReturnType<MemoryStore["status"]>;
type LegacyCount = "signatures" | "chains" | "failure_contexts" | "confirmed_total" | "failed_total";
type RejectionDetail = "replay_rejections" | "replay_rejections_by_reason";

export type MemoryStatus = Pick<HostMemoryStatus,
  "enabled" | "memory_hits" | "quota_bytes" | "bytes_used" | "power_user" | "purge_days"> &
  Partial<Pick<HostMemoryStatus, "observedAt" | "paused" | "embedding_attempts" | "embedding_failures" |
    "embedding_queue_drops" | "last_embedding_error" | "last_reindex_at" | "embedding_profile">> & {
  supported?: boolean;
  capabilities?: { profileStatistics?: boolean };
  health: string;
  counts: Pick<HostMemoryStatus["counts"], LegacyCount> & Partial<Omit<HostMemoryStatus["counts"], LegacyCount>>;
  // Keep replay_fallbacks and allow older hosts without reason-level metrics.
  usage?: Omit<HostMemoryStatus["usage"], RejectionDetail> & Partial<Pick<HostMemoryStatus["usage"], RejectionDetail>>;
  recent_daily?: Pick<HostMemoryStatus["recent_daily"][number], "confirmed" | "failed">[];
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
