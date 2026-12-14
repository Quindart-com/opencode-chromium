import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test as bunTest } from "bun:test";
import { AgentBrowserRuntime } from "../../src/core/runtime.ts";
import { targetSchema } from "../../src/core/registry.ts";
import { MemoryStore } from "../../native-host/src/memory/index.ts";

const test = (name, run) => bunTest(name, async () => {
  const cleanup = [];
  try { return await run({ after: callback => cleanup.push(callback) }); }
  finally { for (const callback of cleanup.reverse()) await callback(); }
});
import { memoryCommandSchema } from "../../native-host/src/memory/session-commands.ts";

function fixture(t, steps) {
  const runtime = new AgentBrowserRuntime({
    artifactStore: { close() {} },
    operationFactory: async () => ({ tool: {} }),
    hostRequest: async (method) => {
      if (method === "memory.stats" || method === "memory.captureState") return { enabled: true };
      if (method === "memory.search") return { results: [{ kind: "chain_v2", id: 7, similarity: 0.95, confidence: 0.95, failed_count: 0, steps }] };
      return {};
    },
  });
  t.after(() => runtime.close());
  runtime.selectProfile = async (session) => { session.profileId = "fixture-profile"; };
  runtime.ensureTab = async (session) => { session.activeTabId = 42; return 42; };
  runtime.invoke = async () => ({});
  runtime.settleStep = async () => null;
  return runtime;
}

test("a disconnect after dispatch cannot replay the mutation again", async (t) => {
  const runtime = fixture(t, [{ action: "click", target_label: "Open menu", hostname: "fixture.test" }]);
  runtime.memoryHostname = async () => "fixture.test";
  let dispatches = 0;
  runtime.executeStep = async () => {
    dispatches++;
    if (dispatches === 1) throw new Error("Browser host connection closed");
    return { done: true };
  };
  const result = await runtime.run({ sessionId: "fixture", memoryMode: "auto", memoryIntent: "open menu", steps: [{ action: "click", target: { query: "Open menu" } }] });
  assert.equal(dispatches, 1);
  assert.equal(result.ok, false);
});

test("replay preserves the requested key and action options", async (t) => {
  const runtime = fixture(t, [{ action: "press", hostname: "fixture.test" }]);
  runtime.memoryHostname = async () => "fixture.test";
  let executed;
  runtime.executeStep = async (step) => { executed = step; return {}; };
  await runtime.tryMemoryReplay({ memoryIntent: "dismiss", steps: [{ action: "press", key: "Escape", timeoutMs: 900 }] }, runtime.getSession("fixture"), 42);
  assert.equal(executed.key, "Escape");
  assert.equal(executed.timeoutMs, 900);
});

test("hostname attribution follows the live tab", async (t) => {
  const runtime = fixture(t, []);
  let url = "https://first.test/";
  runtime.invoke = async () => ({ url });
  const session = runtime.getSession("fixture");
  assert.equal(await runtime.memoryHostname({ action: "click" }, 42, session), "first.test");
  url = "https://second.test/";
  assert.equal(await runtime.memoryHostname({ action: "click" }, 99, session), "second.test");
});

test("target role survives public schema validation", () => {
  assert.equal(targetSchema.parse({ query: "Open", role: "button" }).role, "button");
});

test("replay completes the turn and honors post-observation", async (t) => {
  const runtime = fixture(t, [{ action: "press", hostname: "fixture.test" }]);
  runtime.memoryHostname = async () => "fixture.test";
  runtime.executeStep = async () => ({ done: true });
  const invoked = [];
  runtime.invoke = async (method) => { invoked.push(method); return {}; };
  runtime.observeValue = async () => ({ title: "After replay" });
  const result = await runtime.run({ sessionId: "fixture", memoryMode: "auto", memoryIntent: "dismiss", steps: [{ action: "press", key: "Escape" }], postObserve: { mode: "inspect" } });
  assert.equal(result.ok, true);
  assert.equal(result.observation.title, "After replay");
  assert.equal(invoked.filter((method) => method === "browser_turn_end").length, 1);
});

const staleObservation = () => Object.assign(new Error("Page changed during search ranking."), {
  code: "STALE_OBSERVATION", retryable: false, uncertain: false, executionState: "not_started",
});

test("a ref click can replace its target before an explicit document quiet check", async (t) => {
  const runtime = fixture(t, []);
  delete runtime.settleStep;
  let lookups = 0, clicks = 0, quietChecks = 0;
  runtime.invoke = async (method) => {
    if (method === "browser_ref_point") {
      lookups++;
      if (clicks) throw Object.assign(new Error("The clicked element was removed"), { code: "STALE_TARGET" });
      return { x: 40, y: 40 };
    }
    if (method === "browser_click") { clicks++; return { clicked: true }; }
    if (method === "browser_dom_quiet") { quietChecks++; return { documentId: "replacement", revision: 1, lastMutationAgeMs: 1000 }; }
    return {};
  };
  const result = await runtime.run({ sessionId: "fixture", memoryMode: "off",
    steps: [{ action: "click", target: { ref: 9 }, settle: { condition: "dom-quiet" } }] });
  assert.equal(clicks, 1);
  assert.equal(lookups, 1);
  assert.ok(quietChecks >= 2);
  assert.equal(result.status, "completed");
  assert.equal(result.results[0].result.clicked, true);
});

test("a download cannot satisfy an explicit settle with a selector from the current page", async (t) => {
  const runtime = fixture(t, []);
  const download = { isDownload: true, documentLoaded: false };
  runtime.executeStep = async () => download;
  let checks = 0;
  runtime.settleStep = async () => { checks++; return { condition: "exists", settled: true }; };
  const result = await runtime.run({ sessionId: "fixture", memoryMode: "off", steps: [{
    action: "navigate", url: "https://fixture.test/download", settle: { condition: "exists", target: { selector: "#already-present" } },
  }] });
  assert.equal(checks, 0);
  assert.equal(result.results[0].ok, false);
  assert.equal(result.results[0].error.code, "SETTLE_NO_DOCUMENT");
  assert.deepEqual(result.results[0].result, download);
});

test("a download can be followed by a read and is recorded as successful", async (t) => {
  const runtime = fixture(t, []);
  const download = { isDownload: true, documentLoaded: false };
  const dispatched = [], recorded = [], finalized = [];
  runtime.executeStep = async step => {
    dispatched.push(step.action);
    return step.action === "navigate" ? download : { results: [{ label: "Current page" }] };
  };
  const requestHost = runtime.requestHost.bind(runtime);
  runtime.requestHost = async (method, params, session) => {
    if (method === "memory.recordStep") recorded.push([params.action, params.success, params.errorCode]);
    if (method === "memory.finalizeChain") finalized.push(params.success);
    return requestHost(method, params, session);
  };
  runtime.observeValue = async () => ({ title: "Current page" });
  const result = await runtime.run({ sessionId: "fixture", memoryMode: "auto", returnMode: "all",
    steps: [{ action: "navigate", url: "https://fixture.test/download" }, { action: "find", target: { query: "Current page" } }],
    postObserve: { mode: "read" },
  });
  assert.equal(result.status, "completed");
  assert.deepEqual(dispatched, ["navigate", "find"]);
  assert.deepEqual(result.results[0].result, download);
  assert.equal(result.observation.title, "Current page");
  assert.deepEqual(recorded, [["navigate", true, null], ["find", true, null]]);
  assert.deepEqual(finalized, [true]);
});

test("a terminal HTTP 204 reports a skipped explicit post-observation", async (t) => {
  const runtime = fixture(t, []);
  runtime.executeStep = async () => ({ documentLoaded: false, statusCode: 204 });
  let observations = 0;
  runtime.observeValue = async () => { observations++; return {}; };
  const result = await runtime.run({ sessionId: "fixture", memoryMode: "off",
    steps: [{ action: "navigate", url: "https://fixture.test/no-content" }], postObserve: { mode: "read" },
  });
  assert.equal(observations, 0);
  assert.equal(result.ok, false);
  assert.equal(result.status, "partial");
  assert.match(result.summary, /Post-observation skipped because navigation loaded no new document/);
  assert.equal(result.results[0].result.statusCode, 204);
});

for (const [replay, statusCode] of [[false, 204], [true, 205]]) {
  test(`HTTP ${statusCode} stops ${replay ? "memory replay" : "the batch"} before acting on the old document`, async (t) => {
    const runtime = fixture(t, replay ? [
      { action: "navigate", hostname: "fixture.test", requiresRuntimeUrl: true },
      { action: "click", hostname: "fixture.test", selector: "#old-page" },
    ] : []);
    const noDocument = { documentLoaded: false, statusCode };
    const dispatched = [], recorded = [], finalized = [];
    runtime.executeStep = async (step) => { dispatched.push(step.action); return noDocument; };
    const requestHost = runtime.requestHost.bind(runtime);
    runtime.requestHost = async (method, params, session) => {
      if (method === "memory.recordStep") recorded.push(params);
      if (method === "memory.finalizeChain") finalized.push(params.success);
      return requestHost(method, params, session);
    };
    const result = await runtime.run({ sessionId: "fixture", memoryMode: "auto", returnMode: "summary",
      ...(replay ? { memoryIntent: "open the page" } : {}),
      steps: [{ action: "navigate", url: "https://fixture.test/no-content", onError: "continue" },
        { action: "click", target: { selector: "#old-page" } }],
    });
    assert.deepEqual(dispatched, ["navigate"]);
    assert.equal(result.status, "partial");
    assert.equal(result.memory?.used === true, replay);
    assert.deepEqual(result.results[0].result, noDocument);
    assert.deepEqual(recorded.map(({ action, success }) => [action, success]), [["navigate", false]]);
    assert.deepEqual(finalized, [false]);
  });
}

test("a stale mutation without a dispatch acknowledgement requires independent verification", async (t) => {
  const runtime = fixture(t, []);
  let attempts = 0;
  runtime.executeStep = async () => {
    attempts++;
    throw Object.assign(new Error("Target was replaced"), { code: "STALE_TARGET", retryable: true });
  };
  const result = await runtime.run({ sessionId: "fixture", memoryMode: "off",
    steps: [{ action: "click", target: { ref: 9 }, onError: "continue" }, { action: "click", target: { x: 40, y: 40 } }] });
  assert.equal(attempts, 1);
  assert.equal(result.results[0].error.executionState, "unknown");
  assert.equal(result.results[0].error.retryable, false);
  assert.equal(result.results[0].error.uncertain, true);
  assert.match(result.results[0].error.hint, /may have run.*browser_observe/);
  assert.match(result.summary, /0\/2 actions confirmed.*state is unknown/);
});

for (const replay of [false, true]) {
  test(`failed settle preserves an acknowledged mutation during ${replay ? "memory replay" : "ordinary execution"}`, async (t) => {
    const step = { action: "click", target: { selector: "#record-entry" }, onError: "continue",
      settle: { condition: "contains", target: { selector: "#receipt" }, value: "Saved" } };
    const runtime = fixture(t, [{ action: "click", selector: "#record-entry", hostname: "fixture.test" }]);
    runtime.memoryHostname = async () => "fixture.test";
    let clicks = 0;
    runtime.executeStep = async () => { clicks++; return { clicked: true }; };
    runtime.settleStep = async () => { throw Object.assign(new Error("The receipt was replaced"), {
      code: "STALE_TARGET", executionState: "not_started", uncertain: false, retryable: true,
    }); };
    const result = await runtime.run({ sessionId: "fixture", memoryMode: replay ? "auto" : "off",
      ...(replay ? { memoryIntent: "record entry" } : {}), steps: replay ? [step] : [step, step] });
    assert.equal(clicks, 1);
    assert.equal(result.status, "partial");
    assert.equal(result.results[0].ok, false);
    assert.deepEqual(result.results[0].result, { clicked: true });
    assert.equal(result.results[0].error.code, "STALE_TARGET");
    assert.equal(result.results[0].error.executionState, "completed");
    assert.equal(result.results[0].error.uncertain, true);
    assert.equal(result.results[0].error.retryable, false);
    assert.match(result.results[0].error.hint, /already dispatched.*browser_observe.*Do not repeat/);
    if (replay) assert.deepEqual(result.memory, { used: true, stepsReused: 1, fallback: false });
    else assert.match(result.summary, /1\/2 actions completed.*state is unknown/);
  });
}

for (const keepsChanging of [false, true]) {
  test(`a replayed click is dispatched once when post-observation ${keepsChanging ? "stays stale" : "recovers"}`, async (t) => {
    const runtime = fixture(t, [{ action: "click", selector: "#record-entry", hostname: "fixture.test" }]);
    runtime.memoryHostname = async () => "fixture.test";
    let clicks = 0;
    const deadlines = [];
    runtime.executeStep = async () => { clicks++; return { clicked: true }; };
    runtime.invoke = async (method) => {
      if (method !== "browser_read_view") return {};
      deadlines.push(runtime.operationScope.getStore()?.deadlineAt);
      if (deadlines.length === 1 || keepsChanging) throw staleObservation();
      return { view: "Saved" };
    };
    const deadlineAt = Date.now() + 5000;
    const result = await runtime.run({
      sessionId: "fixture", memoryIntent: "record entry", steps: [{ action: "click", target: { selector: "#record-entry" } }],
      postObserve: { mode: "read" },
    }, { deadlineAt });
    assert.equal(clicks, 1);
    assert.deepEqual(deadlines, [deadlineAt, deadlineAt]);
    assert.deepEqual(result.memory, { used: true, stepsReused: 1, fallback: false });
    assert.equal(result.results[0].ok, true);
    if (keepsChanging) {
      assert.equal(result.status, "partial");
      assert.equal(result.observation.error.code, "STALE_OBSERVATION");
      assert.equal(result.observation.error.uncertain, true);
      assert.equal(result.observation.error.retryable, false);
      assert.match(result.observation.error.hint, /browser_observe/);
      assert.match(result.summary, /Replayed 1 .*state is unknown/);
    } else {
      assert.equal(result.status, "memory_replay");
      assert.equal(result.observation.view, "Saved");
    }
  });
}

test("a recovery read that exceeds the operation deadline reports unknown state with the click result", async (t) => {
  const runtime = fixture(t, []);
  let clicks = 0, reads = 0;
  runtime.executeStep = async () => { clicks++; return { clicked: true }; };
  runtime.observeValue = async () => {
    if (++reads === 1) throw staleObservation();
    return new Promise(() => {});
  };
  const result = await runtime.run({
    sessionId: "fixture", memoryMode: "off", steps: [{ action: "click", target: { selector: "#record-entry" } }],
    postObserve: { mode: "search", query: "Saved" },
  }, { deadlineAt: Date.now() + 250 });
  assert.equal(clicks, 1);
  assert.equal(reads, 2);
  assert.deepEqual(result.results[0].result, { clicked: true });
  assert.equal(result.status, "partial");
  assert.equal(result.observation.error.code, "TIMEOUT");
  assert.equal(result.observation.error.uncertain, true);
  assert.equal(result.observation.error.retryable, false);
  assert.match(result.summary, /1\/1 actions completed\. Post-action state is unknown/);
});

test("post-observation staleness does not trigger recovery after a read-only chain", async (t) => {
  const runtime = fixture(t, []);
  let reads = 0;
  runtime.executeStep = async () => ({ passed: true });
  runtime.observeValue = async () => { reads++; throw staleObservation(); };
  const result = await runtime.run({
    sessionId: "fixture", memoryMode: "off", steps: [{ action: "assert", target: { selector: "#saved" } }],
    postObserve: { mode: "read" },
  });
  assert.equal(reads, 1);
  assert.equal(result.status, "partial");
  assert.equal(result.observation.error.code, "STALE_OBSERVATION");
  assert.equal(result.observation.error.uncertain, false);
});

// The end-to-end shape of the reported bug: a workflow that has already been
// recorded must replay on a plain repeat, with no memoryMode and no
// memoryIntent, because nothing else ever told the agent to pass them.
test("a recorded workflow replays on a plain repeat through a real store", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-replay-e2e-"));
  const store = new MemoryStore({ root });
  store.enable();
  const runtime = new AgentBrowserRuntime({
    artifactStore: { close() {} },
    operationFactory: async () => ({ tool: {} }),
    hostRequest: async (method, params) => {
      if (method.startsWith("memory.")) params = memoryCommandSchema.parse(params);
      if (method === "semantic.status") return { settings: {} };
      if (method === "memory.captureState") return store.captureState();
      if (method === "memory.recipe") return store.findRecipe(params);
      if (method === "memory.search") return { results: [] };
      if (method === "memory.usageEvent") return store.usageEvent(params);
      if (method === "memory.recordStep") return store.recordStep(params);
      if (method === "memory.finalizeChain") return store.finalizeChain(params);
      return {};
    },
  });
  t.after(() => {
    runtime.close();
    store.close();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may still hold the WAL. */ }
  });
  runtime.selectProfile = async (session) => { session.profileId = "fixture-profile"; };
  runtime.ensureTab = async (session) => { session.activeTabId = 42; return 42; };
  runtime.settleStep = async () => null;
  runtime.invoke = async (method) => method === "browser_get_tab" ? { id: 42, url: "https://fixture.test/page" } : {};
  runtime.executeStep = async () => ({ done: true });

  const steps = [
    { action: "click", target: { query: "Open menu" } },
    { action: "click", target: { query: "Billing" } },
  ];
  const first = await runtime.run({ sessionId: "fixture-repeat", steps });
  assert.equal(first.status, "completed");
  assert.equal(first.memory, undefined, "the first run records rather than replays");

  const second = await runtime.run({ sessionId: "fixture-repeat", steps });
  assert.equal(second.status, "memory_replay");
  assert.deepEqual(second.memory, { used: true, stepsReused: 2, fallback: false });

  const usage = store.status().usage;
  assert.equal(usage.replay_attempts, 1);
  assert.equal(usage.replay_successes, 1);
  assert.equal(usage.replay_success_rate, 100);
  assert.equal(usage.replay_rejections, 0);

  const third = await runtime.run({ sessionId: "fixture-repeat-off", memoryMode: "off", steps });
  assert.equal(third.status, "completed");
  assert.equal(store.status().usage.replay_attempts, 1, "memoryMode off must not add attempts");
});
