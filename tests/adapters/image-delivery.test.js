import assert from "node:assert/strict";
import { test } from "bun:test";
import { z } from "zod";
import { createOpenCodeSetup } from "../../src/adapters/opencode/index.ts";
import { mcpImageContent, registerCoreTools, sanitizeImagePayloads } from "../../src/adapters/mcp/server.ts";
import { responseMetadata } from "../../src/core/versions.ts";

process.env.OPENCODE_BROWSER_MEMORY = "0";

const INLINE_SHOT = { mimeType: "image/png", base64: Buffer.from("hi").toString("base64"), fullPage: false, bytes: 2 };
const ARTIFACT_SHOT = { artifactId: "abc", uri: "browser://sessions/s/artifacts/abc", mimeType: "image/png", size: 2 };

function fakeRuntime({ artifactData } = {}) {
  return {
    artifacts: {
      read() {
        if (artifactData === undefined) return null;
        return { ...ARTIFACT_SHOT, data: artifactData };
      },
    },
    observe: async () => ({ ok: true, status: "observed", sessionId: "s", result: { ...ARTIFACT_SHOT } }),
    run: async () => ({ ok: true, status: "completed", sessionId: "s" }),
    session: async () => ({ ok: true, status: "ready", sessionId: "s" }),
    finalize: async () => ({ ok: true, status: "completed", sessionId: "s" }),
    // Registered runtimes are shared process-wide by the activity tracker.
    approvals: new Map(),
    close() {},
  };
}

async function registeredOpenCodeTools(runtime) {
  const registered = new Map();
  const context = { tools: { add: async (name, definition) => registered.set(name, definition) }, logger: { info() {} } };
  const dispose = await createOpenCodeSetup(context, { runtime });
  return { tools: registered, dispose };
}

test("inline screenshot results become OpenCode image attachments without base64 in text", async () => {
  const runtime = fakeRuntime();
  runtime.observe = async () => ({ ok: true, status: "observed", sessionId: "s", result: { ...INLINE_SHOT } });
  const { tools, dispose } = await registeredOpenCodeTools(runtime);
  try {
    const result = await tools.get("browser_observe").execute({ mode: "screenshot", delivery: "inline" }, {});
    assert.equal(result.attachments.length, 1);
    assert.equal(result.attachments[0].type, "file");
    assert.equal(result.attachments[0].mime, "image/png");
    assert.equal(result.attachments[0].url, `data:image/png;base64,${INLINE_SHOT.base64}`);
    assert.ok(!result.output.includes(INLINE_SHOT.base64), "base64 must not leak into the model-facing text");
    assert.equal(JSON.parse(result.output).result.base64Bytes, 2);
    assert.equal(result.structuredContent.result.base64, undefined);
  } finally {
    await dispose();
  }
});

test("artifact screenshot results become OpenCode image attachments read from the artifact store", async () => {
  const runtime = fakeRuntime({ artifactData: Buffer.from("hi") });
  const { tools, dispose } = await registeredOpenCodeTools(runtime);
  try {
    const result = await tools.get("browser_observe").execute({ mode: "screenshot" }, {});
    assert.equal(result.attachments.length, 1);
    assert.equal(result.attachments[0].url, `data:image/png;base64,${Buffer.from("hi").toString("base64")}`);
    assert.ok(result.output.includes("browser://sessions/s/artifacts/abc"));
  } finally {
    await dispose();
  }
});

test("screenshot artifacts promoted by run summaries also become attachments", async () => {
  const runtime = fakeRuntime({ artifactData: Buffer.from("hi") });
  runtime.run = async () => ({ ok: true, status: "completed", sessionId: "s", artifact: { ...ARTIFACT_SHOT } });
  const { tools, dispose } = await registeredOpenCodeTools(runtime);
  try {
    const result = await tools.get("browser_run").execute({ steps: [{ action: "screenshot" }] }, {});
    assert.equal(result.attachments.length, 1);
    assert.equal(result.attachments[0].filename, "screenshot.png");
  } finally {
    await dispose();
  }
});

test("non-image results never produce attachments", async () => {
  const runtime = fakeRuntime();
  const { tools, dispose } = await registeredOpenCodeTools(runtime);
  try {
    const result = await tools.get("browser_observe").execute({ mode: "capabilities" }, {});
    assert.equal(result.attachments, undefined);
  } finally {
    await dispose();
  }
});

test("MCP image content mirrors inline, artifact, and promoted screenshot payloads", () => {
  const runtime = fakeRuntime({ artifactData: Buffer.from("hi") });

  const inline = mcpImageContent({ ok: true, status: "observed", sessionId: "s", result: { ...INLINE_SHOT } }, runtime);
  assert.deepEqual(inline, [{ type: "image", data: INLINE_SHOT.base64, mimeType: "image/png" }]);

  const fromArtifact = mcpImageContent({ ok: true, status: "observed", sessionId: "s", result: { ...ARTIFACT_SHOT } }, runtime);
  assert.deepEqual(fromArtifact, [{ type: "image", data: Buffer.from("hi").toString("base64"), mimeType: "image/png" }]);

  const promoted = mcpImageContent({ ok: true, status: "completed", sessionId: "s", artifact: { ...ARTIFACT_SHOT } }, runtime);
  assert.deepEqual(promoted, [{ type: "image", data: Buffer.from("hi").toString("base64"), mimeType: "image/png" }]);

  assert.deepEqual(mcpImageContent({ ok: true, status: "completed", sessionId: "s" }, runtime), []);
});

test("payload sanitizers strip nested inline base64", () => {
  const sanitized = sanitizeImagePayloads({ ok: true, status: "observed", sessionId: "s", result: { ...INLINE_SHOT } });
  assert.equal(sanitized.result.base64, undefined);
  assert.equal(sanitized.result.base64Bytes, 2);
  assert.equal(sanitized.result.mimeType, "image/png");
});

test("MCP compacts validation text and hints while preserving structured errors", async () => {
  const runtime = fakeRuntime();
  const validation = z.object({ label: z.string() }).safeParse({ label: 1 }).error;
  runtime.run = async () => { throw validation; };
  const tools = new Map();
  await registerCoreTools({
    registerTool(name, _schema, handler) { tools.set(name, handler); },
    registerResource() {},
  }, runtime, "s");
  const run = tools.get("browser_run");
  const invalid = await run({});
  const error = { code: "INVALID_REQUEST", message: validation.message, retryable: false, uncertain: false };
  assert.equal(JSON.stringify(invalid.structuredContent),
    JSON.stringify({ ...responseMetadata(), ok: false, status: "invalid_request", sessionId: "s", error }));
  assert.match(JSON.parse(invalid.content[0].text).error.message, /^label: /);

  error.hint = "Check the step arguments with the selected profile and tab, then retry once.";
  runtime.run = async () => ({ ok: false, status: "partial", sessionId: "s", tabId: 7,
    results: [{ index: 2, result: { tabId: 7 }, error }] });
  const partial = await run({});
  assert.deepEqual(partial.structuredContent.results[0], { index: 2, result: { tabId: 7 }, error });
  assert.equal(JSON.parse(partial.content[0].text).results[0].error.hint, "Check the arguments, profile and tab before retrying once.");
});

test("agent text drops only exact repeats and keeps every distinct value", async () => {
  const { agentText } = await import("../../src/adapters/image-content.ts");
  const url = "http://127.0.0.1/page";
  const view = `Feed | ${url} | scroll 0/1 viewport 1x1\n[1] button "Pin"`;
  const compact = agentText({
    ok: true, profileId: "p", tabId: 7,
    results: [
      { index: 0, action: "navigate", ok: true, result: { profileId: "p", tabId: 7, url } },
      { index: 1, action: "click", ok: true, result: { profileId: "other", tabId: 9 } },
    ],
    observation: { url, title: "Feed", view },
  });
  assert.deepEqual(compact, {
    ok: true, profileId: "p", tabId: 7,
    results: [
      { action: "navigate", ok: true, result: { url } },
      { action: "click", ok: true, result: { profileId: "other", tabId: 9 } },
    ],
    observation: { view },
  });
  // Partial result lists keep their original indexes, and a view without the header keeps url and title.
  assert.deepEqual(agentText({ results: [{ index: 3, ok: false }] }), { results: [{ index: 3, ok: false }] });
  assert.deepEqual(agentText({ result: { url, title: "Other", view: "no header" } }), { result: { url, title: "Other", view: "no header" } });
  assert.equal(agentText({ result: { url: url.slice(0, -1), view } }).result.url, url.slice(0, -1));
});

test("MCP keeps the session ID in structured replies and failed calls", async () => {
  const runtime = fakeRuntime();
  const tools = new Map();
  await registerCoreTools({
    registerTool(name, _schema, handler) { tools.set(name, handler); },
    registerResource() {},
  }, runtime, "s");
  const run = tools.get("browser_run");
  for (const [requested, returned] of [[undefined, "s"], ["s", undefined], ["another", "s"]]) {
    const result = await run({ sessionId: requested });
    assert.equal(result.structuredContent.sessionId, "s");
    assert.equal(JSON.parse(result.content[0].text).sessionId, returned);
  }
  const error = { code: "STALE_TARGET", message: "Read the current page", retryable: false, uncertain: false };
  runtime.run = async () => ({ ok: false, status: "partial", sessionId: "s", error });
  const result = await run({ sessionId: "s" });
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent.error, error);
  assert.equal(JSON.parse(result.content[0].text).sessionId, "s");
});

test("compact observation text inherits only identical context and keeps structured fields", async () => {
  const runtime = fakeRuntime();
  const uri = "browser://sessions/s/artifacts/abc";
  runtime.observe = async () => ({
    ok: true, status: "observed", sessionId: "s", pluginVersion: "3.0.4", profileId: "p",
    artifact: { uri, artifactId: "abc", sessionId: "s" },
    result: { observation: { frameId: "main" }, elements: [
      { node_id: "link", frameId: "main" }, { node_id: "in-frame", frameId: "child" },
    ] },
  });
  const { tools, dispose } = await registeredOpenCodeTools(runtime);
  try {
    const response = await tools.get("browser_observe").execute({ mode: "visual", profile: "p" }, {});
    const text = JSON.parse(response.output);
    assert.equal(text.pluginVersion, undefined);
    assert.equal(text.profileId, undefined);
    assert.deepEqual(text.artifact, { uri });
    assert.deepEqual(text.result.elements, [{ node_id: "link" }, { node_id: "in-frame", frameId: "child" }]);
    assert.equal(text.result.observation.frameId, "main");
    assert.equal(response.structuredContent.pluginVersion, "3.0.4");
    assert.equal(response.structuredContent.profileId, "p");
    assert.equal(response.structuredContent.artifact.artifactId, "abc");
    assert.equal(response.structuredContent.result.elements[0].frameId, "main");
  } finally {
    await dispose();
  }
});
