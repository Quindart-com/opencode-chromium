import assert from "node:assert/strict";
import { test } from "bun:test";
import { createEventOperations } from "../../src/browser/operations/operation-groups/events.ts";
import { handleDiagnosticsHostMethod } from "../../native-host/src/diagnostics/index.ts";

const fixtureEvents = [
  { name: "navigationStart", ph: "R", ts: 1000000 },
  { name: "LargestContentfulPaint::Candidate", ph: "I", ts: 1950000 },
];

function fixture({ engine = "chromium", failCdp, failReload = false, failAnalysis = false, collected, collectDelay = false } = {}) {
  const calls = [];
  const operations = createEventOperations({
    resolveSessionProfileId: async () => "fixture-profile",
    markProfileUsed() {},
    cdp: async (_context, _tab, method) => {
      calls.push(method);
      if (method === failCdp) throw new Error("fixture CDP rejection");
    },
    extensionRequest: async (_context, method) => {
      calls.push(method);
      if (method === "getInfo") return { engine };
      if (method === "reloadTab" && failReload) throw new Error("fixture reload rejection");
      if (method === "trace.collect") {
        if (collectDelay) return new Promise(() => {});
        return collected ?? { complete: true, eventCount: 2, chunkCount: 2, chunks: fixtureEvents.map(event => JSON.stringify(event)) };
      }
    },
    runtimeEvaluate: async (_context, _tabId, expression) => {
      assert.equal(expression, "performance.timeOrigin");
      calls.push("previous document");
      return 12345;
    },
    waitForPageReady: async (_context, _tabId, waitUntil, _timeoutMs, timeOrigin) => {
      assert.equal(waitUntil, "load");
      assert.equal(timeOrigin, 12345);
      calls.push("new document ready");
    },
    sleep: async () => {},
  }, async (method, params) => {
    calls.push(method);
    if (failAnalysis) return { ok: false, error: "fixture analyzer rejection" };
    return handleDiagnosticsHostMethod(method, params);
  });
  const record = async (args = {}) => JSON.parse(await operations.browser_trace_record.execute({ tabId: 2, durationMs: 1, reload: false, ...args }, {}));
  const inspect = async (args) => JSON.parse(await operations.browser_trace_analyze.execute(args, {}));
  return { calls, record, inspect };
}

test("performance operations record, collect, and inspect a synthetic trace", async () => {
  const { record, inspect, calls } = fixture();
  const recorded = await record();
  assert.equal(recorded.traceEventCount, 2);
  assert.equal(recorded.summary.LCP, 950);
  assert.deepEqual((await inspect({ trace: recorded.trace, insight: "lcp" })).insights.map(insight => insight.id), ["lcp"]);
  assert.deepEqual(calls, ["getInfo", "trace.begin", "Tracing.start", "Tracing.end", "trace.collect", "trace.clear", "diagnostics.traceAnalyze", "diagnostics.traceAnalyze"]);
});

test("unsupported Firefox recording never starts a trace", async () => {
  const { record, calls } = fixture({ engine: "gecko" });
  await assert.rejects(record(), { code: "UNSUPPORTED_CAPABILITY", details: { diagnosticStage: "record" } });
  assert.deepEqual(calls, ["getInfo"]);
});

test("recording a reload waits for the new document before ending the trace", async () => {
  const { record, calls } = fixture();
  await record({ reload: true });
  assert.deepEqual(calls.slice(2, 7), ["Tracing.start", "previous document", "reloadTab", "new document ready", "Tracing.end"]);
});

test("record failure stops an acknowledged trace once before clearing the buffer", async () => {
  const { record, calls } = fixture({ failReload: true });
  await assert.rejects(record({ reload: true }), { code: "TRACE_RECORD_FAILED", details: { diagnosticStage: "record" } });
  assert.deepEqual(calls, ["getInfo", "trace.begin", "Tracing.start", "previous document", "reloadTab", "Tracing.end", "trace.clear"]);
});

test("record failure never ends an unacknowledged trace", async () => {
  const { record, calls } = fixture({ failCdp: "Tracing.start" });
  await assert.rejects(record(), { code: "TRACE_RECORD_FAILED", details: { diagnosticStage: "record" } });
  assert.deepEqual(calls, ["getInfo", "trace.begin", "Tracing.start", "trace.clear"]);
});

test("collection deadline clears the buffer without replaying Tracing.end", async () => {
  const { record, calls } = fixture({ collectDelay: true });
  await assert.rejects(record({ timeoutMs: 200 }), { code: "TRACE_TIMEOUT", details: { diagnosticStage: "collect" } });
  assert.deepEqual(calls, ["getInfo", "trace.begin", "Tracing.start", "Tracing.end", "trace.collect", "trace.clear"]);
});

test("empty trace fails collection and malformed artifacts fail before analysis", async () => {
  const { record, inspect, calls } = fixture({ collected: { complete: true, eventCount: 0, chunkCount: 0, chunks: [] } });
  await assert.rejects(record(), { code: "TRACE_EMPTY", details: { diagnosticStage: "collect" } });
  await assert.rejects(inspect({ trace: '{"unrelated":true}' }), { code: "TRACE_INVALID_ARTIFACT", details: { diagnosticStage: "analyze" } });
  assert.equal(calls.includes("diagnostics.traceAnalyze"), false);
});

test("analysis failure retains a usable capture and fails explicit inspect", async () => {
  const { record, inspect } = fixture({ failAnalysis: true });
  const recorded = await record();
  assert.deepEqual(JSON.parse(recorded.trace), fixtureEvents);
  assert.equal(recorded.analysisError.code, "TRACE_ANALYZE_FAILED");
  await assert.rejects(inspect({ trace: recorded.trace }), { code: "TRACE_ANALYZE_FAILED", details: { diagnosticStage: "analyze" } });
});
