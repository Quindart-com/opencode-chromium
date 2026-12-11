import assert from "node:assert/strict";
import { test } from "bun:test";
import { createAuditBrowser } from "./fixtures/tab-runtime.mjs";
import { VERIFIED_MOUSE_PRESS } from "../../src/shared/cdp.ts";

async function fixture(evaluate) {
  const browser = createAuditBrowser("chrome", evaluate);
  await browser.boot();
  const call = (method, params = {}, session = "owner") => browser.call(method, session, params);
  const ok = async (...args) => {
    const response = await call(...args);
    assert.ifError(response.error);
    return response.result;
  };
  const tabId = (await ok("createTab")).id;
  await ok("attach", { tabId });
  return { ...browser, call, ok, tabId };
}

function mouse(type) {
  return { method: "Input.dispatchMouseEvent", commandParams: { type, x: 2, y: 3, button: "left" } };
}

test("CDP times out as not started while final authorization is pending", async () => {
  const b = await fixture();
  const read = b.pauseTabRead(b.tabId);
  try {
    const command = b.call("executeCdp", { tabId: b.tabId, method: "Page.reload", timeoutMs: 60 });
    await read.entered;
    const { error } = await command;
    assert.equal(error.data.code, "TIMEOUT");
    assert.equal(error.data.executionState, "not_started");
  } finally { read.resume(); }
  await Bun.sleep(25);
  assert.equal(b.effects.some(effect => effect.method === "Page.reload"), false);
});

test("a press that expires in authorization neither dispatches nor needs cleanup", async () => {
  const b = await fixture();
  // Skip the attached-tab preflight and pause the raw press authorization.
  const read = b.pauseTabRead(b.tabId, 1);
  try {
    const command = b.call("inputGesture", { tabId: b.tabId, timeoutMs: 100, steps: [mouse("mousePressed")] });
    await read.entered;
    const { error } = await command;
    assert.equal(error.data.code, "TIMEOUT");
    assert.equal(error.data.executionState, "not_started");
    assert.equal(error.data.details.inputCleanup, undefined);
  } finally { read.resume(); }
  await Bun.sleep(25);
  assert.equal(b.effects.some(effect => effect.method === "Input.dispatchMouseEvent"), false);
  assert.equal(b.pressed.has(b.tabId), false);
});

test("a target that moves during press authorization is never pressed", async () => {
  let moved = false, checked = false;
  const b = await fixture(({ expression, contextId }) => {
    checked = true;
    assert.equal(contextId, 7);
    assert.match(expression, /pointerHit/);
    return moved ? { exceptionDetails: { text: "[TARGET_OBSTRUCTED] Fixture target moved" } } : {};
  });
  await b.ok("executeCdp", { tabId: b.tabId, method: "Page.createIsolatedWorld", commandParams: { frameId: "main", worldName: "opencode-agent" } });
  const read = b.pauseTabRead(b.tabId, 1);
  const step = mouse("mousePressed");
  const command = b.call("inputGesture", { tabId: b.tabId, steps: [{
    method: VERIFIED_MOUSE_PRESS, commandParams: { ...step.commandParams, contextId: 7, targetNodeId: "fixture-node" },
  }] });
  await read.entered;
  assert.equal(checked, false);
  moved = true;
  read.resume();
  const { error } = await command;
  assert.equal(error.data.code, "TARGET_OBSTRUCTED");
  assert.equal(checked, true);
  assert.equal(b.effects.some(effect => effect.method === "Input.dispatchMouseEvent"), false);
});

test("a navigation at the hit check prevents a verified press from reaching the replacement document", async () => {
  const b = await fixture(({ expression }) => {
    assert.match(expression, /pointerHit/);
    b.emitDebuggerEvent({ tabId: b.tabId }, "Page.frameNavigated", { frame: { id: "main", url: "https://audit.invalid/next" } });
    return {};
  });
  await b.ok("executeCdp", { tabId: b.tabId, method: "Page.createIsolatedWorld", commandParams: { frameId: "main", worldName: "opencode-agent" } });
  const { error } = await b.call("inputGesture", { tabId: b.tabId, steps: [{
    method: VERIFIED_MOUSE_PRESS, commandParams: { ...mouse("mousePressed").commandParams, contextId: 7, targetNodeId: "fixture-node" },
  }] });
  assert.equal(b.effects.some(effect => effect.method === "Input.dispatchMouseEvent"), false);
  assert.equal(error?.data.code, "STALE_CONTEXT");
  assert.equal(error.data.executionState, "not_started");
});

test("gesture cleanup reports failure when a dispatch can still press the button", async () => {
  const b = await fixture();
  const press = b.pauseOperation("mousePressed");
  try {
    const command = b.call("inputGesture", { tabId: b.tabId, timeoutMs: 100, steps: [mouse("mousePressed")] });
    await press.entered;
    const { error } = await command;
    assert.equal(error.data.code, "TIMEOUT");
    assert.equal(error.data.executionState, "unknown");
    assert.deepEqual(error.data.details.inputCleanup, { attempted: 1, succeeded: false });
    assert.equal(b.pressed.has(b.tabId), false);
  } finally { press.resume(); }
  await Bun.sleep(0);
  assert.equal(b.pressed.has(b.tabId), true);
});

test("gesture cleanup waits for a late press acknowledgment before releasing", async () => {
  const b = await fixture();
  const press = b.pauseOperation("mousePressed");
  const deadlineAt = Date.now() + 100;
  const command = b.call("inputGesture", { tabId: b.tabId, deadlineAt, steps: [mouse("mousePressed")] });
  try {
    await press.entered;
    await Bun.sleep(Math.max(0, deadlineAt - Date.now()) + 15);
    assert.equal(b.effects.filter(effect => effect.method === "Input.dispatchMouseEvent").length, 1);
  } finally { press.resume(); }
  const { error } = await command;
  assert.equal(error.data.code, "TIMEOUT");
  assert.deepEqual(error.data.details.inputCleanup, { attempted: 1, succeeded: true });
  assert.equal(b.pressed.has(b.tabId), false);
});

test("target discovery revokes siblings with pending group membership or color changes", async () => {
  const b = await fixture();
  const moved = (await b.ok("createTab")).id;
  const changed = (await b.ok("createTab")).id;
  const groupId = b.tabs.get(b.tabId).groupId;
  // Move the existing group so the next tab is created in a separate session group.
  b.groups.get(groupId).windowId = 2;
  for (const id of [b.tabId, moved, changed]) b.move(id, 2, groupId);
  const live = (await b.ok("createTab")).id;
  b.update(moved, { groupId: -1, title: "private", url: "https://private.invalid" }, false);
  b.groups.get(groupId).color = "purple";
  const { targetInfos } = await b.ok("executeCdp", { tabId: live, method: "Target.getTargets" });
  assert.deepEqual(targetInfos.map(target => target.tabId), [live]);
  // Restore the browser state without events, so a later read cannot hide a missed revocation.
  b.update(moved, { groupId }, false);
  b.groups.get(groupId).color = "green";
  for (const id of [b.tabId, moved, changed]) assert.ok((await b.call("getTab", { tabId: id })).error);
});

test("CDP verifies at each dispatch without repeating the live preflight", async () => {
  const b = await fixture();
  b.reads.tab = b.reads.group = 0;
  await b.ok("executeCdp", { tabId: b.tabId, method: "Page.reload" });
  assert.deepEqual(b.reads, { tab: 1, group: 1 });
  b.reads.tab = b.reads.group = 0;
  await b.ok("inputGesture", { tabId: b.tabId, steps: Array.from({ length: 20 }, () => mouse("mouseMoved")) });
  assert.deepEqual(b.reads, { tab: 21, group: 21 });
});

test("CDP rejects a tab that leaves its green group during the group lookup", async () => {
  const b = await fixture();
  const lookup = b.pauseOperation("readGroup");
  const command = b.call("executeCdp", { tabId: b.tabId, method: "Page.reload" });
  await lookup.entered;
  b.update(b.tabId, { groupId: -1 }, false);
  lookup.resume();
  const { error } = await command;
  assert.equal(b.effects.some(effect => effect.method === "Page.reload"), false);
  assert.equal(error?.data.code, "TAB_OWNERSHIP_REVOKED");
});

test("CDP still dispatches when the agent's page navigates during authorization", async () => {
  const b = await fixture();
  const lookup = b.pauseTabRead(b.tabId);
  const command = b.call("executeCdp", { tabId: b.tabId, method: "Page.reload" });
  await lookup.entered;
  b.update(b.tabId, { url: "https://audit.invalid/next", status: "loading" }, true);
  lookup.resume();
  const { error } = await command;
  assert.ifError(error);
  assert.equal(b.effects.some(effect => effect.method === "Page.reload"), true);
});

test("CDP rejects dispatch when the user pins the tab during authorization", async () => {
  const b = await fixture();
  const lookup = b.pauseTabRead(b.tabId);
  const command = b.call("executeCdp", { tabId: b.tabId, method: "Page.reload" });
  await lookup.entered;
  b.update(b.tabId, { pinned: true }, true);
  lookup.resume();
  const { error } = await command;
  assert.equal(b.effects.some(effect => effect.method === "Page.reload"), false);
  assert.ok(error, "a pinned tab must not receive the command");
});

test("foreground activation fails when the tab moves while its old window is being focused", async () => {
  const b = await fixture();
  const focus = b.pauseOperation("focusWindow");
  const command = b.call("activateTab", { tabId: b.tabId, foreground: true });
  await focus.entered;
  const { groupId } = b.tabs.get(b.tabId);
  b.groups.get(groupId).windowId = 2;
  b.move(b.tabId, 2, groupId);
  focus.resume();
  const { error } = await command;
  assert.equal(error?.data.code, "WINDOW_FOCUS_FAILED");
});

test("foreground activation reports ownership loss during window focus", async () => {
  const b = await fixture();
  const focus = b.pauseOperation("focusWindow");
  const command = b.call("activateTab", { tabId: b.tabId, foreground: true });
  await focus.entered;
  b.update(b.tabId, { groupId: -1 }, false);
  focus.resume();
  const { error } = await command;
  assert.equal(error?.data.code, "TAB_OWNERSHIP_REVOKED");
});

test("activation includes the reread state and reports a rejected activation", async () => {
  const b = await fixture();
  const params = { tabId: b.tabId, active: true };
  const failed = await b.fault("activateTab", () => b.ok("activateTab", params));
  assert.equal(failed.active, false);
  assert.equal(failed.activationError, "TAB_ACTIVATION_FAILED");
  const active = await b.ok("activateTab", params);
  assert.equal(active.active, true);
  assert.equal(active.activationError, undefined);
});
