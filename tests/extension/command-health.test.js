import assert from "node:assert/strict";
import { test } from "bun:test";
import { CommandHealth } from "../../extension-src/entrypoints/background/command-health.ts";
import { finalizeOwnedTabs } from "../../extension-src/entrypoints/background/finalize-session.ts";
import { beforeDeadline } from "../../src/shared/deadline.ts";
import { partialDispatchError } from "../../src/shared/execution-state.ts";
import { createDebuggerAttacher, installChromiumEvents } from "../../extension-src/entrypoints/background/debugger-attach.ts";

test("expired queued work cannot execute; a stuck tab does not block another tab", async () => {
  const health = new CommandHealth();
  let release, executed = false;
  const first = health.run(1, () => new Promise(resolve => { release = resolve; }), Date.now() + 1000);
  await new Promise(resolve => setTimeout(resolve, 1));
  await assert.rejects(health.run(1, async () => { executed = true; }, Date.now() + 20), error => error.executionState === "not_started" && !error.uncertain);
  assert.equal(await health.run(2, async () => "ready"), "ready");
  assert.equal(executed, false);
  release(); await first;
});

test("an expired queue waiter keeps later commands behind the running command", async () => {
  const health = new CommandHealth();
  const started = Promise.withResolvers();
  const press = Promise.withResolvers();
  const first = health.run(1, () => { started.resolve(); return press.promise; }, Date.now() + 1000, "mousePressed");
  let successor;
  try {
    await started.promise;
    await assert.rejects(health.run(1, async () => assert.fail("expired waiter ran"), Date.now() + 20), {
      code: "TIMEOUT", executionState: "not_started",
    });
    let ran = false;
    successor = health.run(1, async () => { ran = true; return "finished"; }, Date.now() + 1000);
    await Bun.sleep(0);
    assert.equal(ran, false);
    assert.equal(health.idle(1), false);
    assert.equal(health.snapshot([1])[0].pending?.method, "mousePressed");
  } finally {
    press.resolve();
    await first;
    if (successor) assert.equal(await successor, "finished");
  }
  assert.equal(health.idle(1), true);
});

test("a timed-out mutation stays uncertain and dialog health survives history clearing", async () => {
  const health = new CommandHealth();
  health.event(1, "Page.javascriptDialogOpening", { type: "prompt" });
  await assert.rejects(health.run(1, () => new Promise(() => {}), Date.now() + 10, "Runtime.evaluate"), error => error.uncertain && error.details.dialogType === "prompt");
  assert.equal(health.snapshot([1])[0].dialog.type, "prompt");
  health.event(1, "Page.javascriptDialogClosed", {});
  assert.equal(health.snapshot([1])[0].dialog, null);
});

test("expired operations do not start and late completion is explicitly cleaned up", async () => {
  let ran = false, late = false;
  await assert.rejects(beforeDeadline(() => { ran = true; }, Date.now() - 1, { phase: "attach" }));
  assert.equal(ran, false);
  await assert.rejects(beforeDeadline(() => new Promise(resolve => setTimeout(resolve, 30)), Date.now() + 5, { phase: "attach" }, () => { late = true; }));
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(late, true);
});

test("finalize preserves a dialog-blocked tab and independently releases safe user tabs", async () => {
  const session = { tabIds: new Set([1, 2, 3]), tabOrigins: new Map([[1, "agent"], [2, "user"], [3, "agent"]]) };
  const reviewed = [], untracked = [];
  const result = await finalizeOwnedTabs(session, new Map([[3, "handoff"]]), {
    dialog: id => id === 1 ? { type: "beforeunload" } : null,
    detach: async () => {}, hide: async () => {}, deliver: async ids => { reviewed.push(...ids); },
    untrack: async id => { untracked.push(id); session.tabIds.delete(id); },
  });
  assert.equal(result.partial, true);
  assert.deepEqual(result.tabs.map(tab => tab.status), ["blocked", "released", "kept"]);
  assert.deepEqual(reviewed, [2]);
  assert.deepEqual(untracked, [2]);
  assert.deepEqual([...session.tabIds], [1, 3]);
});

test("a late debugger attachment is detached and cannot restore expired ownership", async () => {
  const health = new CommandHealth(), attachedTabs = new Map();
  const completion = Promise.withResolvers(), detached = Promise.withResolvers();
  const cleanupTabs = new Set();
  const attach = createDebuggerAttacher({ withTabLock: (...args) => health.run(...args), attachedTabs,
    getTab: async () => ({ url: "https://fixture.test" }), isBrowserInternalUrl: () => false, DEBUGGER_VERSION: "1.3", DEFAULT_CDP_TIMEOUT_MS: 1000,
    errorMessage: error => error.message, chrome: { debugger: { attach: () => completion.promise } },
    sendCdpCommand: async () => {}, generation: id => health.generation(id), trackPending: health.track.bind(health),
    cleanupTabs, detachTab: async id => { attachedTabs.delete(id); detached.resolve(); }, needsDetach: id => cleanupTabs.has(id), lifetime: health.lifetime.bind(health),
  });
  await assert.rejects(attach(1, "session", Date.now() + 250), { code: "TIMEOUT", executionState: "not_started" });
  assert.equal(health.idle(), false);
  await assert.rejects(health.run(1, async () => "must not dispatch"), error =>
    error.code === "TAB_UNHEALTHY" && error.details.blocker.kind === "attach" && error.details.blocker.method === "chrome.debugger.attach");
  assert.equal(await health.run(2, async () => "healthy"), "healthy");
  completion.resolve();
  await detached.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attachedTabs.size, 0);
  assert.equal(health.idle(), true);
});

test("a later gesture rejection preserves uncertainty after an earlier command completed", async () => {
  const health = new CommandHealth();
  const rejected = Object.assign(new Error("Frame disappeared"), { code: "FRAME_NOT_FOUND", executionState: "not_started", uncertain: false });
  await assert.rejects(health.run(1, async () => { throw partialDispatchError(rejected, 1); }), { code: "FRAME_NOT_FOUND", executionState: "unknown", uncertain: true, retryable: false });
  assert.equal(partialDispatchError(rejected, 0), rejected);
});

test("trace collection caps JSON wire bytes and chunk count and reports browser data loss", () => {
  const start = () => ({ chunks: [], serializedBytes: 0, eventCount: 0, overflowed: false, complete: false });
  const bytes = start(), count = start(), browserLoss = start();
  const buffers = new Map([[1, bytes], [2, count], [3, browserLoss]]);
  let onEvent;
  installChromiumEvents({ chrome: { debugger: { onEvent: { addListener: listener => { onEvent = listener; } } } },
    cdpEventTabId: source => source.tabId, traceBuffers: buffers, MAX_TRACE_CHUNKS: 2, recordCdpEvent: () => {} });
  const send = (tabId, value) => onEvent({ tabId }, "Tracing.dataCollected", { value });
  // The source has fewer than 30 MiB code units, but escaping its quotes
  // and encoding emoji adds bytes to the native response.
  const wide = '"🙂'.repeat(6 * 1024 * 1024);
  send(1, ["kept", wide, "too late"]);
  send(1, ["still too late"]);
  assert.deepEqual(bytes.chunks, ["kept"]);
  assert.equal(bytes.serializedBytes, 7);
  assert.equal(bytes.eventCount, 4);
  assert.equal(bytes.overflowed, true);
  send(2, ["first", "second", "dropped"]);
  assert.deepEqual(count.chunks, ["first", "second"]);
  assert.equal(count.overflowed, true);
  onEvent({ tabId: 3 }, "Tracing.tracingComplete", { dataLossOccurred: true, timestamp: 7 });
  assert.equal(browserLoss.complete, true);
  assert.equal(browserLoss.overflowed, true);
  assert.equal(browserLoss.endTime, 7);
});
