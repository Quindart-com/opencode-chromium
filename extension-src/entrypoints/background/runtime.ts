import type { Browser } from "wxt/browser";
import { browser as chrome } from "wxt/browser";
import { z } from "zod/mini";
import type { CdpMethod,CdpParams,CdpResult } from "../../../src/shared/cdp.ts";
import { beforeDeadline, deadlineError } from "../../../src/shared/deadline.ts";
import { partialDispatchError } from "../../../src/shared/execution-state.ts";
import { record } from "../../../src/shared/values.ts";
import type { VersionStatus } from "../../version-status.ts";
import { CommandHealth } from "./command-health.ts";
import type { CommandParams,KeepItem } from "./command-schema.ts";
import type { CursorState } from "./cursor-state.ts";
import { cursorIdFromParams,gestureAction } from "./cursor-state.ts";
import { createDebuggerAttacher,createDebuggerDetacher,installChromiumEvents } from "./debugger-attach.ts";
import { createDownloadEvents } from "./download-events.ts";
import { createFirefoxAttacher,detachFirefoxTab } from "./firefox-bridge.ts";
import { FirefoxFrameRouting } from "./firefox-frame-routing.ts";
import { focusTab,resolveTabActivation } from "./focus-policy.ts";
import { FrameRouting, type CdpDispatch } from "./frame-routing.ts";
import { createInlineResponseRecorder } from "./inline-response-recorder.ts";
import { NativeRpc } from "./native-rpc.ts";
import { assertSessionUrl,installNavigationPolicy,updateSessionPolicy } from "./navigation-policy.ts";
import { openInstallGuide } from "./onboarding.ts";
import { uploadInfoSchema } from "./popup-schema.ts";
import { createCdpRuntime,dispatchCdpCommand } from "./runtime-cdp.ts";
import { createCursorRuntime } from "./runtime-cursor.ts";
import { registerRuntimeMethods } from "./runtime-methods.ts";
import { createPopupRuntime } from "./runtime-popup.ts";
import { createProfileRuntime } from "./runtime-profile.ts";
import { createTabLifecycle } from "./tab-lifecycle.ts";
import { createSessionStorage,type FinalizedTab } from "./session-storage.ts";
import { createTabClaims } from "./tab-claims.ts";
import { matchesSessionGroup } from "./tab-groups.ts";
import { assertTabAccess,isBrowserInternalUrl,ownershipError,TabOwnershipTransitions } from "./tab-ownership.ts";
import type { ExtensionSession,TabOwner,TraceBuffer } from "./types.ts";
import { createUploadConsent } from "./upload-consent.ts";
import { guardedCdp,uploadTargetUrl } from "./upload-gate.ts";
type CdpEvent = {
    time: string;
    tabId: number;
    method: string;
    params: Record<string, unknown>;
};
type HostStatus = VersionStatus & {
    hostName: string;
    error: string | null;
    lastChecked: string | null;
    reconnectAttempt: number;
    nextRetryMs: number | null;
};
const HOST_NAME = import.meta.env.WXT_SITE_REGISTRY_DEV === "1"
  ? "com.opencode.browser.site_registry_dev" : "com.opencode.browser.plugin";
const IS_FIREFOX = import.meta.env.BROWSER === "firefox";
const DEBUGGER_VERSION = "1.3";
const KEEPALIVE_ALARM = "opencode-browser-plugin-keepalive";
const HEARTBEAT_ALARM = "opencode-browser-plugin-heartbeat";
const SESSION_GROUP_COLOR = "green";
const MAX_CDP_EVENTS_PER_TAB = 500;
const MAX_DOWNLOAD_EVENTS = 200;
const MAX_TRACE_CHUNKS = 80000;
const MAX_INLINE_RESPONSE_KEYS = 500;
const DEFAULT_CDP_TIMEOUT_MS = 10000;
const DEFAULT_NATIVE_REQUEST_TIMEOUT_MS = 15000;
const HOST_STATUS_STORAGE_KEY = "OPENCODE_NATIVE_HOST_STATUS";
const PROFILE_STORAGE_KEY = "OPENCODE_BROWSER_PROFILE";
const VERSION_REMINDER_KEY = "OPENCODE_VERSION_REMINDER";
const versionCheck = { generation: 0 };
let reconciliationToken: string | null = null;
let ready = false;
const sessions = new Map<string, ExtensionSession>();
const attachedTabs = new Map<number, string>();
const debuggerCleanupTabs = new Set<number>();
const commandHealth = new CommandHealth();
const tabTransitions = new TabOwnershipTransitions();
const finalizedTabs = new Map<number, FinalizedTab>();
const movingTabs = new Set<number>();
const firefoxFrameRouting = IS_FIREFOX ? new FirefoxFrameRouting((tabId, method, params, timeoutMs) => sendCdpCommand(tabId, method, params, timeoutMs)) : null;
const frameRouting = new FrameRouting((tabId, method, params, timeoutMs, sessionId) => sendCdpCommand(tabId, method, params, timeoutMs, sessionId));
const cdpEventsByTabId = new Map<number, CdpEvent[]>();
const traceBuffers = new Map<number, TraceBuffer>();
const cursorStateByTabId = new Map<number, Map<string, CursorState>>();
const cursorArrivalWaiters = new Map<string, () => void>();
const cursorInjectedTabs = new Set<number>();
const downloadEvents = createDownloadEvents({ ownerForTab: tabId => findTabOwner(tabId)?.sessionId ?? null, maxEvents: MAX_DOWNLOAD_EVENTS });
const inlineResponseEventKeys = new Set<string>();
const hostStatus: HostStatus = {
    state: "disconnected",
    hostName: HOST_NAME,
    error: null,
    lastChecked: null,
    reconnectAttempt: 0,
    nextRetryMs: null,
    versionChecked: false,
    nativeHostVersion: null,
    clientVersions: [],
    versionReminder: null,
};
const rpc = new NativeRpc({ chrome, hostName: HOST_NAME, timeoutMs: DEFAULT_NATIVE_REQUEST_TIMEOUT_MS,
    status(patch) {
        if (patch.state === "reconnecting")
            hostStatus.reconnectAttempt += 1;
        Object.assign(hostStatus, patch, { lastChecked: nowIso() });
        void storageSet({ [HOST_STATUS_STORAGE_KEY]: hostStatus }).catch(() => { });
        broadcastNativeStatus();
    },
    connected() { ++versionCheck.generation; void announceProfile().catch(() => { }); },
    disconnected() { ++versionCheck.generation; reconciliationToken = null; },
});
const reportNetworkStatus = () => { void rpc.notify("runtime.networkStatus", { online: navigator.onLine }); };
globalThis.addEventListener("online", reportNetworkStatus);
globalThis.addEventListener("offline", reportNetworkStatus);
const uploadConsent = createUploadConsent({ chrome,
    describe: async (files) => uploadInfoSchema.parse(await rpc.request("uploads.describe", { files }, { timeoutMs: 60000 })),
    snapshot: async (token) => z.object({ files: z.array(z.string()) }).parse(await rpc.request("uploads.snapshot", { token }, { timeoutMs: 60000 })),
    release: token => rpc.request("uploads.release", { token }),
});
function nowIso() {
    return new Date().toISOString();
}
function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
let popupRuntime: ReturnType<typeof createPopupRuntime> | null = null;
function broadcastNativeStatus() { popupRuntime?.broadcastNativeStatus(); }
const profileRuntime = createProfileRuntime({ rpc, chrome, IS_FIREFOX, PROFILE_STORAGE_KEY, VERSION_REMINDER_KEY, hostStatus, storageGet, storageSet, broadcastNativeStatus, versionCheck,
    acceptReconciliationToken(value: unknown) { const token = record(value).reconciliationToken; reconciliationToken = typeof token === "string" && /^[a-f0-9]{64}$/.test(token) ? token : null; } });
const { setProfileLabel, profileMetadata, publicProfile, sanitizeSemanticForPopup, announceProfile, updateVersionBadge } = profileRuntime;
const connectionIdle = () => ready && ![...sessions.values()].some(session => session.tabIds.size > 0) && attachedTabs.size === 0 && commandHealth.idle() && traceBuffers.size === 0;
rpc.register("runtime.canReconnect", async () => ({ idle: rpc.idle() && connectionIdle() }));
function finiteNumber(value: unknown, label: string): number {
    const number = Number(value);
    if (!Number.isFinite(number))
        throw new Error(`${label} must be a finite number`);
    return number;
}
function requiredSessionId(params: CommandParams): string {
    const id = params.session_id ?? params.sessionId;
    if (typeof id !== "string" || id.length === 0)
        throw new Error("Expected session_id");
    return id;
}
function turnId(params: CommandParams): string | null {
    const id = params.turn_id ?? params.turnId;
    return typeof id === "string" && id.length > 0 ? id : null;
}
function sessionState(id: string): ExtensionSession {
    let session = sessions.get(id);
    if (!session) {
        session = {
            tabIds: new Set(),
            tabOrigins: new Map(),
            lastActivityAt: Date.now(),
            name: null,
            groupId: null,
            activeTabId: null,
            currentTurnId: null,
        };
        sessions.set(id, session);
    }
    return session;
}
function updateTurn(session: ExtensionSession, params: CommandParams) {
    session.lastActivityAt = Date.now();
    updateSessionPolicy(session, params);
    const id = turnId(params);
    if (id)
        session.currentTurnId = id;
}
function findTabOwner(tabId: number): TabOwner | null {
    for (const [sessionId, session] of sessions.entries()) {
        if (session.tabIds.has(tabId)) {
            return { sessionId, session, origin: session.tabOrigins.get(tabId) ?? "agent" };
        }
    }
    return null;
}
function assertRecordedTabOwner(sessionId: string, tabId: number) {
    tabTransitions.assertIdle(tabId);
    if (movingTabs.has(tabId)) throw ownershipError("TAB_OWNERSHIP_BUSY", "The tab is moving between browser windows.");
    return assertTabAccess({ owner: findTabOwner(tabId), sessionId, tabId })!;
}
async function verifyControlledTab(sessionId: string, tabId: number, tab?: Browser.tabs.Tab) {
    const owner = assertRecordedTabOwner(sessionId, tabId);
    if (IS_FIREFOX) return { ...owner, tab };
    const group = owner.session.tabGroups?.get(tabId);
    const changeEpoch = tabPlacementEpoch(tabId);
    const green = group && await groupHasColor(group.id, "green");
    const live = await getTab(tabId);
    const matches = matchesSessionGroup(group, live);
    const current = assertRecordedTabOwner(sessionId, tabId);
    if (tabPlacementEpoch(tabId) !== changeEpoch)
        throw ownershipError("TAB_OWNERSHIP_BUSY", "Tab placement changed during group verification.");
    if (current.session !== owner.session || current.session.tabGroups?.get(tabId) !== group)
        throw ownershipError("TAB_OWNERSHIP_BUSY", "The session or group changed during group verification.");
    if (!green || !matches) {
        await revokeIfUngrouped(tabId, live, matches ? group?.id : undefined);
        throw ownershipError("TAB_OWNERSHIP_REVOKED", "The tab left its session's green group. Request approval to claim it again.");
    }
    return { ...current, tab: live };
}
async function ensureControlledTab(params: CommandParams, tabId: number, persistActivity = true, tab?: Browser.tabs.Tab, authorization: "live" | "dispatch" = "live") {
    const sessionId = requiredSessionId(params);
    const owner = authorization === "dispatch" ? assertRecordedTabOwner(sessionId, tabId) : await verifyControlledTab(sessionId, tabId, tab);
    updateTurn(owner.session, params);
    owner.session.activeTabId = tabId;
    if (persistActivity) void persistSessions().catch(() => {});
    return owner;
}
function tabIdFromParams(params: CommandParams): number {
    const tabId = params.tabId ?? params.tab_id ?? params.target?.tabId;
    if (typeof tabId !== "number" || !Number.isInteger(tabId))
        throw new Error("Expected numeric tabId");
    return tabId;
}
function cursorStatesForTab(tabId: number): Map<string, CursorState> {
    let states = cursorStateByTabId.get(tabId);
    if (!states) {
        states = new Map();
        cursorStateByTabId.set(tabId, states);
    }
    return states;
}
function currentCursorStates(tabId: number): CursorState[] {
    return [...(cursorStateByTabId.get(tabId)?.values() ?? [])];
}
function normalizeKeepItem(item: KeepItem): {
    tabId: number;
    status: "handoff" | "deliverable";
} {
    const tabId = typeof item === "number" ? item : item.tabId ?? item.tab_id ?? item.tab?.id;
    const status = typeof item === "number" ? "deliverable" : item.status ?? "deliverable";
    if (typeof tabId !== "number" || !Number.isInteger(tabId))
        throw new Error("Expected keep item tabId");
    if (status !== "handoff" && status !== "deliverable")
        throw new Error(`Unsupported keep status: ${status}`);
    return { tabId, status };
}
function normalizeTab<T extends object>(tab: Browser.tabs.Tab, extra: T = {} as T) {
    const owner = tab.id !== undefined && Number.isInteger(tab.id) ? findTabOwner(tab.id) : null;
    return {
        ...(tab.id !== undefined && owner?.session.creationRequestIds?.has(tab.id) ? { creationRequestId: owner.session.creationRequestIds.get(tab.id) } : {}),
        id: tab.id,
        title: tab.title ?? null,
        url: tab.url ?? null,
        active: Boolean(tab.active),
        windowId: tab.windowId,
        index: tab.index,
        lastOpened: typeof tab.lastAccessed === "number" && Number.isFinite(tab.lastAccessed) ? new Date(tab.lastAccessed).toISOString() : null,
        controlled: Boolean(owner),
        sessionId: owner?.sessionId ?? null,
        ...extra,
    };
}
function cdpEventTabId(source: Browser.debugger.Debuggee): number | null {
    return source.tabId !== undefined && Number.isInteger(source.tabId) ? source.tabId : null;
}
function recordCdpEvent(source: Browser.debugger.Debuggee, method: string, params: object | undefined) {
    const tabId = cdpEventTabId(source);
    if (tabId === null || !Number.isInteger(tabId) || !attachedTabs.has(tabId))
        return;
    if (/^(?:Page|Browser)\.download(?:WillBegin|Progress)$/.test(method)) {
        downloadEvents.capture(tabId, method, record(params));
        return;
    }
    const childSessionId = record(source).sessionId;
    commandHealth.event(tabId, method, record(params), typeof childSessionId === "string" ? childSessionId : undefined);
    const events = cdpEventsByTabId.get(tabId) ?? [];
    events.push({
        time: nowIso(),
        tabId,
        method,
        params: record(params),
    });
    if (events.length > MAX_CDP_EVENTS_PER_TAB)
        events.splice(0, events.length - MAX_CDP_EVENTS_PER_TAB);
    cdpEventsByTabId.set(tabId, events);
    recordInlineBrowserResponse(tabId, method, params);
}
function chromeCall<T = void>(fn: (done: (result: T) => void) => void): Promise<T> {
    return new Promise((resolve, reject) => {
        try {
            fn((result) => {
                const error = chrome.runtime.lastError;
                if (error)
                    reject(new Error(error.message));
                else
                    resolve(result);
            });
        }
        catch (error) {
            reject(error);
        }
    });
}
function storageGet(key: string): Promise<Record<string, unknown>> {
    return chrome.storage.local.get(key);
}
function storageSet(value: Record<string, unknown>) {
    return chrome.storage.local.set(value);
}
const groupHasColor = async (id: number, color: "green" | "blue") => (await chrome.tabGroups?.get(id).catch(() => null))?.color === color;
const sessionStorage = createSessionStorage({ sessions, get: storageGet, set: storageSet, getTab, sessionState,
    groupIsGreen: IS_FIREFOX ? undefined : async (id, windowId) => {
        const group = await chrome.tabGroups?.get(id).catch(() => null);
        return group?.id === id && group.color === "green" && group.windowId === windowId;
    } });
const persistSessions = () => ready ? sessionStorage.persistSessions() : Promise.resolve();
async function getTab(tabId: number) {
    try { return await chrome.tabs.get(tabId); }
    catch (error) {
        if (!/^(?:No tab with id\b|Invalid tab ID\b)/i.test(String(record(error).message ?? error))) throw error;
        forgetClosedTab(tabId);
        throw ownershipError("TAB_NOT_FOUND", `Tab ${tabId} no longer exists.`);
    }
}
async function queryTabs(queryInfo: Browser.tabs.QueryInfo) {
    return chrome.tabs.query(queryInfo);
}
async function focusedNormalWindowId() {
    const windows = await chrome.windows.getAll({ windowTypes: ["normal"] }).catch(() => []);
    return (windows.find((window) => window.focused) ?? windows[0])?.id ?? null;
}
function clearTabState(tabId: number) {
    cdpEventsByTabId.delete(tabId);
    traceBuffers.delete(tabId);
    cursorStateByTabId.delete(tabId);
    cursorInjectedTabs.delete(tabId);
    for (const [key, waiter] of cursorArrivalWaiters) {
        if (key.startsWith(`${tabId}:`)) { waiter(); cursorArrivalWaiters.delete(key); }
    }
}
const { detachTab, isDetaching, forgetDetach } = createDebuggerDetacher({ chrome, commandHealth, attachedTabs, debuggerDetached,
    detachFirefox: IS_FIREFOX ? tabId => detachFirefoxTab(chrome, rpc, tabId) : undefined });
const { trackTab, trackCreatedTab, untrackTab, ungroupTab, revokeIfUngrouped, verifyReservedTab, tabAttached, invalidateReview, recordReview, withSessionGrouping, noteTabChange, tabChangeEpoch, tabPlacementEpoch, forgetTabChanges, watchGroupColours } = createTabLifecycle({
    chrome, IS_FIREFOX, SESSION_GROUP_COLOR, sessions, sessionState, finalizedTabs, sessionStorage, getTab, findTabOwner,
    requiredSessionId, updateTurn, persistSessions, clearTabState, hideCursor: id => hideCursor(id), detachTab, commandHealth, tabTransitions, movingTabs, queryTabs,
});
const tabClaims = createTabClaims({
    getTab, queryTabs: () => queryTabs({}), findTabOwner, profileId: async () => (await profileMetadata()).profileId,
    sessionId: requiredSessionId, tabId: tabIdFromParams, normalizeTab, transitions: tabTransitions,
    policy: params => params.url_policy ?? sessions.get(params.session_id ?? params.sessionId ?? "")?.urlPolicy ?? {},
    idle: tabId => commandHealth.idle(tabId),
    hasOtherOwnedTabs: id => [...sessions].some(([owner, session]) => owner !== id && session.tabIds.size > 0),
    finalizedTabs, isReviewGroup: id => groupHasColor(id, "blue"), checkOwnership: revokeIfUngrouped,
    track: trackTab,
});
function reserveCleanup(tabId: number) {
    if (commandHealth.dialog(tabId)) throw ownershipError("DIALOG_OPEN", "Handle the native dialog before releasing this tab.");
    if (!commandHealth.canCleanup(tabId)) {
        const blocker = commandHealth.blocker(tabId);
        throw Object.assign(ownershipError("TAB_OWNERSHIP_BUSY", blocker ? `Browser work on this tab is still pending: ${blocker.method}.` : "Browser work on this tab is still pending."),
            { details: { tabId, blocker } });
    }
    return tabTransitions.begin(tabId);
}
const { cursorWaiterKey, publishCursorState, framePoint, moveMouse, hideCursor: hideTabCursor } = createCursorRuntime({ chrome, cursorInjectedTabs, cursorArrivalWaiters, cursorStatesForTab, tabIdFromParams, ensureControlledTab, IS_FIREFOX, firefoxFrameRouting, frameRouting, assertSessionUrl, cursorStateByTabId, finiteNumber });
const hideCursor = (tabId: number) => {
    const task = hideTabCursor(tabId);
    commandHealth.track(tabId, task, "cursor", "hideCursor");
    return task;
};
const withTabLock = commandHealth.run.bind(commandHealth);
const trackPending = commandHealth.track.bind(commandHealth);
const attachChromiumTab = createDebuggerAttacher({ verifyControlledTab, withTabLock, attachedTabs, isBrowserInternalUrl, getTab, chromeCall, chrome, DEBUGGER_VERSION, errorMessage, sendCdpCommand, DEFAULT_CDP_TIMEOUT_MS,
    onAttached: (tabId, deadlineAt) => frameRouting.enable(tabId, undefined, deadlineAt).catch(error => { if (record(error).code === "TIMEOUT") throw error; }),
    generation: tabId => commandHealth.generation(tabId), trackPending, keepAttached: tabId => Boolean(commandHealth.dialog(tabId)),
    detachTab, cleanupTabs: debuggerCleanupTabs, needsDetach: tabId => debuggerCleanupTabs.has(tabId) || commandHealth.blocker(tabId)?.kind === "debugger_setup",
    lifetime: commandHealth.lifetime.bind(commandHealth) });
const attachTab = IS_FIREFOX ? createFirefoxAttacher({ withTabLock, getTab, isBrowserInternalUrl, attachedTabs, chromeCall, chrome, rpc, generation: tabId => commandHealth.generation(tabId), trackPending, verifyControlledTab }) : attachChromiumTab;
function debuggerDetached(tabId: number) {
    attachedTabs.delete(tabId);
    debuggerCleanupTabs.delete(tabId);
    commandHealth.detached(tabId);
    frameRouting.forget(tabId);
    firefoxFrameRouting?.forget(tabId);
}
const { executeCdp, executeInputGesture } = createCdpRuntime({ DEFAULT_CDP_TIMEOUT_MS, IS_FIREFOX, rpc, errorMessage, attachedTabs, chrome, record, beforeDeadline, commandHealth, queryTabs, tabIdFromParams, ensureControlledTab, verifyControlledTab, assertSessionUrl, getTab, firefoxFrameRouting, frameRouting, withTabLock, guardedCdp, uploadConsent, uploadTargetUrl, sendCdpCommand, cursorIdFromParams, finiteNumber, gestureAction, moveMouse, publishCursorState, partialDispatchError, attachTab, cursorStateByTabId, framePoint, cursorStatesForTab });
function sendCdpCommand<K extends CdpMethod>(tabId: number, method: K, commandParams: CdpParams<K>, timing?: number | CdpDispatch, sessionId?: string): Promise<CdpResult<K>>;
function sendCdpCommand(tabId: number, method: string, commandParams: object, timing?: number | CdpDispatch, sessionId?: string): Promise<unknown>;
async function sendCdpCommand(tabId: number, method: string, commandParams: object, timing: number | CdpDispatch = DEFAULT_CDP_TIMEOUT_MS, sessionId?: string): Promise<unknown> {
    const options = typeof timing === "number" ? { deadlineAt: Date.now() + timing } : timing;
    const { deadlineAt } = options;
    const preflight = { tabId, method, phase: "authorization", executionState: "not_started" } as const;
    const ownerId = attachedTabs.get(tabId);
    if (!ownerId || options.ownerId && options.ownerId !== ownerId) throw ownershipError("DEBUGGER_DETACHED", "Debugger unattached for this session");
    if (isDetaching(tabId) || debuggerCleanupTabs.has(tabId) && method !== "Page.handleJavaScriptDialog")
        throw ownershipError("TAB_OWNERSHIP_BUSY", "Debugger cleanup is in progress.");
    const epoch = commandHealth.generation(tabId);
    const expectedGroup = assertRecordedTabOwner(ownerId, tabId).session.tabGroups?.get(tabId);
    const changeEpoch = tabPlacementEpoch(tabId);
    const owner = await beforeDeadline(() => verifyControlledTab(ownerId, tabId), deadlineAt, preflight);
    const verifyCurrent = () => {
        if (deadlineAt <= Date.now()) throw deadlineError(preflight);
        const current = assertRecordedTabOwner(ownerId, tabId);
        if (attachedTabs.get(tabId) !== ownerId)
            throw ownershipError("DEBUGGER_DETACHED", "Debugger detached before dispatch.");
        if (commandHealth.generation(tabId) !== epoch)
            throw ownershipError("TAB_OWNERSHIP_BUSY", "Command generation changed before dispatch.");
        if (tabPlacementEpoch(tabId) !== changeEpoch)
            throw ownershipError("TAB_OWNERSHIP_BUSY", "Tab placement changed before dispatch.");
        if (current.session !== owner.session || current.session.tabGroups?.get(tabId) !== expectedGroup)
            throw ownershipError("TAB_OWNERSHIP_BUSY", "The session or group changed before dispatch.");
        options.verifyCurrent?.();
    };
    verifyCurrent();
    return dispatchCdpCommand(chrome, commandHealth, tabId, method, commandParams, { ...options, verifyCurrent }, sessionId, IS_FIREFOX ? timeoutMs =>
        rpc.request("firefox.command", { tabId, method, commandParams, timeoutMs }, { timeoutMs: timeoutMs + 5000 }).catch(error => {
            if (commandHealth.generation(tabId) === epoch && /bridge required|connection closed|remote connection/i.test(errorMessage(error))) debuggerDetached(tabId);
            throw error;
        }) : undefined);
}
const recordInlineBrowserResponse = createInlineResponseRecorder({ downloadEvents, inlineResponseEventKeys, maxInlineResponseKeys: MAX_INLINE_RESPONSE_KEYS });
registerRuntimeMethods({ rpc, profileMetadata, setProfileLabel, attachTab, detachTab, executeCdp, executeInputGesture, resolveTabActivation, moveMouse, framePoint, tabIdFromParams, cursorIdFromParams, cursorArrivalWaiters, cursorWaiterKey, cdpEventsByTabId, traceBuffers, MAX_TRACE_CHUNKS, requiredSessionId, sessionState, updateTurn, focusedNormalWindowId, trackCreatedTab, findTabOwner, verifyControlledTab, verifyReservedTab, recordReview, tabChangeEpoch, withSessionGrouping, getTab, normalizeTab, tabClaims, reserveCleanup, assertSessionUrl, untrackTab, ensureControlledTab, hideCursor, ungroupTab, persistSessions, normalizeKeepItem, commandHealth, sessions, downloadEvents, IS_FIREFOX, attachedTabs, recordCdpEvent, sendCdpCommand, HOST_NAME, focusTab: focusTab.bind(null, chrome), nowIso, uploadConsent, reconciliationToken: () => reconciliationToken });
if (!IS_FIREFOX) chrome.debugger.onDetach.addListener(source => { if (source.tabId !== undefined) debuggerDetached(source.tabId); });
if (!IS_FIREFOX) chrome.debugger.onEvent.addListener((source, method, params) => { if (source.tabId !== undefined && attachedTabs.has(source.tabId)) frameRouting.event(source, method, params); });
if (!IS_FIREFOX)
    installChromiumEvents({ chrome, cdpEventTabId, traceBuffers, MAX_TRACE_CHUNKS, recordCdpEvent });
installNavigationPolicy({ chrome, findOwner: findTabOwner, stopLoading: tabId => sendCdpCommand(tabId, "Page.stopLoading", {}, 2000) });
function afterRestore(task: () => Promise<unknown> | void) {
    void (ready ? Promise.resolve() : restoredSessions ?? Promise.resolve()).then(task).catch(() => {});
}
function forgetClosedTab(tabId: number) {
    tabClaims.invalidate(tabId);
    movingTabs.delete(tabId);
    debuggerDetached(tabId);
    commandHealth.close(tabId);
    forgetDetach(tabId);
    clearTabState(tabId);
    noteTabChange(tabId);
    afterRestore(async () => {
        invalidateReview(tabId);
        const owner = findTabOwner(tabId);
        const saved = owner && untrackTab(owner.sessionId, tabId);
        forgetTabChanges(tabId);
        await saved;
    });
}
chrome.tabs.onRemoved.addListener(forgetClosedTab);
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (typeof changeInfo.url === "string") tabClaims.invalidate(tabId);
    if (changeInfo.status === "loading" || typeof changeInfo.url === "string") {
        cursorInjectedTabs.delete(tabId);
        noteTabChange(tabId, false);
        afterRestore(() => invalidateReview(tabId));
    }
    if (typeof changeInfo.pinned === "boolean") noteTabChange(tabId);
    if (!IS_FIREFOX && typeof changeInfo.groupId === "number") {
        // Ignore notifications generated by an ownership transition. Its
        // caller verifies the result before handing the tab back to the agent.
        const check = tabTransitions.idle(tabId) && !movingTabs.has(tabId);
        if (check) afterRestore(async () => {
            const receipt = finalizedTabs.get(tabId);
            if (receipt && changeInfo.groupId !== receipt.groupId) invalidateReview(tabId);
            await revokeIfUngrouped(tabId, tab);
        });
    }
});
if (!IS_FIREFOX) {
    chrome.tabs.onDetached?.addListener(tabId => {
        movingTabs.add(tabId);
        noteTabChange(tabId);
        tabClaims.invalidate(tabId);
        afterRestore(() => invalidateReview(tabId));
    });
    chrome.tabs.onAttached?.addListener(tabId => {
        movingTabs.delete(tabId);
        noteTabChange(tabId);
        afterRestore(() => tabAttached(tabId));
    });
    watchGroupColours(afterRestore);
}
popupRuntime = createPopupRuntime({ rpc, IS_FIREFOX, hostStatus, updateVersionBadge, connectionIdle, errorMessage, storageSet, VERSION_REMINDER_KEY, profileMetadata, publicProfile, setProfileLabel, sanitizeSemanticForPopup, uploadConsent, cursorArrivalWaiters, cursorWaiterKey, currentCursorStates });
function createAlarms() {
    chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
    chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: 1 });
}
let restoredSessions: Promise<void> | undefined;
function connectAfterRestore() {
    restoredSessions ??= sessionStorage.restoreSessions().then(() => { ready = true; }, error => { restoredSessions = undefined; throw error; });
    void restoredSessions.then(() => rpc.connect()).catch(() => { });
}
chrome.runtime.onInstalled.addListener(details => {
    profileRuntime.recordExtensionLifecycle(details.reason);
    createAlarms();
    connectAfterRestore();
    void openInstallGuide(chrome, details).catch(() => { });
});
chrome.runtime.onStartup.addListener(() => {
    createAlarms();
    connectAfterRestore();
});
chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === KEEPALIVE_ALARM)
        connectAfterRestore();
    if (alarm.name === HEARTBEAT_ALARM) {
        void updateVersionBadge();
        rpc.heartbeat();
    }
});
createAlarms();
connectAfterRestore();
