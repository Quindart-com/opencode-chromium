import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spyOn, test } from "bun:test";
import { AgentBrowserRuntime } from "../../src/core/runtime.ts";
import { measureTool } from "../../src/core/telemetry.ts";
import { telemetrySampleSchema } from "../../src/shared/telemetry-schema.ts";
import { ArtifactStore } from "../../src/core/artifacts.ts";
import { parseOperationResult } from "../../src/core/operation-results.ts";
import { BrowserHostClient, BrowserHostRpcError, browserRequest } from "../../src/browser/client.ts";

function runtimeWithTabs(tabs, create = () => ({ id: 99 }), getLiveTab = tab => ({ ...tab, navigationPending: false })) {
  const runtime = new AgentBrowserRuntime({
    artifactStore: new ArtifactStore({ root: fs.mkdtempSync(path.join(os.tmpdir(), "new-tab-reuse-")) }),
    hostRequest: async method => (method === "memory.captureState" ? { enabled: false } : {}),
  });
  const requests = [], executed = [];
  const host = spyOn(BrowserHostClient.prototype, "request").mockImplementation(async (method, params) => {
    requests.push(method);
    if (method === "getTabs") return { tabs };
    if (method === "getTab") return getLiveTab(tabs.find(tab => tab.id === params.tabId));
    assert.equal(method, "createTab");
    return create(params);
  });
  runtime.selectProfile = async session => { session.profileId = "profile-1"; return { profileId: "profile-1" }; };
  runtime.invoke = async (name, args) => {
    if (name === "browser_get_tab") return { id: args.tabId };
    if (name === "browser_new_tab") return parseOperationResult(name, await browserRequest("createTab", args, { ipcPath: "new-tab-fixture", recover: false }));
    return {};
  };
  runtime.executeStep = async (step, tabId) => { executed.push([step.action, tabId]); return { done: step.action }; };
  runtime.settleStep = async () => null;
  return { runtime, requests, executed, close: async () => { host.mockRestore(); await runtime.close(); } };
}

const steps = [{ action: "navigate", url: "https://console.example.test/admin/groups" }, { action: "click", target: { ref: 3 } }];

test("site operations never allocate tabs, even on missing selection, mixed chains and retries", async () => {
  const { runtime, requests, executed, close } = runtimeWithTabs([]);
  const site = { action: "capability", capability: "site.discover", input: { localOnly: true } };
  const run = (tab, chain = [site]) => runtime.run({ sessionId: "s", tab, steps: chain });
  try {
    for (const tab of [undefined, { mode: "current" }, { mode: "new" }]) {
      assert.equal((await run(tab)).error.code, "SITE_TAB_REQUIRED");
      assert.equal((await run(tab, [steps[0], site])).error.code, "SITE_TAB_REQUIRED");
    }
    assert.equal((await run({ tabId: 7 }, [site, { ...site, input: { tabId: 8 } }])).error.code, "SITE_HANDLE_MISMATCH");
    assert.deepEqual(executed, []);
    assert.equal((await run({ mode: "current", tabId: 7 })).tabId, 7);
    assert.equal((await run(undefined, [site, site])).tabId, 7);
    assert.deepEqual(executed, Array(3).fill(["capability", 7]));
    assert.deepEqual(requests, []);
  } finally { await close(); }
});

test("saved reads reject mixed or mismatched reclaim requests before taking control", async () => {
  const { runtime, executed, close } = runtimeWithTabs([]);
  const read = { action: "capability", capability: "site.call", input: { name: "listItems" } };
  const tab = { mode: "reclaim", tabId: 7, finalize: true };
  const invoked = [];
  runtime.invoke = async name => { invoked.push(name); throw Error("TAB_RECLAIM_APPROVAL_REQUIRED"); };
  try {
    for (const chain of [[read, steps[0]], [{ ...read, input: { ...read.input, tabId: 8 } }]]) {
      assert.equal((await runtime.run({ tab, steps: chain })).ok, false);
    }
    assert.deepEqual(invoked, []);
    assert.equal((await runtime.run({ tab, steps: [read] })).ok, false);
    assert.deepEqual(invoked, ["browser_reclaim_tab"]);
    assert.deepEqual(executed, []);
  } finally { await close(); }
});

test("a new tab for a URL the session already shows reuses that tab without navigating", async () => {
  const { runtime, requests, executed, close } = runtimeWithTabs([
    { id: 7, url: "https://console.example.test/admin/apps" },
    { id: 8, url: "https://console.example.test/admin/groups" },
  ]);
  try {
    const result = await runtime.run({ sessionId: "s", tab: { mode: "new" }, steps, returnMode: "all" });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.tabId, 8);
    assert.deepEqual(requests, ["getTabs", "getTab"]);
    assert.deepEqual(executed, [["click", 8]]);
    assert.equal(result.results[0].result.reusedTab, "session");
  } finally { await close(); }
});

test("tab reuse, pickup and one-call reclaim are counted without tab details", async () => {
  const counted = async ({ runtime, close }, request) => {
    const samples = [];
    try {
      const result = await measureTool({ telemetry: value => { samples.push(value); } }, "browser_run", request, {}, () => runtime.run(request));
      assert.equal(result.ok, true, JSON.stringify(result));
    } finally { await close(); }
    for (const value of samples) telemetrySampleSchema.parse(value);
    assert.doesNotMatch(JSON.stringify(samples), /console|example|tabId/);
    return samples.slice(1).map(value => value.operation);
  };
  const open = { sessionId: "s", tab: { mode: "new" }, steps };
  const read = { action: "capability", capability: "site.call", input: { name: "listItems" } };
  assert.deepEqual(await counted(runtimeWithTabs([{ id: 8, url: steps[0].url }]), open), ["tab_reuse"]);
  assert.deepEqual(await counted(runtimeWithTabs([], () => ({ id: 6, reusedTab: "settled" })), open), ["tab_pickup"]);
  assert.deepEqual(await counted(runtimeWithTabs([]), open), []);
  assert.deepEqual(await counted(runtimeWithTabs([]), { sessionId: "s", tab: { mode: "reclaim", tabId: 7 }, steps: [read] }), ["tab_reclaim"]);
});

test("a new tab for a URL no session tab shows still opens a tab and navigates", async () => {
  const { runtime, requests, executed, close } = runtimeWithTabs([{ id: 7, url: "https://console.example.test/admin/groups#members" }]);
  try {
    const result = await runtime.run({ sessionId: "s", tab: { mode: "new" }, steps });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.tabId, 99);
    assert.deepEqual(requests, ["getTabs", "createTab"]);
    assert.deepEqual(executed, [["navigate", 99], ["click", 99]]);
  } finally { await close(); }
});

test("live navigation state prevents reusing the active tab even when its committed URL still matches", async () => {
  const { runtime, requests, executed, close } = runtimeWithTabs(
    [{ id: 8, url: steps[0].url }], undefined, tab => ({ ...tab, navigationPending: true }),
  );
  try {
    runtime.getSession("s").activeTabId = 8;
    const result = await runtime.run({ sessionId: "s", tab: { mode: "new" }, steps });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.tabId, 99);
    assert.deepEqual(requests, ["getTabs", "getTab", "createTab"]);
    assert.deepEqual(executed, [["navigate", 99], ["click", 99]]);
  } finally { await close(); }
});

test("a new tab is created when matching candidates disappear or lose ownership", async () => {
  const failures = [
    new BrowserHostRpcError("Tab is unavailable", { data: { code: "TAB_NOT_FOUND" } }),
    new BrowserHostRpcError("Ownership was revoked", { data: { code: "TAB_OWNERSHIP_REVOKED" } }),
    new BrowserHostRpcError("No tab with id: 3."),
    new BrowserHostRpcError("Tab 4 is not controlled by this session"),
  ];
  const { runtime, requests, executed, close } = runtimeWithTabs(
    [1, 2, 3, 4, 5].map(id => ({ id, url: steps[0].url })), undefined, ({ id }) => {
      if (id === 5) return { id: 6 };
      throw failures[id - 1];
    },
  );
  try {
    const result = await runtime.run({ sessionId: "s", tab: { mode: "new" }, steps });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(requests, ["getTabs", ...Array(5).fill("getTab"), "createTab"]);
    assert.deepEqual(executed, [["navigate", 99], ["click", 99]]);
  } finally { await close(); }
});

test("a transport error during the live reuse check is surfaced before creation", async () => {
  const failure = new Error("Browser host connection closed");
  const { requests, close } = runtimeWithTabs([{ id: 7, url: steps[0].url }], undefined, () => { throw failure; });
  try {
    await assert.rejects(browserRequest("createTab", { reuseUrl: steps[0].url }, { ipcPath: "new-tab-fixture", recover: false }), error => error === failure);
    assert.deepEqual(requests, ["getTabs", "getTab"]);
  } finally { await close(); }
});

test("a settled tab from another agent is picked up, and a busy one is only reported", async () => {
  let settled = true;
  const { runtime, requests, executed, close } = runtimeWithTabs([], ({ reuseUrl }) => {
    assert.equal(reuseUrl, steps[0].url);
    return settled ? { id: 6, reusedTab: "settled" } : { id: 99, inUse: [{ tabId: 5, title: "Busy" }] };
  });
  try {
    const picked = await runtime.run({ sessionId: "s", tab: { mode: "new" }, steps, returnMode: "all" });
    assert.equal(picked.tabId, 6, JSON.stringify(picked));
    assert.equal(picked.results[0].result.reusedTab, "settled");
    assert.deepEqual(requests, ["getTabs", "createTab"]);
    assert.deepEqual(executed, [["click", 6]]);
    settled = false;
    const opened = await runtime.run({ sessionId: "s2", tab: { mode: "new" }, steps });
    assert.equal(opened.tabId, 99);
    assert.match(opened.openElsewhere.note, /Another agent still controls this page/);
    assert.deepEqual(Object.keys(opened.openElsewhere), ["note"]);
  } finally { await close(); }
});

test("a reused page must satisfy explicit settle conditions before later steps run", async () => {
  for (const source of ["session", "settled"]) {
    const { runtime, executed, close } = runtimeWithTabs(
      source === "session" ? [{ id: 8, url: steps[0].url }] : [], () => ({ id: 8, reusedTab: "settled" }),
    );
    try {
      const invoke = runtime.invoke;
      let ready = false;
      runtime.invoke = async (name, args) => {
        if (name !== "browser_locator_count") return invoke(name, args);
        assert.deepEqual(args, { tabId: 8, selector: "#ready" });
        return { count: Number(ready) };
      };
      delete runtime.settleStep;
      const settle = { condition: "exists", target: { selector: "#ready" }, timeoutMs: 100 };
      const request = { sessionId: "s", tab: { mode: "new" }, steps: [{ ...steps[0], settle }, { action: "find", value: "ready" }], returnMode: "all" };
      const absent = await runtime.run(request);
      assert.equal(absent.ok, false, JSON.stringify(absent));
      assert.equal(absent.results[0].error.code, "SETTLE_TIMEOUT");
      assert.equal(absent.results[0].error.uncertain, false);
      assert.deepEqual(executed, []);
      ready = true;
      const present = await runtime.run(request);
      assert.equal(present.ok, true, JSON.stringify(present));
      assert.equal(present.results[0].result.reusedTab, source);
      assert.deepEqual(present.results[0].settle, { condition: "exists", settled: true });
      assert.deepEqual(executed, [["find", 8]]);
    } finally { await close(); }
  }
});

test("overlapping runs select separate tabs and observe their own results", async () => {
  const { runtime, close } = runtimeWithTabs([{ id: 8, url: steps[0].url }], params => {
    assert.equal(params.reuseUrl, undefined);
    return { id: 99 };
  });
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  runtime.executeStep = async (_, tabId) => {
    if (tabId === 8) { started.resolve(); await resume.promise; }
    return { tabId };
  };
  runtime.observeValue = async (_, tabId) => ({ tabId });
  const request = { sessionId: "s", tab: { mode: "new" }, steps, postObserve: { mode: "read" } };
  const first = runtime.run(request);
  try {
    await Promise.race([started.promise, first.then(result => assert.fail(JSON.stringify(result)))]);
    const second = await runtime.run(request);
    assert.equal(second.tabId, 99, JSON.stringify(second));
    assert.equal(second.observation.tabId, 99);
    assert.equal(runtime.getSession("s").activeRuns, 1);
    resume.resolve();
    const result = await first;
    assert.equal(result.observation.tabId, 8);
    assert.equal(result.tabId, 8);
    assert.equal(runtime.getSession("s").activeTabId, 99);
    assert.equal(runtime.getSession("s").activeRuns, 0);
  } finally { resume.resolve(); await first; await close(); }
});

test("an explicit reload in the current tab still runs", async () => {
  const { runtime, executed, close } = runtimeWithTabs([{ id: 8, url: "https://console.example.test/admin/groups" }]);
  try {
    const result = await runtime.run({ sessionId: "s", tab: { tabId: 8 }, steps: [{ action: "reload" }] });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(executed, [["reload", 8]]);
  } finally { await close(); }
});
