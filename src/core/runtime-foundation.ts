import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { browserRequest,listBrowserProfiles } from "../browser/client.ts";
import { createFilePolicy,filePolicyFromEnv } from "../browser/file-policy.ts";
import type { LadybirdBackend } from "../browser/ladybird/backend.ts";
import { LADYBIRD_PROFILE,assertLadybirdPolicy } from "../browser/ladybird/config.ts";
import { parseOperationInput,type BrowserOperation } from "../browser/operation-definition.ts";
import { nodeFrameId } from "../browser/operations/page-state.ts";
import { assertNavigationAllowed,combineUrlPolicyConfig,createUrlPolicy,urlPolicyFromEnv } from "../browser/url-policy.ts";
import { authorizationQuestion } from "../shared/authorization.ts";
import { recipeSchema,type RecipeStep } from "../shared/memory-recipe.ts";
import { record } from "../shared/values.ts";
import type { TelemetrySample } from "../shared/telemetry-schema.ts";
import { recordLocalDiagnostics } from "../telemetry/local.ts";
import { measureTelemetryStage,noteTelemetryApproval,noteTelemetryOperationError,noteTelemetryOperationResult,noteTelemetryProfile,noteTelemetryRetry,noteTelemetrySearchSelection,type CallMeasurement } from "./telemetry.ts";
import { ArtifactStore } from "./artifacts.ts";
import { invalidApprovalToken,pruneApprovalTokens,retireApprovalToken } from "./approval-token-diagnostics.ts";
import { createCapabilityRegistry } from "./capabilities.ts";
import { publicClaimTarget,type TabClaimApproval } from "./claim-approval.ts";
import { BrowserRuntimeError,errorMessage } from "./errors.ts";
import { errorDetails,stopsBrowserChain } from "./failure-context.ts";
import { createLogger } from "./logging.ts";
import { createObservationOperations } from "./observation-diffs.ts";
import { candidateSchema,parseOperationResult,type OperationResult } from "./operation-results.ts";
import type { TabTransition } from "./tab-transition.ts";
import { publicProfile,selectProfile as selectConnectedProfile,type BrowserProfile } from "./profiles.ts";
import type { RunInput,Step,Target } from "./registry.ts";
import { runInputSchema } from "./registry.ts";
import type { PendingApproval,RuntimeOptions,RuntimeSession,SearchPreferences } from "./runtime-types.ts";
import type { BrowserContext } from "./tool-definition.ts";
import { responseMetadata as contractMetadata } from "./versions.ts";

export type PriorResults = Map<string, unknown>;
export type ResolvedTarget = Target & { node_id?: string | number | null; id?: string | number | null };
export type MemoryCapture = { patternGrant?: string; enabled: boolean; paused: boolean; embedding_profile?: string | null };
export const memoryMatchSchema = z.looseObject({ id: z.number().optional(), kind: z.string(), steps: z.array(recipeSchema), embedding_profile: z.string().nullable().optional(), confidence: z.number().optional(), similarity: z.number().optional(), deterministic: z.boolean().optional(), failed_count: z.number().optional() });
export type RunStepResult = { index: number; action: Step["action"]; id?: string | null; ok: boolean; result?: unknown; error?: ReturnType<typeof errorDetails>; settle?: unknown; observation?: unknown; tabTransition?: TabTransition; warnings?: StepWarning[] };
export function completedStepCount(results: RunStepResult[]) {
  return results.filter(result => result.ok || result.error?.executionState === "completed").length;
}
export type StepWarning = { code: string; uncertain: boolean; message: string };
export function navigationWithoutDocument(action: Step["action"], result: unknown) {
  const navigation = record(result);
  return action === "navigate" && navigation.documentLoaded === false && navigation.isDownload !== true;
}
export function summarizeStepResult(item: RunStepResult) {
  if (navigationWithoutDocument(item.action, item.result)) return item;
  const { result, ...rest } = item;
  const value = record(result);
  return { ...rest, ...(value.screenshot ? { artifact: value.screenshot } : value.artifact ? { artifact: value.artifact } : {}) };
}
type OutcomeExtras = { tabTransition?: TabTransition; warnings?: StepWarning[] };
export type StepOutcome = ({ ok: true; value: unknown; settled: unknown; executionState: string } | { ok: false; error: ReturnType<typeof errorDetails>; rawError: unknown; value: unknown; settled: unknown; executionState: string }) & OutcomeExtras;
export type ReplayOutcome = { used: true; stepsReused: number; results: RunStepResult[]; failed?: boolean } | { used?: false; fallback: true; supersedes?: number | null } | null;
export type StepExecution = { step: Step; index: number; tabId: number; prior: PriorResults; session: RuntimeSession; chainId: string; memoryEnabled: boolean; patternGrant?: string; reusedTab?: "session" | "settled" };
export type ScreenshotOptions = { fullPage?: boolean; format?: "png" | "jpeg" | "webp"; quality?: number; timeoutMs?: number; delivery?: "artifact" | "inline" };
export type ResultPayload = Record<string, unknown> & { ok: boolean; status: string; sessionId: string; summary?: string };
export const APPROVAL_TTL_MS = 5 * 60 * 1000;
export const READ_ACTIONS = new Set(["find", "hover", "assert", "screenshot", "clipboardRead"]);
export const READ_LEGACY_TOOLS = new Set([
  "browser_page_search", "browser_page_inspect", "browser_visual_map", "browser_dom_snapshot",
  "browser_locator_count", "browser_locator_text", "browser_console_logs", "browser_network_events",
  "browser_network_inspect", "browser_dom_quiet", "browser_download_events", "browser_snapshot", "browser_selected_tab", "browser_list_tabs",
]);

export function parseLegacyResult(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

export function clamp(value: unknown, fallback: number, minimum: number, maximum: number) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.trunc(number)));
}

export function isStaleTargetError(error: unknown) {
  return /stale|detached|unknown node|node.+not found|no element.+node/i.test(errorMessage(error));
}

export function cloneRequest(value: RunInput): RunInput {
  return runInputSchema.parse(JSON.parse(JSON.stringify(value)) as unknown);
}

export function contextSessionId(args: { sessionId?: string | null }, context: BrowserContext) {
  return args.sessionId
    ?? callerSessionId(context)
    ?? `browser-${randomUUID()}`;
}

export const callerSessionId = (context: BrowserContext) => context.sessionId ?? context.sessionID ?? context.session_id;

export function resultCandidates(value: unknown): z.infer<typeof candidateSchema>[] {
  if (!value || typeof value !== "object") return [];
  for (const key of ["results", "matches", "units", "items", "elements"]) {
    if (Array.isArray(record(value)[key])) return (record(value)[key] as unknown[]).flatMap(value => { const parsed = candidateSchema.safeParse(value); return parsed.success ? [parsed.data] : []; });
  }
  return [];
}

function selectedCandidate(candidates: ReturnType<typeof resultCandidates>, index: number | undefined, mutating: boolean) {
  const candidate = candidates[index ?? 0];
  const other = candidates[1];
  if (mutating && index === undefined && typeof candidate?.score === "number" && typeof other?.score === "number" &&
      Math.abs(candidate.score - other.score) <= 0.015) {
    noteTelemetrySearchSelection("ambiguous");
    throw Object.assign(new BrowserRuntimeError("Two targets match nearly equally. Read their context and choose an explicit reference.", { code: "AMBIGUOUS_TARGET" }),
      { executionState: "not_started" });
  }
  return noteTelemetrySearchSelection(candidate === undefined ? "missing" : index === undefined ? "top_ranked" : "explicit_index", candidate);
}

export function usesLongSearchTimeout(strategy: string) {
  return ["deep", "semantic", "snowflake"].includes(strategy);
}

export function normalizedTargetText(value: unknown) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().toLocaleLowerCase() : null;
}

export function rememberedStepMismatch(remembered: RecipeStep, source: Step | undefined, hostname: string | null) {
  if (!source) return "target_mismatch";
  if (remembered.action !== source.action) return "action_mismatch";
  if (remembered.hostname && hostname && remembered.hostname !== hostname) return "hostname_mismatch";
  const sourceTarget = source.target ?? {};
  const sourceRole = normalizedTargetText(sourceTarget.role);
  const rememberedRole = normalizedTargetText(remembered.target_role);
  if (sourceRole && rememberedRole && sourceRole !== rememberedRole) return "target_mismatch";
  const sourceLabel = normalizedTargetText(sourceTarget.query ?? record(sourceTarget).label);
  const rememberedLabel = normalizedTargetText(remembered.target_label);
  if (sourceLabel && rememberedLabel && sourceLabel !== rememberedLabel) return "target_mismatch";
  const sourceSelector = normalizedTargetText(sourceTarget.selector);
  const rememberedSelector = normalizedTargetText(remembered.selector);
  if (sourceSelector && rememberedSelector && sourceSelector !== rememberedSelector) return "target_mismatch";
  return null;
}

export class RuntimeFoundation {
  readonly operationScope = new AsyncLocalStorage<{ frameId?: string; deadlineAt?: number; inputMode?: "auto" | "pointer" | "dom" }>();
  readonly runScope = new AsyncLocalStorage<RuntimeSession>();
  readonly artifacts: ArtifactStore;
  #ladybird?: Promise<LadybirdBackend>;
  #loadLadybird() { return this.#ladybird ??= import("../browser/ladybird/backend.ts").then(({ LadybirdBackend }) => new LadybirdBackend()); }
  readonly ladybird: Pick<LadybirdBackend, keyof LadybirdBackend> = {
    execute: async (...args) => (await this.#loadLadybird()).execute(...args),
    requestMemory: async (...args) => (await this.#loadLadybird()).requestMemory(...args),
    close: async () => (await this.#ladybird)?.close(),
  };
  readonly approvalTtlMs: number;
  readonly logger: ReturnType<typeof createLogger>;
  readonly urlPolicy: ReturnType<typeof createUrlPolicy>;
  readonly filePolicy: ReturnType<typeof createFilePolicy>;
  readonly sessions: Map<string, RuntimeSession>;
  readonly approvals: Map<string, PendingApproval>;
  profileCache: { expiresAt: number; profiles: BrowserProfile[] };
  #legacyTools?: Promise<Record<string, BrowserOperation>>;
  get legacyToolsPromise() {
    return this.#legacyTools ??= import("../browser/operations/index.ts")
      .then(({ createBrowserOperations }) => createBrowserOperations()).then(hooks => hooks.tool);
  }
  set legacyToolsPromise(tools: Promise<Record<string, BrowserOperation>>) { this.#legacyTools = tools; }
  readonly hostRequest: NonNullable<RuntimeOptions["hostRequest"]>;
  capabilityRegistry: ReturnType<typeof createCapabilityRegistry> | null;
  readonly observationOperations: ReturnType<typeof createObservationOperations>;
  readonly searchPrefsCache: Map<string, { value: SearchPreferences; expiresAt: number }>;
  memoryChainSequence: number;
  constructor({ artifactStore = new ArtifactStore(), approvalTtlMs = APPROVAL_TTL_MS, operationFactory, hostRequest = browserRequest, urlPolicy, urlPolicyConfig, filePolicy, filePolicyConfig, logger }: RuntimeOptions = {}) {
    this.artifacts = artifactStore;
    this.approvalTtlMs = approvalTtlMs;
    this.logger = logger ?? createLogger();
    const envPolicy = urlPolicyFromEnv();
    this.urlPolicy = urlPolicy ?? createUrlPolicy(combineUrlPolicyConfig(
      { allowedOrigins: envPolicy.allowedOrigins, blockedOrigins: envPolicy.blockedOrigins },
      urlPolicyConfig ?? {},
    ));
    const envFilePolicy = filePolicyFromEnv();
    this.filePolicy = filePolicy ?? createFilePolicy({
      allowedFileRoots: filePolicyConfig?.allowedFileRoots ?? envFilePolicy.allowedFileRoots,
    });
    this.sessions = new Map();
    this.approvals = new Map();
    this.profileCache = { expiresAt: 0, profiles: [] };
    if (operationFactory) this.legacyToolsPromise = operationFactory().then(hooks => hooks.tool);
    this.hostRequest = hostRequest;
    this.capabilityRegistry = null;
    this.observationOperations = createObservationOperations(this);
    this.searchPrefsCache = new Map();
    this.memoryChainSequence = 0;
  }

  async requestHost(method: string, params: Record<string, unknown> = {}, session: RuntimeSession | null = null) {
    const run = this.runScope.getStore();
    const profileId = run && run.sessionId === session?.sessionId ? run.profileId : session?.profileId;
    if (profileId === LADYBIRD_PROFILE && this.hostRequest === browserRequest && method.startsWith("memory.")) return this.ladybird.requestMemory(method, params);
    return this.hostRequest(method, params, profileId ? { profileId } : {});
  }

  telemetryProfile(input: unknown, context: unknown) {
    return this.sessions.get(contextSessionId(record(input), record(context)))?.profileId ?? null;
  }

  telemetry(sample: TelemetrySample, result: unknown, input: unknown, context: unknown, previousProfileId?: string | null, measurement?: CallMeasurement) {
    const value = record(result), args = record(input), ctx = record(context);
    const sessionId = value.sessionId ?? args.sessionId ?? callerSessionId(ctx);
    const session = typeof sessionId === "string" ? this.sessions.get(sessionId) : null;
    const profileId = typeof value.profileId === "string" ? value.profileId : session?.profileId ?? previousProfileId;
    if (measurement && this.hostRequest === browserRequest) {
      const profile = this.profileCache.profiles.find(candidate => candidate.profileId === profileId);
      recordLocalDiagnostics(sample, measurement, input, result, profile);
    }
    // Never guess a different profile for diagnostics when a tool could not select one.
    if (!profileId || (profileId === LADYBIRD_PROFILE && this.hostRequest === browserRequest)) return;
    const report = this.hostRequest === browserRequest
      ? browserRequest("telemetry.record", sample, { profileId, timeoutMs: 500, recover: false })
      : this.hostRequest("telemetry.record", sample, { profileId });
    void report.catch(() => {});
  }

  getSession(sessionId: string): RuntimeSession {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = { sessionId, profileId: null, profileIds: new Set(), activeTabId: null, configuredTabs: new Map(), createdAt: new Date().toISOString(), guardedHosts: new Set() };
      this.sessions.set(sessionId, session);
    }
    return session;
  }

  async invoke<K extends string>(name: K, args: Record<string, unknown>, sessionId: string): Promise<OperationResult<K>> {
    const tools = await this.legacyToolsPromise;
    const definition = (this.observationOperations as Record<string, BrowserOperation>)[name] ?? tools[name];
    if (!definition) throw new Error(`Legacy operation is unavailable: ${name}`);
    const parsed = parseOperationInput(definition, args ?? {});
    const run = this.runScope.getStore();
    const owner = run?.sessionId === sessionId ? run : this.sessions.get(sessionId);
    const scope = this.operationScope.getStore();
    const context = { ...scope, sessionID: sessionId, agent: "agent-browser-core", urlPolicy: this.urlPolicy, filePolicy: this.filePolicy,
      ...(run?.sessionId === sessionId && run.profileId ? { profileId: run.profileId } : {}),
      ...(scope?.inputMode ?? owner?.inputMode ? { inputMode: scope?.inputMode ?? owner?.inputMode } : {}),
      ...(owner?.cursor === false ? { cursor: false } : {}),
      ...(owner?.guardedHosts.size ? { guardedHosts: owner.guardedHosts } : {}),
      ...(typeof args.frameId === "string" ? { frameId: args.frameId } : nodeFrameId(args.nodeId) ? { frameId: nodeFrameId(args.nodeId) } : {}) };
    if (owner?.profileId === LADYBIRD_PROFILE)
      return noteTelemetryOperationResult(name, parsed, parseOperationResult(name, await this.ladybird.execute(sessionId, name, parsed, context)));
    const checkTab = async (after = false) => {
      if (this.urlPolicy.allowedOrigins?.length === 0 && this.urlPolicy.blockedOrigins?.length === 0) return;
      if (!parsed.tabId || !tools.browser_get_tab || ["browser_claim_tab", "browser_reclaim_tab", "browser_close_tab", "browser_configure"].includes(name)) return;
      if (!after && name === "browser_navigate") { assertNavigationAllowed(z.string().parse(parsed.url), this.urlPolicy); return; }
      const tab = parseLegacyResult(await tools.browser_get_tab.execute({ tabId: parsed.tabId }, context));
      assertNavigationAllowed(z.string().parse(record(tab).url), this.urlPolicy);
    };
    await checkTab();
    const attempts = READ_LEGACY_TOOLS.has(name) ? 2 : 1;
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const value = parseLegacyResult(await definition.execute(parsed, context));
        await checkTab(true);
        return noteTelemetryOperationResult(name, parsed, parseOperationResult(name, value));
      } catch (error) {
        lastError = error;
        if (record(error).retryable === false || stopsBrowserChain(error)) throw noteTelemetryOperationError(name, parsed, error);
        if (attempt + 1 < attempts) { noteTelemetryRetry(); await new Promise((resolve) => setTimeout(resolve, 40)); }
      }
    }
    throw noteTelemetryOperationError(name, parsed, lastError);
  }

  async capabilities() {
    if (!this.capabilityRegistry) {
      const operations = await this.legacyToolsPromise;
      this.capabilityRegistry = createCapabilityRegistry({
        operations: Object.defineProperties({ ...this.observationOperations }, Object.getOwnPropertyDescriptors(operations)),
        invoke: (name, args, context = {}) => this.invoke(name, record(args), context.sessionID ?? context.sessionId ?? context.session_id ?? "opencode"),
      });
    }
    return this.capabilityRegistry;
  }

  async validateCapabilitySteps(steps: Step[]) {
    if (!steps.some(step => step.action === "capability")) return;
    const capabilityRegistry = await this.capabilities();
    for (const step of steps) {
      if (step.action !== "capability") continue;
      if (!step.capability) throw new Error("capability action requires capability");
      if (!capabilityRegistry.has(step.capability))
        throw new BrowserRuntimeError(`Unknown browser capability: ${step.capability}`, { code: "CAPABILITY_NOT_FOUND" });
    }
  }

  spillNetworkBodies(result: unknown, sessionId: string) {
    const output = record(result);
    const source = output.events;
    const events = Array.isArray(source) ? source.map(record) : [];
    for (const event of events) {
      for (const [rawKey, outKey] of [["requestBodyRaw", "requestBody"], ["responseBodyRaw", "responseBody"]] as const) {
        if (typeof event[rawKey] === "string") {
          const artifact = this.artifacts.create({
            sessionId,
            mimeType: "application/json",
            data: event[rawKey],
            label: `network-${outKey}`,
          });
          event[outKey] = { artifact: artifact.uri, mimeType: artifact.mimeType, length: event[rawKey].length };
          delete event[rawKey];
        }
      }
    }
    output.bodyDelivery = "artifact";
    return output;
  }

  async connectedProfiles({ fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && this.profileCache.expiresAt > now) return this.profileCache.profiles;
    const profiles = await listBrowserProfiles({ fresh });
    this.profileCache = { profiles, expiresAt: now + 5000 };
    return profiles;
  }

  async selectProfile(session: RuntimeSession, requested: string | null | undefined) {
    return measureTelemetryStage("profile", () => this.resolveProfile(session, requested));
  }

  private async resolveProfile(session: RuntimeSession, requested: string | null | undefined) {
    const profiles = await this.connectedProfiles();
    if (profiles.length === 0)
      throw new BrowserRuntimeError("No browser profiles are available. Connect a browser extension or configure Ladybird WebDriver and retry.", { code: "NO_BROWSER_PROFILE" });
    const selector = requested ?? session.profileId;
    let profile;
    try {
      profile = selectConnectedProfile(profiles, selector);
    } catch (error) {
      if (selector && record(error).code === "PROFILE_DISCONNECTED") {
        const freshProfiles = await this.connectedProfiles({ fresh: true });
        profile = selectConnectedProfile(freshProfiles, selector);
      } else {
        if (error instanceof Error && !record(error).profiles) Object.assign(error, { profiles: profiles.map(publicProfile) });
        throw error;
      }
    }
    if (session.profileId !== profile.profileId) {
      const managed = profile.profileId === LADYBIRD_PROFILE;
      if (session.profileId && (managed || session.profileId === LADYBIRD_PROFILE)) {
        throw new BrowserRuntimeError("Open a new session to switch between Ladybird and an extension browser.", { code: "PROFILE_SWITCH_REQUIRES_NEW_SESSION" });
      }
      if (managed) assertLadybirdPolicy({ urlPolicy: this.urlPolicy });
      else await this.invoke("browser_select_profile", { profileId: profile.profileId }, session.sessionId);
      session.profileId = profile.profileId;
      session.activeTabId = null;
      this.searchPrefsCache.clear();
    }
    session.profileIds?.add(profile.profileId);
    noteTelemetryProfile(profile.profileId);
    return profile;
  }

  async selectExplicitTab(session: RuntimeSession, tabId: number) {
    if (session.activeTabId !== tabId) {
      const controlled = await this.invoke("browser_get_tab", { tabId }, session.sessionId);
      if (controlled.id !== tabId) throw new BrowserRuntimeError("The selected tab is outside this session.", { code: "TAB_NOT_CONTROLLED" });
      session.activeTabId = tabId;
    }
    return tabId;
  }
  async ensureTab(session: RuntimeSession, tab: NonNullable<RunInput["tab"]> = {}, allowCreate = true) {
    if (tab.mode !== "new") {
      if (tab.tabId) return this.selectExplicitTab(session, tab.tabId);
      if (!session.activeTabId) {
        const selected = await this.invoke("browser_selected_tab", {}, session.sessionId);
        session.activeTabId = selected?.id ?? selected?.tabId ?? null;
      }
      if (session.activeTabId) return session.activeTabId;
    }
    if (!allowCreate) throw new BrowserRuntimeError("No controlled tab selected. Claim the existing site tab before calling its API.", { code: "SITE_TAB_REQUIRED" });
    const { id, tabId } = await this.createTab(session);
    return id ?? tabId;
  }

  async createTab(session: RuntimeSession, params: { reuseUrl?: string; includeReclaimable?: boolean } = {}) {
    const tab = await this.invoke("browser_new_tab", params, session.sessionId);
    session.activeTabId = tab.id ?? tab.tabId;
    return tab;
  }

  /**
   * Instead of opening a duplicate, reuse this session's tab at the exact URL, or pick up one another agent finalized
   * unchanged. Tabs other agents still control are only reported. Nothing is reused while another run in this session
   * is active, so parallel sub-agents never share a tab.
   */
  async reuseTabFor(session: RuntimeSession, url: unknown): Promise<{ tabId?: number; reused?: "session" | "settled"; openElsewhere?: boolean }> {
    if ((session.activeRuns ?? 0) > 1) return {};
    const wanted = URL.parse(String(url))?.href;
    // Ladybird's session listing stores cached URLs and cannot confirm pending navigations.
    if (!wanted || !session.profileId || session.profileId === LADYBIRD_PROFILE) return {};
    const tab = await this.createTab(session, { reuseUrl: wanted });
    return { tabId: tab.id, reused: tab.reusedTab, openElsewhere: tab.openElsewhere };
  }

  pruneApprovals(now = Date.now()) {
    pruneApprovalTokens(this.approvals, now);
  }

  takeApproval(token: string, requestedSessionId?: string | null, caller?: string) {
    const now = Date.now();
    this.pruneApprovals(now);
    const approval = this.approvals.get(token);
    if (!approval) throw invalidApprovalToken(this.approvals, token, now);
    if (approval.claim && ((requestedSessionId && requestedSessionId !== approval.sessionId) || (approval.callerSessionId && approval.callerSessionId !== caller))) {
      throw new BrowserRuntimeError("This approval belongs to another browser session or client session.", { code: "APPROVAL_SESSION_MISMATCH" });
    }
    retireApprovalToken(this.approvals, token, "already_used", now);
    noteTelemetryApproval("granted", [], approval);
    return approval;
  }

  approvalResult(args: RunInput | null, sessionId: string, reasons: string[], claim?: TabClaimApproval, caller?: string) {
    const now = Date.now();
    this.pruneApprovals(now);
    const approvalToken = randomUUID();
    const expiresAt = Math.min(now + this.approvalTtlMs, claim?.expiresAt ?? Infinity);
    this.approvals.set(approvalToken, { sessionId, callerSessionId: caller, request: args ? cloneRequest(args) : null, expiresAt, claim });
    noteTelemetryApproval("requested", reasons, this.approvals.get(approvalToken));
    return {
      ...contractMetadata(),
      ok: false,
      status: "approval_required",
      sessionId,
      approvalToken,
      expiresAt: new Date(expiresAt).toISOString(),
      reasons,
      ...(claim ? { claimTarget: publicClaimTarget(claim) } : {}),
      authorization: authorizationQuestion("browser-action"),
      instruction: claim
        ? "Use existing user approval if it covers claimTarget and the requested actions. Otherwise ask Approve / Disapprove. Resume with browser_run and only approvalToken, or include approvalDecision=decline to cancel."
        : "Ask Approve / Disapprove with the harness question tool. Use browser_run with only approvalToken to approve, or include approvalDecision=decline to cancel.",
    };
  }

  async resolveTarget(step: Pick<Step, "target"> & Partial<Pick<Step, "action">>, tabId: number, prior: PriorResults, sessionId: string, scope: "element" | "frame" = "element"): Promise<ResolvedTarget> {
    let target: ResolvedTarget = step.target ?? {};
    const mutating = step.action !== undefined && !READ_ACTIONS.has(step.action);
    if (target.fromStep) {
      const source = prior.get(target.fromStep);
      if (!source) throw new Error(`No result available for step ${target.fromStep}`);
      const candidates = resultCandidates(source);
      target = { ...target, ...record(selectedCandidate(candidates, target.index, mutating) ?? source) };
    }
    // A document-wide settle uses the frame identity saved with the action.
    // The clicked element can legitimately be replaced by its own handler.
    if (scope === "frame") return { frameId: target.frameId ?? nodeFrameId(target.nodeId ?? target.node_id ?? target.id) };
    // A ref from the read view is located fresh, so a scroll since the read cannot misplace the action.
    if (typeof target.ref === "number") {
      const point = record(await this.invoke("browser_ref_point", { tabId, ref: target.ref }, sessionId));
      target = typeof point.nodeId === "string" ? { ...target, nodeId: point.nodeId } : { ...target, x: Number(point.x), y: Number(point.y) };
    }
    if (target.query) {
      const prefs = await this.searchPreferences(this.getSession(sessionId));
      const search = await this.invoke("browser_page_search", {
        tabId,
        query: target.query, frameId: target.frameId,
        maxResults: Math.max(prefs.maxResults, (target.index ?? 0) + 1, mutating ? 2 : 1),
        detail: prefs.detail,
        mode: prefs.mode,
      }, sessionId);
      const candidates = resultCandidates(search).filter((candidate) => !target.role || candidate.role === target.role);
      const candidate = selectedCandidate(candidates, target.index, mutating);
      if (!candidate) throw Object.assign(new BrowserRuntimeError("No page target matched. Use a new observation or a more specific target.", { code: "TARGET_NOT_FOUND" }),
        { executionState: "not_started" });
      target = { ...target, ...candidate, nodeId: candidate.nodeId == null ? undefined : String(candidate.nodeId), selector: candidate.selector ?? undefined, role: candidate.role ?? undefined };
    }
    if (!target.nodeId) target.nodeId = typeof record(target).node_id === "string" ? String(record(target).node_id) : typeof record(target).id === "string" ? String(record(target).id) : undefined;
    return target;
  }

  async searchPreferences(session: RuntimeSession | null = null) {
    const key = session?.profileId ?? "default";
    const cached = this.searchPrefsCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const defaults = { maxResults: 5, detail: "lean", mode: "auto" };
    try {
      const status = await this.requestHost("semantic.status", {}, session);
      const settings = record(record(status).settings);
      const value = {
        maxResults: typeof settings.agentResultCount === "number" && Number.isInteger(settings.agentResultCount) ? settings.agentResultCount : defaults.maxResults,
        detail: typeof settings.agentResultDetail === "string" && ["lean", "compact", "debug"].includes(settings.agentResultDetail) ? settings.agentResultDetail : defaults.detail,
        mode: typeof settings.strategyPreference === "string" && ["auto", "semantic", "lexical", "deep"].includes(settings.strategyPreference) ? settings.strategyPreference : defaults.mode,
      };
      this.searchPrefsCache.set(key, { value, expiresAt: Date.now() + 5000 });
      return value;
    } catch {
      return defaults;
    }
  }
}
