import assert from "node:assert/strict";
import { test } from "bun:test";
import { assertSessionUrl, installNavigationPolicy, updateSessionPolicy } from "../../extension-src/entrypoints/background/navigation-policy.ts";
import { resolveTabActivation } from "../../extension-src/entrypoints/background/focus-policy.ts";

test("session policy survives configuration updates and permits a safe blank tab", () => {
  const session = {};
  updateSessionPolicy(session, { url_policy: { allowedOrigins: ["https://*.example.com"], blockedOrigins: ["private.example.com"] } });
  updateSessionPolicy(session, {});
  assertSessionUrl(session, "https://www.example.com/start"); assertSessionUrl(session, "about:blank");
  assert.throws(() => assertSessionUrl(session, "https://private.example.com"), { code: "URL_POLICY_BLOCKED" });
  assert.throws(() => assertSessionUrl(session, "https://other.test"), { code: "URL_POLICY_BLOCKED" });
});
test("only explicitly owned tabs receive navigation policy; new tabs never inherit ownership", async () => {
  const callbacks = {}, tracked = [], stopped = [], session = {};
  updateSessionPolicy(session, { url_policy: { blockedOrigins: ["blocked.test"] } });
  const owners = new Map([[1, { sessionId: "first", session }], [8, { sessionId: "other", session: {} }]]);
  installNavigationPolicy({ chrome: { tabs: { onCreated: { addListener: fn => callbacks.created = fn }, onUpdated: { addListener: fn => callbacks.updated = fn } } },
    findOwner: id => owners.get(id), stopLoading: async id => stopped.push(id),
    trackTab: async (sessionId, tabId) => { tracked.push(tabId); owners.set(tabId, { sessionId, session }); },
    getTab: async () => ({ url: "https://blocked.test/popup" }) });
  for (const tab of [{ id: 2, openerTabId: 1 }, { id: 3, openerTabId: 1, url: "chrome://newtab/" }, { id: 4 }, { id: 8, openerTabId: 1 }]) callbacks.created?.(tab);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(tracked, [], "opening a tab must not grant ownership");
  assert.equal(owners.size, 2);
  callbacks.updated(1, { url: "https://blocked.test" });
  // A popup with a controlled opener is still unowned, even on a blocked URL.
  callbacks.updated(2, { url: "https://blocked.test/popup", openerTabId: 1 });
  callbacks.updated(3, { url: "chrome://newtab/" });
  callbacks.updated(8, { url: "https://blocked.test" });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(stopped, [1]); assert.equal(session.navigationWarnings.length, 1);
  assert.equal(owners.get(8).sessionId, "other");
  owners.set(2, { sessionId: "first", session });
  callbacks.updated(2, { url: "https://blocked.test/redirect" });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(stopped, [1, 2]); assert.equal(session.navigationWarnings.length, 2);
});

test("background operations never activate the tab or focus the window", () => {
  assert.deepEqual(resolveTabActivation({}), { active: false, foreground: false });
  assert.deepEqual(resolveTabActivation({ active: false }), { active: false, foreground: false });
  assert.deepEqual(resolveTabActivation({ foreground: false }), { active: false, foreground: false });
  assert.deepEqual(resolveTabActivation({ active: false, foreground: false }), { active: false, foreground: false });
});

test("activation is only granted when a caller explicitly requests it", () => {
  assert.deepEqual(resolveTabActivation({ active: true }), { active: true, foreground: false });
  assert.deepEqual(resolveTabActivation({ foreground: true }), { active: true, foreground: true });
  assert.deepEqual(resolveTabActivation({ active: true, foreground: true }), { active: true, foreground: true });
});
