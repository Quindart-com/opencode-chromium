import { expect, test } from "bun:test";
import { CommandHealth } from "../../extension-src/entrypoints/background/command-health.ts";
import { focusTab, resolveTabActivation } from "../../extension-src/entrypoints/background/focus-policy.ts";
import { FrameRouting } from "../../extension-src/entrypoints/background/frame-routing.ts";
import { createCdpRuntime } from "../../extension-src/entrypoints/background/runtime-cdp.ts";
import { registerRuntimeMethods } from "../../extension-src/entrypoints/background/runtime-methods.ts";
import { TabOwnershipTransitions } from "../../extension-src/entrypoints/background/tab-ownership.ts";
import { guardedCdp } from "../../extension-src/entrypoints/background/upload-gate.ts";
import { beforeDeadline, deadlineError } from "../../src/shared/deadline.ts";
import { partialDispatchError } from "../../src/shared/execution-state.ts";
import { record } from "../../src/shared/values.ts";

function fixture(overrides = {}) {
  const tabs = [1, 2, 3, 4].map(id => ({ id, url: "https://fixture.invalid/" + id }));
  const sessions = new Map([
    ["owner", { tabIds: new Set([1, 2]), currentTurnId: "turn" }],
    ["other", { tabIds: new Set([3]) }],
  ]);
  const verifyControlledTab = (sessionId, tabId) => {
    transitions.assertIdle(tabId);
    const session = sessions.get(sessionId);
    if (!session?.tabIds.has(tabId)) throw new Error("Tab is uncontrolled");
    return { session, sessionId };
  };
  const ensureControlledTab = (params, tabId) => verifyControlledTab(params.session_id, tabId);
  const handlers = new Map();
  const attachedTabs = new Map([[1, "owner"], [2, "owner"], [3, "other"]]);
  const traceBuffers = new Map();
  const transitions = new TabOwnershipTransitions();
  const commandHealth = new CommandHealth();
  const calls = [];
  const sendCdpCommand = (tabId, method, params, dispatch) => {
    calls.push({ tabId, method, params });
    const task = Promise.resolve().then(() => overrides.send?.(method, params) ?? {});
    dispatch?.onDispatch?.(params, task);
    return task;
  };
  const deps = {
    sessionState: id => sessions.get(id), requiredSessionId: params => params.session_id,
    rpc: { register: (name, handler) => handlers.set(name, handler) },
    chrome: {
      debugger: { getTargets: async () => [
        ...tabs.map(tab => ({ ...tab, tabId: tab.id, type: "page" })),
        { id: "worker", type: "worker", tabId: 1 },
        { id: "extension", type: "background_page" },
        { id: "unattributed-page", type: "page" },
      ] },
      tabs: { get: async id => ({ id, active: false, windowId: 8 }), update: async () => { throw new Error("activation denied"); } },
      windows: { update: async () => { throw new Error("focus denied"); } },
    },
    queryTabs: async () => [...tabs, { url: "https://unattributed.invalid/" }],
    normalizeTab: (tab, extra) => ({ ...tab, ...extra }), resolveTabActivation, focusTab: (...args) => focusTab(deps.chrome, ...args),
    getTab: id => deps.chrome.tabs.get(id),
    attachTab: async () => {}, detachTab: async tabId => { attachedTabs.delete(tabId); }, hideCursor: async () => {},
    tabIdFromParams: params => params.tabId ?? params.target?.tabId, ensureControlledTab, verifyControlledTab,
    traceBuffers, nowIso: () => new Date().toISOString(), persistSessions: async () => {},
    cursorArrivalWaiters: new Map(), cursorIdFromParams: () => "cursor",
    cursorWaiterKey: (tabId, cursorId, sequence) => [tabId, cursorId, sequence].join(":"),
    reserveCleanup: tabId => {
      if (!commandHealth.idle(tabId)) throw Object.assign(new Error("busy"), { code: "TAB_OWNERSHIP_BUSY" });
      if (commandHealth.dialog(tabId)) throw Object.assign(new Error("dialog"), { code: "DIALOG_OPEN" });
      return transitions.begin(tabId);
    },
    IS_FIREFOX: false, DEFAULT_CDP_TIMEOUT_MS: 1000, attachedTabs, beforeDeadline, record,
    commandHealth, withTabLock: commandHealth.run.bind(commandHealth),
    cursorStateByTabId: new Map(), gestureAction: () => null, finiteNumber: value => value,
    frameRouting: new FrameRouting(sendCdpCommand), sendCdpCommand, partialDispatchError, guardedCdp,
    ...overrides,
  };
  registerRuntimeMethods({ ...deps, ...createCdpRuntime(deps) });
  return { ...deps, calls, sessions, request: (method, session_id, params) => handlers.get(method)({ session_id, ...params }) };
}

for (const IS_FIREFOX of [false, true]) {
  test(`${IS_FIREFOX ? "Firefox" : "Chromium"} target discovery is scoped to controlled tabs`, async () => {
    const { request } = fixture({ IS_FIREFOX });
    const getTargets = tabId => request("executeCdp", "owner", { method: "Target.getTargets", target: { tabId } });
    const { targetInfos } = await getTargets(1);
    expect(targetInfos.map(tab => tab.url)).toEqual(["https://fixture.invalid/1", "https://fixture.invalid/2"]);
    await expect(getTargets(3)).rejects.toThrow("uncontrolled");
    await expect(getTargets(4)).rejects.toThrow("uncontrolled");
  });
}

test("gesture steps cannot request raw target discovery", async () => {
  const { request, calls } = fixture();
  await expect(request("inputGesture", "owner", { tabId: 1, steps: [{ method: "Target.getTargets" }] })).rejects.toThrow("Direct target control");
  expect(calls).toEqual([]);
});

test("only the owning session can clear a trace or signal a cursor waiter", async () => {
  const { request, cursorArrivalWaiters } = fixture();
  const tabId = 1;
  await request("trace.begin", "owner", { tabId });
  await expect(request("trace.clear", "other", { tabId })).rejects.toThrow("uncontrolled");
  expect(await request("trace.collect", "owner", { tabId })).toMatchObject({ collecting: true });
  await request("trace.clear", "owner", { tabId });
  expect(await request("trace.collect", "owner", { tabId })).toMatchObject({ collecting: false });

  let arrived = false;
  cursorArrivalWaiters.set("1:cursor:2", () => { arrived = true; });
  await expect(request("notifyCursorArrived", "other", { tabId, moveSequence: 2 })).rejects.toThrow("uncontrolled");
  expect(arrived).toBe(false);
  await request("notifyCursorArrived", "owner", { tabId, moveSequence: 2 });
  expect(arrived).toBe(true);
});

test("turn cleanup reports detach and cursor errors by tab", async () => {
  const attachedTabs = new Map([[1, "owner"], [2, "owner"], [3, "other"]]);
  const { request, sessions } = fixture({
    attachedTabs,
    detachTab: async tabId => {
      if (tabId === 1) throw new Error("detach failed");
      attachedTabs.delete(tabId);
    },
    hideCursor: async tabId => { if (tabId === 2) throw new Error("cursor failed"); },
  });
  expect(await request("turnEnded", "owner")).toEqual({ partial: true, tabs: [
    { tabId: 1, debuggerAttached: true, reasons: ["DETACH_FAILED", "DEBUGGER_STILL_ATTACHED"] },
    { tabId: 2, debuggerAttached: false, reasons: ["CURSOR_CLEANUP_FAILED"] },
  ] });
  expect(sessions.get("owner").currentTurnId).toBeNull();
  expect(attachedTabs.has(3)).toBe(true);
});

test("turn cleanup reports both busy and dialog tabs and can retry", async () => {
  const { request, commandHealth } = fixture();
  const pending = Promise.withResolvers();
  const inFlight = commandHealth.run(1, () => pending.promise);
  commandHealth.event(2, "Page.javascriptDialogOpening", { type: "alert" });
  expect(await request("turnEnded", "owner")).toEqual({ partial: true, tabs: [
    { tabId: 1, debuggerAttached: true, reasons: ["TAB_OWNERSHIP_BUSY", "DEBUGGER_STILL_ATTACHED"] },
    { tabId: 2, debuggerAttached: true, reasons: ["DIALOG_OPEN", "DEBUGGER_STILL_ATTACHED"] },
  ] });
  pending.resolve();
  await inFlight;
  commandHealth.event(2, "Page.javascriptDialogClosed", {});
  expect(await request("turnEnded", "owner")).toEqual({ tabs: [
    { tabId: 1, debuggerAttached: false, reasons: [] },
    { tabId: 2, debuggerAttached: false, reasons: [] },
  ] });
});

test("turn cleanup checks attachment state after a resolved detach", async () => {
  const { request } = fixture({ detachTab: async () => {} });
  expect(await request("turnEnded", "owner")).toMatchObject({ partial: true, tabs: [
    { tabId: 1, debuggerAttached: true, reasons: ["DEBUGGER_STILL_ATTACHED"] },
    { tabId: 2, debuggerAttached: true, reasons: ["DEBUGGER_STILL_ATTACHED"] },
  ] });
});

const mouse = (type, x) => ({ method: "Input.dispatchMouseEvent", commandParams: { type, x, y: 15, button: "right" } });
const key = (type, value, code) => ({ method: "Input.dispatchKeyEvent", commandParams: { type, key: value, code } });
const touch = { method: "Input.dispatchTouchEvent", commandParams: { type: "touchStart", touchPoints: [{ x: 2, y: 3 }] } };
const abort = { method: "Runtime.evaluate", commandParams: { expression: "0" } };

test("interrupted gestures release mouse, keys and touch with the original error", async () => {
  const { request, calls } = fixture({ send(method) {
    if (method === abort.method) throw Object.assign(new Error("dispatch failed"), { code: "ORIGINAL_ERROR" });
  } });
  const steps = [mouse("mousePressed", 10), mouse("mouseMoved", 20), key("rawKeyDown", "Shift", "ShiftLeft"),
    key("keyDown", "A", "KeyA"), key("keyUp", "A", "KeyA"), touch, abort];
  await expect(request("inputGesture", "owner", { tabId: 1, steps })).rejects.toMatchObject({
    message: "dispatch failed", code: "ORIGINAL_ERROR", executionState: "unknown", uncertain: true,
    details: { completedCommands: 6, inputCleanup: { attempted: 3, succeeded: true } },
  });
  expect(calls.slice(-3)).toMatchObject([
    { method: "Input.dispatchMouseEvent", params: { type: "mouseReleased", x: 20, y: 15, button: "right", buttons: 0 } },
    { method: "Input.dispatchKeyEvent", params: { type: "keyUp", key: "Shift", code: "ShiftLeft" } },
    { method: "Input.dispatchTouchEvent", params: { type: "touchCancel", touchPoints: [] } },
  ]);
});

test("gesture expiry attempts release and reports uncertainty while a press is pending", async () => {
  const pending = Promise.withResolvers();
  const { request, calls } = fixture({ send(_method, params) {
    if (params.type === "keyDown") return pending.promise;
  } });
  try {
    await expect(request("inputGesture", "owner", { tabId: 1, timeoutMs: 50, steps: [key("keyDown", "a", "KeyA")] })).rejects.toMatchObject({
      code: "TIMEOUT", uncertain: true, details: { completedCommands: 0, inputCleanup: { attempted: 1, succeeded: false } },
    });
    expect(calls.at(-1)).toMatchObject({ params: { type: "keyUp", key: "a" } });
  } finally { pending.resolve({}); }
});

test("an outer gesture timeout reports cleanup pending after a press was sent", async () => {
  const sent = Promise.withResolvers(), press = Promise.withResolvers();
  let gesture;
  const { request, calls } = fixture({
    send(_method, params) {
      if (params.type === "keyDown") { sent.resolve(); return press.promise; }
    },
    async withTabLock(_tab, run) {
      gesture = run().catch(error => error);
      await sent.promise;
      throw deadlineError({ phase: "command" });
    },
  });
  try {
    await expect(request("inputGesture", "owner", { tabId: 1, timeoutMs: 100, steps: [key("keyDown", "a", "KeyA")] }))
      .rejects.toMatchObject({ code: "TIMEOUT", uncertain: true, details: { inputCleanup: "pending" } });
  } finally { press.reject(new Error("fixture dispatch stopped")); }
  await gesture;
  expect(calls.at(-1)).toMatchObject({ params: { type: "keyUp", key: "a" } });
});

test("a cleanup timeout preserves the original gesture error", async () => {
  const pending = Promise.withResolvers();
  const { request } = fixture({ send(method, params) {
    if (method === abort.method) throw new Error("original error");
    if (params.type === "mouseReleased") return pending.promise;
  } });
  try {
    await expect(request("inputGesture", "owner", { tabId: 1, deadlineAt: Date.now() + 100, steps: [mouse("mousePressed", 10), abort] })).rejects.toMatchObject({
      message: "original error", details: { completedCommands: 1, inputCleanup: { attempted: 1, succeeded: false } },
    });
  } finally { pending.resolve({}); }
});

test("foreground activation reports a focus error and background activation returns tab state", async () => {
  const { request, chrome } = fixture();
  await expect(request("activateTab", "owner", { tabId: 1, foreground: true })).rejects.toMatchObject({ code: "WINDOW_FOCUS_FAILED" });
  chrome.windows.update = async () => ({ focused: false });
  await expect(request("activateTab", "owner", { tabId: 1, foreground: true })).rejects.toMatchObject({ code: "WINDOW_FOCUS_FAILED" });
  expect(await request("activateTab", "owner", { tabId: 1, active: true, foreground: false })).toEqual({
    id: 1, active: false, windowId: 8, activationError: "TAB_ACTIVATION_FAILED",
  });
  expect(await request("activateTab", "owner", { tabId: 1, active: false })).toEqual({ id: 1, active: false, windowId: 8 });
});

test("activation rechecks ownership after recording session activity", async () => {
  const { request, chrome, sessions } = fixture({ ensureControlledTab() {
    sessions.get("owner").tabIds.delete(1);
  } });
  let activated = false;
  chrome.tabs.update = async () => { activated = true; };
  await expect(request("activateTab", "owner", { tabId: 1, active: true })).rejects.toThrow("Tab is uncontrolled");
  expect(activated).toBe(false);
});
