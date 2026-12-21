import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AgentBrowserRuntime } from "../../src/core/runtime.ts";
import { ArtifactStore } from "../../src/core/artifacts.ts";
import { resultSchema, createCoreRegistry } from "../../src/core/registry.ts";
import { MemoryStore } from "../../native-host/src/memory/index.ts";

async function withRuntime(runtime, run) {
  try {
    await run();
  } finally {
    runtime.close();
  }
}

function runtimeFixture(prefix, options, stepResult = step => ({ done: step.action })) {
  const runtime = new AgentBrowserRuntime({
    artifactStore: new ArtifactStore({ root: fs.mkdtempSync(path.join(os.tmpdir(), prefix)) }),
    ...options,
  });
  runtime.executed = [];
  runtime.selectProfile = async (session) => {
    session.profileId = "profile-1";
    return { profileId: "profile-1" };
  };
  runtime.ensureTab = async (session) => {
    session.activeTabId = 42;
    return 42;
  };
  runtime.executeStep = async (step) => {
    runtime.executed.push(step.action);
    return stepResult(step);
  };
  runtime.settleStep = async () => null;
  return runtime;
}

function fakeRuntime() {
  const runtime = runtimeFixture("agent-browser-runtime-test-", {
    hostRequest: async (method) => {
      if (method === "semantic.status") return { settings: {} };
      if (method === "memory.captureState" || method === "memory.stats") return { enabled: false };
      return {};
    },
  }, step => step.action === "find" ? { results: [{ nodeId: "node-1" }] } : { done: step.action });
  runtime.invoke = async (name) => ({ ended: name === "browser_turn_end" });
  return runtime;
}

test("session open implicitly selects the sole connected extension alongside Ladybird", async () => {
  const runtime = new AgentBrowserRuntime();
  runtime.connectedProfiles = async () => [
    { profileId: "ladybird", experimental: true }, { profileId: "connected", profileLabel: "Work" },
  ];
  runtime.invoke = async name => name === "browser_list_tabs" ? { tabs: [] } : {};
  try {
    const opened = await runtime.session({ action: "open", sessionId: "default-profile" });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(runtime.getSession("default-profile").profileId, "connected");
  } finally { await runtime.close(); }
});

test("Ladybird sessions read the shared local memory preferences and attribute recorded actions", async () => {
  const original = process.env.OPENCODE_BROWSER_MEMORY_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ladybird-memory-"));
  process.env.OPENCODE_BROWSER_MEMORY_DIR = root;
  const store = new MemoryStore({ root });
  const runtime = new AgentBrowserRuntime();
  runtime.connectedProfiles = async () => [{ profileId: "ladybird", profileLabel: "Ladybird", experimental: true }];
  try {
    store.enable();
    const session = runtime.getSession("ladybird-memory");
    await runtime.selectProfile(session, "ladybird");
    assert.equal((await runtime.requestHost("memory.captureState", {}, session)).enabled, true);
    const saved = await runtime.requestHost("memory.recordStep", { action: "click", hostname: "fixture.test", target: { label: "Confirm" }, success: true }, session);
    assert.equal(saved.accepted, true);
    const profiles = store.profiles.list();
    assert.ok(profiles.some(profile => profile.profileId === "ladybird"));
    store.pause();
    assert.equal((await runtime.requestHost("memory.captureState", {}, session)).paused, true);
    assert.equal(await runtime.requestHost("memory.beginReadPattern", { query: "next" }, session), null);
  } finally {
    await runtime.close();
    store.close();
    if (original === undefined) delete process.env.OPENCODE_BROWSER_MEMORY_DIR; else process.env.OPENCODE_BROWSER_MEMORY_DIR = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("schema-parsed token-only follow-up executes an approved upload", async () => {
  const runtime = fakeRuntime();
  await withRuntime(runtime, async () => {
    const tool = createCoreRegistry(runtime).browser_run;
    const first = await tool.execute(tool.inputSchema.parse({ sessionId: "upload-schema", steps: [
      { action: "upload", target: { nodeId: "node-logo" }, files: [path.resolve("logo.png")] },
    ] }));
    assert.equal(first.status, "approval_required");
    const followup = tool.inputSchema.parse({ approvalToken: first.approvalToken });
    assert.deepEqual(Object.keys(followup), ["approvalToken"]);
    const second = await tool.execute(followup);
    assert.equal(second.status, "completed");
    assert.deepEqual(runtime.executed, ["upload"]);
  });
});

test("upload dispatch preserves the selected page node rather than the first input", async () => {
  const runtime = fakeRuntime();
  let called;
  runtime.invoke = async (name, args) => { called = { name, args }; return { set: true }; };
  await withRuntime(runtime, async () => {
    await AgentBrowserRuntime.prototype.executeStep.call(runtime,
      { action: "upload", target: { nodeId: "node-logo" }, files: ["logo.png"] },
      42, new Map(), runtime.getSession("upload-target"));
    assert.equal(called.name, "browser_set_file_input");
    assert.equal(called.args.nodeId, "node-logo");
    assert.equal(called.args.selector, undefined);
  });
});

test("a mutating query asks for a specific target when two controls tie", async () => {
  const runtime = fakeRuntime();
  const clicks = [];
  runtime.executeStep = AgentBrowserRuntime.prototype.executeStep.bind(runtime);
  runtime.invoke = async (name, args) => {
    if (name === "browser_page_search") return { results: [
      { nodeId: "invoice-a", score: 0.92, interactive: true },
      { nodeId: "invoice-b", score: 0.92, interactive: true },
    ] };
    if (name === "browser_dom_click") clicks.push(args.nodeId);
    return {};
  };
  await withRuntime(runtime, async () => {
    const target = { query: "Review invoice" };
    const refused = await runtime.run({ memoryMode: "off", steps: [{ action: "click", target }] });
    assert.equal(refused.results[0].error.code, "AMBIGUOUS_TARGET");
    assert.equal(refused.results[0].error.executionState, "not_started");
    assert.deepEqual(clicks, []);
    const selected = await runtime.run({ memoryMode: "off", steps: [{ action: "click", target: { ...target, index: 1 } }] });
    assert.equal(selected.ok, true);
    assert.deepEqual(clicks, ["invoice-b"]);
  });
});

test("a denied explicit tab leaves this session's owned tab selected", async () => {
  const runtime = fakeRuntime();
  const sessionId = "retained-selection";
  const session = runtime.getSession(sessionId);
  session.activeTabId = 42;
  runtime.ensureTab = AgentBrowserRuntime.prototype.ensureTab.bind(runtime);
  runtime.invoke = async (name, args) => {
    if ((name === "browser_get_tab" || name === "browser_configure") && args.tabId === 99) {
      throw Object.assign(new Error("The tab belongs to another session."), { code: "TAB_NOT_CONTROLLED" });
    }
    return {};
  };
  await withRuntime(runtime, async () => {
    const denied = await runtime.run({ sessionId, tab: { tabId: 99 }, memoryMode: "off",
      steps: [{ action: "click", target: { selector: "button" } }] });
    assert.equal(denied.error.code, "TAB_NOT_CONTROLLED");
    assert.equal((await runtime.observe({ sessionId, tabId: 99, mode: "read" })).error.code, "TAB_NOT_CONTROLLED");
    assert.equal((await runtime.session({ sessionId, tabId: 99, action: "configure", environment: { reset: true } })).error.code, "TAB_NOT_CONTROLLED");
    assert.equal(session.activeTabId, 42);
    assert.deepEqual(runtime.executed, []);
  });
});

test("risky action chain pauses once before any browser action", async () => {
  const runtime = fakeRuntime();
  await withRuntime(runtime, async () => {
    const request = {
      sessionId: "safety-test",
      steps: [{ id: "submit", action: "click", target: { query: "Submit order" } }],
      returnMode: "all",
    };
    const first = await runtime.run(request);
    assert.equal(first.status, "approval_required");
    assert.deepEqual(runtime.executed, []);

    const second = await runtime.run({ approvalToken: first.approvalToken });
    assert.equal(second.status, "completed");
    assert.deepEqual(runtime.executed, ["click"]);
  });
});

test("approval follow-up rejects retransmitted or changed action chains", async () => {
  const runtime = fakeRuntime();
  await withRuntime(runtime, async () => {
    const first = await runtime.run({ sessionId: "bound", steps: [{ action: "press", key: "Enter" }] });
    const changed = await runtime.run({ sessionId: "bound", steps: [{ action: "press", key: "Escape" }], approvalToken: first.approvalToken });
    assert.equal(changed.status, "invalid_request");
    assert.deepEqual(runtime.executed, []);
  });
});

test("memory replay refuses a recipe whose actions differ from the live request", async () => {
  const runtime = fakeRuntime();
  const events = [];
  runtime.hostRequest = async (method, params) => {
    if (method === "memory.captureState") return { enabled: true, paused: false, embedding_profile: null };
    if (method === "memory.search") return { results: [{ kind: "chain_v2", id: 7, similarity: 0.9, confidence: 0.9, failed_count: 0, steps: [{ action: "hover", target_label: "Submit", hostname: "example.com" }] }] };
    if (method === "memory.usageEvent") { events.push(params); return {}; }
    return {};
  };
  runtime.memoryHostname = async () => "example.com";
  await withRuntime(runtime, async () => {
    const replay = await runtime.tryMemoryReplay(
      { memoryIntent: "submit", steps: [{ action: "click", target: { query: "Submit" } }] },
      runtime.getSession("memory-mismatch"),
      42,
    );
    assert.equal(replay.fallback, true);
    assert.deepEqual(runtime.executed, []);
    assert.equal(events.at(-1).reason, "action_mismatch");
  });
});

test("high-level memory records use the live tab hostname", async () => {
  const runtime = fakeRuntime();
  let recorded;
  runtime.invoke = async (name, args) => {
    if (name === "browser_get_tab") return { id: 42, url: "https://checkout.example.com/cart?token=secret" };
    return {};
  };
  runtime.hostRequest = async (name, args) => {
    if (name === "memory.recordStep") recorded = args;
    return {};
  };
  await withRuntime(runtime, async () => {
    const session = runtime.getSession("memory-hostname");
    await runtime.recordMemoryStep({
      chainId: "chain",
      position: 0,
      step: { action: "find", target: { query: "checkout" } },
      tabId: 42,
      success: true,
      durationMs: 1,
      errorCode: null,
    }, session);
    assert.equal(recorded.hostname, "checkout.example.com");
  });
});

test("one high-level action creates one v2 record and no legacy signature", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-browser-v2-boundary-"));
  const memory = new MemoryStore({ root });
  memory.enable();
  const runtime = fakeRuntime();
  runtime.hostRequest = async (method, params) => {
    if (method === "memory.stats") return memory.status();
    if (method === "memory.recordStep") return memory.recordStep(params);
    if (method === "memory.finalizeChain") return memory.finalizeChain(params);
    if (method === "semantic.status") return { settings: {} };
    return {};
  };
  runtime.invoke = async (name) => name === "browser_get_tab" ? { id: 42, url: "https://example.com/page" } : {};
  try {
    const result = await runtime.run({ sessionId: "one-v2", steps: [{ action: "click", target: { query: "Open menu" } }] });
    assert.equal(result.ok, true);
    const status = memory.status();
    assert.equal(status.counts.actions_v2, 1);
    assert.equal(status.counts.executions_v2, 1);
    assert.equal(status.counts.signatures, 0);
  } finally {
    runtime.close();
    memory.close();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows can release SQLite handles asynchronously. */ }
  }
});

test("semantic preferences and memory writes use the native-host boundary", async () => {
  const methods = [];
  const runtime = fakeRuntime();
  runtime.hostRequest = async (method) => {
    methods.push(method);
    if (method === "semantic.status") return { settings: { agentResultCount: 9, agentResultDetail: "compact", strategyPreference: "lexical" } };
    return {};
  };
  runtime.memoryHostname = async () => "example.com";
  await withRuntime(runtime, async () => {
    const session = runtime.getSession("host-boundary");
    session.profileId = "profile-1";
    assert.deepEqual(await runtime.searchPreferences(session), { maxResults: 9, detail: "compact", mode: "lexical" });
    await runtime.recordMemoryStep({ chainId: "c", position: 0, step: { action: "click", target: { query: "Go" } }, tabId: 42, success: true, durationMs: 1 }, session);
    await runtime.requestHost("memory.finalizeChain", { chainId: "c", success: true }, session);
    await runtime.requestHost("memory.search", { query: "go" }, session);
    await runtime.requestHost("memory.usageEvent", { eventType: "replay_started" }, session);
    assert.deepEqual(methods, ["semantic.status", "memory.recordStep", "memory.finalizeChain", "memory.search", "memory.usageEvent"]);
  });
});

test("memory replay is hostname-scoped and uses normal settling", async () => {
  const events = [];
  const runtime = fakeRuntime();
  let settled = 0;
  runtime.memoryHostname = async () => "example.com";
  runtime.settleStep = async () => { settled += 1; return { settled: true }; };
  runtime.hostRequest = async (method, params) => {
    if (method === "memory.captureState") return { enabled: true, paused: false, embedding_profile: null };
    if (method === "memory.search") {
      assert.equal(params.hostname, "example.com");
      return { results: [{ kind: "chain_v2", id: 12, similarity: 0.95, confidence: 0.95, failed_count: 0, steps: [{ action: "click", hostname: "example.com", target_label: "Open menu" }] }] };
    }
    if (method === "memory.usageEvent") events.push(params.eventType);
    return {};
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.tryMemoryReplay({ memoryIntent: "open", steps: [{ action: "click", target: { query: "Open menu" } }] }, runtime.getSession("replay-settle"), 42);
    assert.equal(result.used, true);
    assert.equal(settled, 1);
    assert.deepEqual(events, ["replay_started", "replay_succeeded"]);
  });
});

test("memory replay rejects cross-host and newly risky bound targets", async () => {
  const runtime = fakeRuntime();
  const events = [];
  runtime.memoryHostname = async () => "safe.example";
  let remembered = { action: "click", hostname: "other.example", target_label: "Open" };
  runtime.hostRequest = async (method, params) => {
    if (method === "memory.captureState") return { enabled: true, paused: false, embedding_profile: null };
    if (method === "memory.search") return { results: [{ kind: "chain_v2", id: 5, similarity: 0.99, confidence: 0.99, failed_count: 0, steps: [remembered] }] };
    if (method === "memory.usageEvent") events.push(params.reason);
    return {};
  };
  await withRuntime(runtime, async () => {
    const crossHost = await runtime.tryMemoryReplay({ memoryIntent: "open", steps: [{ action: "click", target: { query: "Open" } }] }, runtime.getSession("cross-host"), 42);
    assert.equal(crossHost.fallback, true);
    assert.equal(events.at(-1), "hostname_mismatch");

    remembered = { action: "click", hostname: "safe.example", target_label: "Submit payment" };
    const risky = await runtime.tryMemoryReplay({ memoryIntent: "continue", steps: [{ action: "click", target: { selector: "#continue" } }] }, runtime.getSession("bound-risk"), 42);
    assert.equal(risky.fallback, true);
    assert.equal(events.at(-1), "approval_required");
    assert.deepEqual(runtime.executed, []);
  });
});

test("memory replay stops after a completed mutation instead of falling through", async () => {
  const runtime = fakeRuntime();
  runtime.memoryHostname = async () => "example.com";
  runtime.hostRequest = async (method) => {
    if (method === "memory.captureState") return { enabled: true, paused: false, embedding_profile: null };
    if (method === "memory.search") return { results: [{ kind: "chain_v2", id: 8, similarity: 0.99, confidence: 0.99, failed_count: 0, steps: [
      { action: "click", hostname: "example.com", target_label: "Open" },
      { action: "find", hostname: "example.com", target_label: "Missing" },
    ] }] };
    return {};
  };
  runtime.executeStep = async (step) => {
    runtime.executed.push(step.action);
    if (step.action === "find") throw new Error("target missing");
    return {};
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.tryMemoryReplay({ memoryIntent: "open then find", steps: [
      { action: "click", target: { query: "Open" } },
      { action: "find", target: { query: "Missing" } },
    ] }, runtime.getSession("partial-replay"), 42);
    assert.equal(result.used, true);
    assert.equal(result.failed, true);
    assert.deepEqual(runtime.executed, ["click", "find"]);
  });
});

function networkInspectionRuntime(prefix, events, extraArgs = {}) {
  const store = new ArtifactStore({ root: fs.mkdtempSync(path.join(os.tmpdir(), prefix)) });
  return new AgentBrowserRuntime({
    artifactStore: store,
    operationFactory: async () => ({
      tool: {
        browser_network_inspect: {
          capabilityOnly: true,
          args: {
            tabId: z.number().int().positive(),
            includeBody: z.enum(["none", "request", "response", "both"]).default("none"),
            ...extraArgs,
          },
          async execute() { return JSON.stringify({ events }); },
        },
      },
    }),
  });
}

test("network body inspection is approval-gated without changing the default tool surface", async () => {
  const runtime = networkInspectionRuntime("agent-browser-network-approval-test-", []);
  await withRuntime(runtime, async () => {
    const result = await runtime.run({
      sessionId: "network-approval",
      steps: [{ action: "capability", capability: "network.inspect", input: { tabId: 42, includeBody: "response" } }],
    });
    assert.equal(result.status, "approval_required");
    assert.match(result.reasons.join(" "), /network body inspection/);
  });
});

test("chain validation happens before profile or tab side effects", async () => {
  const runtime = fakeRuntime();
  let selected = false;
  runtime.selectProfile = async () => { selected = true; };
  await withRuntime(runtime, async () => {
    const result = await runtime.run({ sessionId: "preflight", steps: [{ action: "navigate" }] });
    assert.equal(result.status, "invalid_request");
    assert.equal(selected, false);
  });
});

test("settle without a resolvable target fails fast instead of timing out", async () => {
  const runtime = fakeRuntime();
  delete runtime.settleStep;
  let invoked = false;
  runtime.invoke = async () => { invoked = true; throw new Error("should not reach the browser"); };
  await withRuntime(runtime, async () => {
    await assert.rejects(
      runtime.settleStep({ action: "navigate", settle: { condition: "contains", value: "Example Domain" } }, 42, new Map(), runtime.getSession("settle-target")),
      /settle condition "contains" requires a target selector/,
    );
    await assert.rejects(
      runtime.settleStep({ action: "navigate", settle: { condition: "exists" } }, 42, new Map(), runtime.getSession("settle-target")),
      /settle condition "exists" requires a target selector or nodeId/,
    );
    assert.equal(invoked, false);
  });
});

test("settle contains with a selector passes when the text matches", async () => {
  const runtime = fakeRuntime();
  delete runtime.settleStep;
  runtime.invoke = async (name) => {
    assert.equal(name, "browser_locator_text");
    return { text: "Example Domain heading text" };
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.settleStep(
      { action: "navigate", settle: { condition: "contains", target: { selector: "h1" }, value: "Example Domain" } },
      42,
      new Map(),
      runtime.getSession("settle-match"),
    );
    assert.deepEqual(result, { condition: "contains", settled: true });
  });
});

test("dom-quiet settles unchanged content despite fresh snapshot handles", async () => {
  const runtime = fakeRuntime();
  delete runtime.settleStep;
  let snapshots = 0, firstSnapshotAt;
  runtime.invoke = async name => {
    if (name !== "browser_dom_snapshot") return {};
    firstSnapshotAt ??= Date.now();
    return { url: "https://example.com", title: "Fixture", nodes: [{ node_id: `node-${++snapshots}`, text: "Ready", boundingBox: { x: 1, y: 2, width: 80, height: 20 } }] };
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.settleStep({ action: "navigate", settle: { condition: "dom-quiet", timeoutMs: 2000 } }, 42, new Map(), runtime.getSession("quiet-handles"));
    assert.deepEqual(result, { condition: "dom-quiet", settled: true });
    assert.ok(snapshots >= 2 && Date.now() - firstSnapshotAt >= 500, "observe a full quiet interval");
  });
});

test("dom-quiet still times out when visible content keeps changing", async () => {
  const runtime = fakeRuntime();
  delete runtime.settleStep;
  let calls = 0;
  runtime.invoke = async () => ({ url: "https://example.com", title: "Fixture", nodes: [{ node_id: `node-${++calls}`, text: `Progress ${calls}`, boundingBox: { x: calls, y: 2, width: 80, height: 20 } }] });
  await withRuntime(runtime, async () => {
    const result = await runtime.settleStep({ action: "navigate", settle: { condition: "dom-quiet", timeoutMs: 250 } }, 42, new Map(), runtime.getSession("quiet-changing"));
    assert.deepEqual(result, { condition: "dom-quiet", settled: false, timedOut: true });
  });
});

test("large accessibility observations include a useful inline preview", async () => {
  const runtime = fakeRuntime();
  const nodes = Array.from({ length: 1200 }, (_, index) => ({
    nodeId: `ax-${index}`,
    backendDOMNodeId: index + 1,
    ignored: false,
    role: { value: index % 2 ? "button" : "heading" },
    name: { value: `Useful page node ${index} ${"x".repeat(700)}` },
  }));
  runtime.getSession("large-ax").activeTabId = 42;
  runtime.invoke = async (name) => {
    if (name === "browser_snapshot") return { nodes };
    throw new Error(`Unexpected operation: ${name}`);
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.observe({ sessionId: "large-ax", mode: "raw-snapshot" });
    assert.equal(result.ok, true);
    assert.equal(result.truncated, true);
    assert.equal(result.result.totalNodes, 1200);
    assert.ok(result.result.nodes.length > 0);
    assert.match(result.result.nodes[0].name, /Useful page node/);
    assert.ok(result.artifact?.uri);
    assert.ok(JSON.stringify(result).length <= 4096, "inline response should honor the default budget");
  });
});

test("inspect observations constrain legacy tree expansion before budgeting", async () => {
  const runtime = fakeRuntime();
  runtime.getSession("inspect-limit").activeTabId = 42;
  let inspectArgs;
  runtime.invoke = async (name, args) => {
    if (name !== "browser_page_inspect") throw new Error(`Unexpected operation: ${name}`);
    inspectArgs = args;
    return { target: { name: "Settings" }, children: Array.from({ length: 100 }, (_, index) => ({ text: `child ${index} ${"y".repeat(500)}` })) };
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.observe({ sessionId: "inspect-limit", mode: "inspect", selector: "#settings" });
    assert.equal(inspectArgs.depth, 1);
    assert.equal(inspectArgs.maxChildren, 12);
    assert.equal(inspectArgs.maxText, 280);
    assert.equal(result.ok, true);
    assert.ok(result.result.target);
    assert.ok(JSON.stringify(result).length <= 4096);
  });
});

test("untargeted inspect uses a bounded active-surface root", async () => {
  const runtime = fakeRuntime();
  runtime.getSession("inspect-root").activeTabId = 42;
  let selector;
  runtime.invoke = async (name, args) => {
    assert.equal(name, "browser_page_inspect");
    selector = args.selector;
    return { target: { name: "Page" } };
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.observe({ sessionId: "inspect-root", mode: "inspect", limit: 9999, maxChars: 999999 });
    assert.equal(result.ok, true);
    assert.equal(selector, undefined, "the page expression chooses the live dialog before falling back to body");
    assert.ok(JSON.stringify(result).length <= 20000);
  });
});

test("postObserve is returned from the same run", async () => {
  const runtime = fakeRuntime();
  runtime.observeValue = async () => ({ results: [{ node_id: "saved", label: "Saved" }] });
  await withRuntime(runtime, async () => {
    const result = await runtime.run({
      sessionId: "post-observe",
      steps: [{ action: "press", key: "Escape" }],
      postObserve: { mode: "search", query: "saved" },
    });
    assert.equal(result.status, "completed");
    assert.equal(result.observation.results[0].node_id, "saved");
  });
});

test("clipboardWrite maps the common value field to the legacy text input", async () => {
  const runtime = fakeRuntime();
  delete runtime.executeStep;
  runtime.resolveTarget = async () => ({});
  let call;
  runtime.invoke = async (name, args) => { call = { name, args }; return { written: true }; };
  await withRuntime(runtime, async () => {
    await runtime.executeStep({ action: "clipboardWrite", value: "copied safely" }, 42, new Map(), runtime.getSession("clipboard"));
    assert.equal(call.name, "browser_clipboard_write_text");
    assert.equal(call.args.text, "copied safely");
  });
});

test("read-only legacy operations retry once after a transient CDP failure", async () => {
  const runtime = fakeRuntime();
  let attempts = 0;
  runtime.legacyToolsPromise = Promise.resolve({
    browser_page_search: {
      args: { value: z.string() },
      async execute() {
        attempts += 1;
        if (attempts === 1) throw new Error("CDP timeout");
        return JSON.stringify({ results: [] });
      },
    },
  });
  delete runtime.invoke;
  await withRuntime(runtime, async () => {
    const result = await runtime.invoke("browser_page_search", { value: "query" }, "read-retry");
    assert.deepEqual(result, { results: [] });
    assert.equal(attempts, 2);
  });
});

test("uncertain mutation failures attach compact recovery state without retrying", async () => {
  const runtime = fakeRuntime();
  let attempts = 0;
  runtime.executeStep = async () => {
    attempts += 1;
    throw new Error("CDP timeout after dispatch");
  };
  runtime.observeValue = async () => ({ target: { label: "Save" } });
  await withRuntime(runtime, async () => {
    const result = await runtime.run({ sessionId: "uncertain", steps: [{ action: "click", target: { selector: "#commit-control" } }] });
    assert.equal(result.status, "partial");
    assert.equal(attempts, 1);
    assert.equal(result.results[0].error.uncertain, true);
    assert.equal(result.results[0].observation.target.label, "Save");
  });
});

test("stale target with a selector is re-resolved once", async () => {
  const runtime = fakeRuntime();
  delete runtime.executeStep;
  let resolutions = 0;
  let clicks = 0;
  runtime.resolveTarget = async () => {
    resolutions += 1;
    return resolutions === 1 ? { nodeId: "stale", selector: "#save" } : { selector: "#save" };
  };
  runtime.clickTarget = async () => {
    clicks += 1;
    if (clicks === 1) throw new Error("Element is detached");
    return { clicked: true };
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.executeStep({ action: "click", target: { nodeId: "stale", selector: "#save" } }, 42, new Map(), runtime.getSession("stale"));
    assert.equal(result.clicked, true);
    assert.equal(resolutions, 2);
    assert.equal(clicks, 2);
  });
});

test("a stale query-based click is never re-ranked or dispatched again", async () => {
  const runtime = fakeRuntime();
  delete runtime.executeStep;
  let resolutions = 0;
  let clicks = 0;
  runtime.resolveTarget = async () => {
    resolutions += 1;
    return { nodeId: "stale", selector: "#save" };
  };
  const stale = new Error("Element is detached");
  runtime.clickTarget = async () => {
    clicks += 1;
    throw stale;
  };
  await withRuntime(runtime, async () => {
    await assert.rejects(runtime.executeStep({ action: "click", target: { query: "save" } }, 42, new Map(), runtime.getSession("stale-query")), stale);
    assert.equal(resolutions, 1);
    assert.equal(clicks, 1);
  });
});

test("typing at explicit coordinates dispatches to the point rather than current focus", async () => {
  const runtime = fakeRuntime();
  delete runtime.executeStep;
  runtime.invoke = async (name, args) => {
    assert.equal(name, "browser_point_type");
    assert.deepEqual(args, { tabId: 42, x: 3, y: 5, text: "Draft", mode: "append" });
    return { typed: true };
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.executeStep({ action: "type", target: { x: 3, y: 5 }, value: "Draft" }, 42, new Map(), runtime.getSession("point-type"));
    assert.equal(result.typed, true);
  });
});

test("opening a named profile returns its tabs immediately", async () => {
  const runtime = fakeRuntime();
  runtime.connectedProfiles = async () => [{ profileId: "work-id", profileLabel: "Work" }];
  runtime.selectProfile = async (session, requested) => {
    assert.equal(requested, "Work");
    session.profileId = "work-id";
    return { profileId: "work-id" };
  };
  runtime.invoke = async (name, args) => {
    assert.equal(name, "browser_list_tabs");
    assert.equal(args.scope, "user");
    return { tabs: [{ id: 9, title: "Dashboard" }] };
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.session({ sessionId: "named-open", action: "open", profile: "Work", scope: "user" });
    assert.equal(result.ok, true);
    assert.equal(result.result.tabs[0].id, 9);
  });
});

test("hover resolves a target and dispatches the hover operation without clicking", async () => {
  const runtime = fakeRuntime();
  delete runtime.executeStep;
  runtime.resolveTarget = async () => ({ selector: "#menu" });
  let call;
  runtime.invoke = async (name, args) => { call = { name, args }; return { hovered: true }; };
  await withRuntime(runtime, async () => {
    const result = await runtime.executeStep({ action: "hover", target: { selector: "#menu" } }, 42, new Map(), runtime.getSession("hover"));
    assert.equal(result.hovered, true);
    assert.equal(call.name, "browser_hover");
    assert.equal(call.args.selector, "#menu");
  });
});

test("hover by coordinates dispatches viewport points", async () => {
  const runtime = fakeRuntime();
  delete runtime.executeStep;
  runtime.resolveTarget = async () => ({ x: 10, y: 20 });
  let call;
  runtime.invoke = async (name, args) => { call = { name, args }; return { hovered: true }; };
  await withRuntime(runtime, async () => {
    await runtime.executeStep({ action: "hover", target: { x: 10, y: 20 } }, 42, new Map(), runtime.getSession("hover-coords"));
    assert.equal(call.name, "browser_hover");
    assert.equal(call.args.x, 10);
    assert.equal(call.args.y, 20);
  });
});

test("hover by nodeId dispatches the DOM node hover operation", async () => {
  const runtime = fakeRuntime();
  delete runtime.executeStep;
  runtime.resolveTarget = async () => ({ nodeId: "node-7" });
  let call;
  runtime.invoke = async (name, args) => { call = { name, args }; return { hovered: true }; };
  await withRuntime(runtime, async () => {
    await runtime.executeStep({ action: "hover", target: { nodeId: "node-7" } }, 42, new Map(), runtime.getSession("hover-node"));
    assert.equal(call.name, "browser_hover");
    assert.equal(call.args.nodeId, "node-7");
  });
});

test("handleDialog dispatches the dialog operation with prompt text", async () => {
  const runtime = fakeRuntime();
  delete runtime.executeStep;
  runtime.resolveTarget = async () => ({});
  let call;
  runtime.invoke = async (name, args) => { call = { name, args }; return { handled: true }; };
  await withRuntime(runtime, async () => {
    const result = await runtime.executeStep(
      { action: "handleDialog", value: "accept", promptText: "confirmed" },
      42,
      new Map(),
      runtime.getSession("dialog"),
    );
    assert.equal(result.handled, true);
    assert.equal(call.name, "browser_handle_dialog");
    assert.equal(call.args.value, "accept");
    assert.equal(call.args.promptText, "confirmed");
  });
});

test("accepting a dialog pauses the chain for approval", async () => {
  const runtime = fakeRuntime();
  await withRuntime(runtime, async () => {
    const first = await runtime.run({ sessionId: "dialog-approval", steps: [{ action: "handleDialog", value: "accept" }] });
    assert.equal(first.status, "approval_required");
    assert.match(first.reasons.join(" "), /dialog accept/);
    assert.deepEqual(runtime.executed, []);
  });
});

test("events observation includes a dialogs bucket", async () => {
  const runtime = fakeRuntime();
  runtime.getSession("events-dialogs").activeTabId = 42;
  runtime.invoke = async (name, args) => {
    if (name === "browser_console_logs") return { events: [] };
    if (name === "browser_network_events") return { events: [] };
    if (name === "browser_dialog_events") return { events: [{ event: "opened", type: "confirm", message: "Delete item?" }] };
    throw new Error(`Unexpected operation: ${name}`);
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.observe({ sessionId: "events-dialogs", mode: "events" });
    assert.equal(result.ok, true);
    assert.equal(result.result.dialogs.events[0].type, "confirm");
  });
});

test("lean network observations redact credentials and query secrets before truncation", async () => {
  const runtime = fakeRuntime();
  const secret = randomUUID();
  runtime.getSession("events-private").activeTabId = 42;
  runtime.invoke = async (name) => {
    if (name === "browser_console_logs" || name === "browser_dialog_events") return { events: [] };
    if (name === "browser_network_events") return { events: [
      { method: "Network.requestWillBeSent", params: { requestId: "one", request: { method: "GET", url: `https://user:${secret}@example.test/api?token=${secret}&page=2#${secret}` } } },
      { method: "Network.responseReceived", params: { requestId: "two", response: { status: 200, url: `https://example.test/api?api_key=${secret}&page=3` } } },
      { method: "Network.loadingFailed", params: { requestId: "three", documentURL: `https://example.test/?signature=${secret}&q=${"x".repeat(500)}` } },
    ] };
    throw new Error(`Unexpected operation: ${name}`);
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.observe({ sessionId: "events-private", mode: "events" });
    assert.equal(result.ok, true);
    const events = result.result.network.events;
    assert.equal(JSON.stringify(result).includes(secret), false);
    assert.equal(events[0].httpMethod, "GET");
    assert.match(events[0].url, /page=2/);
    assert.equal(new URL(events[0].url).hash, "");
    assert.equal(events[1].statusCode, 200);
    assert.match(events[1].url, /page=3/);
    assert.ok(events.every(event => event.url.length <= 301));
  });
});

test("downloads observation is limited to the controlled tab", async () => {
  const runtime = fakeRuntime();
  runtime.getSession("downloads-owned").activeTabId = 42;
  runtime.invoke = async (name, args, sessionId) => {
    assert.equal(name, "browser_download_events");
    assert.equal(sessionId, "downloads-owned");
    assert.equal(args.tabId, 42);
    assert.equal(args.limit, 12);
    return { events: [] };
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.observe({ sessionId: "downloads-owned", mode: "downloads", limit: 12 });
    assert.equal(result.ok, true);
    assert.deepEqual(result.result.events, []);
  });
});

test("url policy is attached to operation invocation context", async () => {
  const runtime = new AgentBrowserRuntime({
    urlPolicyConfig: { blockedOrigins: ["https://blocked.example"] },
    operationFactory: async () => ({
      tool: {
        browser_navigate: {
          args: { url: z.string() },
          async execute(args, context) {
            return JSON.stringify({ contextHasPolicy: Boolean(context?.urlPolicy), blocked: context?.urlPolicy?.evaluate(args.url) });
          },
        },
        browser_turn_end: { args: {}, async execute() { return "{}"; } },
      },
    }),
  });
  runtime.selectProfile = async (session) => { session.profileId = "policy-profile"; return { profileId: "policy-profile" }; };
  runtime.ensureTab = async (session) => { session.activeTabId = 1; return 1; };
  await withRuntime(runtime, async () => {
    const result = await runtime.run({ sessionId: "policy-context", steps: [{ action: "navigate", url: "https://blocked.example/x" }] });
    assert.equal(result.ok, true);
    assert.equal(result.results[0].result.contextHasPolicy, true);
    assert.equal(result.results[0].result.blocked.allowed, false);
    assert.equal(result.results[0].result.blocked.code, "URL_POLICY_BLOCKED");
  });
});

test("screenshot observations forward format and quality to the capture operation", async () => {
  const runtime = fakeRuntime();
  runtime.getSession("shot-format").activeTabId = 42;
  let captureArgs;
  runtime.invoke = async (name, args) => {
    if (name !== "browser_screenshot") throw new Error(`Unexpected operation: ${name}`);
    captureArgs = args;
    return { mimeType: "image/webp", base64: Buffer.from("fake").toString("base64") };
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.observe({ sessionId: "shot-format", mode: "screenshot", format: "webp", quality: 80 });
    assert.equal(result.ok, true);
    assert.equal(captureArgs.format, "webp");
    assert.equal(captureArgs.quality, 80);
    assert.equal(result.result.screenshot.mimeType, "image/webp");
  });
});

test("screenshot observations forward fullPage and inline delivery keeps capture geometry", async () => {
  const runtime = fakeRuntime();
  runtime.getSession("shot-page").activeTabId = 42;
  let captureArgs;
  runtime.invoke = async (name, args) => {
    if (name !== "browser_screenshot") throw new Error(`Unexpected operation: ${name}`);
    captureArgs = args;
    return { mimeType: "image/png", base64: Buffer.from("fake").toString("base64"), fullPage: true, width: 1280, height: 4200, scale: 1, bytes: 4 };
  };
  await withRuntime(runtime, async () => {
    await runtime.observe({ sessionId: "shot-page", mode: "screenshot", fullPage: true });
    assert.equal(captureArgs.fullPage, true);

    const inline = await runtime.observe({ sessionId: "shot-page", mode: "screenshot", delivery: "inline" });
    assert.equal(inline.result.mimeType, "image/png");
    assert.equal(inline.result.fullPage, true);
    assert.equal(inline.result.width, 1280);
    assert.equal(inline.result.height, 4200);
  });
});

test("session configure applies an environment and reports it on open", async () => {
  const runtime = fakeRuntime();
  runtime.getSession("env-session").activeTabId = 7;
  let configureCall;
  runtime.invoke = async (name, args) => {
    if (name === "browser_configure") { configureCall = args; return { configured: true }; }
    if (name === "browser_list_tabs") return { tabs: [] };
    throw new Error(`Unexpected operation: ${name}`);
  };
  await withRuntime(runtime, async () => {
    const environment = { viewport: { width: 390, height: 844, mobile: true }, colorScheme: "dark", network: "slow-4g" };
    const configured = await runtime.session({ sessionId: "env-session", action: "configure", tabId: 7, environment });
    assert.equal(configured.ok, true);
    assert.equal(configured.result.tabId, 7);
    assert.deepEqual(configured.result.environment.environment ?? configureCall.environment, environment);
    assert.equal(configureCall.environment.viewport.width, 390);

    const opened = await runtime.session({ sessionId: "env-session", action: "open" });
    assert.equal(opened.ok, true);
    assert.equal(opened.environment.colorScheme, "dark");
  });
});

test("session configure reset clears the tracked environment", async () => {
  const runtime = fakeRuntime();
  runtime.getSession("env-reset").activeTabId = 7;
  let resetCall;
  runtime.invoke = async (name, args) => {
    if (name === "browser_configure") { resetCall = args; return { configured: true }; }
    throw new Error(`Unexpected operation: ${name}`);
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.session({ sessionId: "env-reset", action: "configure", tabId: 7, environment: { reset: true } });
    assert.equal(result.ok, true);
    assert.equal(resetCall.environment.reset, true);
    assert.deepEqual(result.result.environment, {});
  });
});

test("finalize clears applied environment overrides unless retained", async () => {
  const runtime = fakeRuntime();
  const session = runtime.getSession("env-finalize");
  session.activeTabId = 7;
  session.environment = { colorScheme: "dark" };
  let cleared = false;
  runtime.invoke = async (name, args) => {
    if (name === "browser_list_tabs") return { tabs: [{ id: 7 }] };
    if (name === "browser_configure") { cleared = args.environment?.reset === true; return { configured: true }; }
    if (name === "browser_finalize") return { profiles: {} };
    throw new Error(`Unexpected operation: ${name}`);
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.finalize({ sessionId: "env-finalize" });
    assert.equal(result.ok, true);
    assert.equal(cleared, true);
  });
});

test("finalize restores every configured tab before handing off kept tabs", async () => {
  const runtime = fakeRuntime();
  const resets = [];
  runtime.invoke = async (name, args) => {
    if (name === "browser_list_tabs") return { tabs: [{ id: 7 }, { id: 8 }] };
    if (name === "browser_configure") {
      if (args.environment.reset) resets.push(args.tabId);
      return { configured: true };
    }
    if (name === "browser_finalize") {
      assert.deepEqual(resets, [7, 8]);
      assert.equal(args.keep[0].tabId, 7);
      return { profiles: {} };
    }
    throw new Error(`Unexpected operation: ${name}`);
  };
  await withRuntime(runtime, async () => {
    await runtime.session({ sessionId: "env-many", action: "configure", tabId: 7, environment: { colorScheme: "dark" } });
    await runtime.session({ sessionId: "env-many", action: "configure", tabId: 8, environment: { userAgent: "Example test agent" } });
    const result = await runtime.finalize({ sessionId: "env-many", keep: [{ tabId: 7, status: "deliverable" }] });
    assert.equal(result.ok, true);
  });
});

test("failed configuration remains tracked for finalization cleanup", async () => {
  const runtime = fakeRuntime();
  let reset = false;
  runtime.invoke = async (name, args) => {
    if (name === "browser_list_tabs") return { tabs: [{ id: 7 }] };
    if (name === "browser_configure") {
      if (!args.environment.reset) throw new Error("Configuration interrupted after partial dispatch");
      reset = true;
      return { configured: true };
    }
    if (name === "browser_finalize") return { profiles: {} };
    throw new Error(`Unexpected operation: ${name}`);
  };
  await withRuntime(runtime, async () => {
    const configured = await runtime.session({ sessionId: "env-partial", action: "configure", tabId: 7, environment: { colorScheme: "dark" } });
    assert.equal(configured.ok, false);
    assert.equal(runtime.getSession("env-partial").environment, undefined);
    const result = await runtime.finalize({ sessionId: "env-partial" });
    assert.equal(result.ok, true);
    assert.equal(reset, true);
  });
});

test("finalize reports failed cleanup and leaves the session available for retry", async () => {
  const runtime = fakeRuntime();
  let failReset = true;
  let finalized = false;
  runtime.invoke = async (name, args) => {
    if (name === "browser_list_tabs") return { tabs: [{ id: 7 }] };
    if (name === "browser_configure") {
      if (args.environment.reset && failReset) throw new Error("Environment cleanup failed");
      return { configured: true };
    }
    if (name === "browser_finalize") { finalized = true; assert.equal(args.blockedTabs.length, failReset ? 1 : 0); return { profiles: {} }; }
    throw new Error(`Unexpected operation: ${name}`);
  };
  await withRuntime(runtime, async () => {
    await runtime.session({ sessionId: "env-retry", action: "configure", tabId: 7, environment: { colorScheme: "dark" } });
    const failed = await runtime.finalize({ sessionId: "env-retry", keep: [7] });
    assert.equal(failed.ok, false);
    assert.equal(finalized, true);
    assert.equal(runtime.sessions.has("env-retry"), true);
    failReset = false;
    const result = await runtime.finalize({ sessionId: "env-retry", keep: [7] });
    assert.equal(result.ok, true);
    assert.equal(finalized, true);
  });
});

test("explicit environment retention skips resetting all configured tabs", async () => {
  const runtime = fakeRuntime();
  let reset = false;
  runtime.invoke = async (name, args) => {
    if (name === "browser_configure") { reset ||= args.environment.reset === true; return { configured: true }; }
    if (name === "browser_finalize") return { profiles: {} };
    throw new Error(`Unexpected operation: ${name}`);
  };
  await withRuntime(runtime, async () => {
    await runtime.session({ sessionId: "env-retain", action: "configure", tabId: 7, environment: { colorScheme: "dark" } });
    await runtime.session({ sessionId: "env-retain", action: "configure", tabId: 8, environment: { colorScheme: "light" } });
    const result = await runtime.finalize({ sessionId: "env-retain", keep: [7, 8], keepEnvironment: true });
    assert.equal(result.ok, true);
    assert.equal(reset, false);
  });
});

test("cleanup skips closed or no-longer-owned tabs without reclaiming them", async () => {
  const runtime = fakeRuntime();
  const resets = [];
  runtime.invoke = async (name, args) => {
    if (name === "browser_list_tabs") { assert.equal(args.scope, "session"); return { tabs: [{ id: 8 }] }; }
    if (name === "browser_configure") { if (args.environment.reset) resets.push(args.tabId); return { configured: true }; }
    if (name === "browser_finalize") return { profiles: {} };
    throw new Error(`Unexpected operation: ${name}`);
  };
  await withRuntime(runtime, async () => {
    await runtime.session({ sessionId: "env-closed", action: "configure", tabId: 7, environment: { colorScheme: "dark" } });
    await runtime.session({ sessionId: "env-closed", action: "configure", tabId: 8, environment: { colorScheme: "dark" } });
    const result = await runtime.finalize({ sessionId: "env-closed" });
    assert.equal(result.ok, true);
    assert.deepEqual(resets, [8]);
  });
});

test("cleanup resolves identical tab ids in their own profiles and restores selection", async () => {
  const runtime = fakeRuntime();
  runtime.selectProfile = async (session, requested) => {
    session.profileId = requested ?? session.profileId ?? "profile-one";
    return { profileId: session.profileId };
  };
  const resets = [];
  runtime.invoke = async (name, args, sessionId) => {
    if (name === "browser_list_tabs") return { tabs: [{ id: 7 }] };
    if (name === "browser_configure") {
      if (args.environment.reset) resets.push(runtime.getSession(sessionId).profileId);
      return { configured: true };
    }
    if (name === "browser_finalize") {
      assert.equal(runtime.getSession(sessionId).profileId, "profile-two");
      return { profiles: {} };
    }
    throw new Error(`Unexpected operation: ${name}`);
  };
  await withRuntime(runtime, async () => {
    await runtime.session({ sessionId: "env-profiles", profile: "profile-one", action: "configure", tabId: 7, environment: { colorScheme: "dark" } });
    await runtime.session({ sessionId: "env-profiles", profile: "profile-two", action: "configure", tabId: 7, environment: { colorScheme: "light" } });
    const result = await runtime.finalize({ sessionId: "env-profiles" });
    assert.equal(result.ok, true);
    assert.deepEqual(resets, ["profile-one", "profile-two"]);
  });
});

test("resetting one tab preserves other tabs' cleanup bookkeeping", async () => {
  const runtime = fakeRuntime();
  const resets = [];
  runtime.invoke = async (name, args) => {
    if (name === "browser_list_tabs") return { tabs: [{ id: 7 }, { id: 8 }] };
    if (name === "browser_configure") { if (args.environment.reset) resets.push(args.tabId); return { configured: true }; }
    if (name === "browser_finalize") return { profiles: {} };
    throw new Error(`Unexpected operation: ${name}`);
  };
  await withRuntime(runtime, async () => {
    await runtime.session({ sessionId: "env-one-reset", action: "configure", tabId: 7, environment: { colorScheme: "dark" } });
    await runtime.session({ sessionId: "env-one-reset", action: "configure", tabId: 8, environment: { colorScheme: "light" } });
    await runtime.session({ sessionId: "env-one-reset", action: "configure", tabId: 7, environment: { reset: true } });
    const result = await runtime.finalize({ sessionId: "env-one-reset" });
    assert.equal(result.ok, true);
    assert.deepEqual(resets, [7, 8]);
  });
});

test("inspect observation with a request id drills into the network record", async () => {
  const runtime = fakeRuntime();
  runtime.getSession("net-inspect").activeTabId = 42;
  let inspectArgs;
  runtime.invoke = async (name, args) => {
    if (name !== "browser_network_inspect") throw new Error(`Unexpected operation: ${name}`);
    inspectArgs = args;
    return { events: [{ requestId: "99.1", url: "https://example.test/api", method: "POST", status: 200 }] };
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.observe({ sessionId: "net-inspect", mode: "inspect", target: { requestId: "99.1" } });
    assert.equal(result.ok, true);
    assert.equal(inspectArgs.requestId, "99.1");
    assert.equal(inspectArgs.includeBody, "none");
    assert.equal(result.result.events[0].requestId, "99.1");
  });
});

test("artifact body delivery spills network bodies into the artifact store", async () => {
  const runtime = networkInspectionRuntime("agent-browser-body-artifact-test-", [{ requestId: "1", responseBodyRaw: '{"large":"payload"}' }], {
    bodyDelivery: z.enum(["inline", "artifact"]).default("inline"),
  });
  runtime.selectProfile = async (session) => { session.profileId = "body-profile"; return { profileId: "body-profile" }; };
  runtime.ensureTab = async (session) => { session.activeTabId = 42; return 42; };
  await withRuntime(runtime, async () => {
    const first = await runtime.run({
      sessionId: "body-artifact",
      steps: [{ action: "capability", capability: "network.inspect", input: { tabId: 42, includeBody: "response", bodyDelivery: "artifact" } }],
    });
    assert.equal(first.status, "approval_required");
    const result = await runtime.run({ approvalToken: first.approvalToken });
    assert.equal(result.ok, true);
    const event = result.results[0].result.events[0];
    assert.equal(event.responseBody.artifact.startsWith("browser://sessions/"), true);
    assert.equal("responseBodyRaw" in event, false);
    assert.equal(result.results[0].result.bodyDelivery, "artifact");
  });
});

test("targeted extract uses the specified node and frame without ranking or selector fallback", async () => {
  const runtime = fakeRuntime();
  const session = runtime.getSession("extract-node");
  session.activeTabId = 42;
  const nodeId = "node:child%3A1:document:2";
  runtime.invoke = async (name, args) => {
    assert.equal(name, "browser_locator_text");
    assert.deepEqual(args, { tabId: 42, nodeId });
    assert.equal(runtime.operationScope.getStore().frameId, "child:1");
    return { text: "Exact node" };
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.observe({ sessionId: session.sessionId, mode: "extract", target: { nodeId, selector: ".shared" } });
    assert.equal(result.ok, true);
    assert.equal(result.result.text, "Exact node");
  });
});

test("diagnostic record stores the trace artifact and returns insights", async () => {
  const runtime = fakeRuntime();
  runtime.getSession("diag").activeTabId = 42;
  runtime.invoke = async (name, args) => {
    if (name !== "browser_trace_record") throw new Error(`Unexpected operation: ${name}`);
    return { recorded: true, trace: '[{"name":"navigationStart","ph":"R","ts":1000000}]', traceEventCount: 1, summary: { LCP: 1200 }, insights: [] };
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.observe({ sessionId: "diag", mode: "diagnostic", diagnostic: { type: "performance", action: "record", reload: true } });
    assert.equal(result.ok, true);
    assert.equal(result.result.summary.LCP, 1200);
    assert.match(result.result.traceArtifact, /^browser:\/\/sessions\//);
    assert.equal("trace" in result.result, false);
  });
});

test("diagnostic record returns a retrievable artifact when inline analysis fails", async () => {
  const runtime = fakeRuntime();
  runtime.getSession("diag-incomplete").activeTabId = 42;
  const trace = '[{"name":"navigationStart","ph":"R","ts":1000000}]';
  runtime.invoke = async () => ({ recorded: true, trace, analysisError: { code: "TRACE_ANALYZE_FAILED" } });
  await withRuntime(runtime, async () => {
    const result = await runtime.observe({ sessionId: "diag-incomplete", mode: "diagnostic", diagnostic: { type: "performance", action: "record" } });
    assert.equal(result.ok, true);
    assert.equal(result.result.analysisError.code, "TRACE_ANALYZE_FAILED");
    assert.equal(runtime.artifacts.require(result.result.traceArtifact, { sessionId: "diag-incomplete" }).data.toString(), trace);
  });
});

test("diagnostic inspect analyzes a stored trace artifact", async () => {
  const store = new ArtifactStore({ root: fs.mkdtempSync(path.join(os.tmpdir(), "agent-browser-diag-test-")) });
const runtime = new AgentBrowserRuntime({ artifactStore: store });
  runtime.getSession("diag-inspect").activeTabId = 42;
  runtime.selectProfile = async (session) => { session.profileId = "diag"; return { profileId: "diag" }; };
  const artifact = store.create({ sessionId: "diag-inspect", data: '[{"name":"navigationStart","ph":"R","ts":1000000}]' });
  let analyzeArgs;
  runtime.invoke = async (name, args) => {
    if (name !== "browser_trace_analyze") throw new Error(`Unexpected operation: ${name}`);
    analyzeArgs = args;
    return { insights: [{ id: "lcp" }] };
  };
  await withRuntime(runtime, async () => {
    const result = await runtime.observe({ sessionId: "diag-inspect", mode: "diagnostic", diagnostic: { type: "performance", action: "inspect", artifact: artifact.uri, insight: "lcp", timeoutMs: 1500 } });
    assert.equal(result.ok, true);
    assert.equal(analyzeArgs.insight, "lcp");
    assert.equal(analyzeArgs.timeoutMs, 1500);
    assert.match(analyzeArgs.trace, /navigationStart/);
  });
});

// ---- Action memory replay -------------------------------------------------

function seededMemory(step) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-browser-replay-store-"));
  const store = new MemoryStore({ root });
  store.enable();
  store.recordStep({ chainId: "seed", position: 0, action: step.action, hostname: "example.com", target: step.target, success: true });
  store.finalizeChain({ chainId: "seed", success: true });
  return { store, root };
}

// Backs the runtime with a real MemoryStore so the replay path is exercised
// against actual recipe fingerprints rather than a stub.
function memoryRuntime(store, { enabled = true, search = null, decision = null } = {}) {
  const calls = [];
  const runtime = runtimeFixture("agent-browser-replay-artifacts-", {
    hostRequest: async (method, params) => {
      calls.push(method);
      if (method === "semantic.status") return { settings: {} };
      if (method === "memory.captureState") return { enabled, paused: false, embedding_profile: null };
      if (method === "memory.recipe") return store.findRecipe(params);
      if (method === "memory.selectRecipe") return { match: decision };
      if (method === "memory.search") return search ? search(params) : { results: [] };
      if (method === "memory.usageEvent") return store.usageEvent(params);
      if (method === "memory.recordStep") return store.recordStep(params);
      if (method === "memory.finalizeChain") return store.finalizeChain(params);
      return {};
    },
  });
  runtime.calls = calls;
  runtime.invoke = async (name) => name === "browser_get_tab" ? { id: 42, url: "https://example.com/page" } : {};
  return runtime;
}

function closeMemory(store, root) {
  store.close();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows may still hold the WAL. */ }
}

test("Jev-selected replay still rejects mismatched actions, hosts and risky targets", async () => {
  for (const [request, step, reason] of [
    [{ action: "click", target: { query: "Open menu" } }, { action: "press", hostname: "example.com", target_label: "Open menu" }, "action_mismatch"],
    [{ action: "click", target: { query: "Open menu" } }, { action: "click", hostname: "other.com", target_label: "Open menu" }, "hostname_mismatch"],
    [{ action: "click", target: { role: "button" } }, { action: "click", hostname: "example.com", target_label: "Delete account", target_role: "button" }, "approval_required"],
  ]) {
    const { store, root } = seededMemory({ action: "hover", target: { query: "Different recipe" } });
    const runtime = memoryRuntime(store, { decision: { kind: "chain_v2", id: 99, decisionConfidence: 0.99, failed_count: 0, steps: [step] } });
    try {
      const result = await runtime.run({ sessionId: "decision-gates", memoryIntent: "Open settings", steps: [request] });
      assert.notEqual(result.status, "memory_replay");
      assert.equal(store.status().usage.replay_rejections_by_reason[reason], 1);
    } finally { runtime.close(); closeMemory(store, root); }
  }
});

test("browser_run replays a repeated recipe with no memory flags at all", async () => {
  const { store, root } = seededMemory({ action: "click", target: { query: "Open menu" } });
  const runtime = memoryRuntime(store);
  try {
    const result = await runtime.run({ sessionId: "auto-replay", steps: [{ action: "click", target: { query: "Open menu" } }] });
    assert.equal(result.status, "memory_replay");
    assert.equal(result.ok, true);
    assert.deepEqual(result.memory, { used: true, stepsReused: 1, fallback: false });
    assert.deepEqual(runtime.executed, ["click"]);
    const usage = store.status().usage;
    assert.equal(usage.replay_attempts, 1);
    assert.equal(usage.replay_successes, 1);
    assert.equal(usage.replay_success_rate, 100);
    assert.equal(usage.replay_rejections, 0);
  } finally {
    runtime.close();
    closeMemory(store, root);
  }
});

test("memoryMode off skips memory entirely and never probes the host", async () => {
  const { store, root } = seededMemory({ action: "click", target: { query: "Open menu" } });
  const runtime = memoryRuntime(store);
  try {
    const result = await runtime.run({ sessionId: "memory-off", memoryMode: "off", steps: [{ action: "click", target: { query: "Open menu" } }] });
    assert.equal(result.status, "completed");
    assert.equal(result.memory, undefined);
    assert.deepEqual(runtime.calls.filter((method) => method.startsWith("memory.")), []);
    assert.equal(store.status().usage.replay_attempts, 0);
  } finally {
    runtime.close();
    closeMemory(store, root);
  }
});

test("a request that matches no recipe costs no semantic search and no rejection event", async () => {
  const { store, root } = seededMemory({ action: "click", target: { query: "Open menu" } });
  const runtime = memoryRuntime(store);
  try {
    const result = await runtime.run({ sessionId: "no-recipe", steps: [{ action: "click", target: { query: "Something else" } }] });
    assert.equal(result.status, "completed");
    assert.equal(runtime.calls.includes("memory.recipe"), true);
    assert.equal(runtime.calls.includes("memory.search"), false, "semantic recall requires an explicit memoryIntent");
    const usage = store.status().usage;
    assert.equal(usage.replay_attempts, 0);
    assert.equal(usage.replay_rejections, 0);
  } finally {
    runtime.close();
    closeMemory(store, root);
  }
});

test("the semantic replay floor sits above the retrieval threshold and rejects below it", async () => {
  // Seeded with an unrelated recipe so the deterministic stage misses and the
  // gated semantic stage is the one under test.
  const { store, root } = seededMemory({ action: "click", target: { query: "Unrelated" } });
  const chain = [{ action: "click", hostname: "example.com", target_label: "Open menu", target_role: null, selector: null }];
  const runtime = memoryRuntime(store, {
    search: () => ({ results: [{ kind: "chain_v2", id: 77, similarity: 0.61, failed_count: 0, confidence: 0.61, steps: chain }] }),
  });
  try {
    const below = await runtime.run({ sessionId: "below-floor", memoryIntent: "open the menu", steps: [{ action: "click", target: { query: "Open menu" } }] });
    assert.equal(below.status, "completed");
    assert.equal(store.status().usage.replay_rejections_by_reason.below_similarity, 1);
    assert.equal(store.status().usage.replay_attempts, 0);
    assert.equal(runtime.executed.join(","), "click", "a skipped replay still runs normally");
  } finally {
    runtime.close();
    closeMemory(store, root);
  }
});

test("a recipe with a recorded failure is never auto-replayed", async () => {
  const { store, root } = seededMemory({ action: "click", target: { query: "Unrelated" } });
  const chain = [{ action: "click", hostname: "example.com", target_label: "Open menu", target_role: null, selector: null }];
  const runtime = memoryRuntime(store, {
    search: () => ({ results: [{ kind: "chain_v2", id: 78, similarity: 0.99, failed_count: 2, confidence: 0.3, steps: chain }] }),
  });
  try {
    await runtime.run({ sessionId: "negative", memoryIntent: "open the menu", steps: [{ action: "click", target: { query: "Open menu" } }] });
    assert.equal(store.status().usage.replay_rejections_by_reason.negative_lesson, 1);
    assert.equal(store.status().usage.replay_attempts, 0);
  } finally {
    runtime.close();
    closeMemory(store, root);
  }
});

test("each replay skip reports its own precise reason", async () => {
  const { store, root } = seededMemory({ action: "click", target: { query: "Unrelated" } });
  let chain = [{ action: "click", hostname: "example.com", target_label: "Open menu" }];
  const runtime = memoryRuntime(store, {
    search: () => ({ results: [{ kind: "chain_v2", id: 79, similarity: 0.99, failed_count: 0, confidence: 1, steps: chain }] }),
  });
  // Driven through tryMemoryReplay: a navigate step without a url cannot pass
  // browser_run validation, and every case here is about the skip reason.
  const replay = (sessionId, steps) => runtime.tryMemoryReplay(
    { memoryIntent: "open", steps },
    runtime.getSession(sessionId),
    42,
  );
  try {
    await replay("reason-count", [
      { action: "click", target: { query: "Open menu" } },
      { action: "click", target: { query: "Next" } },
    ]);
    chain = [{ action: "click", hostname: "example.com", target_label: "Rename" }];
    await replay("reason-label", [{ action: "click", target: { query: "Open menu" } }]);
    chain = [{ action: "navigate", hostname: null, target_label: null, requiresRuntimeUrl: true }];
    await replay("reason-url", [{ action: "navigate" }]);
    chain = [{ action: "hover", hostname: "example.com", target_label: "Open menu" }];
    await replay("reason-action", [{ action: "click", target: { query: "Open menu" } }]);

    const reasons = store.status().usage.replay_rejections_by_reason;
    assert.equal(reasons.step_count_mismatch, 1);
    assert.equal(reasons.target_mismatch, 1);
    assert.equal(reasons.missing_runtime_url, 1);
    assert.equal(reasons.action_mismatch, 1);
    assert.equal(store.status().usage.replay_rejections, 4);
    assert.equal(store.status().usage.replay_fallbacks, 4);
    assert.equal(store.status().usage.replay_attempts, 0);
  } finally {
    runtime.close();
    closeMemory(store, root);
  }
});

test("a disabled memory store is never consulted for a recipe", async () => {
  const { store, root } = seededMemory({ action: "click", target: { query: "Open menu" } });
  const runtime = memoryRuntime(store, { enabled: false });
  try {
    const result = await runtime.run({ sessionId: "disabled", steps: [{ action: "click", target: { query: "Open menu" } }] });
    assert.equal(result.status, "completed");
    assert.equal(runtime.calls.includes("memory.recipe"), false);
    assert.equal(store.status().usage.replay_attempts, 0);
  } finally {
    runtime.close();
    closeMemory(store, root);
  }
});

// The memory tools' output schema requires a string sessionId. Returning the
// raw argument meant null whenever the caller omitted it, which failed output
// validation inside the MCP/adapter boundary and made every memory tool
// unusable without an explicit id -- including the diagnostics for replay.
test("memory tools satisfy their output schema without an explicit session id", async () => {
  const { store, root } = seededMemory({ action: "click", target: { query: "Open menu" } });
  const runtime = memoryRuntime(store);
  try {
    for (const [name, invoke] of [
      ["memory_status", (context) => runtime.memoryStatus({}, context)],
      ["memory_search", (context) => runtime.memorySearch({ query: "open" }, context)],
      ["memory_query", (context) => runtime.memoryQuery({ limit: 1 }, context)],
    ]) {
      const result = await invoke({ sessionId: `schema-${name}` });
      assert.equal(result.ok, true, `${name} must succeed without an explicit sessionId`);
      assert.equal(typeof result.sessionId, "string", `${name} must echo a string sessionId`);
      assert.equal(resultSchema.safeParse(result).success, true, `${name} must satisfy resultSchema`);
    }
  } finally {
    runtime.close();
    closeMemory(store, root);
  }
});

test("redirect policy blocks subsequent reads and allows explicit recovery navigation", async () => {
  let url = "https://allowed.test", reads = 0;
  const args = { tabId: z.number().optional(), url: z.string().optional() };
  const runtime = new AgentBrowserRuntime({ urlPolicyConfig: { allowedOrigins: ["allowed.test"] }, operationFactory: async () => ({ tool: {
    browser_get_tab: { args, execute: async () => ({ id: 1, url }) },
    browser_navigate: { args, execute: async input => { url = input.url.endsWith("/redirect") ? "https://blocked.test/private" : input.url; return {}; } },
    browser_dom_snapshot: { args, execute: async () => { reads++; return {}; } },
  } }) });
  await withRuntime(runtime, async () => {
    await assert.rejects(runtime.invoke("browser_navigate", { tabId: 1, url: "https://allowed.test/redirect" }, "session"), { code: "URL_POLICY_BLOCKED" });
    await assert.rejects(runtime.invoke("browser_dom_snapshot", { tabId: 1 }, "session"), { code: "URL_POLICY_BLOCKED" }); assert.equal(reads, 0);
    await runtime.invoke("browser_navigate", { tabId: 1, url: "https://allowed.test" }, "session");
    await runtime.invoke("browser_dom_snapshot", { tabId: 1 }, "session"); assert.equal(reads, 1);
  });
});
test("unrestricted sessions do not add per-operation tab queries", async () => {
  let lookups = 0;
  const runtime = new AgentBrowserRuntime({ operationFactory: async () => ({ tool: {
    browser_get_tab: { args: {}, execute: async () => { lookups++; return {}; } },
    browser_dom_snapshot: { args: { tabId: z.number() }, execute: async () => ({ nodes: [] }) },
  } }) });
  try { await runtime.invoke("browser_dom_snapshot", { tabId: 1 }, "session"); assert.equal(lookups, 0); }
  finally { runtime.close(); }
});
