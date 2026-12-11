import { z } from "zod/mini";
import type { Browser } from "wxt/browser";
import { updateSessionPolicy } from "./navigation-policy.ts";
import { matchesSessionGroup } from "./tab-groups.ts";
import type { ExtensionSession } from "./types.ts";

const key = "OPENCODE_BROWSER_SESSIONS";
const urlPolicy = z.object({ allowedOrigins: z.optional(z.array(z.string())), blockedOrigins: z.optional(z.array(z.string())) });
const groupColor = z.enum(["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"]);
export type FinalizedTab = {
  tabId: number;
  sessionId: string;
  profileId: string;
  url: string;
  windowId: number;
  groupId: number;
  urlPolicy?: ExtensionSession["urlPolicy"];
};
export const MAX_FINALIZED_TABS = 256;
const storedSession = z.object({
  name: z.optional(z.nullable(z.string())),
  urlPolicy: z.optional(z.nullable(urlPolicy)),
  groupId: z.optional(z.nullable(z.int())),
  activeTabId: z.optional(z.nullable(z.int())),
  currentTurnId: z.optional(z.nullable(z.string())),
  lastActivityAt: z.optional(z.number()),
  tabOrigins: z.optional(z.record(z.string(), z.string())),
  tabIds: z.optional(z.array(z.int())),
  tabGroups: z.optional(z.record(z.string(), z.object({ id: z.int(), windowId: z.int(), origin: z.enum(["existing", "session"]) }))),
  originalTabGroups: z.optional(z.record(z.string(), z.object({ id: z.int(), windowId: z.int(), replacementId: z.optional(z.int()), title: z.optional(z.string()), color: groupColor }))),
  creationRequestIds: z.optional(z.record(z.string(), z.string())),
});

export function createSessionStorage({ sessions, get, set, getTab, sessionState, groupIsGreen }: {
  sessions: Map<string, ExtensionSession>;
  get(key: string): Promise<Record<string, unknown>>;
  set(data: Record<string, unknown>): Promise<unknown>;
  getTab(tabId: number): Promise<Browser.tabs.Tab>;
  sessionState(sessionId: string): ExtensionSession;
  groupIsGreen?(groupId: number, windowId: number): Promise<boolean>;
}) {
  let writes = Promise.resolve();
  function persistSessions(change?: { apply(): void; rollback(): void }) {
    // Serialize mutations and their snapshots so a failed acquisition cannot leak
    // into another operation's write, and older writes cannot resurrect ownership.
    writes = writes.catch(() => {}).then(async () => {
      change?.apply();
      const serialized = Object.fromEntries([...sessions].map(([id, session]) => [id, {
        tabIds: [...session.tabIds],
        tabOrigins: Object.fromEntries(session.tabOrigins),
        tabGroups: Object.fromEntries(session.tabGroups ?? []),
        originalTabGroups: Object.fromEntries(session.originalTabGroups ?? []),
        creationRequestIds: Object.fromEntries(session.creationRequestIds ?? []),
        lastActivityAt: session.lastActivityAt,
        name: session.name,
        urlPolicy: session.urlPolicy ?? null,
        groupId: session.groupId,
        activeTabId: session.activeTabId,
        currentTurnId: session.currentTurnId,
      }]));
      try { await set({ [key]: serialized }); }
      catch (error) { change?.rollback(); throw error; }
    });
    return writes;
  }
  return {
    persistSessions,
    async restoreSessions() {
      // Review receipts live in memory. After restart a missed same-URL
      // navigation cannot be distinguished from an unchanged review tab.
      const stored = (await get(key))[key];
      if (!stored || typeof stored !== "object") return;
      let pruned = false;
      for (const [id, value] of Object.entries(stored)) {
        const parsed = storedSession.safeParse(value);
        if (!parsed.success) continue;
        const row = parsed.data;
        const session = sessionState(id);
        session.lastActivityAt = row.lastActivityAt ?? 0;
        session.name = row.name ?? null;
        session.groupId = row.groupId ?? null;
        session.activeTabId = row.activeTabId ?? null;
        session.currentTurnId = row.currentTurnId ?? null;
        if (row.urlPolicy) updateSessionPolicy(session, { url_policy: row.urlPolicy });
        for (const tabId of row.tabIds ?? []) {
          let group = row.tabGroups?.[tabId];
          try {
            const tab = await getTab(tabId);
            if (!group && row.groupId != null) group = { id: row.groupId, windowId: tab.windowId, origin: "session" };
            if (groupIsGreen) {
              if (!group || !matchesSessionGroup(group, tab) || !await groupIsGreen(group.id, tab.windowId)) {
                pruned = true;
                continue;
              }
              group = { ...group, windowId: tab.windowId };
            }
          } catch { pruned = true; continue; }
          session.tabIds.add(tabId);
          session.tabOrigins.set(tabId, row.tabOrigins?.[tabId] === "user" ? "user" : "agent");
          if (group) (session.tabGroups ??= new Map()).set(tabId, group);
          const original = row.originalTabGroups?.[tabId];
          if (original) (session.originalTabGroups ??= new Map()).set(tabId, original);
          const requestId = row.creationRequestIds?.[tabId];
          if (requestId) (session.creationRequestIds ??= new Map()).set(tabId, requestId);
        }
        if (!session.tabIds.size) sessions.delete(id);
        else if (session.activeTabId === null || !session.tabIds.has(session.activeTabId)) session.activeTabId = [...session.tabIds].at(-1) ?? null;
      }
      if (pruned) await persistSessions().catch(() => {});
    },
  };
}
