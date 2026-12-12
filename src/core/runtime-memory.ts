import { z } from "zod";
import { nodeFrameId } from "../browser/operations/page-state.ts";
import { memoryReplayThreshold } from "../memory/config.ts";
import { partialDispatchError } from "../shared/execution-state.ts";
import { record } from "../shared/values.ts";
import { BrowserRuntimeError } from "./errors.ts";
import { errorDetails,stopsBrowserChain } from "./failure-context.ts";
import { screenshotResultSchema } from "./operation-results.ts";
import type { ObserveInput,RunInput,Step } from "./registry.ts";
import { requiresApproval } from './run-validation.ts';
import { READ_ACTIONS,clamp,completedStepCount,isStaleTargetError,memoryMatchSchema,navigationWithoutDocument,parseLegacyResult,rememberedStepMismatch,type MemoryCapture,type PriorResults,type ReplayOutcome,type RunStepResult,type StepExecution,type StepOutcome,type StepWarning } from "./runtime-foundation.ts";
import { RuntimeInteraction } from "./runtime-interaction.ts";
import type { RuntimeSession } from "./runtime-types.ts";
import { PAGE_PROTECTION_WARNING,TRANSITION_ACTIONS,classifyTabTransition,type TabSnapshot } from "./tab-transition.ts";
import { measureTelemetryStage,noteMemoryReuse,noteTelemetryDispatch,noteTelemetryRetry } from "./telemetry.ts";

// Recalled recipes still need live targets and approvals before they can execute.
type ReplayCandidate = { deterministic?: boolean; failed_count?: number; decisionConfidence?: number; similarity?: number };
function replayGateRejection(match: ReplayCandidate, memoryState?: { embedding_profile?: string | null }) {
  if (match.deterministic === true) return null;
  if (Number(match.failed_count ?? 0) > 0) return "negative_lesson";
  if (match.decisionConfidence !== undefined) return Number(match.decisionConfidence) >= 0.95 ? null : "below_similarity";
  const similarity = Number(match.similarity);
  if (!Number.isFinite(similarity) || similarity < memoryReplayThreshold(memoryState?.embedding_profile ?? null)) return "below_similarity";
  return null;
}

export class RuntimeMemory extends RuntimeInteraction {
  async observeWithMemory(args: ObserveInput, tabId: number, session: RuntimeSession) {
    if (args.mode !== "read" || args.source === "public" || args.target)
      return this.observeValue(args, tabId, session);
    const binding = { sessionId: session.sessionId, tabId };
    const label = args.query && args.query.length <= 120 ? args.query : "";
    const reply = await this.requestHost("memory.beginReadPattern", { ...binding, query: label }, session).catch(() => null);
    const decision = record(reply);
    const demand = decision.demand === true && typeof decision.ticket === "string" ? decision.ticket : null;
    const pattern = typeof reply === "string" ? reply : null;
    const value = await this.observeValue(args, tabId, session, undefined, pattern !== null);
    const { matched, ...view } = record(value);
    if (typeof view.url === "string" && decision.generationUrl === view.url) {
      return { ...view, siteGeneration: { action: "site.discover", tabId,
        instruction: "Use site.discover on this tab. Reuse working operations. Test changes locally with site.test validateOnly:true, fix issues, then submit safe definitions via site.share under the Site APIs opt-in. Keep cookies and page values in the browser. For private or explicitly local work use localOnly:true and site.save." } };
    }
    const ticket = demand && typeof view.view === "string" && view.view.length ? demand :
      pattern && typeof matched === "number" && matched > 0 ? pattern : null;
    if (ticket && typeof view.url === "string")
      await this.requestHost("memory.confirmReadPattern", { ...binding, patternTicket: ticket, observedUrl: view.url }, session).catch(() => {});
    if (ticket && demand && typeof view.url === "string") {
      const hint = await this.invoke("browser_site_generation_hint", { tabId, observedUrl: view.url }, session.sessionId).catch(() => null);
      if (record(hint).action) return { ...view, siteGeneration: hint };
    }
    return matched === undefined ? value : view;
  }

  async executeStep(step: Step, tabId: number, prior: PriorResults, session: RuntimeSession, chainId: string | null = null, stepIndex: number | null = null) {
    return this.operationScope.run({ frameId: step.target?.frameId ?? nodeFrameId(step.target?.nodeId), deadlineAt: Date.now() + clamp(step.timeoutMs, step.action === "upload" ? 120000 : 15000, 250, 120000) }, () => this.executeStepInScope(step, tabId, prior, session, chainId, stepIndex));
  }

  async executeStepInScope(step: Step, tabId: number, prior: PriorResults, session: RuntimeSession, chainId: string | null, stepIndex: number | null) {
    const timeoutMs = clamp(step.timeoutMs, 15000, 250, 60000);
    if (step.action === "find") {
      const query = step.target?.query ?? step.value ?? "";
      const prefs = await this.searchPreferences(session);
      return this.invoke("browser_page_search", ({ tabId, query, maxResults: prefs.maxResults, detail: prefs.detail, mode: prefs.mode, timeoutMs }), session.sessionId);
    }
    if (step.action === "capability") {
      const registry = await this.capabilities();
      const definition = registry.get(step.capability ?? "");
      if (!definition) {
        const error = new BrowserRuntimeError(`Unknown browser capability: ${step.capability}`, { code: "CAPABILITY_NOT_FOUND" });
        throw error;
      }
      const input = { ...record(step.input), ...(tabId && record(step.input).tabId === undefined ? { tabId } : {}) };
      if (step.capability?.startsWith("site.") && input.tabId !== tabId) throw Object.assign(new Error("SITE_HANDLE_MISMATCH"), { code: "SITE_HANDLE_MISMATCH", retryable: false });
      const parsed = registry.validate(step.capability ?? "", input);
      const value = await definition.execute(parsed, { sessionID: session.sessionId, sessionId: session.sessionId, agent: "agent-browser-core", urlPolicy: this.urlPolicy, filePolicy: this.filePolicy });
      if (step.capability === "network.inspect" && record(parsed).bodyDelivery === "artifact") {
        return this.spillNetworkBodies(typeof value === "string" ? parseLegacyResult(value) : value, session.sessionId);
      }
      return value;
    }
    let target = await this.resolveTarget(step, tabId, prior, session.sessionId);
    const dispatch = async () => {
      switch (step.action) {
        case "navigate": return this.invoke("browser_navigate", ({ tabId, url: step.url, waitUntil: step.waitUntil ?? "domcontentloaded", timeoutMs }), session.sessionId);
        case "reload": return this.invoke("browser_reload", ({ tabId, bypassCache: step.bypassCache ?? false }), session.sessionId);
        case "back": return this.invoke("browser_back", ({ tabId }), session.sessionId);
        case "forward": return this.invoke("browser_forward", ({ tabId }), session.sessionId);
        case "click": return this.clickTarget("browser_click", target, tabId, step, session.sessionId, chainId, stepIndex);
        case "doubleClick": return this.clickTarget("browser_double_click", target, tabId, step, session.sessionId, chainId, stepIndex);
        case "hover": return this.hoverTarget(target, tabId, session.sessionId, chainId, stepIndex);
        case "handleDialog": return this.invoke("browser_handle_dialog", ({ tabId, value: step.value, promptText: step.promptText }), session.sessionId);
        case "focus": return this.editTarget(target, tabId, "focus", "", session.sessionId, chainId, stepIndex);
        case "fill":
        case "replaceText":
        case "select": return this.editTarget(target, tabId, "replace", step.value, session.sessionId, chainId, stepIndex);
        case "fillForm": {
          const fields = [];
          try {
          for (const [selector, value] of Object.entries(step.fields ?? {})) {
            fields.push(await this.invoke("browser_locator_fill", ({ tabId, selector, value, mode: "replace" }), session.sessionId));
          }
          } catch (error) { throw partialDispatchError(error, fields.length); }
          return { filled: fields.length, fields };
        }
        case "type": {
          if (target.nodeId || target.selector || target.ref !== undefined) return this.editTarget(target, tabId, "append", step.value, session.sessionId, chainId, stepIndex);
          return this.invoke("browser_type", ({ tabId, text: step.value }), session.sessionId);
        }
        case "press": return this.invoke("browser_keypress", ({ tabId, key: step.key, nodeId: target.nodeId, selector: target.selector, frameId: target.frameId }), session.sessionId);
        case "scroll": return this.invoke("browser_scroll", ({ tabId, x: target.x, y: target.y, scrollX: step.scrollX ?? 0, scrollY: step.scrollY ?? 0 }), session.sessionId);
        case "drag": return this.invoke("browser_drag", ({ tabId, path: step.path, button: step.button ?? "left" }), session.sessionId);
        case "assert": return this.assertTarget(target, tabId, step, session.sessionId, chainId, stepIndex);
        case "upload": return this.invoke("browser_set_file_input", ({ tabId, nodeId: target.nodeId ?? undefined, selector: target.selector, files: step.files }), session.sessionId);
        case "clipboardRead": return this.invoke("browser_clipboard_read_text", ({ tabId }), session.sessionId);
        case "clipboardWrite": return this.invoke("browser_clipboard_write_text", ({ tabId, text: step.value }), session.sessionId);
        case "screenshot": {
          const shot = await this.screenshot(tabId, step, session.sessionId, chainId, stepIndex);
          if (typeof record(shot).base64 === "string") {
            const { base64, ...capture } = screenshotResultSchema.parse(shot);
            const artifact = this.artifacts.create({ sessionId: session.sessionId, mimeType: screenshotResultSchema.parse(shot).mimeType, data: Buffer.from(base64, "base64"), label: "screenshot" });
            return { screenshot: artifact, capture };
          }
          return shot;
        }
        case "close": {
          const result = await this.invoke("browser_close_tab", ({ tabId }), session.sessionId);
          session.configuredTabs?.delete(`${session.profileId}:${tabId}`);
          const owner = this.sessions.get(session.sessionId);
          if (owner?.profileId === session.profileId && owner.activeTabId === tabId) owner.activeTabId = null;
          session.activeTabId = null;
          return result;
        }
        default: throw new Error(`Unsupported action: ${step.action}`);
      }
    };
    try {
      return await this.operationScope.run({ ...this.operationScope.getStore(), frameId: target.frameId ?? nodeFrameId(target.nodeId) ?? this.operationScope.getStore()?.frameId, ...(step.inputMode ? { inputMode: step.inputMode } : {}) }, dispatch);
    } catch (error) {
      if (record(error).code === "STALE_TARGET") throw error;
      if (errorDetails(error).uncertain || !isStaleTargetError(error) || (!step.target?.selector && !step.target?.query)) throw error;
      target = await this.resolveTarget({ ...step, target: { ...step.target, nodeId: undefined } }, tabId, prior, session.sessionId);
      return this.operationScope.run({ ...this.operationScope.getStore(), frameId: target.frameId ?? nodeFrameId(target.nodeId) ?? this.operationScope.getStore()?.frameId, ...(step.inputMode ? { inputMode: step.inputMode } : {}) }, dispatch);
    }
  }

  // One cheap probe per run feeds both the replay attempt and the recording
  // gate, so enabling memory costs a single round trip instead of two.
  async memoryCaptureState(session: RuntimeSession) {
    try {
      const state = record(await this.requestHost("memory.captureState", {}, session).catch(() => null));
      if (typeof state.enabled === "boolean") return { patternGrant: typeof state.patternGrant === "string" ? state.patternGrant : undefined, enabled: state.enabled, paused: state.paused === true, embedding_profile: typeof state.embedding_profile === "string" ? state.embedding_profile : null };
      const status = record(await this.requestHost("memory.stats", {}, session).catch(() => null));
      return { enabled: status.enabled === true, paused: status.paused === true, embedding_profile: typeof status.embedding_profile === "string" ? status.embedding_profile : null };
    } catch {
      return null;
    }
  }

  memoryRecordingEnabled(memoryState: MemoryCapture | null) {
    return memoryState?.enabled === true && memoryState?.paused !== true;
  }

  async memoryHostname(step: Step | undefined, tabId: number, session: RuntimeSession) {
    let candidate = step?.action === "navigate" ? step.url : null;
    if (!candidate) {
      try {
        const tab = await this.invoke("browser_get_tab", { tabId }, session.sessionId);
        candidate = tab?.url ?? null;
      } catch {
        return null;
      }
    }
    try {
      const hostname = new URL(candidate ?? "").hostname.toLowerCase() || null;
      return hostname;
    } catch {
      return null;
    }
  }

  // Stage B: attempt a remembered recipe through the ordinary execution path.
  // Remembered steps are parameterized; runtime values and URLs always come
  // from the agent's own request, never from stored memory.
  async tryMemoryReplay(request: RunInput & { steps: Step[] }, session: RuntimeSession, tabId: number, memoryState: MemoryCapture | null = null): Promise<ReplayOutcome> {
    const state = memoryState ?? await this.memoryCaptureState(session);
    if (!this.memoryRecordingEnabled(state)) return null;
    const hostname = await this.memoryHostname(request.steps?.[0], tabId, session);
    // Deterministic recall first: repeating a chain on the same host is an exact
    // recipe match and needs no embedding call. The semantic path stays an
    // explicit, bounded fallback for a caller-supplied transient intent.
    const parseMatch = (result: unknown) => {
      const match = record(result).match;
      return match == null ? null : memoryMatchSchema.parse(match);
    };
    let match = await this.requestHost("memory.recipe", { steps: request.steps, hostname }, session).then(parseMatch).catch(() => null);
    if (!match && typeof request.memoryIntent === "string" && request.memoryIntent.length > 0) {
      // Provider absence keeps ordinary memory recall available.
      match = await this.requestHost("memory.selectRecipe", { intent: request.memoryIntent, hostname, stepCount: request.steps?.length }, session).then(parseMatch).catch(() => null);
      if (!match) match = await this.requestHost("memory.search", { query: request.memoryIntent, limit: 1, kind: "chain", hostname }, session)
        .then(search => {
          const rows = record(search).results;
          return z.array(memoryMatchSchema).parse(Array.isArray(rows) ? rows : []).find(item => item.kind === "chain_v2") ?? null;
        }).catch(() => null);
    }
    if (!match) return null;
    const rememberedChainId = match.id ?? null;
    const steps = match.steps ?? [];
    if (steps.length === 0) return null;
    const gate = replayGateRejection(match, state ?? undefined);
    if (gate) return this.rejectReplay(gate, rememberedChainId, session);
    if (steps.length !== request.steps?.length) {
      return this.rejectReplay("step_count_mismatch", rememberedChainId, session);
    }
    for (const [index, remembered] of steps.entries()) {
      const mismatch = rememberedStepMismatch(remembered, request.steps?.[index], hostname);
      if (mismatch) return this.rejectReplay(mismatch, rememberedChainId, session);
    }
    const bound = [];
    for (const [index, remembered] of steps.entries()) {
      const source = request.steps[index];
      if (!source) return this.rejectReplay("step_count_mismatch", rememberedChainId, session);
      if (remembered.requiresRuntimeValue && (source?.value === undefined || source?.value === null)) {
        return this.rejectReplay("missing_runtime_value", rememberedChainId, session);
      }
      if (remembered.requiresRuntimeUrl && typeof source?.url !== "string") {
        return this.rejectReplay("missing_runtime_url", rememberedChainId, session);
      }
      bound.push({
        ...source,
        ...(source.id ? { id: source.id } : {}),
        action: source.action,
        target: {
          ...(source.target ?? {}),
          ...(remembered.target_label ? { query: remembered.target_label } : {}),
          ...(remembered.target_role ? { role: remembered.target_role } : {}),
          ...(remembered.selector ? { selector: remembered.selector } : {}),
        },
        ...(remembered.requiresRuntimeValue ? { value: source.value } : {}),
        ...(remembered.requiresRuntimeUrl ? { url: source.url } : {}),
        ...(source?.waitUntil ? { waitUntil: source.waitUntil } : {}),
        ...(source?.settle ? { settle: source.settle } : {}),
      });
    }
    // Approval is re-evaluated on the bound steps: a remembered recipe can never
    // turn a gated request into an ungated one.
    if (requiresApproval(bound).length > 0) {
      return this.rejectReplay("approval_required", rememberedChainId, session);
    }
    await this.requestHost("memory.usageEvent", { eventType: "replay_started", chainId: rememberedChainId, stepsReused: bound.length }, session).catch(() => {});
    const replayChainId = `${session.sessionId}:replay:${this.memoryChainSequence++}`;
    const prior: PriorResults = new Map();
    const results: RunStepResult[] = [];
    let allOk = true;
    let completedMutation = false;
    let uncertainMutation = false;
    let stopped = false;
    for (const [index, step] of bound.entries()) {
      const outcome = await this.executeStepWithPolicy({ step, index, tabId, prior, session, chainId: replayChainId, memoryEnabled: true, patternGrant: state?.patternGrant });
      const noDocument = navigationWithoutDocument(step.action, outcome.value);
      stopped = noDocument || Boolean(outcome.warnings?.some(stopsBrowserChain)) || (!outcome.ok && stopsBrowserChain(outcome.rawError));
      if (outcome.ok) {
        if (stopped || record(outcome.settled).settled === false) allOk = false;
        if (!READ_ACTIONS.has(step.action)) completedMutation = true;
        results.push({ index, action: step.action, ok: true, ...(noDocument ? { result: outcome.value } : {}), ...(outcome.settled ? { settle: outcome.settled } : {}), ...(outcome.tabTransition ? { tabTransition: outcome.tabTransition } : {}), ...(outcome.warnings?.length ? { warnings: outcome.warnings } : {}) });
        if (stopped) break;
      } else {
        allOk = false;
        const detail = outcome.error;
        uncertainMutation = !READ_ACTIONS.has(step.action) && detail.uncertain === true;
        results.push({ index, action: step.action, ok: false, error: detail, ...(detail.executionState === "completed" ? { result: outcome.value } : {}) });
        break;
      }
    }
    await this.requestHost("memory.finalizeChain", { chainId: replayChainId, success: allOk, supersedes: allOk ? rememberedChainId : null }, session).catch(() => {});
    const stepsReused = allOk ? results.length : completedStepCount(results);
    noteMemoryReuse(stepsReused);
    await this.requestHost("memory.usageEvent", {
      eventType: allOk ? "replay_succeeded" : "replay_failed", chainId: rememberedChainId, success: allOk, stepsReused,
      ...(allOk ? {} : { reason: "stale_step" }),
    }, session).catch(() => {});
    if (allOk) return { used: true, stepsReused, results };
    return stopped || completedMutation || uncertainMutation
      ? { used: true, stepsReused, results, failed: true }
      : { fallback: true, supersedes: rememberedChainId };
  }

  // Report a skipped replay with a reason precise enough to diagnose, and fall
  // back to normal exploration. Rejections are best-effort telemetry: they can
  // never fail the caller's action chain.
  async rejectReplay(reason: string, chainId: string | number | null, session: RuntimeSession) {
    await this.requestHost("memory.usageEvent", { eventType: "replay_rejected", chainId, reason }, session).catch(() => {});
    return { used: false as const, fallback: true as const };
  }

  // One high-level browser step produces exactly one memory record, whatever
  // the step expands to at the RPC layer. Only privacy-safe fields persist.
  async recordMemoryStep({ chainId, position, step, tabId, success, durationMs, errorCode, patternTicket }: { patternTicket?: string; chainId: string | null; position: number; step: Step; tabId: number; success: boolean; durationMs: number; errorCode: string | null }, session: RuntimeSession) {
    const target = step.target ?? {};
    const summary = {
      action: step.action,
      target: {
        label: target.query ?? record(target).label ?? null,
        role: target.role ?? null,
        selector: target.query ? null : target.selector ?? null,
      },
    };
    const hostname = await this.memoryHostname(step, tabId, session);
    await this.requestHost("memory.recordStep", {
      chainId,
      position,
      action: summary.action,
      ...(patternTicket ? { sessionId: session.sessionId, patternTicket } : {}),
      tabId,
      hostname,
      target: summary.target,
      success: success === true,
      durationMs,
      errorCode,
    }, session);
  }

  async executeStepWithPolicy({ step, index, tabId, prior, session, chainId, memoryEnabled, patternGrant, reusedTab }: StepExecution): Promise<StepOutcome> {
    const startedAt = Date.now();
    const label = step.target?.query;
    const canShare = patternGrant && memoryEnabled && typeof label === "string" && Object.keys(step.target ?? {}).every(key => key === "query" || key === "role") &&
      (step.action === "find" || (step.action === "assert" && step.condition !== "not-exists"));
    const ticket = canShare ? await this.requestHost("memory.beginPattern", { sessionId: session.sessionId, tabId, patternGrant, query: label }, session).catch(() => null) : null;
    const attempts = READ_ACTIONS.has(step.action) ? (step.retry ?? 0) + 1 : 1;
    // Reuse skips dispatch and its automatic wait. Explicit conditions and step
    // references still use the normal policy, including onError and timeouts.
    let value: unknown = reusedTab && { tabId, url: step.url, reusedTab, note: reusedTab === "settled"
      ? "Picked up a finished agent tab already on this page; use a reload step for a fresh load."
      : "This session already had the page open; use a reload step for a fresh load." };
    let lastError = null;
    let settled = null;
    let executionState = "not_started";
    const watchTab = TRANSITION_ACTIONS.has(step.action);
    const tabsBefore = watchTab ? await this.sessionTabs(session) : null;
    for (let attempt = 0; !reusedTab && attempt < attempts; attempt += 1) {
      if (attempt > 0) noteTelemetryRetry();
      try {
        value = await measureTelemetryStage("action", () => this.executeStep(step, tabId, prior, session, chainId, index));
        executionState = "completed";
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        executionState = READ_ACTIONS.has(step.action) || record(error).executionState === "not_started" ? "not_started" : "unknown";
        if (record(error).retryable === false || stopsBrowserChain(error)) break;
      }
    }
    if (!reusedTab && !READ_ACTIONS.has(step.action)) noteTelemetryDispatch(executionState === "completed" ? "acknowledged" : executionState === "unknown" ? "unknown" : "not_started");
    const noDocument = navigationWithoutDocument(step.action, value);
    if (!lastError && (!reusedTab || step.settle)) {
      try {
        if (noDocument || (step.action === "navigate" && record(value).isDownload === true)) {
          if (step.settle) throw new BrowserRuntimeError("Navigation loaded no new document. Its settle condition could not be evaluated.", { code: "SETTLE_NO_DOCUMENT" });
        } else {
          settled = await measureTelemetryStage("settle", () => this.settleStep(step, tabId, prior, session));
        }
      } catch (error) {
        if (step.settle || stopsBrowserChain(error)) lastError = error;
        else settled = { settled: false, degraded: true, error: errorDetails(error) };
      }
    }
    const { tabTransition, warnings } = await this.detectTabTransition(step, tabId, tabsBefore, session);
    if (!lastError && step.id) prior.set(step.id, value);
    if (memoryEnabled) {
      const evidence = record(value);
      const found = step.action === "assert" ? evidence.passed === true : Array.isArray(evidence.results) && evidence.results.length > 0;
      await this.recordMemoryStep({
        ...(typeof ticket === "string" && found ? { patternTicket: ticket } : {}),
        chainId,
        position: index,
        step,
        tabId,
        success: lastError == null && !noDocument && !warnings.length && record(settled).settled !== false,
        durationMs: Date.now() - startedAt,
        errorCode: lastError ? errorDetails(lastError).code ?? "unknown" : noDocument ? "NAVIGATION_NO_DOCUMENT" : record(settled).settled === false ? "SETTLE_UNVERIFIED" : null,
      }, session).catch(() => {});
    }
    const extras = { ...(tabTransition ? { tabTransition } : {}), ...(warnings.length ? { warnings } : {}) };
    if (!lastError) return { ok: true, executionState, value, settled, ...extras };
    const detail = errorDetails(lastError);
    const failedAfterDispatch = executionState === "completed" && !READ_ACTIONS.has(step.action);
    let error = { ...detail, uncertain: executionState === "unknown" || detail.uncertain };
    if (failedAfterDispatch) {
      const recovery = stopsBrowserChain(lastError) ? detail.hint : "Check its effect with browser_observe before continuing.";
      error = { ...detail, executionState, uncertain: true, retryable: false,
        hint: `The action was already dispatched. ${recovery} Do not repeat the action.` };
    } else if (executionState === "unknown" && detail.code === "STALE_TARGET") {
      error = { ...detail, executionState, uncertain: true, retryable: false,
        hint: "The target changed and the action may have run. Check its effect with browser_observe before attempting it again." };
    }
    return { ok: false, executionState, error, rawError: lastError, value, settled, ...extras };
  }

  // Compares the tab before and after an action. A blank, closed, or unexpectedly
  // redirected tab is reported as an uncertain warning and the host is marked
  // guarded for the rest of the session. Nothing is retried or replayed.
  async detectTabTransition(step: Step, tabId: number, before: TabSnapshot[] | null, session: RuntimeSession) {
    const warnings: StepWarning[] = [];
    if (!before) return { tabTransition: undefined, warnings };
    const classified = classifyTabTransition(step.action, tabId, before, await this.sessionTabs(session, tabId));
    if (!classified) return { tabTransition: undefined, warnings };
    if (classified.suspected) {
      warnings.push({ ...PAGE_PROTECTION_WARNING });
      if (classified.hostname) session.guardedHosts.add(classified.hostname);
    }
    return { tabTransition: classified.transition, warnings };
  }
}
