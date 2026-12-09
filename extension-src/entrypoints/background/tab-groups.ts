import type { Browser,WxtBrowser } from "wxt/browser";
import { browserGroupId,isBrowserInternalUrl,ownershipError } from "./tab-ownership.ts";
import type { ExtensionSession,OriginalTabGroup } from "./types.ts";

export function matchesSessionGroup(group: { id: number; origin: "existing" | "session" } | undefined, tab: Browser.tabs.Tab) {
  return group?.origin === "session" && group.id === browserGroupId(tab) && !tab.pinned && !tab.incognito;
}

export function readGreenSessionTab(chrome: WxtBrowser, session: ExtensionSession, tabId: number, allowWindowMove = false) {
  return readSessionGroupTab(chrome, session, tabId, "green", allowWindowMove);
}

export async function readSessionGroupTab(chrome: WxtBrowser, session: ExtensionSession, tabId: number, color: "green" | "blue", allowWindowMove = false) {
  const expected = session.tabGroups?.get(tabId);
  if (expected?.origin !== "session") return null;
  const group = await chrome.tabGroups?.get(expected.id).catch(() => null);
  if (group?.id !== expected.id || group.color !== color || (!allowWindowMove && group.windowId !== expected.windowId)) return null;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return tab && session.tabIds.has(tabId) && session.tabGroups?.get(tabId) === expected &&
    tab.windowId === group.windowId && matchesSessionGroup(expected, tab) ? tab : null;
}

export function matchesAcquiredUrl(expected: Browser.tabs.Tab, live: Browser.tabs.Tab, newTab: boolean) {
  if (newTab) return (!live.url || live.url === "about:blank") && (!live.pendingUrl || live.pendingUrl === "about:blank");
  return live.url === expected.url && live.pendingUrl === expected.pendingUrl;
}

export async function assignSessionGroup(chrome: WxtBrowser, session: ExtensionSession, tab: Browser.tabs.Tab & { id: number }, color: "green", newTab = false) {
  const unavailable = () => ownershipError("TAB_GROUP_UNAVAILABLE", "The browser could not place this tab in the session's green group.");
  if (!chrome.tabs.group || !chrome.tabGroups || tab.pinned || tab.incognito) throw unavailable();
  const previousId = browserGroupId(tab);
  let original: OriginalTabGroup | undefined;
  let assignedId: number | undefined;
  try {
    if (previousId !== null) {
      const { id, windowId, title, color } = await chrome.tabGroups.get(previousId);
      original = [...session.originalTabGroups?.values() ?? []].find(group => group.replacementId === id && group.windowId === windowId)
        ?? { id, windowId, title, color };
    }
    const candidates = new Set([...session.tabGroups?.values() ?? []].filter(group => group.origin === "session").map(group => group.id));
    let reuse: number | undefined;
    for (const id of candidates) {
      const group = await chrome.tabGroups.get(id).catch(() => null);
      if (group?.windowId === tab.windowId && group.color === color) { reuse = id; break; }
    }
    const current = await chrome.tabs.get(tab.id);
    if (current.windowId !== tab.windowId || browserGroupId(current) !== previousId || !matchesAcquiredUrl(tab, current, newTab) ||
        current.pinned || current.incognito ||
        isBrowserInternalUrl(current.url) || isBrowserInternalUrl(current.pendingUrl)) throw unavailable();
    const id = await chrome.tabs.group({ tabIds: [tab.id], ...(reuse === undefined ? { createProperties: { windowId: tab.windowId } } : { groupId: reuse }) });
    assignedId = id;
    if (reuse === undefined) await chrome.tabGroups.update(id, { title: session.name ?? "OpenCode", color });
    const live = await chrome.tabs.get(tab.id);
    if (browserGroupId(live) !== id || live.windowId !== tab.windowId || !matchesAcquiredUrl(tab, live, newTab) ||
        live.pinned || live.incognito) throw unavailable();
    session.groupId = id;
    (session.tabGroups ??= new Map()).set(tab.id, { id, windowId: tab.windowId, origin: "session" });
    if (original) (session.originalTabGroups ??= new Map()).set(tab.id, original);
    return live;
  } catch {
    const failure = unavailable();
    if (assignedId !== undefined && assignedId !== previousId) {
      const restored = await restoreGroup(chrome, tab.id, assignedId, original, session).catch(() => false);
      if (!restored) Object.assign(failure, { executionState: "unknown", uncertain: true });
    }
    throw failure;
  }
}

async function restoreGroup(chrome: WxtBrowser, tabId: number, activeId: number, original?: OriginalTabGroup, session?: ExtensionSession, verify?: () => Promise<Browser.tabs.Tab>) {
  const tab = await (verify ? verify() : chrome.tabs.get(tabId));
  if (browserGroupId(tab) !== activeId || original?.id === activeId) return browserGroupId(tab) === (original?.id ?? null);
  if (original) {
    const existing = await chrome.tabGroups.get(original.replacementId ?? original.id).catch(() => null);
    if (existing?.windowId === tab.windowId) {
      await verify?.();
      const joined = await chrome.tabs.group({ tabIds: [tabId], groupId: existing.id }).then(() => true, () => false);
      if (joined) return true;
    }
    await verify?.();
    const id = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } }).catch(() => null);
    if (id !== null) {
      try {
        await chrome.tabGroups.update(id, { title: original.title, color: original.color });
      } catch {
        const current = await chrome.tabs.get(tabId);
        if (browserGroupId(current) === id && current.windowId === tab.windowId) await chrome.tabs.ungroup(tabId);
        return false;
      }
      const originals = session?.originalTabGroups;
      for (const [memberId, group] of originals ?? []) {
        if (group.id === original.id && group.windowId === original.windowId)
          originals?.set(memberId, { ...group, replacementId: id });
      }
      // A replacement restores the appearance but has a different group identity.
      return false;
    }
    await verify?.();
  }
  await chrome.tabs.ungroup(tabId);
  return !original;
}

export async function releaseSessionGroup(chrome: WxtBrowser, session: ExtensionSession, tabId: number, verify?: () => Promise<Browser.tabs.Tab>) {
  const group = session.tabGroups?.get(tabId);
  if (!chrome.tabs.ungroup || !chrome.tabGroups || group?.origin !== "session") {
    await verify?.();
    return;
  }
  return restoreGroup(chrome, tabId, group.id, session.originalTabGroups?.get(tabId), session, verify);
}

/** Reuse the session group only when every member is ready for human review. */
export async function groupReviewTabs(session: ExtensionSession, tabIds: number[], chrome: WxtBrowser, verify?: (tabId: number) => Promise<Browser.tabs.Tab>) {
  const failures = new Map<number, string>();
  if (!chrome.tabs.group || !chrome.tabGroups) return new Map(tabIds.map(id => [id, "Review grouping is unavailable."]));
  const tabs = (await Promise.all(tabIds.map(async id => {
    try {
      const tab = await (verify ? verify(id) : chrome.tabs.get(id));
      const groupId = browserGroupId(tab);
      if (groupId !== null && session.tabIds.has(id) && matchesSessionGroup(session.tabGroups?.get(id), tab) &&
          !isBrowserInternalUrl(tab.url) && !isBrowserInternalUrl(tab.pendingUrl)) return { id, windowId: tab.windowId, groupId };
      failures.set(id, "The tab left its active group or is unavailable for review.");
      return null;
    } catch (error) {
      failures.set(id, error instanceof Error ? error.message : "Could not read the tab for review grouping.");
      return null;
    }
  }))).filter(tab => tab !== null);
  const reviewIds = new Set(tabs.map(tab => tab.id));
  for (const windowId of new Set(tabs.map(tab => tab.windowId))) {
    const windowTabs = tabs.filter(tab => tab.windowId === windowId);
    const [first, ...siblings] = windowTabs;
    if (!first) continue;
    const ids: [number, ...number[]] = [first.id, ...siblings.map(tab => tab.id)];
    const candidate = first.groupId;
    let reviewGroupId: number | undefined;
    try {
      let groupId: number | undefined;
      if (windowTabs.every(tab => tab.groupId === candidate)) {
        const members = await chrome.tabs.query({ groupId: candidate });
        if (members.every(tab => tab.id !== undefined && reviewIds.has(tab.id))) groupId = candidate;
      }
      const current = await Promise.allSettled(ids.map(id => verify ? verify(id) : readGreenSessionTab(chrome, session, id)));
      if (current.some((result, i) => result.status === "rejected" || result.value?.windowId !== windowId || browserGroupId(result.value) !== windowTabs[i]?.groupId)) {
        throw new Error("A tab moved before review grouping.");
      }
      const id = groupId ?? await chrome.tabs.group({ tabIds: ids, createProperties: { windowId } });
      reviewGroupId = id;
      await chrome.tabGroups.update(id, { title: session.name ?? "OpenCode", color: "blue" });
      for (const tabId of ids) {
        if (session.tabIds.has(tabId)) session.tabGroups?.set(tabId, { id, windowId, origin: "session" });
      }
    } catch {
      for (const { id, groupId } of windowTabs) {
        failures.set(id, "Could not group the tab for human review.");
        if (reviewGroupId !== undefined && reviewGroupId !== groupId) {
          await restoreGroup(chrome, id, reviewGroupId, { id: groupId, title: session.name ?? "OpenCode", color: "green", windowId }).catch(() => {});
        }
      }
    }
  }
  await Promise.all(tabs.map(async ({ id }) => {
    if (!failures.has(id) && !await readSessionGroupTab(chrome, session, id, "blue")) {
      failures.set(id, "The tab left its blue review group during finalization.");
    }
  }));
  return failures;
}
