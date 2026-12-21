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

test("a hung read permits another attach and finalization before its late callback", async () => {
  const b = await fixture();
  const read = b.pauseOperation("Page.getLayoutMetrics");
  const pending = b.call("executeCdp", { tabId: b.tabId, method: "Page.getLayoutMetrics", timeoutMs: 60 });
  await read.entered;
  try {
    assert.equal((await pending).error.data.code, "TIMEOUT");
    await b.ok("attach", { tabId: b.tabId });
    await b.ok("executeCdp", { tabId: b.tabId, method: "Page.getLayoutMetrics" });
    assert.equal((await b.ok("finalizeTabs")).tabs[0].status, "released");
  } finally { read.resume(); }
  assert.equal(b.attached.has(b.tabId), false);
});

test("a hung attach preflight leaves a new attachment free to proceed", async () => {
  const b = await fixture();
  await b.ok("detach", { tabId: b.tabId });
  const lookup = b.pauseTabRead(b.tabId);
  const pending = b.call("attach", { tabId: b.tabId, deadlineAt: Date.now() + 110 });
  await lookup.entered;
  try {
    assert.equal((await pending).error.data.executionState, "not_started");
    await b.ok("attach", { tabId: b.tabId });
  } finally { lookup.resume(); }
  await b.ok("executeCdp", { tabId: b.tabId, method: "Page.getLayoutMetrics" });
  assert.equal(b.effects.filter(effect => effect.method === "attach").length, 2);
});

test("a pending write reports its blocker and prevents attach, detach and finalization", async () => {
  const b = await fixture();
  const write = b.pauseOperation("Page.reload");
  const pending = b.call("executeCdp", { tabId: b.tabId, method: "Page.reload", timeoutMs: 60 });
  await write.entered;
  try {
    assert.equal((await pending).error.data.executionState, "unknown");
    const { health } = await b.ok("getTabs");
    assert.equal(health[0].blocker.kind, "dispatch");
    assert.equal(health[0].blocker.method, "Page.reload");
    assert.ok(health[0].blocker.ageMs >= 0);
    const { error } = await b.call("attach", { tabId: b.tabId });
    assert.equal(error.data.code, "TAB_UNHEALTHY");
    assert.equal(error.data.details.blocker.method, "Page.reload");
    assert.equal((await b.call("detach", { tabId: b.tabId })).error.data.code, "TAB_OWNERSHIP_BUSY");
    assert.equal((await b.ok("finalizeTabs")).tabs[0].status, "blocked");
    assert.equal(b.effects.filter(effect => effect.method === "Page.reload").length, 1);
  } finally { write.resume(); }
  await b.ok("attach", { tabId: b.tabId });
  assert.equal((await b.ok("finalizeTabs")).tabs[0].status, "released");
});

test("a detached setup callback cannot block or change a replacement attachment", async () => {
  const b = await fixture();
  await b.ok("detach", { tabId: b.tabId });
  const setup = b.pauseOperation("Page.enable");
  try {
    const pending = b.call("attach", { tabId: b.tabId, deadlineAt: Date.now() + 120 });
    await setup.entered;
    b.disconnectDebugger(b.tabId);
    assert.equal((await pending).error.data.code, "TIMEOUT");
    await b.ok("attach", { tabId: b.tabId });
  } finally { setup.resume(); }
  await b.ok("executeCdp", { tabId: b.tabId, method: "Page.getLayoutMetrics" });
  assert.equal(b.attached.has(b.tabId), true);
});

test("failed detach after setup timeout is retried before attaching again", async () => {
  const b = await fixture();
  await b.ok("detach", { tabId: b.tabId });
  const setup = b.pauseOperation("Page.enable");
  try {
    await b.fault("detach", async () => {
      const pending = b.call("attach", { tabId: b.tabId, deadlineAt: Date.now() + 120 });
      await setup.entered;
      assert.equal((await pending).error.data.code, "TIMEOUT");
    });
    assert.equal(b.attached.has(b.tabId), true);
    await b.ok("attach", { tabId: b.tabId });
  } finally { setup.resume(); }
  assert.equal(b.effects.filter(effect => effect.method === "attach").length, 3);
  assert.equal((await b.ok("finalizeTabs")).tabs[0].status, "released");
});

test("late detach completion clears only its old debugger setup blocker", async () => {
  const b = await fixture();
  await b.ok("detach", { tabId: b.tabId });
  const setup = b.pauseOperation("Page.enable");
  const detach = b.pauseOperation("detach");
  try {
    const pending = b.call("attach", { tabId: b.tabId, deadlineAt: Date.now() + 150 });
    await setup.entered;
    await detach.entered;
    assert.equal((await pending).error.data.code, "TIMEOUT");
    const { error } = await b.call("attach", { tabId: b.tabId });
    assert.equal(error.data.code, "TAB_UNHEALTHY");
    assert.equal((await b.ok("finalizeTabs")).tabs[0].status, "blocked");
    detach.resume();
    // Let the browser acknowledgement and the extension's cleanup handlers
    // run before asking finalization to reserve the tab.
    await new Promise(resolve => setImmediate(resolve));
    const { health } = await b.ok("getCdpEvents", { tabId: b.tabId });
    assert.equal(health.blocker, null);
    assert.equal((await b.ok("finalizeTabs")).tabs[0].status, "released");
  } finally { detach.resume(); setup.resume(); }
});

test("a cursor cleanup whose reply never arrives releases its lock for finalization", async () => {
  const b = await fixture();
  await b.ok("moveMouse", { tabId: b.tabId, x: 2, y: 3 });
  const cursor = b.pauseOperation("cursor.hide");
  try {
    const turn = b.call("turnEnded");
    await cursor.entered;
    assert.deepEqual((await turn).result.tabs[0].reasons, ["CURSOR_CLEANUP_FAILED"]);
    assert.equal((await b.ok("finalizeTabs")).tabs[0].status, "released");
  } finally { cursor.resume(); }
  assert.equal(b.effects.filter(effect => effect.method === "cursor" && effect.visible).length, 1);
});

test("a late cursor injection cannot publish an expired gesture state", async () => {
  const b = await fixture();
  const script = b.pauseOperation("script");
  const pending = b.call("inputGesture", { tabId: b.tabId, timeoutMs: 60,
    steps: [{ ...mouse("mouseMoved"), cursor: { x: 2, y: 3 } }] });
  await script.entered;
  try {
    assert.equal((await pending).error.data.code, "TIMEOUT");
    assert.equal((await b.ok("finalizeTabs")).tabs[0].status, "released");
  } finally { script.resume(); }
  assert.deepEqual(b.effects.filter(effect => effect.method === "cursor").map(effect => effect.visible), [false]);
});

test("a confirmed missing tab clears stale work and allows the connection to become idle", async () => {
  const b = await fixture();
  const write = b.pauseOperation("Page.reload");
  const pending = b.call("executeCdp", { tabId: b.tabId, method: "Page.reload", timeoutMs: 60 });
  await write.entered;
  try {
    assert.equal((await pending).error.data.code, "TIMEOUT");
    b.tabs.delete(b.tabId);
    assert.deepEqual((await b.ok("getTabs")).health, []);
    assert.equal((await b.ok("runtime.canReconnect")).idle, true);
  } finally { write.resume(); }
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
