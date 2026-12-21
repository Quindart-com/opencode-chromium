import { browserRequest,closeBrowserClients } from "../browser/client.ts";
import { siteWriteScope, type SiteWritePlan } from "../browser/site-page-write.ts";
import { LADYBIRD_PROFILE,unsupportedLadybird } from "../browser/ladybird/config.ts";
import { record } from "../shared/values.ts";
import { prepareTabClaim,type TabClaimApproval } from "./claim-approval.ts";
import { cleanupSessionEnvironment } from "./environment-cleanup.ts";
import { BrowserRuntimeError } from "./errors.ts";
import { shouldReobservePage,stopsBrowserChain } from "./failure-context.ts";
import { summarizeAccessibilitySnapshot } from './observation-projection.ts';
import { publicProfile,implicitBrowserProfile } from "./profiles.ts";
import { fullToolInput } from "./schema-adapters.ts";
import type { FinalizeInput,MemoryQueryInput,MemorySearchInput,MemoryStatusInput,ObserveInput,RunInput,SessionInput,Step } from "./registry.ts";
import { requiresApproval,siteWriteStep,validateSteps } from './run-validation.ts';
import { READ_ACTIONS,callerSessionId,clamp,completedStepCount,contextSessionId,navigationWithoutDocument,summarizeStepResult,type RunStepResult,type StepOutcome } from "./runtime-foundation.ts";
import { RuntimeMemory } from "./runtime-memory.ts";
import type { RuntimeOptions,RuntimeSession } from "./runtime-types.ts";
import { noteTabUse } from "./telemetry.ts";
import type { BrowserContext } from "./tool-definition.ts";
import { responseMetadata as contractMetadata } from "./versions.ts";

function stepExtras(outcome: StepOutcome) {
  return { ...(outcome.tabTransition ? { tabTransition: outcome.tabTransition } : {}), ...(outcome.warnings?.length ? { warnings: outcome.warnings } : {}) };
}

const siteStep = (step: Step) => step.action === "capability" && step.capability?.startsWith("site.");

function selectResults(results: RunStepResult[], mode: RunInput["returnMode"]) {
  if (mode === "all") return results;
  return (mode ?? "last") === "last" ? results.slice(-1) : results.map(summarizeStepResult);
}

const UNKNOWN_POST_ACTION_STATE = ". Post-action state is unknown. Check with browser_observe.";
const SKIPPED_POST_OBSERVATION = ". Post-observation skipped because navigation loaded no new document.";
const DEFAULT_SETTLE_RESULT = JSON.stringify({ condition: "dom-quiet", settled: true });

// Every response is re-read by the model for the rest of the conversation, so step results
// drop fields that carry no news: an unnamed id, an unchanged tab, a normal settle.
function leanStepResult(item: RunStepResult) {
  const { id, tabTransition, settle, ...rest } = item;
  return { ...rest, ...(id ? { id } : {}), ...(tabTransition && tabTransition.kind !== "none" ? { tabTransition } : {}),
    ...(settle && JSON.stringify(settle) !== DEFAULT_SETTLE_RESULT ? { settle } : {}) };
}

export class AgentBrowserRuntime extends RuntimeMemory {
  private readonly siteApprovals = new WeakMap<object, SiteWritePlan>();

  async run(args: RunInput, context: BrowserContext = {}) {
    let request = { ...args, steps: args.steps ?? [] };
    let sessionId = contextSessionId(args, context);
    let approved = false;
    let sitePlan: SiteWritePlan | undefined;
    try {
      if (args.approvalToken !== undefined) {
        const extraKeys = Object.keys(args).filter((key) => !["approvalToken", "approvalDecision", "sessionId"].includes(key) && record(args)[key] !== undefined);
        if (extraKeys.length > 0) throw new Error("An approval follow-up must contain only approvalToken and an optional decline decision");
        const pending = this.approvals.get(args.approvalToken);
        sitePlan = pending && this.siteApprovals.get(pending);
        if (pending && sitePlan && ((args.sessionId && args.sessionId !== pending.sessionId) ||
            pending.callerSessionId !== callerSessionId(context)))
          throw new BrowserRuntimeError("This approval belongs to another browser session or client session.", { code: "APPROVAL_SESSION_MISMATCH" });
        const stored = this.takeApproval(args.approvalToken, args.sessionId, callerSessionId(context));
        sessionId = stored.sessionId;
        if (args.approvalDecision === "decline") {
          if (stored.claim) {
            const { profileId, tab, claimToken } = stored.claim;
            await this.hostRequest("declineTabClaim", { profile_id: profileId, session_id: sessionId, tabId: tab.id, claimToken }, { profileId }).catch(() => {});
          }
          return { ...contractMetadata(), ok: false, status: "approval_declined", sessionId };
        }
        if (stored.claim) {
          const claim = stored.claim, session = this.getSession(sessionId);
          const claimed = { ...session, profileId: claim.profileId, activeTabId: claim.tab.id };
          const result = await this.runScope.run(claimed, async () => {
            const tab = await this.commitTabClaim(session, claim, stored.expiresAt);
            if (!stored.request) return { ...contractMetadata(), ok: true, status: "ready", sessionId, profileId: claim.profileId, activeTabId: tab.id, environment: session.environment ?? {}, result: tab };
            return this.runRequest({ ...stored.request, steps: stored.request.steps ?? [] }, sessionId, true, context, claimed);
          });
          return this.finishRead(result, stored.request?.tab?.finalize, context);
        }
        if (!stored.request) throw new Error("Approval requires a browser action");
        request = { ...stored.request, steps: stored.request.steps ?? [] };
        approved = true;
      } else if (args.approvalDecision) {
        throw new Error("An approval decision requires approvalToken");
      }
      validateSteps(request.steps);
      await this.validateCapabilitySteps(request.steps);
      if (request.tab?.mode === "new" && request.steps.some(siteStep))
        throw new BrowserRuntimeError("Site APIs require an existing tab. Use the current controlled tab or request a claim.", { code: "SITE_TAB_REQUIRED" });
      const reasons = requiresApproval(request.steps);
      const siteWrite = request.steps.some(siteWriteStep);
      if ((request.tab?.finalize || request.tab?.mode === "reclaim") &&
          (request.postObserve || request.steps.some(step => step.action !== "capability" || step.capability !== "site.call")))
        throw Error("Reclaim and inline finalization require only site.call steps");
      if (!sitePlan && (request.tab?.mode === "claim" || request.tab?.mode === "reclaim")) {
        const { tabId } = request.tab;
        if (!tabId) throw new Error("Claim or reclaim requires tab.tabId");
        if (request.steps.some(step => step.action === "capability" && record(step.input).tabId !== undefined && record(step.input).tabId !== tabId)) {
          throw new Error("A claim action chain must target the selected tab");
        }
        const profile = await this.selectProfile(this.getSession(sessionId), request.profile);
        if (request.tab.mode === "claim") {
          const claim = await prepareTabClaim(this.hostRequest, profile, sessionId, tabId, this.urlPolicy);
          return this.approvalResult(request, sessionId, ["claim existing tab", ...(siteWrite ? [] : reasons)], claim, callerSessionId(context));
        }
        await this.reclaim(this.getSession(sessionId), profile.profileId, tabId);
        noteTabUse("tab_reclaim");
        request.profile = profile.profileId;
      }
      if (reasons.length > 0 && !approved && !siteWrite) return this.approvalResult(request, sessionId, reasons);
      const result = await this.runRequest(request, sessionId, approved, context, undefined, sitePlan);
      return this.finishRead(result, request.tab?.finalize, context);
    } catch (error) {
      return this.failure(sessionId, error);
    }
  }

  private async finishRead<T extends { ok: boolean; sessionId: string }>(result: T, finish: boolean | undefined, context: BrowserContext) {
    // A retry, concurrent run or artifact read still needs this session.
    if (!finish || !result.ok || record(result).truncated || this.sessions.get(result.sessionId)?.activeRuns) return result;
    const cleanup = await this.finalize({ sessionId: result.sessionId }, context);
    return cleanup.ok ? { ...result, finalized: true } : { ...result, finalized: false, cleanup };
  }

  private async reclaim(session: RuntimeSession, profileId: string, tabId: number) {
    if (profileId === LADYBIRD_PROFILE) throw unsupportedLadybird("reclaiming finalized tabs");
    const tab = await this.invoke("browser_reclaim_tab", { tabId, profileId }, session.sessionId);
    session.activeTabId = tabId;
    return tab;
  }

  private async commitTabClaim(session: RuntimeSession, claim: TabClaimApproval, expiresAt: number) {
    if (session.profileId !== claim.profileId) throw new BrowserRuntimeError("The selected profile changed. Request approval in the intended profile.", { code: "TAB_CLAIM_PROFILE_MISMATCH" });
    if (Date.now() >= expiresAt) throw new BrowserRuntimeError("The tab approval expired. Request it again.", { code: "APPROVAL_TOKEN_INVALID", details: { reason: "expired" } });
    const deadlineAt = Math.min(expiresAt, Date.now() + 10000);
    const result = await this.operationScope.run({ deadlineAt }, () =>
      this.invoke("browser_claim_tab", { profileId: claim.profileId, tabId: claim.tab.id, claimToken: claim.claimToken }, session.sessionId));
    if (result.id !== claim.tab.id) throw new BrowserRuntimeError("The browser returned a different tab after claiming.", { code: "TAB_CLAIM_CHANGED" });
    if (session.profileId === claim.profileId) session.activeTabId = result.id;
    return result;
  }

  private async runRequest(request: RunInput & { steps: Step[] }, sessionId: string, approved: boolean, context: BrowserContext, claimedSession?: RuntimeSession, sitePlan?: SiteWritePlan) {
    const owner = this.getSession(sessionId);
    const { deadlineAt } = context;
    const run = async (session: RuntimeSession) => {
      // A new tab whose first step opens a page an agent tab already shows reuses that tab and skips the
      // navigation, keeping its state. An explicit reload step still refreshes it.
      const first = request.steps[0];
      const reuse = !claimedSession && request.tab?.mode === "new" && first?.action === "navigate"
        ? await this.reuseTabFor(session, first.url) : undefined;
      const reused = reuse?.reused;
      if (reused) noteTabUse(reused === "session" ? "tab_reuse" : "tab_pickup");
      const openElsewhere = reuse?.openElsewhere ? { note: "Another agent still controls this page, so this run opened its own tab. That agent can finalize the tab to let others pick it up." } : undefined;
      const hasSiteStep = request.steps.some(siteStep);
      const tabId = claimedSession?.activeTabId ?? reuse?.tabId ?? await this.ensureTab(session, request.tab, !hasSiteStep);
      if (hasSiteStep && request.steps.some(step => siteStep(step) && record(step.input).tabId !== undefined && record(step.input).tabId !== tabId))
        throw new BrowserRuntimeError("All Site API steps must target the same controlled tab.", { code: "SITE_HANDLE_MISMATCH" });
      if (!claimedSession && owner.profileId === session.profileId) owner.activeTabId = tabId;
      if (first && siteWriteStep(first)) {
        const gate: { apply?: true; plan?: SiteWritePlan } = sitePlan ? { apply: true, plan: sitePlan } : {};
        const until = Math.min(deadlineAt ?? Infinity, Date.now() + clamp(first.timeoutMs, sitePlan ? 120000 : 15000, 250, 120000));
        const value = await siteWriteScope.run(gate, () => this.operationScope.run({ deadlineAt: until }, () =>
          this.invoke("browser_site_call", { ...record(first.input), tabId }, sessionId)))
          .finally(() => this.invoke("browser_turn_end", {}, sessionId).catch(() => {}));
        const plan = gate.plan;
        if (!plan) throw new BrowserRuntimeError("The page changed before the write plan could be prepared.", { code: "SITE_PAGE_CHANGED" });
        if (!sitePlan && plan.preview.includes("ready")) {
          const pinned = { ...request, profile: session.profileId ?? request.profile, tab: { ...request.tab, mode: "current" as const, tabId } };
          const pause = this.approvalResult(pinned, sessionId, requiresApproval(request.steps), undefined, callerSessionId(context));
          this.siteApprovals.set(this.approvals.get(pause.approvalToken)!, structuredClone(plan));
          return { ...pause, sitePlan: { site: plan.site, tabId, profileId: session.profileId, revision: plan.revision, name: plan.operation.name,
            write: plan.operation.write, rows: plan.operation.rows, columns: plan.operation.columns,
            changes: plan.changes.map((change, index) => ({ ...change, status: plan.preview[index] })) } };
        }
        const result = record(value);
        const complete = result.complete === true;
        const observation = request.postObserve && complete && sitePlan
          ? await this.observeAfterRun(request.postObserve, tabId, session, true, deadlineAt) : undefined;
        const ok = complete && !observation?.failed;
        return this.compact({ ok, status: ok ? "completed" : "partial", sessionId, profileId: session.profileId, tabId,
          results: [{ index: 0, action: first.action, ok, result: sitePlan ? value : { ...result, status: complete ? "verified" : "partial" } }],
          ...(observation?.value === undefined ? {} : { observation: observation.value }) },
          sessionId, clamp(request.maxChars, 5000, 512, 20000), "run");
      }
      let correctiveCandidate: number | null = null;
      // Site capabilities use live consent and receipts. A learned page recipe
      // cannot stand in for their results or replay a proposal.
      const memoryRequested = !reused && request.memoryMode !== "off" && !hasSiteStep;
      const memoryState = memoryRequested ? await this.memoryCaptureState(session) : null;
      if (memoryRequested && (request.steps?.length ?? 0) > 0 && !approved) {
        const replay = await this.tryMemoryReplay(request, session, tabId, memoryState);
        if (replay?.used) {
          await this.invoke("browser_turn_end", {}, sessionId).catch(() => {});
          const completedMutation = replay.results.every(item => item.ok) && replay.results.some(item => !READ_ACTIONS.has(item.action));
          const observed = !replay.failed && request.postObserve && session.activeTabId
            ? await this.observeAfterRun(request.postObserve, session.activeTabId, session, completedMutation, deadlineAt)
            : undefined;
          const failed = replay.failed === true || observed?.failed === true;
          const noDocument = replay.results.some(item => navigationWithoutDocument(item.action, item.result));
          const summary = noDocument
            ? request.postObserve ? "Stopped replay" + SKIPPED_POST_OBSERVATION : "Stopped after navigation loaded no new document"
            : replay.failed === true
              ? `Stopped after ${replay.stepsReused} remembered steps to avoid repeating a mutation with uncertain state`
              : `Replayed ${replay.stepsReused} remembered steps`;
          return this.compact({
            ok: !failed,
            status: failed ? "partial" : "memory_replay",
            sessionId,
            profileId: session.profileId,
            tabId: session.activeTabId,
            memory: { used: true, stepsReused: replay.stepsReused, fallback: false },
            ...(openElsewhere ? { openElsewhere } : {}),
            summary: summary + (observed?.stateUnknown ? UNKNOWN_POST_ACTION_STATE : ""),
            results: selectResults(replay.results, request.returnMode),
            ...(replay.results.some(item => item.warnings?.length) ? { warnings: replay.results.flatMap(item => item.warnings ?? []).slice(0, 1) } : {}),
            ...(observed?.value !== undefined ? { observation: observed.value } : {}),
          }, sessionId, clamp(request.maxChars, 4096, 512, 20000), "run");
        }
        correctiveCandidate = replay && !replay.used ? replay.supersedes ?? null : null;
      }
      const prior = new Map();
      const results: RunStepResult[] = [];
      let failed = false;
      let stopped = false;
      const chainId = `${session.sessionId}:${this.memoryChainSequence++}`;
      const memoryEnabled = memoryRequested && this.memoryRecordingEnabled(memoryState);
      try {
        for (const [index, step] of request.steps.entries()) {
          const outcome = await this.executeStepWithPolicy({ step, index, tabId, prior, session, chainId, memoryEnabled, patternGrant: memoryState?.patternGrant, reusedTab: index === 0 ? reused : undefined });
          stopped = navigationWithoutDocument(step.action, outcome.value) || Boolean(outcome.warnings?.some(stopsBrowserChain)) || (!outcome.ok && stopsBrowserChain(outcome.rawError));
          if (!outcome.ok) {
            failed = true;
            const detail = outcome.error;
            let observation;
            // Re-reading the page is only worth its bytes when the action may have
            // had an effect and the outcome is genuinely unknown.
            const mayHaveActed = shouldReobservePage({ uncertain: detail.uncertain, readOnly: READ_ACTIONS.has(step.action), hasTarget: Boolean(step.target) });
            if (!stopped && mayHaveActed && session.activeTabId) {
              observation = await this.observeValue({ mode: "inspect", target: step.target, detail: "lean", limit: 5 }, tabId, session).catch(() => undefined);
            }
            results.push({ index, id: step.id ?? null, action: step.action, ok: false, error: detail,
              ...(detail.executionState === "completed" ? { result: outcome.value } : {}), ...(observation ? { observation } : {}), ...stepExtras(outcome) });
            if (stopped || detail.uncertain || step.onError !== "continue") { stopped ||= detail.uncertain; break; }
            continue;
          }
          results.push({ index, id: step.id ?? null, action: step.action, ok: true, result: outcome.value, ...(outcome.settled ? { settle: outcome.settled } : {}), ...stepExtras(outcome) });
          if (stopped) { failed ||= index + 1 < request.steps.length; break; }
        }
      } finally {
        if (memoryEnabled) {
          const verified = !failed && !stopped && results.every(item => record(item.settle).settled !== false);
          await this.requestHost("memory.finalizeChain", { chainId, success: verified, supersedes: verified ? correctiveCandidate : null }, session).catch(() => {});
        }
        await this.invoke("browser_turn_end", {}, sessionId).catch(() => {});
      }
      let postObservation;
      let stateUnknown = results.some(item => !item.ok && item.error?.executionState === "completed");
      const skippedPostObservation = request.postObserve && results.some(item => navigationWithoutDocument(item.action, item.result));
      if (skippedPostObservation) failed = true;
      if (!stopped && request.postObserve && session.activeTabId) {
        const completedMutation = !failed && results.some(item => item.ok && !READ_ACTIONS.has(item.action));
        const observed = await this.observeAfterRun(request.postObserve, session.activeTabId, session, completedMutation, deadlineAt);
        postObservation = observed.value;
        stateUnknown ||= observed.stateUnknown;
        failed ||= observed.failed;
      } else if (!stopped && session.activeTabId && request.steps.some(step => !siteStep(step) && !READ_ACTIONS.has(step.action)) && await this.isGuardedTab(session.activeTabId, session)) {
        // On a guarded host the agent gets the script-free change summary for free,
        // so it never needs a screenshot to see what its action did.
        postObservation = await this.readView(session.activeTabId, session, {}).catch(() => undefined);
      }
      const authorization = results.map(result => record(result.error).authorization).find(Boolean);
      const warnings = results.flatMap(result => result.warnings ?? []);
      const unknownDispatch = results.some(result => !READ_ACTIONS.has(result.action) && result.error?.executionState === "unknown");
      return this.compact({
        ok: !failed,
        status: record(authorization).required === true ? "authorization_required" : failed ? "partial" : "completed",
        sessionId,
        profileId: session.profileId,
        tabId: session.activeTabId,
        summary: `${completedStepCount(results)}/${request.steps.length} actions ${unknownDispatch ? "confirmed" : "completed"}` +
          (skippedPostObservation ? SKIPPED_POST_OBSERVATION : "") + (stateUnknown || unknownDispatch ? UNKNOWN_POST_ACTION_STATE : ""),
        results: selectResults(results, request.returnMode).map(leanStepResult),
        ...(warnings.length ? { warnings: [...new Map(warnings.map(warning => [warning.code, warning])).values()] } : {}),
        ...(authorization ? { authorization } : {}),
        ...(openElsewhere ? { openElsewhere } : {}),
        ...(postObservation !== undefined ? { observation: postObservation } : {}),
      }, sessionId, clamp(request.maxChars, request.tab?.finalize ? 20000 : 4096, 512, 20000), "run");
    };
    // Count every chain on the shared session, including approved claims. Keep the
    // selected profile and tab stable through dispatch, replay and post-observation.
    owner.activeRuns = (owner.activeRuns ?? 0) + 1;
    try {
      const selection = claimedSession ?? owner;
      const profile = claimedSession ? null : await this.selectProfile(owner, request.profile);
      if (request.inputMode) selection.inputMode = request.inputMode;
      if (request.cursor !== undefined) selection.cursor = request.cursor;
      if (claimedSession) return await run(claimedSession);
      const profileId = profile?.profileId ?? owner.profileId;
      const session = { ...owner, profileId, activeTabId: owner.profileId === profileId ? owner.activeTabId : null };
      return await this.runScope.run(session, () => run(session));
    } finally { owner.activeRuns -= 1; }
  }

  async observe(args: ObserveInput, context: BrowserContext = {}) {
    const sessionId = contextSessionId(args, context);
    try {
      if (args.mode === "capabilities") {
        if (args.pack === "schema")
          return this.compact({ ok: true, status: "capabilities", sessionId, result: fullToolInput(args.query) }, sessionId, 4000, "tool-schema");
        const registry = await this.capabilities();
        return { ...contractMetadata(), ok: true, status: "capabilities", sessionId, result: registry.manifest(args.pack ?? "core") };
      }
      if (args.mode === "artifact") {
        const artifact = this.artifacts.require(args.uri ?? "", { sessionId });
        const isText = artifact.mimeType.startsWith("text/") || artifact.mimeType === "application/json";
        const preview = isText ? artifact.data.toString("utf8").slice(0, clamp(args.maxChars, 4096, 256, 20000)) : null;
        const { data, ...metadata } = artifact;
        return { ...contractMetadata(), ok: true, status: "artifact", sessionId, result: { ...metadata, ...(preview !== null ? { preview } : {}), ...(args.delivery === "inline" ? { base64: data.toString("base64") } : {}) } };
      }
      const session = this.getSession(sessionId);
      await this.selectProfile(session, args.profile);
      const tabId = args.tabId === undefined
        ? session.activeTabId ?? (await this.invoke("browser_selected_tab", {}, sessionId))?.id
        : await this.selectExplicitTab(session, args.tabId);
      if (!tabId) throw new Error("No controlled tab is selected. Create or claim one with browser_session.");
      session.activeTabId = tabId;
      const value = await this.observeWithMemory(args, tabId, session);
      const payload = { ok: true, status: "observed", sessionId, profileId: session.profileId, tabId, result: value };
      if (args.mode === "screenshot" && args.delivery === "inline") {
        return { ...contractMetadata(), ...payload };
      }
      const inlineValue = args.mode === "raw-snapshot" ? summarizeAccessibilitySnapshot(value, clamp(args.limit, 40, 1, 200)) : value;
      return this.compact(payload, sessionId, clamp(args.maxChars, 4096, 512, 20000), "observe", { ...payload, result: inlineValue });
    } catch (error) {
      return this.failure(sessionId, error);
    }
  }

  async session(args: SessionInput, context: BrowserContext = {}) {
    const sessionId = contextSessionId(args, context);
    try {
      const session = this.getSession(sessionId);
      if (args.action === "open") {
        const profiles = await this.connectedProfiles({ fresh: true });
        if (!args.profile && !session.profileId && !implicitBrowserProfile(profiles)) {
          const error = new Error(profiles.length > 1 ? "Multiple profiles are connected; pass the user-named profile on open." : "No browser profile is connected.");
          Object.assign(error, { code: profiles.length > 1 ? "PROFILE_SELECTION_REQUIRED" : "NO_BROWSER_PROFILE", profiles: profiles.map(publicProfile) });
          throw error;
        }
      }
      const profile = await this.selectProfile(session, args.profile);
      let value = null;
      const includeReclaimable = profile.profileId !== LADYBIRD_PROFILE;
      if (args.action === "open") {
        if (args.name) await this.invoke("browser_name_session", { name: args.name }, sessionId);
        const scope = args.scope ?? "session";
        value = await this.invoke("browser_list_tabs", { scope, includeReclaimable: includeReclaimable && scope === "session" }, sessionId);
        if (profile.experimental) value = { ...record(value), profileLabel: profile.profileLabel, experimental: true };
      } else if (args.action === "configure") {
        const tabId = args.tabId ?? session.activeTabId ?? (await this.invoke("browser_selected_tab", {}, sessionId))?.id;
        if (!tabId) throw new Error("configure requires an active tab or an explicit tabId");
        const environment = args.environment ?? {};
        const configuredTabKey = `${session.profileId}:${tabId}`;
        // Track before dispatch so a partially applied or timed-out configure
        // still has a cleanup path. Public state changes only after success.
        if (environment.reset !== true && Object.keys(environment).length) {
          session.configuredTabs.set(configuredTabKey, { tabId, profileId: session.profileId });
        }
        const configured = await this.invoke("browser_configure", { tabId, environment }, sessionId);
        session.activeTabId = tabId;
        if (environment.reset === true) session.configuredTabs.delete(configuredTabKey);
        session.environment = environment.reset === true ? {} : { ...(session.environment ?? {}), ...environment };
        value = { tabId, environment: session.environment, configured };
      } else if (args.action === "new-tab") {
        value = await this.createTab(session, { includeReclaimable });
      } else if (args.action === "claim-tab") {
        if (!args.tabId) throw new Error("claim-tab requires tabId");
        const claim = await prepareTabClaim(this.hostRequest, profile, sessionId, args.tabId, this.urlPolicy);
        return this.approvalResult(null, sessionId, ["claim existing tab"], claim, callerSessionId(context));
      } else if (args.action === "reclaim-tab") {
        if (!args.tabId) throw new Error("reclaim-tab requires tabId");
        value = await this.reclaim(session, profile.profileId, args.tabId);
      } else if (args.action === "release-tab") {
        if (!args.tabId) throw new Error("release-tab requires tabId");
        if (profile.profileId === LADYBIRD_PROFILE) throw unsupportedLadybird("releasing tabs for human review");
        const configuredTabKey = `${session.profileId}:${args.tabId}`;
        if (session.configuredTabs.has(configuredTabKey)) {
          await this.invoke("browser_configure", { tabId: args.tabId, environment: { reset: true } }, sessionId);
          session.configuredTabs.delete(configuredTabKey);
        }
        value = await browserRequest("releaseTab", { session_id: sessionId, profile_id: profile.profileId, tabId: args.tabId }, { profileId: profile.profileId });
        if (session.activeTabId === args.tabId) session.activeTabId = null;
      } else if (args.action === "name") {
        if (!args.name) throw new Error("name requires name");
        value = await this.invoke("browser_name_session", { name: args.name }, sessionId);
      }
      return { ...contractMetadata(), ok: true, status: "ready", sessionId, profileId: profile.profileId, activeTabId: session.activeTabId, environment: session.environment ?? {}, result: value };
    } catch (error) {
      return this.failure(sessionId, error);
    }
  }

  async finalize(args: FinalizeInput, context: BrowserContext = {}) {
    const sessionId = contextSessionId(args, context);
    try {
      const session = this.getSession(sessionId);
      // A session still owns its disposable browser if its on-disk driver
      // configuration was removed after launch.
      if (session.profileId !== LADYBIRD_PROFILE || args.profile) await this.selectProfile(session, args.profile);
      const blockedTabs = args.keepEnvironment === true ? [] : await cleanupSessionEnvironment(this, session);
      const keep = (args.keep ?? []).map(item => {
        if (!args.profile || !session.profileId) return item;
        return typeof item === "number" ? { tabId: item, profileId: session.profileId } : { profileId: session.profileId, ...item };
      });
      const result = await this.invoke("browser_finalize", { keep, blockedTabs }, sessionId);
      if (record(result).partial || blockedTabs.length) return { ...contractMetadata(), ok: false, status: "partial", sessionId, result, ...(blockedTabs.length ? { environmentCleanup: blockedTabs } : {}) };
      for (const [token, approval] of this.approvals) if (approval.claim && approval.sessionId === sessionId) this.approvals.delete(token);
      const profiles = record(record(result).profiles);
      const handedOff = Object.values(profiles).some(profile => {
        const tabs = record(profile).tabs;
        return Array.isArray(tabs) && tabs.some(tab => record(tab).status === "kept");
      });
      if (!handedOff) {
        this.sessions.delete(sessionId);
        this.artifacts.cleanupSession(sessionId);
      } else {
        const selected = record(profiles[session.profileId ?? ""]).tabs;
        if (Array.isArray(selected) && !selected.some(tab => record(tab).status === "kept" && record(tab).tabId === session.activeTabId)) session.activeTabId = null;
      }
      return { ...contractMetadata(), ok: true, status: "finalized", sessionId, result };
    } catch (error) {
      return this.failure(sessionId, error);
    }
  }

  private async readMemory(args: Pick<MemoryStatusInput, "sessionId" | "profile">, context: BrowserContext, method: "memory.stats" | "memory.query" | "memory.search", params: () => Record<string, unknown>) {
    // The tool response requires the resolved session id even if the caller omits it.
    const sessionId = args.sessionId ?? contextSessionId(args, context);
    try {
      const session = this.getSession(sessionId);
      await this.selectProfile(session, args.profile);
      const result = await this.requestHost(method, params(), session);
      return { ...contractMetadata(), ok: true, status: "ready", sessionId, result };
    } catch (error) {
      return this.failure(sessionId, error);
    }
  }

  async memoryStatus(args: MemoryStatusInput = {}, context: BrowserContext = {}) {
    return this.readMemory(args, context, "memory.stats", () => ({ profileIds: args.profileIds, includeUnattributed: args.includeUnattributed }));
  }

  async memoryQuery(args: MemoryQueryInput = {}, context: BrowserContext = {}) {
    return this.readMemory(args, context, "memory.query", () => ({
      limit: args.limit,
      capability: args.capability,
      hostname: args.hostname,
      sessionId: args.session_id ?? args.sessionId,
      sinceId: args.since_id,
      untilId: args.until_id,
    }));
  }

  async memorySearch(args: MemorySearchInput, context: BrowserContext = {}) {
    return this.readMemory(args, context, "memory.search", () => ({
      query: args.query,
      limit: args.limit,
      kind: args.kind ?? "all",
      hostname: args.hostname,
    }));
  }

  close() {
    this.artifacts.close();
    this.sessions.clear();
    this.approvals.clear();
    this.capabilityRegistry = null;
    this.searchPrefsCache.clear();
    closeBrowserClients();
    return this.ladybird.close();
  }
}
export function createAgentBrowserRuntime(options: RuntimeOptions = {}) {
  return new AgentBrowserRuntime(options);
}
