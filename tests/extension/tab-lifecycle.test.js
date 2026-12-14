import assert from "node:assert/strict";
import { test } from "bun:test";
import { AgentBrowserRuntime } from "../../src/core/runtime.ts";
import { createAuditBrowser } from "./fixtures/tab-runtime.mjs";

const owner = "owner";
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
async function fixture(engine) {
  const browser = createAuditBrowser(engine);
  await browser.boot();
  const call = (method, params = {}, session = owner) => browser.call(method, session, params);
  const ok = async (...args) => {
    const response = await call(...args);
    assert.ifError(response.error);
    return response.result;
  };
  const claim = async tabId => {
    const { claimToken } = await ok("prepareTabClaim", { tabId });
    return ok("claimUserTab", { tabId, claimToken });
  };
  const create = async params => (await ok("createTab", params)).id;
  const color = id => browser.groups.get(browser.tabs.get(id).groupId)?.color;
  return { ...browser, call, ok, claim, create, color };
}

for (const [name, move] of [
  ["ungroup", (b, id) => b.update(id, { groupId: -1 }, true)],
  ["drag out into another group", (b, id) => b.update(id, { groupId: 900 }, true)],
  ["move out to a different window", (b, id) => b.move(id, 2, -1)],
]) {
  test(`${name} releases a handoff, detaches, clears state and permits an approved claim`, async () => {
    const b = await fixture();
    const tabId = await b.create();
    assert.equal((await b.ok("finalizeTabs", { keep: [{ tabId, status: "handoff" }] })).tabs[0].status, "kept");
    await b.ok("attach", { tabId });
    await b.ok("trace.begin", { tabId });
    move(b, tabId);
    await tick();
    assert.equal(b.attached.has(tabId), false);
    assert.equal((await b.ok("getTabs")).tabs.length, 0);
    assert.equal(await b.ok("getSelectedTab"), null);
    assert.ok((await b.call("getTab", { tabId })).error);
    await b.claim(tabId);
    assert.equal(b.color(tabId), "green");
    assert.equal((await b.ok("trace.collect", { tabId })).collecting, false);
  });
}

test("reordering within a green group and moving the whole group preserve ownership", async () => {
  const b = await fixture();
  const tabId = await b.create(), siblingId = await b.create();
  const groupId = b.tabs.get(tabId).groupId;
  b.update(tabId, { groupId, index: 1 }, true);
  b.groups.get(groupId).windowId = 2;
  b.move(tabId, 2, groupId);
  b.move(siblingId, 2, groupId);
  await b.ok("reloadTab", { tabId });
  assert.deepEqual((await b.ok("getTabs")).tabs.map(tab => tab.id), [tabId, siblingId]);
  await b.boot();
  assert.equal((await b.ok("getTabs")).tabs.length, 2);
  assert.equal((await b.ok("releaseTab", { tabId: siblingId })).released, true);
});

test("a debugger disconnect during preflight stops dispatch without misreporting a group change", async () => {
  const b = await fixture();
  const tabId = await b.create();
  await b.ok("attach", { tabId });
  const check = b.pauseOperation("readGroup");
  const pending = b.call("executeCdp", { tabId, method: "Page.reload" });
  await check.entered;
  b.disconnectDebugger(tabId);
  check.resume();
  const { error } = await pending;
  assert.equal(error.data.code, "DEBUGGER_DETACHED");
  assert.equal(b.color(tabId), "green");
  assert.equal(b.effects.some(effect => effect.method === "Page.reload"), false);
  assert.equal(b.attached.has(tabId), false);
});

test("an undelivered group change prevents pending attach and all tab effects", async () => {
  const b = await fixture();
  const tabId = await b.create();
  const read = b.pauseTabRead(tabId);
  const attach = b.call("attach", { tabId });
  await read.entered;
  b.update(tabId, { groupId: -1 }, false);
  read.resume();
  assert.equal((await attach).error.data.code, "TAB_OWNERSHIP_REVOKED");
  for (const method of ["reloadTab", "activateTab", "executeCdp", "inputGesture"]) {
    assert.ok((await b.call(method, { tabId, method: "Page.navigate" })).error);
  }
  assert.deepEqual(b.effects, []);
});

test("restart drops mismatched ownership and keeps committed creation receipts", async () => {
  const b = await fixture();
  const gone = await b.create();
  const tabId = await b.create({ creationRequestId: "creation-id" });
  b.update(gone, { groupId: b.tabs.get(tabId).groupId + 1 }, false);
  await b.boot();
  b.update(gone, { groupId: b.tabs.get(tabId).groupId }, false);
  await b.boot();
  const { tabs } = await b.ok("getTabs");
  assert.deepEqual(tabs.map(tab => [tab.id, tab.creationRequestId]), [[tabId, "creation-id"]]);
  assert.ok((await b.ok("prepareTabClaim", { tabId: gone })).claimToken);
});

test("a create request picks up an unchanged finished tab or reports a busy tab and creates its own", async () => {
  const b = await fixture();
  const url = "https://audit.invalid/fixture";
  const tabId = await b.create();
  b.update(tabId, { url, title: "Busy tab title" }, true);
  assert.equal((await b.call("getTabsAt", { url }, "another")).error?.code, -32601);
  const busy = await b.ok("createTab", { reuseUrl: url }, "another");
  assert.notEqual(busy.id, tabId);
  assert.equal(busy.openElsewhere, true);
  assert.equal(busy.inUse, undefined);
  assert.ok(!JSON.stringify(busy).includes("Busy tab title"));
  await b.ok("finalizeTabs", { keep: [{ tabId, status: "deliverable" }] });
  const picked = await b.ok("createTab", { reuseUrl: url, creationRequestId: "pickup" }, "another");
  assert.equal(picked.id, tabId);
  assert.equal(picked.reusedTab, "settled");
  assert.equal((await b.ok("getTabs", {}, "another")).tabs.find(tab => tab.id === tabId).creationRequestId, "pickup");
});

test("a controlled tab reports pending navigation from either a pending URL or loading status", async () => {
  const b = await fixture();
  const tabId = await b.create();
  for (const state of [{ pendingUrl: "https://next.example", status: "complete" }, { pendingUrl: undefined, status: "loading" }]) {
    b.update(tabId, state, false);
    assert.equal((await b.ok("getTab", { tabId })).navigationPending, true);
  }
  b.update(tabId, { status: "complete" }, false);
  assert.equal((await b.ok("getTab", { tabId })).navigationPending, false);
});

test("navigation starting during pickup prevents the tab from being returned as acquired", async () => {
  const b = await fixture();
  const url = "https://audit.invalid/fixture";
  const tabId = await b.create();
  b.update(tabId, { url }, true);
  await b.ok("finalizeTabs", { keep: [{ tabId, status: "deliverable" }] });
  const save = b.pauseOperation("persistSessions");
  const reclaim = b.call("reclaimTab", { tabId, url }, "another");
  await save.entered;
  b.update(tabId, { status: "loading" }, false);
  save.resume();
  assert.equal((await reclaim).error?.data?.code, "TAB_OWNERSHIP_REVOKED");
  assert.deepEqual((await b.ok("getTabs", {}, "another")).tabs, []);
});

for (const fault of ["group", "color", "persistSessions"]) {
  test(`${fault} failure rolls back create and grouped claim`, async () => {
    const b = await fixture();
    const tabId = b.addTab({ groupId: 900 }).id;
    const created = await b.fault(fault, () => b.call("createTab"));
    const isStorage = fault === "persistSessions";
    assert.equal(created.error.data.code, isStorage ? "TAB_OWNERSHIP_STORAGE_UNAVAILABLE" : "TAB_GROUP_UNAVAILABLE");
    assert.equal(created.error.data.executionState, "not_started");
    assert.deepEqual([...b.tabs.keys()], [tabId]);
    const { claimToken } = await b.ok("prepareTabClaim", { tabId });
    const claimed = await b.fault(fault, () => b.call("claimUserTab", { tabId, claimToken }));
    assert.equal(claimed.error.data.code, isStorage ? "TAB_CLAIM_STORAGE_UNAVAILABLE" : "TAB_GROUP_UNAVAILABLE");
    assert.equal(b.tabs.get(tabId).groupId, 900);
    await b.boot();
    assert.equal((await b.ok("getTabs")).tabs.length, 0);
  });
}

test("a pinned tab cannot be acquired and a failed create close reports the remaining tab", async () => {
  const b = await fixture();
  const tabId = b.addTab({ pinned: true }).id;
  const { claimToken } = await b.ok("prepareTabClaim", { tabId });
  assert.equal((await b.call("claimUserTab", { tabId, claimToken })).error.data.code, "TAB_GROUP_UNAVAILABLE");
  const failed = await b.fault("group", () => b.fault("remove", () => b.call("createTab")));
  assert.equal(failed.error.data.executionState, "unknown");
  assert.ok(b.tabs.has(failed.error.data.details.tabId));
  assert.equal((await b.ok("getTabs")).tabs.length, 0);
});

for (const method of ["closeTab", "releaseTab", "finalizeTabs"]) {
  test(`${method} leaves the tab alone if the user ungroups it during debugger detach`, async () => {
    const b = await fixture();
    const tabId = b.addTab({ groupId: 900 }).id;
    await b.claim(tabId);
    await b.ok("attach", { tabId });
    const detach = b.pauseOperation("detach");
    const action = b.call(method, { tabId });
    await detach.entered;
    b.update(tabId, { groupId: -1 }, true);
    detach.resume();
    const response = await action;
    if (method === "finalizeTabs") {
      assert.equal(response.result.partial, true);
      assert.equal(response.result.tabs[0].status, "revoked");
    } else {
      assert.equal(response.error.data.code, "TAB_OWNERSHIP_REVOKED");
    }
    assert.equal(b.tabs.get(tabId).groupId, -1);
    assert.equal(b.attached.has(tabId), false);
    assert.deepEqual((await b.ok("getTabs")).tabs, []);
    assert.deepEqual((await b.ok("getReclaimableTabs")).tabs, []);
    await b.boot();
    assert.deepEqual((await b.ok("getTabs")).tabs, []);
  });
}

test("claim rolls back persisted ownership when the group changes color during the save", async () => {
  const b = await fixture();
  const tabId = b.addTab({ groupId: 900 }).id;
  const { claimToken } = await b.ok("prepareTabClaim", { tabId });
  const save = b.pauseOperation("persistSessions");
  const claim = b.call("claimUserTab", { tabId, claimToken });
  await save.entered;
  b.updateGroup(b.tabs.get(tabId).groupId, { color: "red" });
  save.resume();
  assert.equal((await claim).error.data.code, "TAB_OWNERSHIP_REVOKED");
  assert.equal(b.tabs.get(tabId).groupId, 900);
  assert.deepEqual(b.storage.OPENCODE_BROWSER_SESSIONS, {});
  await b.boot();
  assert.deepEqual((await b.ok("getTabs")).tabs, []);
});

test("a late automatic colour for the agent's new green group does not revoke or block it", async () => {
  const b = await fixture();
  const tabId = await b.create();
  const groupId = b.tabs.get(tabId).groupId;
  b.emitGroupEvent({ ...b.groups.get(groupId), color: "grey" });
  await tick();
  assert.equal(b.color(tabId), "green");
  assert.deepEqual((await b.ok("getTabs")).tabs.map(tab => tab.id), [tabId]);
  await b.ok("attach", { tabId });
  assert.ifError((await b.call("executeCdp", { tabId, method: "Page.reload" })).error);
});

test("the automatic colour of the new review group keeps the reclaim offer", async () => {
  const b = await fixture();
  const tabId = await b.create();
  b.update(tabId, { url: "https://audit.invalid/agent-page", status: "complete" }, true);
  await b.ok("finalizeTabs");
  await tick();
  assert.equal(b.color(tabId), "blue");
  assert.deepEqual((await b.ok("getReclaimableTabs")).tabs.map(tab => tab.id), [tabId]);
  assert.equal((await b.ok("reclaimTab", { tabId })).id, tabId);
});

test("failed creation leaves a tab open once the user has navigated it", async () => {
  const b = await fixture();
  const tabId = b.addTab().id + 1;
  const read = b.pauseTabRead(tabId);
  const created = b.call("createTab");
  await read.entered;
  b.update(tabId, { url: "https://audit.invalid/user-page" }, true);
  read.resume();
  const { error } = await created;
  assert.equal(error.data.details.leftOpen, true);
  assert.ok(b.tabs.has(tabId), "the user's tab must stay open");
  assert.equal((await b.ok("getTabs")).tabs.length, 0);
});

test("a navigation during finalization earns no approval-free reclaim receipt", async () => {
  const b = await fixture();
  const tabId = await b.create();
  b.update(tabId, { url: "https://audit.invalid/agent-page", status: "complete" }, true);
  const review = b.pauseOperation("reviewGrouping");
  const finalize = b.ok("finalizeTabs");
  await review.entered;
  b.update(tabId, { url: "https://audit.invalid/user-page", status: "complete" }, true);
  review.resume();
  await finalize;
  assert.deepEqual((await b.ok("getReclaimableTabs")).tabs, []);
  assert.equal((await b.call("reclaimTab", { tabId })).error.data.code, "TAB_RECLAIM_APPROVAL_REQUIRED");
});

test("naming during finalization leaves the blue review group intact", async () => {
  const b = await fixture();
  const tabId = await b.create();
  const review = b.pauseOperation("reviewGrouping");
  const finalize = b.ok("finalizeTabs");
  await review.entered;
  assert.equal(b.color(tabId), "blue");
  const group = b.groups.get(b.tabs.get(tabId).groupId);
  const name = b.ok("nameSession", { name: "Next task" });
  await tick();
  assert.equal(group.color, "blue");
  assert.equal(group.title, "OpenCode");
  review.resume();
  assert.equal((await finalize).partial, false);
  await name;
  assert.equal(b.color(tabId), "blue");
  assert.deepEqual((await b.ok("getReclaimableTabs")).tabs.map(tab => tab.id), [tabId]);
  const next = await b.create();
  assert.equal(b.groups.get(b.tabs.get(next).groupId).title, "Next task");
});

test("concurrent creations share a group and release restores original group provenance after restart", async () => {
  const b = await fixture();
  const ids = await Promise.all(Array.from({ length: 6 }, () => b.create()));
  const groupId = b.tabs.get(ids[0]).groupId;
  assert.ok(ids.every(id => b.tabs.get(id).groupId === groupId && b.color(id) === "green"));
  const tabId = b.addTab({ groupId: 900 }).id;
  await b.claim(tabId);
  assert.equal(b.tabs.get(tabId).groupId, groupId);
  await b.boot();
  assert.equal((await b.ok("releaseTab", { tabId })).released, true);
  assert.equal(b.tabs.get(tabId).groupId, 900);
  await b.claim(tabId);
  b.groups.delete(900);
  await b.ok("releaseTab", { tabId });
  assert.equal(b.color(tabId), "purple");
  assert.equal(b.groups.get(b.tabs.get(tabId).groupId).title, "Personal");
});

test("storage failure during release or finalization is reported without resurrecting control", async () => {
  const b = await fixture();
  const tabId = await b.create();
  const release = await b.fault("persistSessions", () => b.call("releaseTab", { tabId }));
  assert.equal(release.error.data.code, "TAB_OWNERSHIP_STORAGE_UNAVAILABLE");
  const next = await b.create();
  const finalized = await b.fault("persistSessions", () => b.ok("finalizeTabs"));
  assert.equal(finalized.partial, true);
  assert.equal(finalized.tabs[0].status, "released_unpersisted");
  assert.equal(b.color(next), "blue");
  await b.boot();
  assert.equal((await b.ok("getTabs")).tabs.length, 0);
});

test("release restores tabs to the same replacement group after a worker restart", async () => {
  const b = await fixture();
  const first = b.addTab({ groupId: 900 }).id;
  const second = b.addTab({ groupId: 900 }).id;
  await b.claim(first);
  await b.claim(second);
  b.groups.delete(900);
  await b.ok("releaseTab", { tabId: first });
  const replacementId = b.tabs.get(first).groupId;
  assert.notEqual(replacementId, 900);
  assert.equal(b.color(first), "purple");
  await b.boot();
  await b.ok("releaseTab", { tabId: second });
  assert.equal(b.tabs.get(second).groupId, replacementId);
});

test("turn end reports a session save failure alongside per-tab cleanup failures", async () => {
  const b = await fixture();
  const tabId = await b.create();
  await b.ok("attach", { tabId });
  const result = await b.fault("persistSessions", () => b.fault("detach", () => b.ok("turnEnded")));
  assert.equal(result.partial, true);
  assert.equal(result.reason, "STATE_NOT_SAVED");
  assert.deepEqual(result.tabs, [{ tabId, debuggerAttached: true, reasons: ["DETACH_FAILED", "DEBUGGER_STILL_ATTACHED"] }]);
});

test("only the original session and profile can reclaim an unchanged review tab in the same worker", async () => {
  const b = await fixture();
  const tabId = b.addTab().id;
  await b.claim(tabId);
  await b.ok("finalizeTabs");
  assert.equal(b.color(tabId), "blue");
  assert.equal((await b.call("reclaimTab", { tabId }, "other")).error.data.code, "TAB_RECLAIM_APPROVAL_REQUIRED");
  assert.equal((await b.call("reclaimTab", { tabId, profile_id: "other" })).error.data.code, "TAB_CLAIM_PROFILE_MISMATCH");
  assert.equal((await b.call("reclaimTab", { tabId, url_policy: { allowedOrigins: ["https://example.invalid"] } })).error.data.code, "URL_POLICY_BLOCKED");
  assert.equal((await b.ok("reclaimTab", { tabId })).id, tabId);
  assert.equal(b.color(tabId), "green");
});

test("reclaim requires approval after restart even for an unchanged review tab", async () => {
  const b = await fixture();
  const tabId = await b.create();
  await b.ok("finalizeTabs");
  assert.equal((await b.ok("getReclaimableTabs")).tabs.length, 1);
  await b.boot();
  assert.equal((await b.call("reclaimTab", { tabId })).error.data.code, "TAB_RECLAIM_APPROVAL_REQUIRED");
  assert.deepEqual((await b.ok("getReclaimableTabs")).tabs, []);
  await b.claim(tabId);
  assert.equal(b.color(tabId), "green");
});

test("a same-URL reload invalidates a receipt even if storage fails and a legacy receipt survives restart", async () => {
  const b = await fixture();
  const tabId = await b.create();
  await b.ok("finalizeTabs");
  const { groupId, windowId, url } = b.tabs.get(tabId);
  b.storage.OPENCODE_BROWSER_FINALIZED_TABS = [{ tabId, sessionId: owner, profileId: "audit-profile", groupId, windowId, url }];
  await b.fault("persistSessions", async () => {
    b.update(tabId, { status: "loading" }, true);
    await tick();
    b.update(tabId, { status: "complete" }, true);
    assert.equal((await b.call("reclaimTab", { tabId })).error.data.code, "TAB_RECLAIM_APPROVAL_REQUIRED");
  });
  assert.equal(b.storage.OPENCODE_BROWSER_FINALIZED_TABS.length, 1);
  await b.boot();
  assert.equal((await b.call("reclaimTab", { tabId })).error.data.code, "TAB_RECLAIM_APPROVAL_REQUIRED");
  assert.deepEqual((await b.ok("getReclaimableTabs")).tabs, []);
});

test("reclaimable listing offers only this session's unchanged review tabs without acquiring them", async () => {
  const b = await fixture();
  const kept = b.addTab().id, moved = b.addTab().id, foreign = b.addTab().id;
  await b.claim(kept);
  await b.claim(moved);
  const { claimToken } = await b.ok("prepareTabClaim", { tabId: foreign }, "other");
  await b.ok("claimUserTab", { tabId: foreign, claimToken }, "other");
  await b.ok("finalizeTabs");
  await b.ok("finalizeTabs", {}, "other");
  b.update(moved, { url: "https://audit.invalid/elsewhere" }, true);
  const { tabs } = await b.ok("getReclaimableTabs");
  assert.deepEqual(tabs.map(tab => [tab.id, tab.action]), [[kept, "reclaim-tab"]]);
  assert.equal(b.color(kept), "blue");
  assert.equal((await b.ok("getTabs")).tabs.length, 0);
  assert.deepEqual((await b.ok("getTabs", { includeReclaimable: true })).reclaimableTabs, tabs);
  assert.deepEqual((await b.ok("createTab", { includeReclaimable: true })).reclaimableTabs, tabs);
  assert.equal(b.color(kept), "blue");
  assert.equal((await b.call("getReclaimableTabs", { profile_id: "other" })).error.data.code, "TAB_CLAIM_PROFILE_MISMATCH");
  assert.equal((await b.ok("getReclaimableTabs", {}, "third")).tabs.length, 0);
});

for (const [name, change] of [
  ["navigation", (b, id) => {
    b.update(id, { url: "https://changed.invalid" }, true);
    b.update(id, { url: "about:blank" }, true);
  }],
  ["window move", (b, id) => b.move(id, 2, b.tabs.get(id).groupId)],
  ["new group", (b, id) => b.update(id, { groupId: 900 }, false)],
]) {
  test(`reclaim requires a normal approved claim after ${name}`, async () => {
    const b = await fixture();
    const tabId = await b.create();
    await b.ok("finalizeTabs");
    change(b, tabId);
    await tick();
    assert.equal((await b.call("reclaimTab", { tabId })).error.data.code, "TAB_RECLAIM_APPROVAL_REQUIRED");
    await b.claim(tabId);
    assert.equal(b.color(tabId), "green");
  });
}

test("Firefox keeps ownership without tab groups and finalizes without a review receipt", async () => {
  const b = await fixture("firefox");
  const tabId = await b.create();
  b.move(tabId, 2, -1);
  await b.boot();
  await b.ok("reloadTab", { tabId });
  assert.equal((await b.ok("getTabs")).tabs[0].id, tabId);
  assert.equal((await b.ok("finalizeTabs")).tabs[0].status, "released");
  assert.equal((await b.call("reclaimTab", { tabId })).error.data.code, "TAB_RECLAIM_APPROVAL_REQUIRED");
});

test("Firefox frame search returns results after a post-click tab check overlaps turn cleanup", async () => {
  const b = await fixture("firefox");
  const tabId = await b.create();
  b.update(tabId, { url: "https://audit.invalid/" });
  await b.ok("attach", { tabId });
  const runtime = new AgentBrowserRuntime({ artifactStore: { close() {} }, hostRequest: async () => ({}) });
  const session = runtime.getSession(owner);
  session.activeTabId = tabId;
  runtime.selectProfile = async () => ({ profileId: "audit-profile" });
  const match = { selector: "#frame-choice", frameId: "child" };
  runtime.invoke = async name => {
    if (name === "browser_list_tabs") return b.ok("getTabs");
    if (name === "browser_read_view") return { view: "Frame choose" };
    assert.equal(name, "browser_page_search");
    assert.equal(runtime.operationScope.getStore()?.frameId, "child");
    return { results: [match] };
  };
  const before = await runtime.sessionTabs(session);
  const detach = b.pauseOperation("detach");
  const cleanup = b.ok("turnEnded");
  try {
    try {
      await detach.entered;
      await runtime.detectTabTransition({ action: "click" }, tabId, before, session);
    } finally { detach.resume(); await cleanup; }
    const observation = await runtime.observe({ sessionId: owner, mode: "search", target: { frameId: "child" }, query: "Frame choose", searchStrategy: "lexical", detail: "compact" });
    assert.deepEqual(observation.result?.results, [match]);
  } finally { runtime.close(); }
});

test("handoff preserves and saves a whole green group move during reserved detach", async () => {
  const b = await fixture();
  const tabId = await b.create();
  const groupId = b.tabs.get(tabId).groupId;
  await b.ok("attach", { tabId });
  const detach = b.pauseOperation("detach");
  const finalize = b.ok("finalizeTabs", { keep: [{ tabId, status: "handoff" }] });
  try {
    await detach.entered;
    b.groups.get(groupId).windowId = 2;
    b.move(tabId, 2, groupId);
    await tick();
  } finally { detach.resume(); }
  assert.deepEqual(await finalize, { partial: false, tabs: [{ tabId, status: "kept" }] });
  assert.equal(b.storage.OPENCODE_BROWSER_SESSIONS[owner].tabGroups[tabId].windowId, 2);
  assert.equal(b.color(tabId), "green");
});

for (const method of ["finalizeTabs", "releaseTab", "nameSession", "createTab", "claimUserTab"]) {
  test(`${method} does not change ownership or groups after timing out in the grouping queue`, async () => {
    const b = await fixture();
    const tabId = await b.create();
    const claimId = b.addTab({ groupId: 900 }).id;
    const { claimToken } = await b.ok("prepareTabClaim", { tabId: claimId });
    const activeGroup = b.tabs.get(tabId).groupId;
    const save = b.pauseOperation("persistSessions");
    const acquisition = b.create();
    try {
      await save.entered;
      const params = { tabId, deadlineAt: Date.now() + 80 };
      if (method === "nameSession") params.name = "Expired rename";
      if (method === "claimUserTab") Object.assign(params, { tabId: claimId, claimToken });
      assert.equal((await b.call(method, params)).error.data.code, "TIMEOUT");
    } finally { save.resume(); }
    const acquiredId = await acquisition;
    // A queued request with an invalid name acts as a barrier without renaming anything.
    assert.ok((await b.call("nameSession", { name: " " })).error);
    assert.deepEqual((await b.ok("getTabs")).tabs.map(tab => tab.id), [tabId, acquiredId]);
    assert.deepEqual([...b.tabs.keys()], [tabId, claimId, acquiredId]);
    assert.equal(b.tabs.get(claimId).groupId, 900);
    assert.equal(b.color(tabId), "green");
    assert.equal(b.groups.get(activeGroup).title, "OpenCode");
  });
}

test("an expired grouping request reports a not_started timeout when dequeued", async () => {
  const b = await fixture();
  const tabId = await b.create();
  const { error } = await b.call("finalizeTabs", { deadlineAt: Date.now() - 1 });
  assert.equal(error.data.code, "TIMEOUT");
  assert.equal(error.data.executionState, "not_started");
  assert.equal(b.color(tabId), "green");
});

for (const [change, apply] of [
  ["ungroups the tab", (b, tabId) => b.update(tabId, { groupId: -1 }, true)],
  ["recolors the group", (b, tabId) => b.updateGroup(b.tabs.get(tabId).groupId, { color: "red" })],
]) {
  test(`finalize reports revoked delivery when the user ${change} during the review update`, async () => {
    const b = await fixture();
    const tabId = await b.create();
    const review = b.pauseOperation("reviewGrouping");
    const finalize = b.ok("finalizeTabs");
    try {
      await review.entered;
      apply(b, tabId);
    } finally { review.resume(); }
    const result = await finalize;
    assert.equal(result.partial, true);
    assert.equal(result.tabs[0].status, "revoked");
    assert.deepEqual((await b.ok("getReclaimableTabs")).tabs, []);
    assert.equal((await b.call("reclaimTab", { tabId })).error.data.code, "TAB_RECLAIM_APPROVAL_REQUIRED");
  });
}

test("release reports a partial result when the original group cannot be restored", async () => {
  const b = await fixture();
  const tabId = b.addTab({ groupId: 900 }).id;
  await b.claim(tabId);
  const result = await b.fault("group", () => b.ok("releaseTab", { tabId }));
  assert.deepEqual(result, { released: true, tabId, origin: "user", groupRestored: false, partial: true });
  assert.equal(b.tabs.get(tabId).groupId, -1);
  assert.deepEqual(b.storage.OPENCODE_BROWSER_SESSIONS, {});
});

test("nameSession reports a partial result when the visible rename cannot be saved", async () => {
  const b = await fixture();
  const tabId = await b.create();
  const result = await b.fault("persistSessions", () => b.ok("nameSession", { name: "New name" }));
  assert.deepEqual(result, { partial: true, reason: "STATE_NOT_SAVED" });
  assert.equal(b.groups.get(b.tabs.get(tabId).groupId).title, "New name");
  assert.equal(b.storage.OPENCODE_BROWSER_SESSIONS[owner].name, null);
});

for (const [change, apply] of [
  ["pins", (b, tabId) => b.update(tabId, { pinned: true }, true)],
  ["moves", (b, tabId) => b.move(tabId, 2, -1)],
]) {
  test(`create leaves the new blank tab open when the user ${change} it during failed acquisition`, async () => {
    const b = await fixture();
    const tabId = b.addTab().id + 1;
    const read = b.pauseTabRead(tabId);
    const created = b.call("createTab");
    try {
      await read.entered;
      assert.equal(b.tabs.get(tabId).url, "about:blank");
      apply(b, tabId);
    } finally { read.resume(); }
    const { error } = await created;
    assert.equal(error.data.details?.leftOpen, true);
    assert.ok(b.tabs.has(tabId));
    assert.deepEqual((await b.ok("getTabs")).tabs, []);
  });
}

for (const color of ["red", "green"]) {
  test(`recoloring a finalized review group ${color} and back to blue requires approval to reclaim`, async () => {
    const b = await fixture();
    const tabId = await b.create();
    await b.ok("finalizeTabs");
    assert.deepEqual((await b.ok("getReclaimableTabs")).tabs.map(tab => tab.id), [tabId]);
    const groupId = b.tabs.get(tabId).groupId;
    b.updateGroup(groupId, { color });
    b.updateGroup(groupId, { color: "blue" });
    await tick();
    assert.deepEqual((await b.ok("getReclaimableTabs")).tabs, []);
    assert.equal((await b.call("reclaimTab", { tabId })).error.data.code, "TAB_RECLAIM_APPROVAL_REQUIRED");
  });
}
