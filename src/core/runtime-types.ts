import type { AsyncLocalStorage } from "node:async_hooks";
import type { FilePolicy,FilePolicyConfig } from "../browser/file-policy.ts";
import type { BrowserOperation } from "../browser/operation-definition.ts";
import type { UrlPolicy,UrlPolicyConfig } from "../browser/url-policy.ts";
import type { ArtifactStore } from "./artifacts.ts";
import type { TabClaimApproval } from "./claim-approval.ts";
import type { createLogger } from "./logging.ts";
import type { OperationResult } from "./operation-results.ts";
import type { Environment,RunInput,Step,Target } from "./registry.ts";

export interface RuntimeSession {
  sessionId: string;
  profileId: string | null;
  profileIds?: Set<string>;
  activeTabId: number | null;
  configuredTabs: Map<string, { tabId: number; profileId: string | null }>;
  createdAt: string;
  environment?: Environment;
  /** Default pointer route for click/hover/focus steps. */
  inputMode?: "auto" | "pointer" | "dom";
  /** false keeps the cursor overlay out of the page. */
  cursor?: boolean;
  /** Hostnames that closed, blanked, or redirected the tab after an action; they get low-footprint input. */
  guardedHosts: Set<string>;
  /** browser_run calls in flight for this session; tab reuse is skipped while another one runs. */
  activeRuns?: number;
}
export interface PendingApproval { sessionId: string; callerSessionId?: string; request: RunInput | null; claim?: TabClaimApproval; expiresAt: number }
export interface SearchPreferences { maxResults: number; detail: string; mode: string }
export interface RuntimeOptions {
  artifactStore?: ArtifactStore;
  approvalTtlMs?: number;
  operationFactory?: () => Promise<{ tool: Record<string, BrowserOperation> }>;
  hostRequest?: (method: string, params?: Record<string, unknown>, options?: { profileId?: string | null }) => Promise<unknown>;
  urlPolicy?: UrlPolicy;
  urlPolicyConfig?: UrlPolicyConfig;
  filePolicy?: FilePolicy;
  filePolicyConfig?: FilePolicyConfig;
  logger?: ReturnType<typeof createLogger>;
}

export type ResolvedTarget = Target & { node_id?: string | number | null; id?: string | number | null };

/** Narrow port used by runtime helpers so they do not depend on the concrete runtime class. */
export interface RuntimePort {
  readonly operationScope: AsyncLocalStorage<{ frameId?: string; deadlineAt?: number }>;
  readonly artifacts: ArtifactStore;
  getSession(sessionId: string): RuntimeSession;
  invoke<K extends string>(name: K, args: Record<string, unknown>, sessionId: string): Promise<OperationResult<K>>;
  resolveTarget(step: Pick<Step, "target">, tabId: number, prior: Map<string, unknown>, sessionId: string, scope?: "element" | "frame"): Promise<ResolvedTarget>;
  selectProfile(session: RuntimeSession, requested: string | null | undefined): Promise<unknown>;
}
