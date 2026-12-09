import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spyOn, test } from "bun:test";
import { AgentBrowserRuntime } from "../../src/core/runtime.ts";
import { ArtifactStore } from "../../src/core/artifacts.ts";
import { BrowserHostClient, browserRequest } from "../../src/browser/client.ts";

function runtimeWithTabs(tabs, create = () => ({ id: 99 })) {
  const runtime = new AgentBrowserRuntime({
    artifactStore: new ArtifactStore({ root: fs.mkdtempSync(path.join(os.tmpdir(), "new-tab-reuse-")) }),
    hostRequest: async method => (method === "memory.captureState" ? { enabled: false } : {}),
  });
  const requests = [], executed = [];
  const host = spyOn(BrowserHostClient.prototype, "request").mockImplementation(async (method, params) => {
    requests.push(method);
    if (method === "getTabs") return { tabs };
    if (method === "getTab") return tabs.find(tab => tab.id === params.tabId);
    assert.equal(method, "createTab");
    return create(params);
  });
  runtime.selectProfile = async session => { session.profileId = "profile-1"; return { profileId: "profile-1" }; };
  runtime.invoke = async (name, args) => {
    if (name === "browser_get_tab") return { id: args.tabId };
    if (name === "browser_new_tab") return browserRequest("createTab", args, { ipcPath: "new-tab-fixture", recover: false });
    return {};
  };
  runtime.executeStep = async (step, tabId) => { executed.push([step.action, tabId]); return { done: step.action }; };
  runtime.settleStep = async () => null;
  return { runtime, requests, executed, close: async () => { host.mockRestore(); await runtime.close(); } };
}

const steps = [{ action: "navigate", url: "https://console.example.test/admin/groups" }, { action: "click", target: { ref: 3 } }];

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
    assert.deepEqual(opened.openElsewhere.tabs, [{ tabId: 5, title: "Busy" }]);
  } finally { await close(); }
});

test("no tab is reused while another run in the same session is active", async () => {
  const { runtime, close } = runtimeWithTabs([{ id: 8, url: steps[0].url }], params => {
    assert.equal(params.reuseUrl, undefined);
    return { id: 99 };
  });
  try {
    runtime.getSession("s").activeRuns = 1;
    const result = await runtime.run({ sessionId: "s", tab: { mode: "new" }, steps });
    assert.equal(result.tabId, 99, JSON.stringify(result));
    assert.equal(runtime.getSession("s").activeRuns, 1);
  } finally { await close(); }
});

test("an explicit reload in the current tab still runs", async () => {
  const { runtime, executed, close } = runtimeWithTabs([{ id: 8, url: "https://console.example.test/admin/groups" }]);
  try {
    const result = await runtime.run({ sessionId: "s", tab: { tabId: 8 }, steps: [{ action: "reload" }] });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(executed, [["reload", 8]]);
  } finally { await close(); }
});
