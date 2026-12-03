import type { Browser,WxtBrowser } from "wxt/browser";
import { browserGroupId } from "./tab-claims.ts";
import { isBrowserInternalUrl } from "./tab-ownership.ts";
import type { ExtensionSession } from "./types.ts";

function canChangeGroup(session: ExtensionSession, tab: Browser.tabs.Tab, tabId: number) {
  const recorded = session.tabGroups?.get(tabId);
  const groupId = browserGroupId(tab);
  return recorded?.origin !== "existing" && !tab.pinned && !tab.incognito &&
    !isBrowserInternalUrl(tab.url) && !isBrowserInternalUrl(tab.pendingUrl) &&
    (groupId === null || groupId === (recorded?.id ?? session.groupId));
}

export async function assignSessionGroup(chrome: WxtBrowser, session: ExtensionSession, tab: Browser.tabs.Tab & { id: number }, color: "green") {
  if (!chrome.tabs.group || !chrome.tabGroups || tab.pinned) return;
  const existing = session.groupId === null ? null : await chrome.tabGroups.get(session.groupId).catch(() => null);
  const current = await chrome.tabs.get(tab.id);
  if (current.windowId !== tab.windowId || browserGroupId(current) !== null || !canChangeGroup(session, current, tab.id)) return;
  const reuse = existing?.windowId === tab.windowId && existing.color === color;
  const id = await chrome.tabs.group({ tabIds: [tab.id], ...(reuse ? { groupId: existing.id } : { createProperties: { windowId: tab.windowId } }) });
  if (!session.tabIds.has(tab.id)) return;
  (session.tabGroups ??= new Map()).set(tab.id, { id, windowId: tab.windowId, origin: "session" });
  if (!reuse) {
    session.groupId = id;
    await chrome.tabGroups.update(id, { title: session.name ?? "OpenCode", color }).catch(() => {});
  }
}

export async function releaseSessionGroup(chrome: WxtBrowser, session: ExtensionSession, tabId: number) {
  if (!chrome.tabs.ungroup || !chrome.tabGroups || session.tabGroups?.get(tabId)?.origin === "existing") return;
  const tab = await chrome.tabs.get(tabId);
  if (browserGroupId(tab) !== null && canChangeGroup(session, tab, tabId)) await chrome.tabs.ungroup(tabId);
}

/** Reuse the session group only when every member is ready for human review. */
export async function groupReviewTabs(session: ExtensionSession, tabIds: number[], chrome: WxtBrowser) {
  const failures = new Map<number, string>();
  if (!chrome.tabs.group || !chrome.tabGroups || !tabIds.length) return failures;
  const tabs = (await Promise.all(tabIds.map(async id => {
    if (session.tabGroups?.get(id)?.origin === "existing") return null;
    try {
      const tab = await chrome.tabs.get(id);
      return session.tabIds.has(id) && canChangeGroup(session, tab, id) ? { id, windowId: tab.windowId } : null;
    } catch {
      failures.set(id, "Could not read the tab for review grouping.");
      return null;
    }
  }))).filter(tab => tab !== null);
  const reviewIds = new Set(tabs.map(tab => tab.id));
  const existing = session.groupId === null ? null : await chrome.tabGroups.get(session.groupId).catch(() => null);
  for (const windowId of new Set(tabs.map(tab => tab.windowId))) {
    const [first, ...rest] = tabs.filter(tab => tab.windowId === windowId).map(tab => tab.id);
    if (first === undefined) continue;
    try {
      let groupId: number | undefined;
      if (existing?.windowId === windowId) {
        const members = await chrome.tabs.query({ groupId: existing.id });
        if (members.every(tab => tab.id !== undefined && reviewIds.has(tab.id))) groupId = existing.id;
      }
      const reviewGroupId = await chrome.tabs.group({ tabIds: [first, ...rest], ...(groupId === undefined ? { createProperties: { windowId } } : { groupId }) });
      // Retain the new group association if naming fails and finalization is retried.
      for (const id of [first, ...rest]) {
        if (session.tabIds.has(id)) (session.tabGroups ??= new Map()).set(id, { id: reviewGroupId, windowId, origin: "session" });
      }
      await chrome.tabGroups.update(reviewGroupId, { title: session.name ?? "OpenCode", color: "blue" });
    } catch {
      for (const id of [first, ...rest]) failures.set(id, "Could not group the tab for human review.");
    }
  }
  return failures;
}
