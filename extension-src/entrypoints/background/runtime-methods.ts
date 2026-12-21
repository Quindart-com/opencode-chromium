import { browser as chrome } from "wxt/browser";
import { z } from "zod/mini";
import { beforeDeadline, deadlineError } from "../../../src/shared/deadline.ts";
import { record } from "../../../src/shared/values.ts";
import { recordStoreReviewSession } from "../../store-review.ts";
import type { CommandParams } from "./command-schema.ts";
import { registerDownloadHandlers } from "./download-events.ts";
import { finalizeOwnedTabs } from "./finalize-session.ts";
import { registerDecisionImageCapture } from "./firefox-bridge.ts";
import { NativeRpc } from "./native-rpc.ts";
import { reconcileAbandonedSessions } from "./reconcile-sessions.ts";
import { groupReviewTabs, readGreenSessionTab } from "./tab-groups.ts";
import { isBrowserInternalUrl,tabNavigationPending } from "./tab-ownership.ts";
import type { BackgroundRuntimeDependencies as Dependencies, ExtensionSession } from "./types.ts";

type ReleaseTabResult = { released: true; tabId: number; origin: string } & (
    // Ownership was saved as released, but the original group identity was lost.
    { groupRestored: false; partial: true } | { groupRestored?: never; partial?: never }
);

export function registerRuntimeMethods(dependencies: Dependencies) {
  const rpc = dependencies.rpc as NativeRpc;
  const { profileMetadata, setProfileLabel, attachTab, detachTab, executeCdp, executeInputGesture, resolveTabActivation, moveMouse, framePoint, tabIdFromParams, cursorIdFromParams, cursorArrivalWaiters, cursorWaiterKey, cdpEventsByTabId, traceBuffers, requiredSessionId, sessionState, updateTurn, focusedNormalWindowId, trackCreatedTab, findTabOwner, verifyControlledTab, verifyReservedTab, recordReview, tabChangeEpoch, withSessionGrouping, getTab, normalizeTab, tabClaims, reserveCleanup, assertSessionUrl, untrackTab, ensureControlledTab, hideCursor, ungroupTab, persistSessions, normalizeKeepItem, commandHealth, sessions, downloadEvents, IS_FIREFOX, attachedTabs, recordCdpEvent, sendCdpCommand, HOST_NAME, focusTab, nowIso, uploadConsent, reconciliationToken } = dependencies;
rpc.register("ping", async () => "pong");
rpc.register("getInfo", async () => {
    const profile = await profileMetadata();
    return {
        id: chrome.runtime.id,
        name: "opencode-browser-plugin",
        version: chrome.runtime.getManifest().version,
        type: "extension",
        engine: IS_FIREFOX ? "gecko" : "chromium",
        profile,
        capabilities: {
            browser: [
                { id: "profiles", description: "Select among currently open browser profiles without launching closed profiles." },
                { id: "tabs", description: "Create, claim, list, finalize, and navigate Chromium tabs." },
                { id: "history", description: "Read browser history through the extension history permission." },
                { id: "downloads", description: "Observe attributed download events from this session's controlled tabs." },
                { id: "semantic", description: "Configure local semantic page retrieval models in the native host." },
                { id: "visual-map", description: "Return lean visible UI boxes and optionally use local screenshot detection in the native host." },
            ],
            tab: [
                { id: "cdp", description: "Run Chrome DevTools Protocol commands against controlled tabs." },
                { id: "cua", description: "Coordinate-based mouse, keyboard, scroll, drag, and screenshot automation." },
                { id: "dom", description: "DOM snapshot and selector-based interaction helpers." },
                { id: "clipboard", description: "Read and write plain text through the page clipboard API." },
            ],
        },
        metadata: {
            extensionId: chrome.runtime.id,
            hostName: HOST_NAME,
            profileId: profile.profileId,
            profileLabel: profile.profileLabel,
        },
    };
});
rpc.register("getProfile", async () => profileMetadata());
rpc.register("setProfileLabel", async (params) => setProfileLabel(params.label));
function registerControlled(method: string, handler: (params: CommandParams, tabId: number, sessionId: string) => unknown) {
    rpc.register(method, async params => {
        const tabId = tabIdFromParams(params);
        const { sessionId } = await ensureControlledTab(params, tabId);
        return handler(params, tabId, sessionId);
    });
}
function sessionForTurn(params: CommandParams, id = requiredSessionId(params)) {
    const session = sessionState(id);
    updateTurn(session, params);
    return session;
}
rpc.register("attach", async params => {
    const tabId = tabIdFromParams(params);
    const { sessionId } = await ensureControlledTab(params, tabId, true, undefined, "dispatch");
    return attachTab(tabId, sessionId, params.deadlineAt);
});
registerControlled("detach", async (_params, tabId) => {
    const finish = reserveCleanup(tabId);
    try { return await detachTab(tabId); }
    finally { finish(); }
});
rpc.register("executeCdp", executeCdp);
rpc.register("uploadPolicy", async () => ({ version: 1 }));
rpc.register("inputGesture", executeInputGesture);
rpc.register("activateTab", async (params) => {
    const tabId = tabIdFromParams(params);
    const sessionId = requiredSessionId(params);
    const activation = resolveTabActivation(params);
    if (activation.active || IS_FIREFOX) await verifyControlledTab(sessionId, tabId);
    return commandHealth.run(tabId, async () => {
        const owner = await ensureControlledTab(params, tabId);
        // Passive activation only records the logical selection. Its ownership
        // check already fetched the live Chromium tab inside the command lock.
        if (!activation.active && owner.tab) return normalizeTab(owner.tab);
        const { tab, activationError } = await focusTab(tabId, activation, async () => {
            const live = IS_FIREFOX ? await getTab(tabId) : undefined;
            return (await verifyControlledTab(sessionId, tabId, live)).tab ?? await getTab(tabId);
        });
        return activationError ? normalizeTab(tab, { activationError }) : normalizeTab(tab);
    }, params.deadlineAt, "activateTab");
});
rpc.register("moveMouse", moveMouse);
rpc.register("framePoint", framePoint);
registerControlled("notifyCursorArrived", (params, tabId) => {
    const cursorId = cursorIdFromParams(params);
    const moveSequence = params.moveSequence ?? params.move_sequence;
    if (moveSequence === undefined)
        throw new Error("Expected move sequence");
    const waiter = cursorArrivalWaiters.get(cursorWaiterKey(tabId, cursorId, moveSequence));
    if (waiter)
        waiter();
    return {};
});
registerControlled("getCdpEvents", (params, tabId) => {
    const methods = Array.isArray(params.methods) ? new Set(params.methods) : null;
    const prefix = typeof params.methodPrefix === "string" ? params.methodPrefix : null;
    const limit = params.limit !== undefined && Number.isInteger(params.limit) ? params.limit : 100;
    let events = cdpEventsByTabId.get(tabId) ?? [];
    if (methods)
        events = events.filter((event: { method: string }) => methods.has(event.method));
    if (prefix)
        events = events.filter((event: { method: string }) => event.method.startsWith(prefix));
    if (params.documentLoaderId)
        events = events.filter((event: { params: Record<string, unknown> }) => event.params.type === "Document" && event.params.loaderId === params.documentLoaderId);
    return { events: events.slice(-limit), dialogs: { open: commandHealth.dialog(tabId) ? [{ tabId, ...commandHealth.dialog(tabId) }] : [] }, health: commandHealth.snapshot([tabId])[0] };
});
registerControlled("clearCdpEvents", (_params, tabId) => {
    cdpEventsByTabId.delete(tabId);
    return {};
});
registerControlled("trace.begin", (_params, tabId) => {
    traceBuffers.set(tabId, { chunks: [], serializedBytes: 0, complete: false, overflowed: false, eventCount: 0, startedAt: nowIso(), endTime: null });
    return { started: true, tabId };
});
registerControlled("trace.collect", (params, tabId) => {
    const buffer = traceBuffers.get(tabId);
    if (!buffer)
        return { collecting: false, chunkCount: 0, eventCount: 0, chunks: [] };
    const clear = params.clear === true;
    const result = {
        collecting: true,
        complete: buffer.complete === true,
        overflowed: buffer.overflowed === true,
        chunkCount: buffer.chunks.length,
        eventCount: buffer.eventCount,
        startedAt: buffer.startedAt,
        ...(buffer.complete ? { endTime: buffer.endTime } : {}),
        chunks: clear ? buffer.chunks.splice(0, buffer.chunks.length) : buffer.chunks,
    };
    if (clear)
        traceBuffers.delete(tabId);
    return result;
});
registerControlled("trace.clear", (_params, tabId) => {
    traceBuffers.delete(tabId);
    return {};
});
function createTab(params: CommandParams) {
  return withSessionGrouping(requiredSessionId(params), async () => {
    const session = sessionForTurn(params);
    const windowId = await focusedNormalWindowId();
    let tab;
    if (windowId !== null && Number.isInteger(windowId)) {
        tab = await chrome.tabs.create({ active: false, url: "about:blank", windowId });
    }
    else {
        const window = await chrome.windows.create({ focused: false, type: "normal", url: "about:blank" });
        tab = window?.tabs?.[0];
        if (!tab?.id)
            throw new Error("Could not create browser tab");
    }
    if (tab.id === undefined)
        throw new Error("Could not identify browser tab");
    try {
        return normalizeTab(await trackCreatedTab(params, { ...tab, id: tab.id }));
    } catch (error) {
        // Close only the untouched blank tab this call created; a tab the user
        // took over (navigated, typed into, or moved to their own group) stays open.
        const live = await getTab(tab.id).catch(() => null);
        const liveGroup = live && typeof live.groupId === "number" && live.groupId >= 0 ? live.groupId : null;
        const untouched = live && (!live.url || live.url === "about:blank") && (!live.pendingUrl || live.pendingUrl === "about:blank") &&
            !live.pinned && live.windowId === tab.windowId && !findTabOwner(tab.id) && (liveGroup === null || liveGroup === session.groupId);
        if (live && !untouched) {
            throw Object.assign(new Error(`Could not acquire newly created tab ${tab.id}; it was left open because it changed.`, { cause: error }), {
                code: record(error).code ?? "TAB_CREATION_CLEANUP_SKIPPED", executionState: "unknown", uncertain: true, details: { tabId: tab.id, leftOpen: true },
            });
        }
        try { if (live) await chrome.tabs.remove(tab.id); }
        catch {
            throw Object.assign(new Error(`Could not acquire or close newly created tab ${tab.id}.`, { cause: error }), {
                code: record(error).code ?? "TAB_CREATION_CLEANUP_FAILED", executionState: "unknown", uncertain: true, details: { tabId: tab.id },
            });
        }
        if (error instanceof Error) Object.assign(error, { executionState: "not_started", uncertain: false });
        throw error;
    }
  }, params.deadlineAt);
}
async function withReclaimable(params: CommandParams, result: object) {
    const offer = await beforeDeadline(() => tabClaims.reclaimable(params), params.deadlineAt ?? Date.now() + 20000,
        { phase: "list reclaimable tabs", executionState: "not_started" }).catch(() => null);
    return offer?.tabs.length ? { ...result, reclaimableTabs: offer.tabs } : result;
}
rpc.register("createTab", async params => {
    if (!params.reuseUrl) {
        return params.includeReclaimable ? withReclaimable(params, await createTab(params)) : createTab(params);
    }
    const lookup = { ...params, url: params.reuseUrl };
    const { tabs } = await tabClaims.openAt(lookup).catch(() => ({ tabs: [] }));
    let openElsewhere = false;
    for (const { status, id } of tabs) {
        if (status === "in-use") openElsewhere = true;
        else {
            const picked = await tabClaims.reclaim({ ...lookup, tabId: id }).catch(() => null);
            if (picked) return { ...picked, reusedTab: "settled" };
        }
    }
    const tab = await createTab(params);
    return openElsewhere ? { ...tab, openElsewhere } : tab;
});
rpc.register("reclaimTab", params => tabClaims.reclaim(params));
rpc.register("getReclaimableTabs", params => tabClaims.reclaimable(params));
rpc.register("prepareTabClaim", params => tabClaims.prepare(params));
rpc.register("claimUserTab", params => tabClaims.claim(params));
rpc.register("declineTabClaim", params => tabClaims.decline(params));
rpc.register("getTabs", async (params) => {
    const id = requiredSessionId(params);
    const session = sessionForTurn(params, id);
    const tabs = [];
    const busyTabIds: number[] = [];
    for (const tabId of [...session.tabIds]) {
        try {
            const firefoxTab = IS_FIREFOX ? await getTab(tabId) : undefined;
            const owner = await verifyControlledTab(id, tabId, firefoxTab);
            const tab = owner.tab ?? await getTab(tabId);
            if (isBrowserInternalUrl(tab.url))
                continue;
            try {
                assertSessionUrl(session, tab.url ?? "about:blank");
            }
            catch {
                continue;
            }
            tabs.push(normalizeTab(tab, {
                selected: session.activeTabId === tabId,
                origin: session.tabOrigins.get(tabId) ?? "agent",
            }));
        }
        catch (error) {
            if (record(error).code === "TAB_OWNERSHIP_BUSY") busyTabIds.push(tabId);
        }
    }
    const result = { tabs: tabs.filter(tab => session.tabIds.has(tab.id)), health: commandHealth.snapshot(session.tabIds),
        ...(busyTabIds.length ? { busyTabIds } : {}) };
    return params.includeReclaimable ? withReclaimable(params, result) : result;
});
rpc.register("getSelectedTab", async (params) => {
    const id = requiredSessionId(params);
    const session = sessionForTurn(params, id);
    const tabId = session.activeTabId;
    if (tabId === null || !Number.isInteger(tabId) || !session.tabIds.has(tabId))
        return null;
    try {
        const tab = await getTab(tabId);
        await verifyControlledTab(id, tabId, tab);
        return normalizeTab(tab, { selected: true });
    }
    catch { return null; }
});
rpc.register("getTab", async (params) => {
    const tabId = tabIdFromParams(params);
    const tab = await getTab(tabId);
    const { session, sessionId } = await ensureControlledTab(params, tabId, true, tab);
    assertSessionUrl(session, tab.url ?? "about:blank");
    if (params.patternContext === true) return {
      id: tab.id, sessionId, controlled: true,
      url: tab.url, incognito: tab.incognito, pendingUrl: tab.pendingUrl ?? null,
    };
    return normalizeTab(tab, { navigationPending: tabNavigationPending(tab) });
});
rpc.register("getUserTabs", params => tabClaims.list(params));
rpc.register("getUserHistory", async (params) => {
    const items = await chrome.history.search({
        text: params.query ?? "",
        maxResults: params.limit ?? 25,
        startTime: params.from ? Date.parse(params.from) : 0,
        endTime: params.to ? Date.parse(params.to) : Date.now(),
    });
    return {
        items: items.map((item) => ({
            id: item.id,
            url: item.url,
            title: item.title ?? null,
            dateVisited: typeof item.lastVisitTime === "number" && Number.isFinite(item.lastVisitTime) ? new Date(item.lastVisitTime).toISOString() : null,
            visitCount: item.visitCount ?? null,
            typedCount: item.typedCount ?? null,
        })),
    };
});
rpc.register("closeTab", async (params) => {
    const tabId = tabIdFromParams(params);
    const { sessionId } = await ensureControlledTab(params, tabId, false);
    const finish = reserveCleanup(tabId);
    try {
        await detachTab(tabId);
        if (!IS_FIREFOX) await verifyReservedTab(sessionId, tabId);
        await chrome.tabs.remove(tabId);
        await untrackTab(sessionId, tabId);
    } finally { finish(); }
    return {};
});
rpc.register("releaseTab", params => withSessionGrouping(requiredSessionId(params), async (): Promise<ReleaseTabResult> => {
    const tabId = tabIdFromParams(params);
    const { sessionId, session } = await ensureControlledTab(params, tabId, false);
    const origin = session.tabOrigins.get(tabId) ?? "agent";
    const finish = reserveCleanup(tabId);
    try {
        await detachTab(tabId);
        await hideCursor(tabId).catch(() => { });
        const groupRestored = await ungroupTab(sessionId, tabId);
        await untrackTab(sessionId, tabId);
        if (groupRestored === false) return { released: true, tabId, origin, groupRestored: false, partial: true };
    } finally { finish(); }
    return { released: true, tabId, origin };
}, params.deadlineAt));
rpc.register("reloadTab", async (params) => {
    const tabId = tabIdFromParams(params);
    const deadlineAt = params.deadlineAt ?? Date.now() + 10000;
    return commandHealth.run(tabId, async () => {
        await beforeDeadline(() => ensureControlledTab(params, tabId), deadlineAt,
            { tabId, method: "reloadTab", phase: "authorization", executionState: "not_started" });
        if (deadlineAt <= Date.now()) throw deadlineError({ tabId, method: "reloadTab", phase: "authorization", executionState: "not_started" });
        await chrome.tabs.reload(tabId, { bypassCache: Boolean(params.bypassCache) });
        return {};
    }, deadlineAt, "reloadTab", 25);
});
rpc.register("finalizeTabs", params => withSessionGrouping(requiredSessionId(params), async () => {
    const id = requiredSessionId(params);
    const session = sessionForTurn(params, id);
    const profileId = IS_FIREFOX ? null : (await profileMetadata()).profileId;
    const keep = new Map((params.keep ?? []).map((item) => {
        const normalized = normalizeKeepItem(item);
        if (!session.tabIds.has(normalized.tabId))
            throw new Error(`Cannot keep unmanaged tab ${normalized.tabId}`);
        return [normalized.tabId, normalized.status];
    }));
    tabClaims.invalidateSession(id);
    const epochs = new Map(IS_FIREFOX ? [] : [...session.tabIds].map(tabId => [tabId, tabChangeEpoch(tabId)]));
    const result = await finalizeOwnedTabs(session, keep, { blocked: tabId => params.blockedTabs?.find(tab => tab.tabId === tabId)?.reason, dialog: tabId => commandHealth.dialog(tabId), reserve: reserveCleanup, detach: detachTab, hide: hideCursor,
      check: IS_FIREFOX ? undefined : tabId => verifyControlledTab(id, tabId),
      checkReserved: IS_FIREFOX ? undefined : tabId => verifyReservedTab(id, tabId),
      deliver: async tabIds => IS_FIREFOX ? undefined : groupReviewTabs(session, tabIds, chrome, tabId => verifyReservedTab(id, tabId)),
      untrack: async tabId => {
        if (profileId && epochs.has(tabId)) await recordReview(id, session, tabId, profileId, epochs.get(tabId)!);
        await untrackTab(id, tabId);
      } });
    if (!IS_FIREFOX) {
        await Promise.all(result.tabs.map(async tab => {
            if (!session.tabIds.has(tab.tabId)) return;
            try { await beforeDeadline(() => verifyControlledTab(id, tab.tabId), params.deadlineAt ?? Date.now() + 3500,
                { tabId: tab.tabId, method: "finalize", phase: "verify retained tab", executionState: "not_started" }); }
            catch (error) {
                if (record(error).code !== "TAB_OWNERSHIP_REVOKED") return;
                Object.assign(tab, { status: "revoked", reason: "The tab left the session's green group during finalization." });
                result.partial = true;
            }
        }));
    }
    if (!session.tabIds.size && sessions.get(id) === session) sessions.delete(id);
    if (!result.partial && result.tabs.some(tab => tab.status === "released")) void recordStoreReviewSession();
    return result;
}, params.deadlineAt));
rpc.register("runtime.reconcileSessions", async (params) => {
    const sessionIds = params.sessionIds ?? [];
    const inactiveBefore = params.inactiveBefore;
    const expectedToken = reconciliationToken();
    if (!expectedToken || params.reconciliationToken !== expectedToken) throw Object.assign(new Error("Abandoned-session reconciliation requires the stable controller"), { code: "CONTROLLER_AUTH_REQUIRED" });
    if (!Number.isFinite(inactiveBefore) || sessionIds.some(id => !id || id.length > 240)) throw new Error("Invalid abandoned-session reconciliation request");
    const result = await reconcileAbandonedSessions(sessions, sessionIds, Number(inactiveBefore), {
      idle: () => commandHealth.idle() && uploadConsent.idle(), dialog: tabId => commandHealth.dialog(tabId), reserve: reserveCleanup,
      detach: detachTab, hide: hideCursor, ungroup: (id, tabId) => withSessionGrouping(id, () => ungroupTab(id, tabId), params.deadlineAt), untrack: untrackTab,
    });
    await persistSessions().catch(() => {});
    return result;
});
rpc.register("turnEnded", async (params) => {
    const id = requiredSessionId(params);
    const session: ExtensionSession = sessionState(id);
    const cleanupReasons = new Map<number, string[]>();
    for (const tabId of [...session.tabIds]) {
        if (!session.tabIds.has(tabId)) continue;
        const reasons: string[] = [];
        cleanupReasons.set(tabId, reasons);
        let finish: () => void;
        try {
            finish = reserveCleanup(tabId);
        } catch (error) {
            reasons.push(String(record(error).code ?? "TAB_CLEANUP_UNAVAILABLE"));
            continue;
        }
        try {
            await Promise.resolve().then(() => detachTab(tabId)).catch(() => { reasons.push("DETACH_FAILED"); });
            await hideCursor(tabId).catch(() => { reasons.push("CURSOR_CLEANUP_FAILED"); });
        } finally { finish(); }
    }
    session.currentTurnId = null;
    const saved = await persistSessions().then(() => true, () => false);
    const tabs = [...session.tabIds].map(tabId => {
        const debuggerAttached = attachedTabs.has(tabId);
        const reasons = cleanupReasons.get(tabId) ?? [];
        if (debuggerAttached) reasons.push("DEBUGGER_STILL_ATTACHED");
        return { tabId, debuggerAttached, reasons };
    });
    if (!saved) return { tabs, partial: true, reason: "STATE_NOT_SAVED" };
    return { tabs, ...(tabs.some(tab => tab.reasons.length) ? { partial: true } : {}) };
});
rpc.register("nameSession", params => withSessionGrouping(requiredSessionId(params), async () => {
    const session = sessionForTurn(params);
    if (typeof params.name !== "string" || !params.name.trim() || params.name.length > 120)
        throw new Error("Session name must contain 1 to 120 characters.");
    session.name = params.name.trim();
    if (!IS_FIREFOX && chrome.tabGroups) {
        const renamed = new Set<number>();
        for (const tabId of session.tabIds) {
            const groupId = session.tabGroups?.get(tabId)?.id;
            if (groupId === undefined || renamed.has(groupId) || !await readGreenSessionTab(chrome, session, tabId)) continue;
            await chrome.tabGroups.update(groupId, { title: session.name });
            renamed.add(groupId);
        }
    }
    const saved = await persistSessions().then(() => true, () => false);
    return saved ? {} : { partial: true, reason: "STATE_NOT_SAVED" };
}, params.deadlineAt));
registerDownloadHandlers({ rpc, downloads: downloadEvents, requiredSessionId, capabilities: IS_FIREFOX ? async () => z.object({ started: z.boolean(), completed: z.boolean() }).parse(await rpc.request("firefox.downloadCapabilities", {})) : null });
rpc.register("executeUnhandledCommand", async (params) => ({ handled: false, command: params.command ?? null }));
rpc.register("firefox.event", async ({ tabId, method, params }) => {
    if (IS_FIREFOX && tabId !== undefined && typeof method === "string" && attachedTabs.has(tabId))
        recordCdpEvent({ tabId }, method, record(params));
    return {};
});
registerDecisionImageCapture({ rpc, tabIdFromParams, ensureControlledTab, getTab, isBrowserInternalUrl, attachTab, requiredSessionId, sendCdpCommand });
}
