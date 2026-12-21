import type { Browser,WxtBrowser } from "wxt/browser";
import { deadlineError } from "../../../src/shared/deadline.ts";
import type { CommandHealth } from "./command-health.ts";
import type { CommandParams } from "./command-schema.ts";
import { type createSessionStorage,MAX_FINALIZED_TABS,type FinalizedTab } from "./session-storage.ts";
import { assignSessionGroup,matchesAcquiredUrl,matchesSessionGroup,readGreenSessionTab,readSessionGroupTab,releaseSessionGroup } from "./tab-groups.ts";
import { assertTabAccess,browserGroupId,isBrowserInternalUrl,ownershipError,tabNavigationPending,type TabOwnershipTransitions } from "./tab-ownership.ts";
import type { ExtensionSession,TabOwner } from "./types.ts";

export function createTabLifecycle({
    chrome, IS_FIREFOX, SESSION_GROUP_COLOR, sessions, sessionState, finalizedTabs, sessionStorage, getTab, findTabOwner,
    requiredSessionId, updateTurn, persistSessions, clearTabState, hideCursor, detachTab, commandHealth, tabTransitions, movingTabs, queryTabs,
}: {
    chrome: WxtBrowser;
    IS_FIREFOX: boolean;
    SESSION_GROUP_COLOR: "green";
    sessions: Map<string, ExtensionSession>;
    sessionState(id: string): ExtensionSession;
    finalizedTabs: Map<number, FinalizedTab>;
    sessionStorage: ReturnType<typeof createSessionStorage>;
    getTab(id: number): Promise<Browser.tabs.Tab>;
    queryTabs(query: Browser.tabs.QueryInfo): Promise<Browser.tabs.Tab[]>;
    findTabOwner(id: number): TabOwner | null;
    requiredSessionId(params: CommandParams): string;
    updateTurn(session: ExtensionSession, params: CommandParams): void;
    persistSessions(): Promise<void>;
    clearTabState(id: number): void;
    hideCursor(id: number): Promise<unknown>;
    detachTab(id: number): Promise<unknown>;
    commandHealth: CommandHealth;
    tabTransitions: TabOwnershipTransitions;
    movingTabs: Set<number>;
}) {
    const grouping = new Map<string, Promise<unknown>>();
    const consumedReviews = new Map<number, FinalizedTab>();
    function withSessionGrouping<T>(sessionId: string, action: () => Promise<T>, deadlineAt?: number) {
        const task = (grouping.get(sessionId) ?? Promise.resolve()).catch(() => {}).then(() => {
            if (deadlineAt !== undefined && deadlineAt <= Date.now()) {
                throw deadlineError({ phase: "session grouping queue", executionState: "not_started" });
            }
            return action();
        });
        grouping.set(sessionId, task);
        return task.finally(() => {
            if (grouping.get(sessionId) === task) grouping.delete(sessionId);
        });
    }
    async function ungroupTab(id: string, tabId: number) {
        if (IS_FIREFOX) return;
        const session = sessions.get(id);
        if (!session) await verifyReservedTab(id, tabId);
        else return releaseSessionGroup(chrome, session, tabId, () => verifyReservedTab(id, tabId));
    }
    function trackTab(params: CommandParams, tab: Browser.tabs.Tab & { id: number }, receipt?: FinalizedTab) {
        const sessionId = requiredSessionId(params);
        return withSessionGrouping(sessionId, () => acquireTab(params, sessionId, tab, "user", receipt), params.deadlineAt);
    }
    // createTab holds the session grouping queue while it creates and acquires its blank tab.
    function trackCreatedTab(params: CommandParams, tab: Browser.tabs.Tab & { id: number }) {
        const sessionId = requiredSessionId(params);
        const finish = tabTransitions.begin(tab.id);
        return acquireTab(params, sessionId, tab, "agent").finally(finish);
    }
    async function acquireTab(params: CommandParams, sessionId: string, tab: Browser.tabs.Tab & { id: number }, origin: string, receipt?: FinalizedTab) {
        const tabId = tab.id;
        assertTabAccess({ owner: findTabOwner(tabId), sessionId, tabId, allowUnowned: true });
        const session = sessionState(sessionId);
        updateTurn(session, params);
        try {
            const live = IS_FIREFOX ? tab : await assignSessionGroup(chrome, session, tab, SESSION_GROUP_COLOR, origin === "agent");
            if (IS_FIREFOX && browserGroupId(tab) !== null)
                (session.tabGroups ??= new Map()).set(tabId, { id: browserGroupId(tab)!, windowId: tab.windowId, origin: "existing" });
            let applied = false;
            try {
                await sessionStorage.persistSessions({
                    apply() {
                        if (receipt && finalizedTabs.get(tabId) !== receipt)
                            throw ownershipError("TAB_RECLAIM_APPROVAL_REQUIRED", "The tab changed during reclaim. Use claim-tab to request approval.");
                        applied = true;
                        const previousReview = finalizedTabs.get(tabId);
                        if (previousReview) consumedReviews.set(tabId, previousReview);
                        finalizedTabs.delete(tabId);
                        sessions.set(sessionId, session);
                        session.tabIds.add(tabId);
                        session.tabOrigins.set(tabId, origin);
                        session.activeTabId = tabId;
                        if (params.creationRequestId) (session.creationRequestIds ??= new Map()).set(tabId, params.creationRequestId);
                    },
                    rollback() {
                        const previousReview = consumedReviews.get(tabId);
                        if (previousReview) finalizedTabs.set(tabId, previousReview);
                        session.tabIds.delete(tabId);
                        session.tabOrigins.delete(tabId);
                        session.creationRequestIds?.delete(tabId);
                        if (session.activeTabId === tabId) session.activeTabId = [...session.tabIds].at(-1) ?? null;
                    },
                });
            } catch (error) {
                const failure = applied ? ownershipError(origin === "agent" ? "TAB_OWNERSHIP_STORAGE_UNAVAILABLE" : "TAB_CLAIM_STORAGE_UNAVAILABLE", "The browser could not save this tab's ownership.") : error;
                if (!IS_FIREFOX) {
                    const restored = await releaseSessionGroup(chrome, session, tabId).catch(() => false);
                    if (!restored) Object.assign(failure as Error, { executionState: "unknown", uncertain: true });
                }
                throw failure;
            }
            if (IS_FIREFOX) return live;
            const current = await readGreenSessionTab(chrome, session, tabId);
            if (current && (!receipt || (consumedReviews.get(tabId) === receipt && !tabNavigationPending(current))) &&
                current.windowId === live.windowId && matchesAcquiredUrl(live, current, origin === "agent")) return current;
            const restored = await releaseSessionGroup(chrome, session, tabId).catch(() => false);
            await untrackTab(sessionId, tabId);
            const failure = ownershipError("TAB_OWNERSHIP_REVOKED", "The tab changed before acquisition completed.");
            if (!restored) Object.assign(failure, { executionState: "unknown", uncertain: true });
            throw failure;
        } finally {
            consumedReviews.delete(tabId);
            if (!session.tabIds.has(tabId)) {
                session.tabGroups?.delete(tabId);
                session.originalTabGroups?.delete(tabId);
                if (!session.tabIds.size && sessions.get(sessionId) === session) sessions.delete(sessionId);
            }
        }
    }
    async function untrackTab(sessionId: string, tabId: number) {
        const session = sessions.get(sessionId);
        if (!session?.tabIds.has(tabId))
            return;
        session.creationRequestIds?.delete(tabId);
        session.tabIds.delete(tabId);
        session.tabOrigins.delete(tabId);
        session.tabGroups?.delete(tabId);
        session.originalTabGroups?.delete(tabId);
        if (session.activeTabId === tabId)
            session.activeTabId = [...session.tabIds].at(-1) ?? null;
        if (!session.tabIds.size)
            sessions.delete(sessionId);
        clearTabState(tabId);
        try { await persistSessions(); }
        catch { throw Object.assign(ownershipError("TAB_OWNERSHIP_STORAGE_UNAVAILABLE", "Tab control ended, but the browser could not save the ownership change."), { executionState: "unknown", uncertain: true }); }
    }
    async function revokeIfUngrouped(tabId: number, tab: Browser.tabs.Tab, nonGreenGroupId?: number) {
        const owner = findTabOwner(tabId);
        if (IS_FIREFOX || !owner || !tabTransitions.idle(tabId) || movingTabs.has(tabId)) return false;
        if (matchesSessionGroup(owner.session.tabGroups?.get(tabId), tab) && nonGreenGroupId !== tab.groupId) return false;
        const finish = tabTransitions.begin(tabId);
        try { await revokeTab(owner.sessionId, tabId); return true; }
        finally { finish(); }
    }
    async function revokeTab(sessionId: string, tabId: number) {
        const cursor = hideCursor(tabId);
        commandHealth.removed(tabId);
        const detach = detachTab(tabId);
        try {
            const [, , saved] = await Promise.allSettled([cursor, detach, untrackTab(sessionId, tabId)]);
            return saved.status === "fulfilled";
        } finally { clearTabState(tabId); }
    }
    async function verifyReservedTab(sessionId: string, tabId: number) {
        const session = sessions.get(sessionId);
        while (session) {
            const expected = session.tabGroups?.get(tabId);
            const live = await readGreenSessionTab(chrome, session, tabId, true);
            if (!live || !expected || session.tabGroups?.get(tabId) !== expected || movingTabs.has(tabId)) break;
            if (live.windowId === expected.windowId) return live;
            expected.windowId = live.windowId;
            try { await persistSessions(); }
            catch {
                throw Object.assign(ownershipError("TAB_OWNERSHIP_STORAGE_UNAVAILABLE", "The browser could not save the tab's new window."), { executionState: "unknown", uncertain: true });
            }
        }
        const failure = ownershipError("TAB_OWNERSHIP_REVOKED", "The tab left its session's green group. Request approval to claim it again.");
        if (session?.tabIds.has(tabId) && !await revokeTab(sessionId, tabId))
            Object.assign(failure, { executionState: "unknown", uncertain: true });
        throw failure;
    }
    async function tabAttached(tabId: number) {
        const tab = await getTab(tabId);
        const expected = findTabOwner(tabId)?.session.tabGroups?.get(tabId);
        const group = expected?.id === tab.groupId ? await chrome.tabGroups?.get(expected.id).catch(() => null) : null;
        if (group?.color === "green" && expected?.origin === "session" && group.windowId === tab.windowId &&
            expected.windowId !== tab.windowId && tabTransitions.idle(tabId) && !movingTabs.has(tabId) &&
            findTabOwner(tabId)?.session.tabGroups?.get(tabId) === expected) {
            expected.windowId = tab.windowId;
            await persistSessions();
        } else {
            await revokeIfUngrouped(tabId, tab, group && group.color !== "green" ? group.id : undefined);
        }
    }
    function invalidateReview(tabId: number) {
        consumedReviews.delete(tabId);
        finalizedTabs.delete(tabId);
    }
    // Bumped synchronously by every browser event that changes where a tab is or
    // what it shows (group, pin, window, navigation, group colour, removal). An
    // irreversible step snapshots it first and compares again right before acting.
    // One monotonic sequence, so a closed and reused tab ID never matches a snapshot.
    // Navigation never changes ownership, so command dispatch watches placement only.
    const tabChanges = new Map<number, number>(), placementChanges = new Map<number, number>();
    let tabChangeSequence = 0;
    const noteTabChange = (tabId: number, placement = true) => {
        tabChanges.set(tabId, ++tabChangeSequence);
        if (placement) placementChanges.set(tabId, tabChangeSequence);
    };
    const tabChangeEpoch = (tabId: number) => tabChanges.get(tabId) ?? 0;
    const tabPlacementEpoch = (tabId: number) => placementChanges.get(tabId) ?? 0;
    const forgetTabChanges = (tabId: number) => { tabChanges.delete(tabId); placementChanges.delete(tabId); };
    async function recordReview(sessionId: string, session: ExtensionSession, tabId: number, profileId: string, epoch: number) {
        const tab = await readSessionGroupTab(chrome, session, tabId, "blue");
        const groupId = session.tabGroups?.get(tabId)?.id;
        if (!session.tabIds.has(tabId) || tabChangeEpoch(tabId) !== epoch) return;
        if (!tab?.url || groupId === undefined || tab.status === "loading" ||
            (tab.pendingUrl && tab.url !== tab.pendingUrl) || isBrowserInternalUrl(tab.url)) return;
        finalizedTabs.set(tabId, { tabId, sessionId, profileId, url: tab.url, windowId: tab.windowId, groupId, urlPolicy: session.urlPolicy });
        if (finalizedTabs.size > MAX_FINALIZED_TABS) finalizedTabs.delete(finalizedTabs.keys().next().value!);
    }
    // Chrome gives a new group an automatic colour before the agent sets green or blue,
    // and may deliver that event late. Group events arrive in order, so a colour change
    // only counts as the user's once the agent's own colour for that group has been seen.
    function watchGroupColours(afterRestore: (task: () => Promise<unknown> | void) => void) {
        const agentColour = new Map<number, "green" | "blue">();
        chrome.tabGroups?.onRemoved?.addListener(group => { agentColour.delete(group.id); });
        chrome.tabGroups?.onUpdated?.addListener(group => {
            const previous = agentColour.get(group.id);
            if (group.color === "green" || group.color === "blue") agentColour.set(group.id, group.color);
            // Acquisition moves the tab to a green group, so its old review group stays blue.
            if (group.color !== "blue" && previous === "blue") {
                for (const receipt of [...finalizedTabs.values()]) {
                    if (receipt.groupId !== group.id) continue;
                    noteTabChange(receipt.tabId);
                    invalidateReview(receipt.tabId);
                }
            }
            if (group.color !== "blue" && group.color !== "green" && previous) {
                agentColour.delete(group.id);
                for (const session of sessions.values()) {
                    for (const [tabId, recorded] of session.tabGroups ?? []) if (recorded.id === group.id) noteTabChange(tabId);
                }
            }
            if (group.color === "green") return;
            afterRestore(async () => {
                // Judge the group's current colour, not a possibly stale automatic one.
                if ((await chrome.tabGroups.get(group.id).catch(() => null))?.color === "green") return;
                for (const tab of await queryTabs({ groupId: group.id })) {
                    if (tab.id !== undefined) await revokeIfUngrouped(tab.id, tab, group.id);
                }
            });
        });
    }
    return { trackTab, trackCreatedTab, untrackTab, ungroupTab, revokeIfUngrouped, verifyReservedTab, tabAttached, invalidateReview, recordReview, withSessionGrouping, noteTabChange, tabChangeEpoch, tabPlacementEpoch, forgetTabChanges, watchGroupColours };
}
