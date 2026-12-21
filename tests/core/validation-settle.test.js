import assert from "node:assert/strict";
import { spyOn, test } from "bun:test";
import { SERVER_INSTRUCTIONS } from "../../src/adapters/mcp/server.ts";
import { normalizeError } from "../../src/core/errors.ts";
import { createCoreRegistry, runInputSchema } from "../../src/core/registry.ts";
import { validateSteps } from "../../src/core/run-validation.ts";
import { createAgentBrowserRuntime } from "../../src/core/runtime.ts";
import { settleBrowserStep } from "../../src/core/settling.ts";

test("bad nested step fields identify their location and expected form without becoming timeouts", () => {
  const result = runInputSchema.safeParse({ steps: [
    { action: "type", value: "sample", settle: { condition: "exists", timeoutMs: "invalid" } },
    { action: "drag", path: [{ x: false, y: 10 }] },
  ] });
  assert.equal(result.success, false);
  const detail = normalizeError(result.error);
  assert.equal(detail.code, "INVALID_REQUEST");
  assert.equal(detail.retryable, false);
  assert.equal(detail.uncertain, false);
  assert.match(detail.message, /steps\[0\]\.settle\.timeoutMs:.*expected number/);
  assert.match(detail.message, /steps\[1\]\.path\[0\]\.x:.*expected number/);
  assert.equal(detail.details.validationReason, "invalid_type");
  assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(detail)), "details"), false);
});

test("action-specific validation identifies the missing field and rejects a self reference", () => {
  assert.throws(() => validateSteps([{ action: "find" }, { action: "press" }]), {
    code: "INVALID_REQUEST",
    message: /^steps\[1\]\.key requires a key or chord string/,
    details: { validationReason: "required_field" },
  });
  assert.throws(() => validateSteps([{ action: "click", id: "only", target: { fromStep: "only" } }]), {
    code: "INVALID_REQUEST",
    message: /^steps\[0\]\.target\.fromStep requires the ID of an earlier named step/,
    details: { validationReason: "invalid_reference" },
  });
});

test("runtime validation telemetry keeps the reason out of the caller envelope", async () => {
  const runtime = createAgentBrowserRuntime();
  const samples = [];
  runtime.telemetry = sample => samples.push(sample);
  try {
    const result = await createCoreRegistry(runtime).browser_run.execute({ steps: [{ action: "click" }] }, { sessionID: "validation" });
    const error = JSON.parse(JSON.stringify(result)).error;
    assert.match(error.message, /^steps\[0\]\.target requires a target object/);
    assert.equal(Object.hasOwn(error, "details"), false);
    assert.deepEqual(samples.map(sample => [sample.error_code, sample.failure_reason]), [["INVALID_REQUEST", "required_field"]]);
  } finally {
    runtime.close();
  }
});

test("MCP startup instructions cover the read limit, claim flow, and edit batch size", () => {
  assert.match(SERVER_INSTRUCTIONS, /mode:'reclaim'.+mode:'claim'.+limit 25/);
  assert.match(SERVER_INSTRUCTIONS, /1–50 changes per site\.call.+one approval per plan.+finalized:true/);
});

async function withClock(run) {
  let now = 1000;
  const date = spyOn(Date, "now").mockImplementation(() => now);
  const timer = spyOn(globalThis, "setTimeout").mockImplementation((callback, ms) => {
    now += ms;
    queueMicrotask(callback);
    return 0;
  });
  try { return await run(); } finally { timer.mockRestore(); date.mockRestore(); }
}

function settle(step, invoke) {
  return settleBrowserStep({
    resolveTarget: async ({ target }) => target ?? {},
    operationScope: { run: (_scope, execute) => execute() },
    invoke,
  }, step, 42, new Map(), { sessionId: "fixture" });
}

test("target wait timeouts include only the condition and bounded last state", async () => {
  await withClock(async () => {
    for (const [condition, lastObservedState, response] of [
      ["exists", "absent", { count: 0 }],
      ["not-exists", "present", { count: 1 }],
      ["contains", "text_mismatch", { text: "private old value" }],
      ["contains", "absent", { code: "TARGET_NOT_FOUND" }],
    ]) {
      const step = { action: "find", settle: { condition, timeoutMs: 100, target: { selector: "#private" }, value: "private new value" } };
      await assert.rejects(settle(step, async () => {
        if (response.code) throw Object.assign(new Error("fixture target missing"), response);
        return response;
      }), { code: "SETTLE_TIMEOUT", details: { condition, lastObservedState } });
    }
  });
});

test("implicit quiet waits check repeatedly changing pages at the one-second boundary", async () => {
  await withClock(async () => {
    const start = Date.now(), polls = [];
    const result = await settle({ action: "click" }, async name => {
      assert.equal(name, "browser_dom_quiet");
      polls.push(Date.now() - start);
      return { documentId: "fixture", revision: polls.length, lastMutationAgeMs: 50 };
    });
    assert.deepEqual(polls, [0, 250, 450, 650, 850, 1000]);
    assert.deepEqual(result, { condition: "dom-quiet", settled: false, reason: "page_still_changing" });
  });
});
