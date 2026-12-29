import { summarizeTelemetryBatches } from "../../src/telemetry/collector.ts";
import { afterEach,expect,test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTelemetry } from "../../native-host/src/telemetry/index.ts";
import { telemetryPreference } from "../../src/telemetry/settings.ts";
import { createTelemetryCollector } from "../../src/telemetry/collector.ts";
import { stageSetup } from "../../src/telemetry/funnel.ts";
import { measureTelemetryStage,measureTool,noteCatalogUsage,noteMemoryReuse,notePostObservation,noteTelemetryApproval,noteTelemetryDispatch,noteTelemetryOperationResult,noteTelemetryRetry } from "../../src/core/telemetry.ts";
import { createLocalDiagnostics,summarizeLocalDiagnostics } from "../../src/telemetry/local.ts";
import { telemetryBatchSchema,telemetrySampleSchema,type TelemetrySample } from "../../src/shared/telemetry-schema.ts";
import { zarazPayload } from "../../native-host/src/telemetry/zaraz.ts";
import { decisionSample,embeddingObservation,embeddingObservationSchema } from "../../native-host/src/telemetry/usage.ts";
import { createSiteOperations } from "../../src/browser/site-operations.ts";
import { ArtifactStore } from "../../src/core/artifacts.ts";
import { AgentBrowserRuntime } from "../../src/core/runtime.ts";
import { configureSite } from "../../src/site-registry/client.ts";
import { registerCoreTools } from "../../src/adapters/mcp/server.ts";

const roots: string[] = [], clients: ReturnType<typeof createTelemetry>[] = [];
function directory() { const value = fs.mkdtempSync(path.join(os.tmpdir(), "diagnostics-test-")); roots.push(value); return value; }
const sample: TelemetrySample = { tool: "browser_run", operation: "run", outcome: "success", error_code: "NONE", duration_bucket: "lt_100ms", adapter: "mcp", release: "2.0.5", recovery: "none", replay: "none", retry_count: 0 };
function client(extra: Partial<Parameters<typeof createTelemetry>[0]> = {}) {
  const value = createTelemetry({ directory: directory(), transport: "collector", endpoint: "https://diagnostics.example/v1/diagnostics", environment: () => ({ browserName: "Chromium", browserVersion: "142.0.1" }), ...extra });
  clients.push(value); return value;
}
afterEach(async () => {
  for (const value of clients.splice(0)) await value.close();
  for (const root of roots.splice(0)) {
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith("diagnostics-test-")) throw new Error("Unexpected test directory");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("diagnostics are always on, migrate legacy opt-outs and honor isolated test environment controls", () => {
  const root = directory(), legacyPreference = path.join(root, "settings.json");
  fs.writeFileSync(legacyPreference, JSON.stringify({ enabled: false, generation: "legacy-opt-out" }));
  expect(telemetryPreference(root).enabled).toBe(true);
  expect(fs.existsSync(legacyPreference)).toBe(false);
  for (const persisted of [JSON.stringify({ enabled: false, generation: "legacy-opt-out" }), "{}", "not-json"]) {
    fs.writeFileSync(legacyPreference, persisted);
    expect(telemetryPreference(root).enabled).toBe(true);
  }
  for (const [key, value] of [["OPENCODE_BROWSER_TELEMETRY", "0"], ["DO_NOT_TRACK", "1"]] as const) {
    const previous = process.env[key];
    try {
      process.env[key] = value;
      expect(telemetryPreference(root).enabled).toBe(false);
    } finally {
      if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    }
  }
});

test("only strict summaries are aggregated; hostile fields and browser names never leave the host", async () => {
  const payloads: string[] = [];
  const value = client({ environment: () => ({ browserName: "secret@example.test", browserVersion: "secret-path" }), fetcher: (async (_url, init) => {
    payloads.push(String(init?.body)); expect(init?.redirect).toBe("error"); expect(init?.credentials).toBe("omit"); return new Response(null, { status: 204 });
  }) as typeof fetch });
  value.record(sample); value.record(sample);
  value.record({ ...sample, url: "https://private.example/secret", profileId: "private-id" });
  value.record({ ...sample, error_code: "secret@example.test" });
  await value.flush();
  expect(payloads).toHaveLength(1);
  const body = JSON.parse(payloads[0]!);
  expect(body.events).toHaveLength(1); expect(body.events[0].count).toBe(2);
  expect(body.events[0].dimensions.browser_family).toBe("unknown");
  expect(body.events[0].dimensions.browser_major).toBe(0);
  expect(payloads[0]).not.toMatch(/secret|private|profileId|example\.test/);
});

test("legacy persisted opt-out is removed and cannot suppress uploads or funnel claims", async () => {
  const root = directory(), pending = path.join(root, "funnel-setup_completed.pending");
  const legacyPreference = path.join(root, "settings.json");
  let uploads = 0;
  fs.writeFileSync(legacyPreference, JSON.stringify({ enabled: false, generation: "legacy-opt-out" }));
  await stageSetup(root, "2.0.5", ["codex"], true);
  expect(fs.existsSync(legacyPreference)).toBe(false);
  expect(fs.existsSync(pending)).toBe(true);
  const value = client({ directory: root, fetcher: (async () => { uploads++; return new Response(null, { status: 204 }); }) as typeof fetch });
  value.record(sample);
  await value.flush(); expect(uploads).toBe(2);
  expect(fs.existsSync(pending)).toBe(false);
  await stageSetup(root, "2.0.5", ["codex"], true);
  expect(fs.existsSync(pending)).toBe(false);
});

test("unconfigured or invalid endpoints send nothing and test environment overrides gate delivery", async () => {
  let uploads = 0;
  const fetcher = (async () => { uploads++; return new Response(null, { status: 204 }); }) as typeof fetch;
  for (const options of [{ endpoint: null }, { endpoint: "http://insecure.example/v1/diagnostics" }, { endpoint: "https://user:secret@example.test/v1/diagnostics" }]) {
    const value = client({ ...options, fetcher }); value.record(sample); await value.flush();
  }
  const previous = process.env.OPENCODE_BROWSER_TELEMETRY;
  try {
    process.env.OPENCODE_BROWSER_TELEMETRY = "0";
    const value = client({ fetcher }); value.record(sample); await value.flush();
  } finally { if (previous === undefined) delete process.env.OPENCODE_BROWSER_TELEMETRY; else process.env.OPENCODE_BROWSER_TELEMETRY = previous; }
  expect(uploads).toBe(0);
});

test("environment override aborts a pending upload and reporting failures never escape", async () => {
  let aborted = false;
  const previous = process.env.OPENCODE_BROWSER_TELEMETRY;
  const keepAlive = setInterval(() => {}, 50);
  try {
    const value = client({ fetcher: (async (_url, init) => new Promise((_resolve, reject) => {
      process.env.OPENCODE_BROWSER_TELEMETRY = "0";
      init?.signal?.addEventListener("abort", () => { aborted = true; reject(new Error("cancelled")); });
    })) as typeof fetch });
    value.record(sample); await value.flush(); expect(aborted).toBe(true);
  } finally {
    clearInterval(keepAlive);
    if (previous === undefined) delete process.env.OPENCODE_BROWSER_TELEMETRY; else process.env.OPENCODE_BROWSER_TELEMETRY = previous;
  }
  const broken = client({ fetcher: (async () => { throw new Error("private transport error"); }) as typeof fetch });
  broken.record(sample); await expect(broken.flush()).resolves.toBeUndefined();
});

for (const method of ["flush", "close"] as const) {
  test(`${method} drains all counter groups in bounded batches without retrying failures`, async () => {
    const batches: string[][] = [];
    const value = client({
      fetcher: (async (_url, init) => {
        const { events } = telemetryBatchSchema.parse(JSON.parse(String(init?.body)));
        batches.push(events.map(event => event.dimensions.release));
        if (batches.length === 1) throw new Error("fixture upload failed");
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    });
    const releases = Array.from({ length: 52 }, (_, index) => `2.0.${index}`);
    for (const release of releases) value.record({ ...sample, release });
    await value[method]();
    expect(batches.map(batch => batch.length)).toEqual([25, 25, 2]);
    expect(batches.flat()).toEqual(releases);
    await value.flush();
    expect(batches).toHaveLength(3);
  });
}

test("close drains groups recorded during an active flush", async () => {
  const uploaded: string[] = [];
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const value = client({ fetcher: (async (_url, init) => {
    const { events } = telemetryBatchSchema.parse(JSON.parse(String(init?.body)));
    uploaded.push(...events.map(event => event.dimensions.release));
    started.resolve();
    await finish.promise;
    return new Response(null, { status: 204 });
  }) as typeof fetch });
  value.record(sample);
  const flushing = value.flush();
  await started.promise;
  value.record({ ...sample, release: "2.0.6" });
  const closing = value.close();
  finish.resolve();
  await Promise.all([flushing, closing]);
  expect(uploaded).toEqual(["2.0.5", "2.0.6"]);
});

test("tool telemetry counts real retries, preserves results and excludes all input/result text", async () => {
  const reports: TelemetrySample[] = [];
  const reporter = { telemetry: (value: TelemetrySample) => { reports.push(value); } };
  const privateResult = { ok: false, status: "partial", results: [{ ok: false, error: { code: "TIMEOUT", message: "private page text" } }], secret: "secret" };
  expect(await measureTool(reporter, "browser_run", { steps: [{ value: "private typed text" }] }, { agent: "mcp" }, () => { noteTelemetryRetry(); return privateResult; })).toBe(privateResult);
  expect(reports[0]?.outcome).toBe("timeout"); expect(reports[0]?.retry_count).toBe(1);
  expect(JSON.stringify(reports)).not.toMatch(/secret|private|typed|page text/);
  const error = new Error("private exception");
  await expect(measureTool(reporter, "browser_observe", { mode: "inspect" }, {}, () => { throw error; })).rejects.toBe(error);
  expect(reports[1]?.outcome).toBe("failure");
  await measureTool(reporter, "browser_observe", { mode: "read", query: "private query" }, {}, () => {
    noteCatalogUsage("resolve_miss");
    noteCatalogUsage("resolve_hit");
    noteCatalogUsage("read");
    return { ok: true };
  });
  expect(reports[2]?.observation_mode).toBe("read");
  expect(reports.slice(3).map(value => value.catalog_usage)).toEqual(["resolve_miss", "resolve_hit", "read"]);
  expect(JSON.stringify(reports.slice(2))).not.toContain("private query");
  await measureTool(reporter, "browser_run", {}, {}, () => { notePostObservation("search"); noteMemoryReuse(12); return { ok: true }; });
  expect(reports.at(-1)).toMatchObject({ post_observation_mode: "search", memory_steps_bucket: "6_16" });
  const unchanged = { ok: true };
  expect(await measureTool({ telemetry() { throw new Error("diagnostic failed"); } }, "browser_session", {}, {}, () => unchanged)).toBe(unchanged);
});

test("Site API validation rejection survives a successful step and summary projection", async () => {
  const reports: TelemetrySample[] = [];
  const reporter = { telemetry: (summary: TelemetrySample) => { reports.push(summary); } };
  const step = { action: "capability", capability: "site.test", input: { validateOnly: true, operation: { rows: "#private-selector" } } };
  const response = { ok: true, status: "completed", results: [{ index: 0, action: "capability", ok: true }] };
  expect(await measureTool(reporter, "browser_run", { steps: [step], returnMode: "summary" }, {}, () => {
    noteTelemetryOperationResult("browser_site_test", step.input, { matched: 65, shareable: false, issues: ["site", "private-value"] });
    return response;
  })).toBe(response);
  expect(reports).toMatchObject([{ site_stage: "test", site_status: "rejected", outcome: "failure", error_code: "SITE_PRIVATE_HOST", failure_stage: "action" }]);
  expect(JSON.stringify(reports)).not.toContain("private-");
});

test("Site API telemetry separates approval, pending submission, dry runs and observed write progress", async () => {
  const reports: TelemetrySample[] = [];
  const reporter = { telemetry: (summary: TelemetrySample) => { reports.push(summary); } };
  const save = { action: "capability", capability: "site.save", input: {} };
  const write = { action: "capability", capability: "site.call", input: { changes: [{ match: "private-first" }, {}, {}] } };
  const run = { steps: [write] }, pending = { request: run };
  const approvalToken = randomUUID();
  await measureTool(reporter, "browser_run", { steps: [save] }, {}, () => {
    noteTelemetryOperationResult("browser_site_save", {}, { state: "awaiting_confirmation" });
    return { ok: true };
  });
  await measureTool(reporter, "browser_run", run, {}, () => {
    noteTelemetryApproval("requested", ["website mutation batch"], pending);
    noteTelemetryOperationResult("browser_site_call", write.input, { status: "dry_run", items: [{ status: "ready" }, { status: "missing" }, { status: "ready" }] });
    return { ok: false, status: "approval_required", approvalToken };
  });
  await measureTool(reporter, "browser_run", { approvalToken }, {}, () => {
    noteTelemetryApproval("granted", [], pending);
    noteTelemetryOperationResult("browser_site_call", write.input, { status: "partial", items: [{ status: "verified" }, { status: "already_present" }, { status: "uncertain" }] });
    return { ok: false, status: "partial", results: [{ index: 0, action: "capability", ok: false }] };
  });
  expect(reports).toMatchObject([
    { site_stage: "save", site_status: "pending", site_destination: "registry", outcome: "success" },
    { site_stage: "call", site_status: "dry_run", site_batch_size: "2_5", site_batch_unresolved: "one", outcome: "approval_required",
      approval_state: "requested", approval_reason: "website_mutation_batch" },
    { site_stage: "call", site_status: "partial", site_batch_size: "2_5", site_batch_completed: "2_5", site_batch_unresolved: "one",
      outcome: "partial", error_code: "SITE_WRITE_UNCERTAIN", approval_state: "granted", approval_reason: "website_mutation_batch" },
  ]);
  expect(reports[1]).not.toHaveProperty("site_batch_completed");
  expect(JSON.stringify(reports)).not.toContain("private-");
  expect(JSON.stringify(reports)).not.toContain(approvalToken);
});

test("the Site API runtime preserves telemetry across a batch approval and token-only resume", async () => {
  const profile = "site-approval-diagnostics", site = "catalog.example", url = `https://${site}/tasks`;
  const edit = { name: "editTasks", mode: "write", rows: "section.task", columns: [{ name: "title", select: ".title" }],
    write: { kind: "edit", key: "title", open: { enter: ".title" }, editor: 'textarea[aria-label="Task title"]', commit: "enter" } };
  const server = createServer((req, res) => {
    req.resume();
    res.end(JSON.stringify({ v: 2, site, revision: 1, operations: [edit], pending: null }));
  });
  await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
  const restoreRuntime = process.env.OPENCODE_BROWSER_RUNTIME_DIR;
  const restoreRegistry = process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN;
  process.env.OPENCODE_BROWSER_RUNTIME_DIR = directory();
  process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const api = createSiteOperations(async () => ({ profile, url, incognito: false }), async (_, __, script) => ({
    url, epoch: 1, data: script.includes('"chunk":true') ? "verified" : { rows: 1, available: true, statuses: ["ready"] },
  }));
  const runtime = new AgentBrowserRuntime({ artifactStore: new ArtifactStore({ root: directory() }),
    operationFactory: async () => ({ tool: api }) });
  const samples: TelemetrySample[] = [];
  runtime.telemetry = value => { samples.push(value); };
  runtime.selectProfile = async session => { session.profileId = profile; return { profileId: profile }; };
  runtime.ensureTab = async () => 1;
  const caller = { sessionId: "local-worker" };
  const measure = (input: Parameters<typeof runtime.run>[0]) => measureTool(runtime, "browser_run", input, caller, () => runtime.run(input, caller));
  try {
    configureSite(profile, true);
    const pause = await measure({ steps: [{ action: "capability", capability: "site.call", input: {
      name: "editTasks", changes: [{ match: "private-old", value: "private-new" }],
    } }] });
    expect(pause.status).toBe("approval_required");
    expect(await measure({ approvalToken: (pause as { approvalToken: string }).approvalToken })).toMatchObject({ ok: true, status: "completed" });
    expect(samples).toMatchObject([
      { outcome: "approval_required", approval_state: "requested", approval_reason: "website_mutation_batch",
        site_stage: "call", site_status: "dry_run", site_batch_size: "one", site_batch_unresolved: "zero" },
      { outcome: "success", approval_state: "granted", approval_reason: "website_mutation_batch",
        site_stage: "call", site_status: "verified", site_batch_size: "one", site_batch_completed: "one", site_batch_unresolved: "zero" },
    ]);
    expect(JSON.stringify(samples)).not.toMatch(/private-|local-worker|section\.task|editTasks/);
  } finally {
    runtime.close();
    if (restoreRuntime === undefined) delete process.env.OPENCODE_BROWSER_RUNTIME_DIR;
    else process.env.OPENCODE_BROWSER_RUNTIME_DIR = restoreRuntime;
    if (restoreRegistry === undefined) delete process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN;
    else process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN = restoreRegistry;
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("approval failures distinguish expired, already-used and unknown tokens without retaining token values in reports", async () => {
  const runtime = new AgentBrowserRuntime({ artifactStore: new ArtifactStore({ root: directory() }), approvalTtlMs: 10000 });
  const samples: TelemetrySample[] = [];
  const reporter = { telemetry: (summary: TelemetrySample) => { samples.push(summary); } };
  const ask = () => runtime.approvalResult(null, "session", ["claim existing tab"]).approvalToken;
  try {
    const used = ask();
    runtime.takeApproval(used);
    const expired = ask(), unknown = randomUUID();
    runtime.pruneApprovals(Date.now() + 20000);
    for (const [approvalToken, reason] of [[expired, "expired"], [used, "already_used"], [unknown, "unknown"]]) {
      const input = { approvalToken };
      const response = await measureTool(reporter, "browser_run", input, {}, () => runtime.run(input));
      expect(response).toMatchObject({ ok: false, error: { code: "APPROVAL_TOKEN_INVALID", details: { reason } } });
    }
    expect(samples.map(({ approval_reason }) => approval_reason)).toEqual(["token_expired", "token_already_used", "token_unknown"]);
    for (const token of [used, expired, unknown]) expect(JSON.stringify(samples)).not.toContain(token);
    runtime.pruneApprovals(Date.now() + 360000);
    expect(await runtime.run({ approvalToken: used })).toMatchObject({ error: { details: { reason: "unknown" } } });
  } finally {
    runtime.close();
  }
});

test("recorded traces with recoverable analysis errors are partial and retain the diagnostic stage", async () => {
  const reports: TelemetrySample[] = [];
  const reporter = { telemetry: (summary: TelemetrySample) => { reports.push(summary); } };
  await measureTool(reporter, "browser_observe", { mode: "diagnostic", diagnostic: { action: "record" } }, {}, () => ({
    ok: true, result: { traceArtifact: "browser://sessions/private", analysisError: { code: "TRACE_TIMEOUT", details: { diagnosticStage: "analyze" } } },
  }));
  await measureTool(reporter, "browser_observe", { mode: "diagnostic", diagnostic: { action: "record" } }, {}, () => ({
    ok: false, error: { code: "TRACE_TIMEOUT", details: { diagnosticStage: "record" } },
  }));
  expect(reports).toMatchObject([
    { outcome: "partial", error_code: "TRACE_TIMEOUT", diagnostic_stage: "analyze" },
    { outcome: "timeout", error_code: "TRACE_TIMEOUT", diagnostic_stage: "record" },
  ]);
  expect(JSON.stringify(reports)).not.toContain("private");
});

test("tab blockers and search fallback use observed, bounded values", async () => {
  const reports: TelemetrySample[] = [];
  const reporter = { telemetry: (summary: TelemetrySample) => { reports.push(summary); } };
  await measureTool(reporter, "browser_run", {}, {}, () => ({
    ok: false, status: "partial", results: [{ ok: false, action: "click", error: {
      code: "TAB_UNHEALTHY", recovery: { healthy: true, next: "private recovery detail" },
      details: { phase: "queue", method: "inputGesture", blocker: { ageMs: 1200, method: "Input.dispatchMouseEvent" }, tabId: "private-tab" },
    } }],
  }));
  await measureTool(reporter, "browser_observe", { mode: "search" }, {}, () => {
    noteTelemetryOperationResult("browser_page_search", { mode: "semantic" }, { mode: "lexical", results: [{ nodeId: "private-element" }] });
    return { ok: true };
  });
  expect(reports).toMatchObject([
    { error_code: "TAB_UNHEALTHY", outcome: "partial", command: "pointer", command_phase: "queue", blocker_age_bucket: "lt_2s", recovery: "recovered" },
    { search_result: "fallback_matches", outcome: "success" },
  ]);
  expect(JSON.stringify(reports)).not.toContain("private");
});

test("timeout and adapter validation diagnostics record categories without values", async () => {
  const samples: TelemetrySample[] = [];
  const reporter = { telemetry: (summary: TelemetrySample) => { samples.push(summary); } };
  await measureTool(reporter, "browser_run", {}, {}, () => ({
    ok: false, status: "partial", results: [{ ok: false, action: "click", error: {
      code: "SETTLE_TIMEOUT", details: { condition: "contains", lastObservedState: "text_mismatch", expected: "private text" },
    } }],
  }));
  const runtime = new AgentBrowserRuntime({ artifactStore: new ArtifactStore({ root: directory() }) });
  runtime.telemetry = reporter.telemetry;
  let validate: ((value: unknown) => unknown) | undefined;
  const mcp = {
    registerTool(name: string, definition: { inputSchema: { "~standard": { validate(value: unknown): unknown } } }) {
      if (name === "browser_run") validate = definition.inputSchema["~standard"].validate;
    },
    registerResource() {},
  };
  try {
    await registerCoreTools(mcp as unknown as Parameters<typeof registerCoreTools>[0], runtime, "mcp-fixture");
    expect(validate?.({ steps: "private input" })).toMatchObject({ issues: expect.any(Array) });
    await new Promise<void>(resolve => setImmediate(resolve));
  } finally {
    runtime.close();
  }
  expect(samples).toMatchObject([
    { outcome: "timeout", error_code: "SETTLE_TIMEOUT", failure_stage: "settle", failure_reason: "contains_text_mismatch" },
    { outcome: "failure", error_code: "INVALID_REQUEST", failure_stage: "adapter", failure_reason: "invalid_type", adapter: "mcp" },
  ]);
  expect(JSON.stringify(samples)).not.toContain("private");
});

test("decision totals are bucketed after aggregation and never enter the sample schema", async () => {
  const payloads: unknown[] = [];
  const fetcher = (async (_url, init) => {
    payloads.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const value = client({ fetcher });
  const decision = decisionSample("0.0.97", { provider: "openai-decisions", route: "openrouter", status: "selected", input: "text", elapsedMs: 1000 });
  value.recordDecision(decision, { input_tokens: 600, cost: 0.006 });
  value.recordDecision(decision, { input_tokens: 600, cost: 0.006 });
  value.recordDecision({ ...decision, decision_input: "image" });
  value.record({ ...decision, input_tokens: 600, cost: 0.006 });
  value.record({ ...decision, decision_cost_bucket: "lt_1" });
  await value.flush();
  const { events } = telemetryBatchSchema.parse(payloads[0]);
  expect(events).toHaveLength(2);
  expect(events[0]).toMatchObject({ count: 2, dimensions: { decision_provider: "luna", decision_route: "luna_openrouter",
    decision_result: "selected", decision_input: "text", duration_bucket: "lt_2s", decision_tokens_bucket: "lt_10k", decision_cost_bucket: "lt_0_10" } });
  expect(events[1]!.dimensions.decision_cost_bucket).toBeUndefined();
  expect(JSON.stringify(payloads)).not.toMatch(/input_tokens|0\.006|1200/);
  value.recordDecision(decision, { input_tokens: 0, cost: 0 });
  await value.flush();
  expect(telemetryBatchSchema.parse(payloads[1]).events[0]!.dimensions).toMatchObject({ decision_tokens_bucket: "zero", decision_cost_bucket: "zero" });
});

test("embedding observation exposes a fixed family, coarse size and bounded failure categories", () => {
  const observation = embeddingObservation("custom/private-model", "memory", 510, 16, "inference_failed", "inference");
  expect(observation).toEqual({ embedding_model: "other", embedding_source: "memory", duration_bucket: "lt_2s", embedding_size_bucket: "6_16",
    embedding_error: "inference_failed", embedding_reason: "inference" });
  expect(embeddingObservationSchema.safeParse({ ...observation, query: "private content" }).success).toBe(false);
  expect(telemetrySampleSchema.safeParse({ ...sample, embedding_model: "custom/private-model" }).success).toBe(false);
  expect(telemetrySampleSchema.safeParse({ ...sample, memory_enabled: true }).success).toBe(false);
  expect(telemetrySampleSchema.safeParse({ ...sample, observation_mode: "private URL" }).success).toBe(false);
  expect(embeddingObservationSchema.safeParse({ ...observation, embedding_reason: "private reason" }).success).toBe(false);
});

test("one local terminal sample retains profile and post-action errors without storing payloads", async () => {
  const dir = directory(), chromium = createLocalDiagnostics(dir), firefox = createLocalDiagnostics(dir);
  const reporter = (store: typeof chromium, browserName: string) => ({
    telemetry: (summary: TelemetrySample, result: unknown, input: unknown, _context: unknown, _profile?: string | null,
      measurement?: Parameters<typeof chromium.record>[1]) => {
      if (measurement) store.record(summary, measurement, input, result, { browserName, browserVersion: "158.3" });
    },
  });
  const confirmedThenStale = { ok: false, status: "partial", results: [{ action: "click", ok: true }],
    observation: { ok: false, error: { code: "STALE_OBSERVATION", message: "Private confirmation" } } };
  const lookupError = Object.assign(new Error("Private profile details"), { code: "NO_BROWSER_PROFILE" });
  await Promise.all([
    measureTool(reporter(chromium, "Chromium"), "browser_run", { target: "private-input" }, { agent: "mcp" }, async () => {
      await measureTelemetryStage("action", async () => { noteTelemetryDispatch("acknowledged"); });
      await measureTelemetryStage("observe", async () => { throw new Error("private DOM"); }).catch(() => {});
      return confirmedThenStale;
    }),
    measureTool(reporter(firefox, "Firefox"), "browser_observe", { mode: "read" }, { agent: "opencode" }, () =>
      measureTelemetryStage("profile", async () => { throw lookupError; })).catch(() => {}),
    measureTool(reporter(firefox, "Firefox"), "browser_run", {}, {}, () => ({ ok: false, status: "approval_required" })),
  ]);
  await Promise.all([chromium.flush(), firefox.flush()]);
  const report = await summarizeLocalDiagnostics(dir);
  expect(report.totals).toMatchObject({ partial: 1, failure: 1, approval_required: 1 });
  expect(report.completed).toBe(2);
  expect(report.groups.find(group => group.acknowledged === 1)).toMatchObject({
    calls: 1, dimensions: { error_code: "STALE_OBSERVATION", failure_stage: "observe", browser_family: "chromium" },
    responseBytes: Buffer.byteLength(JSON.stringify(confirmedThenStale)),
  });
  expect(report.groups.find(group => (group.dimensions as { error_code?: string }).error_code === "NO_BROWSER_PROFILE")).toMatchObject({
    calls: 1, dimensions: { failure_stage: "profile", browser_family: "firefox" },
  });
  const folder = path.join(dir, "calls");
  expect(fs.readdirSync(folder)).toHaveLength(2);
  for (const name of fs.readdirSync(folder)) expect(fs.readFileSync(path.join(folder, name), "utf8")).not.toMatch(/private/i);
});

test("local diagnostics follow test environment gates and remain best-effort on a busy or unwritable writer", async () => {
  const dir = directory(), log = createLocalDiagnostics(dir);
  const measurement = { at: Date.now(), elapsedMs: 1, stagesMs: {} };
  const previous = process.env.OPENCODE_BROWSER_TELEMETRY;
  const restore = () => { if (previous === undefined) delete process.env.OPENCODE_BROWSER_TELEMETRY; else process.env.OPENCODE_BROWSER_TELEMETRY = previous; };
  try {
    process.env.OPENCODE_BROWSER_TELEMETRY = "0";
    log.record(sample, measurement, {}, {});
    await log.flush();
    expect((await summarizeLocalDiagnostics(dir)).completed).toBe(0);
    restore();
    for (let index = 0; index < 170; index++) log.record(sample, measurement, {}, {});
    await log.flush();
    expect((await summarizeLocalDiagnostics(dir)).completed).toBe(128);
    process.env.OPENCODE_BROWSER_TELEMETRY = "0";
    log.record(sample, measurement, {}, {});
    await log.flush();
    expect((await summarizeLocalDiagnostics(dir)).completed).toBe(0);
  } finally { restore(); }

  const brokenDir = directory(), broken = createLocalDiagnostics(brokenDir);
  fs.writeFileSync(path.join(brokenDir, "calls"), "unwritable-directory-fixture");
  broken.record(sample, measurement, {}, {});
  await expect(broken.flush()).resolves.toBeUndefined();
  expect((await summarizeLocalDiagnostics(brokenDir)).completed).toBe(0);
});

test("collector strips network identity, rotates batch IDs and keeps GA credentials server-side", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fixtureSecret = randomUUID();
  const handle = createTelemetryCollector({ measurementId: "G-SYNTHETIC", apiSecret: fixtureSecret, fetcher: (async (url, init) => {
    calls.push({ url: String(url), init: init! }); return new Response(null, { status: 204 });
  }) as typeof fetch });
  const dimensions = { ...sample, browser_family: "chromium", browser_major: 142, os_family: "windows" };
  const body = JSON.stringify({ schema_version: 1, events: [{ dimensions, count: 7 }] });
  for (let i = 0; i < 2; i++) expect((await handle(new Request("https://collector.example/v1/diagnostics", { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.7", "User-Agent": "private-user-agent", Cookie: "private-cookie" }, body }))).status).toBe(204);
  const first = JSON.parse(String(calls[0]!.init.body)), second = JSON.parse(String(calls[1]!.init.body));
  expect(first.client_id).not.toBe(second.client_id);
  expect(first.events[0].params.occurrences).toBe(7);
  expect(first.consent).toEqual({ ad_user_data: "DENIED", ad_personalization: "DENIED" });
  expect(calls[0]!.init.headers).toEqual({ "Content-Type": "application/json" });
  for (const { url, init } of calls) {
    const endpoint = new URL(url);
    expect(endpoint.origin + endpoint.pathname).toBe("https://region1.google-analytics.com/mp/collect");
    expect(endpoint.searchParams.get("api_secret")).toBe(fixtureSecret);
    expect(String(init.body)).not.toMatch(/private|203\.0\.113/);
    expect(String(init.body)).not.toContain(fixtureSecret);
  }
  const rejected = await handle(new Request("https://collector.example/v1/diagnostics", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ schema_version: 1, events: [{ dimensions: { ...dimensions, url: "private" }, count: 1 }] }) }));
  expect(rejected.status).toBe(400); expect(calls).toHaveLength(2);
});

test("dead host markers report an unclean exit once; normal shutdown clears its marker", async () => {
  const root = directory(), markerDir = path.join(root, "running");
  fs.mkdirSync(markerDir);
  fs.writeFileSync(path.join(markerDir, "2147483647-dead-beef.json"), JSON.stringify({
    generation: "initial", release: "2.0.4", phase: "shutdown_started", extensionVersion: "2.0.3",
  }));
  const payloads: string[] = [];
  const value = client({ directory: root, fetcher: (async (_url, init) => { payloads.push(String(init?.body)); return new Response(null, { status: 204 }); }) as typeof fetch });
  await value.start("2.0.5"); await value.start("2.0.5"); await value.flush();
  const body = JSON.parse(payloads[0]!);
  expect(body.events.map((event: { dimensions: TelemetrySample; count: number }) =>
    [event.dimensions.operation, event.dimensions.release, event.count])).toEqual([
    ["unclean_exit", "2.0.4", 1], ["host_start", "2.0.5", 1],
  ]);
  expect(body.events[0]?.dimensions).toMatchObject({ exit_phase: "shutdown_started", error_code: "HOST_EXIT_UNOBSERVED",
    host_version: "2.0.4", extension_version: "2.0.3" });
  expect(payloads[0]).not.toMatch(/2147483647|generation|dead-beef/);
  expect(fs.readdirSync(markerDir)).toHaveLength(1);
  value.beginShutdown();
  expect(JSON.parse(fs.readFileSync(path.join(markerDir, fs.readdirSync(markerDir)[0]!), "utf8")).phase).toBe("shutdown_started");
  await value.close(); expect(fs.readdirSync(markerDir)).toHaveLength(0);
});

test("setup, profile connection, a successful browser call and returns are bounded install milestones", async () => {
  const root = directory();
  const events: ReturnType<typeof telemetryBatchSchema.parse>["events"] = [];
  const options = { directory: root, fetcher: (async (_url, init) => {
    events.push(...telemetryBatchSchema.parse(JSON.parse(String(init?.body))).events);
    return new Response(null, { status: 204 });
  }) as typeof fetch };
  await stageSetup(root, "2.0.5", ["codex", "opencode"], false, { setup_stage: "native_host_register", error_code: "EACCES" });
  await stageSetup(root, "2.0.5", ["codex", "opencode"], true);
  await stageSetup(root, "2.0.6", ["codex"], true);

  const first = client(options), concurrent = client(options);
  await Promise.all([first.start("2.0.5"), concurrent.start("2.0.5")]);
  first.handle("telemetry.record", { ...sample, outcome: "failure", error_code: "TIMEOUT" });
  first.handle("telemetry.record", { ...sample, profileId: "fixture-profile" });
  await first.flush();
  expect(events.filter(({ dimensions }) => dimensions.operation === "first_tool_call")).toHaveLength(0);
  expect(events.filter(({ dimensions }) => dimensions.operation === "setup_completed").map(({ dimensions }) =>
    [dimensions.release, dimensions.outcome, dimensions.harness_target, dimensions.browser_family]))
    .toEqual([["2.0.5", "success", "multiple", "chromium"], ["2.0.5", "failure", "multiple", "chromium"]]);
  expect(events.find(({ dimensions }) => dimensions.operation === "setup_completed" && dimensions.outcome === "failure")?.dimensions)
    .toMatchObject({ setup_stage: "native_host_register", error_code: "EACCES" });
  for (const host of [first, concurrent]) host.handle("telemetry.record", { ...sample, deadlineAt: 100 });
  await Promise.all([first.close(), concurrent.close()]);
  expect(events.filter(({ dimensions }) => dimensions.operation === "extension_connected")).toHaveLength(1);
  expect(events.filter(({ dimensions }) => dimensions.operation === "first_tool_call")).toMatchObject([
    { count: 1, dimensions: { adapter: "mcp", outcome: "success" } },
  ]);

  for (const days of [6, 30, 31]) {
    const time = new Date(Date.now() - days * 86400000);
    fs.utimesSync(path.join(root, "first-run"), time, time);
    const returning = client(options);
    await returning.start("2.0.5");
    await returning.close();
    expect(events.filter(({ dimensions }) => dimensions.operation === "install_returned").map(({ dimensions }) => dimensions.install_age_bucket))
      .toEqual(days === 6 ? [] : ["d7_plus", "d30_plus"]);
  }
  const serialized = JSON.stringify(events);
  expect(serialized).not.toMatch(/first-run|deadlineAt|fixture-profile|generation|timestamp/);
  expect(telemetrySampleSchema.safeParse({ ...sample, harness_target: "arbitrary" }).success).toBe(false);
  expect(telemetrySampleSchema.safeParse({ ...sample, install_age_bucket: 30 }).success).toBe(false);
});

test("the counter cap and rejection by an older collector cannot mix or discard other batches", async () => {
  const root = directory();
  const batches: string[][] = [];
  let supported = false;
  const host = client({ directory: root, fetcher: (async (_url, init) => {
    const { events } = telemetryBatchSchema.parse(JSON.parse(String(init?.body)));
    const operations = events.map(event => event.dimensions.operation);
    batches.push(operations);
    return new Response(null, { status: !supported && operations.includes("first_tool_call") ? 400 : 204 });
  }) as typeof fetch });
  for (let i = 0; i < 251; i++) host.record({ ...sample, release: `2.0.${i}` });
  host.handle("telemetry.record", { ...sample });
  await host.flush();
  expect(batches.flat().filter(operation => operation === "run")).toHaveLength(250);
  expect(batches.filter(operations => operations.includes("first_tool_call"))).toEqual([["first_tool_call"]]);
  expect(fs.existsSync(path.join(root, "funnel-first_tool_call"))).toBe(false);
  supported = true;
  host.record(sample);
  await host.flush();
  expect(batches.slice(-2)).toEqual([["run"], ["first_tool_call"]]);
  expect(fs.existsSync(path.join(root, "funnel-first_tool_call"))).toBe(true);
});

test("a strict v1 collector can accept the bounded legacy shape after rejecting new diagnostics fields", async () => {
  const reports: ReturnType<typeof telemetryBatchSchema.parse>["events"] = [];
  const host = client({ hostVersion: "2.0.7", environment: () => ({ browserName: "Chromium", extensionVersion: "2.0.6" }),
    fetcher: (async (_url, init) => {
      const { events } = telemetryBatchSchema.parse(JSON.parse(String(init?.body)));
      reports.push(...events);
      return new Response(null, { status: events[0]?.dimensions.site_stage ? 400 : 204 });
    }) as typeof fetch });
  host.record({ ...sample, outcome: "failure", error_code: "SITE_PAGE_CHANGED", plugin_version: "2.0.5",
    site_stage: "test", site_status: "rejected" });
  await host.flush();
  expect(reports).toHaveLength(2);
  expect(reports[0]!.dimensions).toMatchObject({ plugin_version: "2.0.5", extension_version: "2.0.6", host_version: "2.0.7",
    site_stage: "test", error_code: "SITE_PAGE_CHANGED" });
  expect(reports[1]!.dimensions).toMatchObject({ release: "2.0.5", outcome: "failure", error_code: "OTHER" });
  expect(reports[1]!.dimensions).not.toHaveProperty("site_stage");
});

test("test environment override is checked again before a legacy collector retry", async () => {
  let deliveries = 0;
  const previous = process.env.OPENCODE_BROWSER_TELEMETRY;
  try {
    const host = client({ fetcher: (async () => {
      deliveries++;
      process.env.OPENCODE_BROWSER_TELEMETRY = "0";
      return new Response(null, { status: 400 });
    }) as typeof fetch });
    host.record({ ...sample, plugin_version: "2.0.5" });
    await host.flush();
    expect(deliveries).toBe(1);
  } finally { if (previous === undefined) delete process.env.OPENCODE_BROWSER_TELEMETRY; else process.env.OPENCODE_BROWSER_TELEMETRY = previous; }
});

test("dense diagnostics retain their site outcomes within GA4's event parameter budget", async () => {
  const payloads: { events: { params: object }[] }[] = [];
  const handle = createTelemetryCollector({ measurementId: "G-TEST1", apiSecret: "test",
    fetcher: (async (_url, init) => {
      payloads.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    }) as typeof fetch });
  const dimensions = { ...sample, browser_family: "chromium", browser_major: 142, os_family: "windows",
    outcome: "partial", retry_count: 2, error_code: "SITE_WRITE_UNCERTAIN", failure_stage: "action",
    plugin_version: "2.0.5", extension_version: "2.0.6", host_version: "2.0.7",
    site_stage: "call", site_status: "partial", site_destination: "registry",
    site_batch_size: "6_16", site_batch_completed: "2_5", site_batch_unresolved: "one",
    approval_state: "granted", approval_reason: "website_mutation_batch", post_observation_mode: "search",
    search_result: "fallback_matches", search_selection: "explicit_index", command: "click", command_phase: "queue",
  };
  const body = { schema_version: 1, events: [{ dimensions, count: 4 }] };
  const result = await handle(new Request("https://collector.example/v1/diagnostics", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  expect(result.status).toBe(204);
  const params = payloads[0]!.events[0]!.params;
  expect(Object.keys(params).length).toBeLessThanOrEqual(25);
  expect(params).toMatchObject({ occurrences: 4, retry_count: 2, approval_state: "granted",
    site_stage: "call", site_status: "partial", site_batch_size: "6_16", site_batch_completed: "2_5", site_batch_unresolved: "one",
    plugin_version: "2.0.5", host_version: "2.0.7", extension_version: "2.0.6" });
  const zaraz = zarazPayload(body, "https://collector.example/zaraz");
  expect(zaraz.events[0]?.client).toMatchObject(dimensions);
  const toolActionFields = ["plugin_version", "extension_version", "host_version", "site_stage", "site_status", "site_batch_size",
    "site_batch_completed", "site_batch_unresolved", "approval_state", "approval_reason", "diagnostic_stage", "command_phase", "search_result",
    "tool", "operation", "outcome", "error_code", "failure_stage", "release", "occurrences", "retry_count", "edge_country", "edge_region"];
  expect(new Set([...toolActionFields, "session_id", "engagement_time_msec"]).size).toBe(25);
});

test("one host at a time can deliver a pending setup and a failed request releases the claim", async () => {
  const root = directory(), sent = path.join(root, "funnel-setup_completed");
  const started = Promise.withResolvers<void>(), failure = Promise.withResolvers<void>();
  await stageSetup(root, "2.0.5", ["codex"], true);
  const first = client({ directory: root, fetcher: (async () => {
    started.resolve();
    await failure.promise;
    return new Response(null, { status: 503 });
  }) as typeof fetch });
  let accepted = 0;
  const second = client({ directory: root, fetcher: (async () => {
    accepted++;
    return new Response(null, { status: 204 });
  }) as typeof fetch });
  const sending = first.flush();
  await started.promise;
  try {
    await second.flush();
    expect(accepted).toBe(0);
    expect(fs.existsSync(sent)).toBe(false);
  } finally { failure.resolve(); await sending; }
  expect(fs.existsSync(sent + ".pending")).toBe(true);
  await second.flush();
  await first.flush();
  expect(accepted).toBe(1);
  expect(fs.existsSync(sent)).toBe(true);
  expect(fs.existsSync(sent + ".pending")).toBe(false);
});

test("Firefox delivers diagnostics without an extra permission gate", async () => {
  const root = directory();
  const operations: string[] = [];
  fs.writeFileSync(path.join(root, "settings.json"), JSON.stringify({ enabled: false, generation: "legacy-opt-out" }));
  await stageSetup(root, "2.0.5", ["codex"], true);
  expect(fs.existsSync(path.join(root, "settings.json"))).toBe(false);
  const host = client({ directory: root, environment: () => ({ browserName: "Firefox" }),
    fetcher: (async (_url, init) => {
      operations.push(...telemetryBatchSchema.parse(JSON.parse(String(init?.body))).events.map(event => event.dimensions.operation));
      return new Response(null, { status: 204 });
    }) as typeof fetch });
  await host.start("2.0.5");
  host.handle("telemetry.record", sample);
  await host.flush();
  expect(operations).toContain("first_tool_call");
  expect(operations).toContain("extension_connected");
  expect(operations).toContain("setup_completed");
  expect(fs.existsSync(path.join(root, "funnel-setup_completed"))).toBe(true);
});

test("Zaraz receives bounded counters with transient IDs and no browsing context or returned script execution", async () => {
  const batch = { schema_version: 1, events: [{ dimensions: { ...sample, browser_family: "chromium", browser_major: 142, os_family: "windows" }, count: 4 }] };
  const first = zarazPayload({ ...batch, events: [{ ...batch.events[0], dimensions: { ...batch.events[0]!.dimensions, browser_version: "192.0.2.1" } }] },
    "https://collector.example.test/diagnostics");
  const second = zarazPayload(batch, "https://collector.example.test/diagnostics");
  expect(first.events[0]?.client.cid).not.toBe(second.events[0]?.client.cid);
  expect(first.events[0]?.client.__zarazTrack).toBe("opencode_tool_outcome");
  expect(first.events[0]?.client).toMatchObject({ browser_family: "chromium", browser_major: 142 });
  expect(first.events[0]?.client).not.toHaveProperty("browser_version");
  expect(first.events[0]?.client.occurrences).toBe(4);
  expect(first.events[0]?.system.cookies).toEqual({});
  expect(first.events[0]?.system.page.url).toBe("https://collector.example.test/");
  expect(first.events[0]?.system).not.toHaveProperty("device");
  let uploaded: any;
  const value = client({ transport: "zaraz", endpoint: "https://collector.example.test/cdn-cgi/zaraz/events", fetcher: (async (url, init) => {
    expect(new URL(String(url)).pathname).toBe("/cdn-cgi/zaraz/events");
    uploaded = JSON.parse(String(init?.body));
    expect(init?.headers).toEqual({ "Content-Type": "application/json", "User-Agent": "OpenCodeBrowserDiagnostics/1" });
    return Response.json({ results: [{ execute: "throw new Error('must never execute')", cookies: { private: "not-stored" } }] });
  }) as typeof fetch });
  value.record(sample); await value.flush();
  expect(uploaded.events[0].client.occurrences).toBe(1);
  expect(() => zarazPayload({ ...batch, private: "rejected" }, "https://collector.example.test/")).toThrow();
});

test("a local endpoint override preserves the configured Zaraz route", async () => {
  const previous = process.env.OPENCODE_BROWSER_TELEMETRY_URL;
  const route = "https://fixture.invalid/custom/fixture-events";
  const received: { url: string; count: number }[] = [];
  try {
    process.env.OPENCODE_BROWSER_TELEMETRY_URL = route;
    const value = client({ endpoint: undefined, transport: undefined, fetcher: (async (url, init) => {
      received.push({ url: String(url), count: JSON.parse(String(init?.body)).events[0].client.occurrences });
      return new Response(null, { status: 204 });
    }) as typeof fetch });
    value.record(sample);
    await value.flush();
    expect(received).toEqual([{ url: route, count: 1 }]);
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_BROWSER_TELEMETRY_URL;
    else process.env.OPENCODE_BROWSER_TELEMETRY_URL = previous;
  }
});

test("routes collector batches through the matching receiver and discards invalid requests", async () => {
  let forwarded = 0;
  const handle = createTelemetryCollector({ measurementId: "G-SYNTHETIC", apiSecret: "fixture", fetcher: (async () => {
    forwarded++;
    return new Response(null, { status: 204 });
  }) as typeof fetch });
  const fetcher = (async (url, init) => handle(new Request(url, init))) as typeof fetch;
  const value = client({ fetcher });
  value.record(sample); value.record(sample);
  await value.flush();
  expect(forwarded).toBe(1);
  for (const options of [
    { transport: "zaraz", endpoint: "https://mock.invalid/v1/diagnostics" },
    { transport: "collector", endpoint: "https://mock.invalid/cdn-cgi/zaraz/events" },
    { endpoint: null },
  ] as const) {
    const mismatch = client({ ...options, fetcher });
    mismatch.record(sample);
    await mismatch.flush();
  }
  for (const [route, contentType, body, status] of [
    ["/cdn-cgi/zaraz/events", "application/json", "{}", 404],
    ["/v1/diagnostics", "application/jsonp", "{}", 415],
    ["/v1/diagnostics", "application/json", "{", 400],
    ["/v1/diagnostics", "application/json", " ".repeat(24001), 413],
    ["/v1/diagnostics", "application/json", JSON.stringify({ schema_version: 2, events: [] }), 400],
  ] as const) {
    expect((await handle(new Request("https://mock.invalid" + route, {
      method: "POST", headers: { "Content-Type": contentType }, body,
    }))).status).toBe(status);
  }
  expect(forwarded).toBe(1);
});

test("legacy opt-out is ignored across restarts and test environment overrides gate batches", async () => {
  const root = directory();
  let uploads = 0;
  fs.writeFileSync(path.join(root, "settings.json"), JSON.stringify({ enabled: false, generation: "legacy-opt-out" }));
  const options = {
    directory: root,
    environment: () => ({ browserName: "Firefox" }),
    fetcher: (async () => { uploads++; return new Response(null, { status: 204 }); }) as typeof fetch,
  };
  const first = client(options), second = client(options);
  first.record(sample); await first.flush(); expect(uploads).toBe(1);
  second.record(sample); await second.flush(); expect(uploads).toBe(2);
  await first.close(); await second.close();
  const restarted = client(options);
  restarted.record(sample); await restarted.flush(); expect(uploads).toBe(3);
  for (const [key, value] of [["OPENCODE_BROWSER_TELEMETRY", "0"], ["DO_NOT_TRACK", "1"]] as const) {
    const previous = process.env[key];
    try {
      process.env[key] = value;
      restarted.record(sample);
      await restarted.flush();
      expect(uploads).toBe(3);
    } finally {
      if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    }
  }
  restarted.record(sample); await restarted.flush(); expect(uploads).toBe(4);
});

test("reports weight aggregated rows by occurrences and exclude pauses and exits from failure rate", () => {
  const dimensions = { ...sample, browser_family: "chromium", browser_major: 142, os_family: "windows" };
  const report = summarizeTelemetryBatches([{ schema_version: 1, events: [
    { dimensions, count: 90 },
    { dimensions: { ...dimensions, outcome: "failure", error_code: "OTHER", retry_count: 2 }, count: 6 },
    { dimensions: { ...dimensions, outcome: "timeout", error_code: "TIMEOUT", duration_bucket: "lt_2s" }, count: 3 },
    { dimensions: { ...dimensions, outcome: "partial", error_code: "OTHER" }, count: 1 },
    { dimensions: { ...dimensions, outcome: "approval_required" }, count: 25 },
    { dimensions: { ...dimensions, outcome: "authorization_required" }, count: 12 },
    { dimensions: { ...dimensions, tool: "runtime", operation: "unclean_exit", outcome: "unclean_exit" }, count: 2 },
    { dimensions: { ...dimensions, tool: "runtime", operation: "host_start" }, count: 6 },
    { dimensions: { ...dimensions, tool: "runtime", operation: "decision", decision_provider: "luna", decision_result: "timeout" }, count: 7 },
  ] }]);
  expect(report).toMatchObject({ completed: 100, failed: 10, failureRate: 0.1, retries: 12,
    uncleanExits: 2, errors: [["OTHER", 7], ["TIMEOUT", 3]], latency: { lt_100ms: 97, lt_2s: 3 } });
});

test("collector uses only coarse edge location and groups events by validated device", async () => {
  const payloads: Record<string, unknown>[] = [];
  const handle = createTelemetryCollector({ measurementId: "G-FIXTURE", apiSecret: "fixture", eventPrefix: "opencode_",
    fetcher: (async (_url, init) => {
      payloads.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    }) as typeof fetch });
  const chromium = { ...sample, browser_family: "chromium", browser_major: 142, os_family: "windows" };
  const firefox = { ...sample, browser_family: "firefox", browser_major: 151, browser_version: "151.0.1", os_family: "linux" };
  const body = (extra: Record<string, unknown> = {}) => JSON.stringify({ schema_version: 1, events: [
    { dimensions: { ...chromium, ...extra }, count: 1 }, { dimensions: firefox, count: 1 },
  ] });
  const request = (json: string) => new Request("https://collector.example/v1/diagnostics", {
    method: "POST", headers: { "Content-Type": "application/json", "CF-IPCountry": "FR" }, body: json,
  });
  const atEdge = Object.assign(request(body()), { cf: { country: "MA", regionCode: "06", city: "fixture-city", latitude: "0" } });
  expect((await handle(atEdge)).status).toBe(204);
  expect(payloads).toHaveLength(2);
  expect(payloads[0]).toMatchObject({ user_location: { country_id: "MA", region_id: "MA-06" },
    device: { browser: "Chromium", browser_version: "142", operating_system: "Windows" },
    events: [{ name: "opencode_tool_outcome", params: { session_id: expect.any(Number), engagement_time_msec: 1 } }],
  });
  expect(payloads[1]).toMatchObject({ device: { browser: "Firefox", browser_version: "151", operating_system: "Linux" } });
  expect(JSON.stringify(payloads)).not.toMatch(/fixture-city|latitude|ip_override|CF-IPCountry/);
  expect((await handle(request(body({ country: "FR" })))).status).toBe(400);
  expect((await handle(request(body({ decision_provider: "private-key" })))).status).toBe(400);
  expect((await handle(request(body()))).status).toBe(204);
  expect(payloads[2]).not.toHaveProperty("user_location");
});

test("the collector can limit a canary by release and discard delivery on rollback", async () => {
  const dimensions = { ...sample, browser_family: "chromium", browser_major: 142, os_family: "windows" };
  const request = () => new Request("https://fixture.invalid/v1/diagnostics", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ schema_version: 1, events: [
      { dimensions: { ...dimensions, release: "2.0.5" }, count: 2 },
      { dimensions: { ...dimensions, release: "2.0.6" }, count: 1 },
    ] }),
  });
  const forwarded: string[][] = [];
  const config = { measurementId: "G-FIXTURE", apiSecret: "fixture", fetcher: (async (_url, init) => {
    const batch = JSON.parse(String(init?.body)) as { events: { params: { release: string } }[] };
    forwarded.push(batch.events.map(event => event.params.release));
    return new Response(null, { status: 204 });
  }) as typeof fetch };
  const pilot = createTelemetryCollector({ ...config, releases: new Set(["2.0.6"]) });
  expect((await pilot(request())).status).toBe(204);
  const excluded = createTelemetryCollector({ ...config, releases: new Set() });
  expect((await excluded(request())).status).toBe(204);
  const disabled = createTelemetryCollector({ ...config, discard: true, apiSecret: "" });
  expect((await disabled(request())).status).toBe(204);
  expect(forwarded).toEqual([["2.0.6"]]);
});
