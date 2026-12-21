import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { spyOn, test as bunTest } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import { FrameDecoder, encodeFrame } from "../../src/shared/node-framing.ts";
import { readProfileRegistrations } from "../../src/shared/profile-registry.ts";
import { BrowserHostClient, browserRequest } from "../../src/browser/client.ts";
import { createCoreRegistry, createMemoryRegistry } from "../../src/core/registry.ts";
import { createAgentBrowserRuntime } from "../../src/core/runtime.ts";

const test = (name, options, run) => {
  if (typeof options === "function") { run = options; options = undefined; }
  return bunTest(name, options ?? {}, async () => {
  const cleanup = [];
  try { return await run({ after: callback => cleanup.push(callback) }); }
  finally { for (const callback of cleanup.reverse()) await callback(); }
  });
};

function startHost(t, capture = false, registryDir) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "host-version-test-"));
  const host = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "native-host", "src", "runtime.ts");
  const upload = path.join(root, "upload.json");
  const preload = path.join(root, "fetch.js");
  if (capture) fs.writeFileSync(preload, `
    import fs from "node:fs";
    globalThis.fetch = async (url, init) => {
      fs.appendFileSync(${JSON.stringify(upload)}, JSON.stringify({ url, body: JSON.parse(init.body) }) + "\\n");
      return new Response(null, { status: 204 });
    };
  `);
  const child = spawn(process.execPath, capture ? ["--preload", preload, host] : [host], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { ...process.env, OPENCODE_BROWSER_RUNTIME_DIR: root, OPENCODE_BROWSER_TELEMETRY: "1", DO_NOT_TRACK: "0",
      OPENCODE_BROWSER_TELEMETRY_URL: capture ? "https://fixture.invalid/diagnostics" : "",
      OPENCODE_BROWSER_MEMORY_DIR: root, OPENCODE_BROWSER_MEMORY_EMBED: "0", AGENT_BROWSER_PROFILE_REGISTRY_DIR: registryDir ?? path.join(root, "profiles"), AGENT_BROWSER_INSTANCE_IPC_PATH: process.platform === "win32" ? `\\\\.\\pipe\\opencode-browser-lifecycle-${process.pid}-${Date.now()}` : path.join(root, "host.sock") },
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise((resolve) => child.once("close", resolve));
      child.kill();
      await closed;
    }
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("host-version-test-"));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { child, root, upload };
}

const capturedUploads = file => fs.readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));

test("native host exits promptly when the extension input closes", { timeout: 10000 }, async (t) => {
  const { child } = startHost(t);
  const started = Date.now();
  child.stdin.end();
  const exit = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  assert.equal(exit.signal, null);
  assert.equal(exit.code, 0);
  assert.ok(Date.now() - started < 5000);
});

test("the packaged native-host handshake reports its installed package version", { timeout: 10000 }, async (t) => {
  const { child } = startHost(t);
  const response = new Promise((resolve, reject) => {
    const decoder = new FrameDecoder({ onMessage: (message) => { if (message.id === 17) resolve(message); } });
    child.stdout.on("data", (chunk) => { try { decoder.push(chunk); } catch (error) { reject(error); } });
    child.once("error", reject);
    child.once("exit", () => reject(new Error("Host exited before replying")));
  });
  child.stdin.write(encodeFrame({ jsonrpc: "2.0", id: 17, method: "profile.hello", params: { profileId: "fixture", profileLabel: "Fixture" } }));
  const message = await response;
  const expected = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
  assert.equal(message.result.nativeHostVersion, expected);
  assert.equal(message.result.registered, true);
  child.stdin.end();
});

test("a retiring host leaves the reloaded extension's profile registered", { timeout: 10000 }, async (t) => {
  const { child: previous, root } = startHost(t);
  const registry = path.join(root, "profiles");
  const hello = (child, extensionVersion) => new Promise((resolve, reject) => {
    const decoder = new FrameDecoder({ onMessage: resolve });
    child.stdout.on("data", chunk => decoder.push(chunk));
    child.once("error", reject);
    child.once("exit", () => reject(new Error("Host exited before replying")));
    child.stdin.write(encodeFrame({ jsonrpc: "2.0", id: 1, method: "profile.hello",
      params: { profileId: "fixture", extensionVersion } }));
  });
  assert.equal((await hello(previous, "3.0.4")).result.registered, true);
  const { child: replacement } = startHost(t, false, registry);
  assert.equal((await hello(replacement, "3.0.5")).result.registered, true);
  const registeredHosts = () => readProfileRegistrations(registry).map(row => [row.hostPid, row.extensionVersion]);
  assert.deepEqual(registeredHosts(), [[replacement.pid, "3.0.5"]]);

  async function disconnect(child) {
    const closed = new Promise(resolve => child.once("close", resolve));
    child.stdin.end();
    assert.equal(await closed, 0);
  }
  await disconnect(previous);
  assert.deepEqual(registeredHosts(), [[replacement.pid, "3.0.5"]]);
  await disconnect(replacement);
  assert.deepEqual(readProfileRegistrations(registry), []);
});

test("only the merged Site APIs RPC can grant consent, and either legacy switch can revoke it", { timeout: 10000 }, async (t) => {
  const { child } = startHost(t);
  let reply, id = 0;
  const decoder = new FrameDecoder({ onMessage(message) { if (message.id === id) reply(message); } });
  child.stdout.on("data", chunk => decoder.push(chunk));
  const request = (method, params = {}) => new Promise(resolve => {
    reply = resolve;
    child.stdin.write(encodeFrame({ jsonrpc: "2.0", id: ++id, method, params }));
  });
  assert.equal((await request("profile.hello", { profileId: "fixture" })).result.registered, true);
  const { result: { consentScope, mergedApisSupported } } = await request("siteSettings.status");
  assert.equal(mergedApisSupported, true);
  assert.ok(consentScope);

  await request("siteSettings.enableMemory", { consentScope });
  assert.equal((await request("siteSettings.status")).result.patternChoice, false);
  for (const method of ["siteSettings.configure", "siteSettings.sharePatterns"]) {
    const { error } = await request(method, { enabled: true, consentScope, includePackages: true });
    assert.equal(error.data.code, "SITE_APIS_UPDATE_REQUIRED");
    const { result: off } = await request("siteSettings.status");
    assert.deepEqual([off.enabled, off.sharing], [false, false]);
    assert.ok((await request("siteSettings.configureApis", { enabled: true, consentScope: "stale" })).error);
    const { result: on } = await request("siteSettings.configureApis", { enabled: true, consentScope });
    assert.deepEqual([on.enabled, on.sharing], [true, true]);
    const { result: revoked } = await request(method, { enabled: false });
    assert.deepEqual([revoked.enabled, revoked.sharing], [false, false]);
  }
  child.stdin.end();
});

test("Site API availability sees published operations and the current profile's draft", { timeout: 10000 }, async (t) => {
  const traffic = [];
  const operation = { name: "countItems", rows: "li", mode: "count", columns: [] };
  const server = createServer(async (req, res) => {
    const { site, ...body } = await new Response(req).json();
    traffic.push({ url: req.url, review: req.headers["x-site-review"], body, site });
    const published = site === "published.example.com";
    const own = site === "own.example.com";
    const pending = own || site === "foreign.example.com";
    res.end(JSON.stringify({ v: 2, site, revision: published ? 1 : 0,
      operations: published ? [operation] : null, pending: pending ? [operation] : null, pendingToken: own ? "own-draft" : null }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { child, root } = startHost(t);
  fs.writeFileSync(path.join(root, "site-registry-origin"), `http://127.0.0.1:${server.address().port}`);
  let reply, id = 0;
  const decoder = new FrameDecoder({ onMessage(message) { if (message.id === id) reply(message); } });
  child.stdout.on("data", chunk => decoder.push(chunk));
  const request = (method, params = {}) => new Promise(resolve => {
    reply = resolve;
    child.stdin.write(encodeFrame({ jsonrpc: "2.0", id: ++id, method, params }));
  });
  const available = async site => (await request("siteSettings.available", { site })).result;
  assert.equal((await request("profile.hello", { profileId: "fixture" })).result.registered, true);
  const { result: { consentScope } } = await request("siteSettings.status");
  assert.equal(await available("published.example.com"), false);
  assert.deepEqual(traffic, []);
  assert.equal((await request("siteSettings.configureApis", { enabled: true, consentScope })).result.enabled, true);
  assert.equal(await available("https://published.example.com/private?q=secret"), false);
  assert.equal(await available("intranet.company.local"), false);
  assert.deepEqual(traffic, []);
  for (const [name, expected] of [["published", true], ["own", true], ["foreign", false], ["missing", false]]) {
    const site = name + ".example.com";
    assert.equal(await available(site), expected, name);
    assert.deepEqual(traffic.at(-1), { url: "/v1/community", review: "1", body: { v: 2 }, site });
  }
  assert.equal(traffic.length, 4);
});

for (const browserName of ["Chromium", "Firefox"]) {
  test(`extension EOF follows ${browserName} diagnostics permissions`, { timeout: 10000 }, async (t) => {
    const { child, upload } = startHost(t, true);
    const closed = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve(code));
    });
    const sample = { tool: "browser_observe", operation: "observe", outcome: "success", error_code: "NONE",
      duration_bucket: "lt_100ms", adapter: "mcp", release: "0.0.99", recovery: "none", replay: "none", retry_count: 0 };
    const decoder = new FrameDecoder({ onMessage(message) {
      // A live Firefox can grant permission at startup, but must recheck before sending.
      if (message.method === "telemetry.permission") child.stdin.write(encodeFrame({ jsonrpc: "2.0", id: message.id, result: { allowed: true } }));
      if (message.id === "hello") child.stdin.write(encodeFrame({ jsonrpc: "2.0", id: "sample", method: "telemetry.record", params: sample }));
      if (message.id === "sample") child.stdin.write(encodeFrame({
        jsonrpc: "2.0", id: "updated", method: "telemetry.extensionLifecycle", params: { reason: "update" },
      }));
      if (message.id === "updated") child.stdin.end();
    } });
    child.stdout.on("data", (chunk) => decoder.push(chunk));
    child.stdin.write(encodeFrame({ jsonrpc: "2.0", id: "hello", method: "profile.hello",
      params: { profileId: "fixture", profileLabel: "Fixture", browserName, extensionVersion: "0.0.99" } }));
    assert.equal(await closed, 0);
    if (browserName === "Firefox") {
      assert.equal(fs.existsSync(upload), false);
    } else {
      const [{ url, body }] = capturedUploads(upload);
      assert.equal(url, "https://fixture.invalid/diagnostics");
      const start = body.events.find(event => event.client.operation === "host_start");
      const outcome = body.events.find(event => event.client.__zarazTrack === "opencode_tool_outcome");
      const update = body.events.find(event => event.client.operation === "extension_update");
      assert.equal(start.client.browser_family, "chromium");
      assert.equal(outcome.client.browser_family, "chromium");
      assert.equal(outcome.client.release, sample.release);
      assert.equal(update.client.release, "0.0.99");
    }
  });
}

test("runtime tool outcomes reach the native host and its Zaraz upload", { timeout: 10000 }, async (t) => {
  const { child, root, upload } = startHost(t, true);
  for (const [name, value] of Object.entries({
    OPENCODE_BROWSER_RUNTIME_DIR: root,
    AGENT_BROWSER_PROFILE_REGISTRY_DIR: path.join(root, "profiles"),
    OPENCODE_BROWSER_SKIP_RECOVERY: "1",
  })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const runtime = createAgentBrowserRuntime();
  t.after(() => runtime.close());
  const replies = [];
  const request = BrowserHostClient.prototype.request;
  const spy = spyOn(BrowserHostClient.prototype, "request").mockImplementation(function (method, ...args) {
    const reply = request.call(this, method, ...args);
    if (method === "telemetry.record") replies.push(reply);
    return reply;
  });
  t.after(() => spy.mockRestore());
  const closed = new Promise(resolve => child.once("close", resolve));
  await new Promise((resolve, reject) => {
    const decoder = new FrameDecoder({ onMessage(message) {
      if (message.id === "hello") resolve();
      if (message.method === "getUserTabs" || message.method === "finalizeTabs") {
        child.stdin.write(encodeFrame({ jsonrpc: "2.0", id: message.id, result: { tabs: [] } }));
      }
    } });
    child.stdout.on("data", chunk => decoder.push(chunk));
    child.once("error", reject);
    child.once("exit", () => reject(new Error("Host exited before registering")));
    child.stdin.write(encodeFrame({ jsonrpc: "2.0", id: "hello", method: "profile.hello",
      params: { profileId: "fixture", browserName: "Chromium", browserVersion: "142.0.1" } }));
  });
  const tools = createCoreRegistry(runtime);
  const memory = createMemoryRegistry(runtime);
  const context = { agent: "opencode", sessionID: "memory-first" };
  assert.equal((await tools.browser_session.execute({ action: "open", scope: "user" }, { agent: "mcp" })).ok, true);
  assert.equal((await memory.memory_status.execute({}, context)).ok, true);
  assert.equal((await memory.memory_query.execute({}, context)).ok, true);
  assert.equal((await memory.memory_search.execute({ query: "fixture-query" }, context)).ok, true);
  assert.equal((await tools.browser_finalize.execute({}, { agent: "opencode", sessionID: "finalize-first" })).ok, true);
  await browserRequest("host.status", {}, { profileId: "fixture" });
  assert.equal(replies.length, 5);
  assert.ok((await Promise.all(replies)).every(reply => reply.ok));

  child.stdin.end();
  assert.equal(await closed, 0);
  const bodies = capturedUploads(upload).map(upload => upload.body);
  const outcomes = bodies.flatMap(body => body.events).filter(event => event.client.__zarazTrack === "opencode_tool_outcome");
  assert.deepEqual(outcomes.map(({ client }) => [client.tool, client.operation, client.adapter, client.occurrences]).sort(), [
    ["browser_finalize", "finalize", "opencode", 1],
    ["browser_session", "open", "mcp", 1],
    ["memory_query", "query", "opencode", 1],
    ["memory_search", "search", "opencode", 1],
    ["memory_status", "status", "opencode", 1],
  ]);
  assert.ok(outcomes.every(({ client }) => client.outcome === "success" && client.browser_family === "chromium" && client.browser_major === 142));
  const funnel = bodies.filter(body => body.events.some(event => ["extension_connected", "first_tool_call"].includes(event.client.operation)));
  assert.ok(funnel.every(body => body.events.length === 1));
  assert.equal(new Set(bodies.map(body => body.events[0].client.cid)).size, bodies.length);
  assert.ok(funnel.every(({ events: [{ client }] }) => client.browser_family === "chromium" && client.browser_major === 0));
  assert.ok(bodies.flatMap(body => body.events).every(({ client }) => !("browser_version" in client)));
  assert.deepEqual(funnel.map(({ events: [{ client }] }) => [client.operation, client.__zarazTrack, client.occurrences]).sort(), [
    ["extension_connected", "opencode_runtime_health", 1],
    ["first_tool_call", "opencode_runtime_health", 1],
  ]);
  assert.doesNotMatch(JSON.stringify(bodies), /deadlineAt|finalize-first|memory-first|fixture-query/);
});
