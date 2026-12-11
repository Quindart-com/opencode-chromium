import assert from "node:assert/strict";
import { test } from "bun:test";
import { createTabClaims } from "../../extension-src/entrypoints/background/tab-claims.ts";
import { TabOwnershipTransitions } from "../../extension-src/entrypoints/background/tab-ownership.ts";

const profile = "fixture-profile";
const page = "https://fixture.test/admin/groups";
const REVIEW_GROUP = 50;

// Tab 1 was finalized unchanged by agent "a"; tab 2 is still controlled by agent "b"; tab 3 is a user tab.
function fixture() {
  const tabs = new Map([
    [1, { id: 1, url: page, title: "Finished", windowId: 1, groupId: REVIEW_GROUP }],
    [2, { id: 2, url: page, title: "Busy", windowId: 1, groupId: 60 }],
    [3, { id: 3, url: page, title: "User", windowId: 1, groupId: -1 }],
  ]);
  const owners = new Map([[2, "b"]]);
  const finalizedTabs = new Map([[1, { tabId: 1, sessionId: "a", profileId: profile, url: page, windowId: 1, groupId: REVIEW_GROUP }]]);
  const tracked = [];
  const claims = createTabClaims({
    getTab: async id => ({ ...tabs.get(id) }), queryTabs: async () => [...tabs.values()],
    findTabOwner: id => (owners.has(id) ? { sessionId: owners.get(id) } : null), profileId: async () => profile,
    sessionId: params => params.session_id, tabId: params => params.tabId, policy: () => ({}),
    normalizeTab: ({ id, url }) => ({ id, url }), transitions: new TabOwnershipTransitions(), idle: () => true,
    finalizedTabs, isReviewGroup: async id => id === REVIEW_GROUP,
    track: async (params, tab) => { tracked.push([params.session_id, tab.id]); owners.set(tab.id, params.session_id); finalizedTabs.delete(tab.id); },
  });
  return { claims, tabs, tracked };
}

test("another agent's settled and in-use tabs at the exact URL are reported; user tabs are not", async () => {
  const { claims } = fixture();
  const { tabs } = await claims.openAt({ session_id: "c", profile_id: profile, url: page });
  assert.deepEqual(tabs, [{ id: 1, status: "settled" }, { id: 2, status: "in-use" }]);
  assert.deepEqual((await claims.openAt({ session_id: "c", profile_id: profile, url: page + "?x=1" })).tabs, []);
});

test("a settled tab is picked up only by a request naming its exact page", async () => {
  const { claims, tracked } = fixture();
  await assert.rejects(() => claims.reclaim({ session_id: "c", profile_id: profile, tabId: 1 }), { code: "TAB_RECLAIM_APPROVAL_REQUIRED" });
  await assert.rejects(() => claims.reclaim({ session_id: "c", profile_id: profile, tabId: 1, url: "https://fixture.test/other" }), { code: "TAB_RECLAIM_APPROVAL_REQUIRED" });
  await claims.reclaim({ session_id: "c", profile_id: profile, tabId: 1, url: page });
  assert.deepEqual(tracked, [["c", 1]]);
});

test("a settled tab that changed since it was finalized, or a tab still in use, is never picked up", async () => {
  const { claims, tabs, tracked } = fixture();
  tabs.get(1).url = page + "#edited";
  assert.deepEqual((await claims.openAt({ session_id: "c", profile_id: profile, url: page })).tabs.map(tab => tab.status), ["in-use"]);
  await assert.rejects(() => claims.reclaim({ session_id: "c", profile_id: profile, tabId: 1, url: page }), { code: "TAB_RECLAIM_APPROVAL_REQUIRED" });
  await assert.rejects(() => claims.reclaim({ session_id: "c", profile_id: profile, tabId: 2, url: page }), { code: "TAB_RECLAIM_APPROVAL_REQUIRED" });
  assert.deepEqual(tracked, []);
});

for (const state of [{ status: "loading" }, { pendingUrl: page }]) {
  test(`a finalized tab with ${Object.keys(state)[0]} navigation is never picked up`, async () => {
    const { claims, tabs, tracked } = fixture();
    const params = { session_id: "c", profile_id: profile, url: page };
    Object.assign(tabs.get(1), state);
    assert.deepEqual((await claims.openAt(params)).tabs, [{ id: 2, status: "in-use" }]);
    await assert.rejects(() => claims.reclaim({ ...params, tabId: 1 }), { code: "TAB_RECLAIM_APPROVAL_REQUIRED" });
    assert.deepEqual(tracked, []);
  });
}
