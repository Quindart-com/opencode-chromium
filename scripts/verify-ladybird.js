import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath,pathToFileURL } from "node:url";

const page = '<title>Ladybird fixture</title><h1>Form fixture</h1>' +
  '<label for="entry">Fixture text</label><input id="entry">' +
  '<button id="run">Show result</button><output id="result"></output>' +
  '<label id="file-label" for="file">Choose image</label><input id="file" type="file">' +
  '<script>document.querySelector("#run").addEventListener("click", event => {' +
  'document.querySelector("#result").textContent = document.querySelector("#entry").value + " | " + event.isTrusted;' +
  '});</script>';
if (process.argv.includes("--fixture")) {
  console.log(page);
  process.exit(0);
}
const driver = process.env.LADYBIRD_TEST_DRIVER;
if (!driver) throw new Error("Set LADYBIRD_TEST_DRIVER to the Ladybird WebDriver executable.");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-ladybird-test-"));
process.env.OPENCODE_BROWSER_RUNTIME_DIR = root;
process.env.AGENT_BROWSER_PROFILE_REGISTRY_DIR = path.join(root, "empty-profiles");
process.env.OPENCODE_BROWSER_MEMORY_DIR = path.join(root, "memory");
process.env.OPENCODE_BROWSER_MEMORY_EMBED = "0";
process.env.AGENT_BROWSER_PROVIDER_DIR = path.join(root, "providers");
const packageRoot = process.env.LADYBIRD_TEST_PACKAGE ?? fileURLToPath(new URL("..", import.meta.url));
const compiled = relative => pathToFileURL(path.join(packageRoot, "dist", relative)).href;
const { launchLadybird } = await import(compiled("browser/ladybird/driver.js"));
const { createCoreRegistry } = await import(compiled("core/registry.js"));
const { createAgentBrowserRuntime } = await import(compiled("core/runtime.js"));
const cli = (...args) => JSON.parse(execFileSync(process.execPath, [path.join(packageRoot, "dist/cli/index.js"), ...args], { encoding: "utf8" }));
const runtime = createAgentBrowserRuntime();
const tools = createCoreRegistry(runtime);
const sessionId = "ladybird-fixture";
const invoke = (name, args, session = sessionId) => tools[name].execute({ sessionId: session, ...args }, {});
async function ok(name, args, session) {
  const result = await invoke(name, args, session);
  assert.equal(result.ok, true, JSON.stringify({ ...result, result: undefined }));
  return result;
}
const server = http.createServer((request, response) => {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(request.url === "/next" ? "<title>Next fixture</title><h1>Next fixture</h1>" : page);
});

async function verifyForcedShutdown() {
  const stub = path.join(root, "stubborn-driver.mjs");
  fs.writeFileSync(stub, [
    "#!/usr/bin/env node",
    'import { createServer } from "node:http";',
    'process.on("SIGTERM", () => {});',
    'const server = createServer((_request, response) => response.end("running"));',
    'server.listen(0, "127.0.0.1", () => console.log("Listening on 127.0.0.1:" + server.address().port));',
    'setTimeout(() => process.exit(0), 12000).unref();',
    "",
  ].join("\n"), { mode: 0o700 });
  const managed = launchLadybird({ driver: stub });
  let endpoint;
  try {
    endpoint = await managed.endpoint();
    assert.equal(await (await fetch(endpoint)).text(), "running");
  } finally {
    await managed.close();
  }
  await assert.rejects(fetch(endpoint), "Forced shutdown must stop the driver as well as its supervisor");
}

try {
  const preview = cli("ladybird", "configure", "--driver", driver, "--dry-run");
  assert.equal(fs.existsSync(preview.configPath), false);
  assert.equal(cli("ladybird", "configure", "--driver", driver).driver, driver);
  const label = "QA Ladybird";
  cli("ladybird", "configure", "--label", label);
  const status = cli("ladybird", "status");
  assert.equal(status.driver, driver);
  assert.equal(status.profileLabel, label);
  assert.equal(status.available, true);
  assert.equal(status.capabilities.fileUploads, false);
  assert.equal(status.capabilities.personalTabHandoff, false);
  assert.equal(cli("diagnostics", "off").enabled, false);
  assert.equal(cli("diagnostics", "status").enabled, false);
  assert.equal(cli("providers", "configure", "--provider", "off").provider, "off");
  assert.equal(cli("providers", "status").ready, false);
  if (process.env.LADYBIRD_TEST_PACKAGE) {
    const { writeRuntimeManifest } = await import(compiled("cli/runtime-link.js"));
    writeRuntimeManifest(packageRoot, root);
    assert.equal(cli("updates", "off").enabled, false);
    assert.equal(cli("updates", "status").enabled, false);
    assert.equal(cli("updates", "on").enabled, true);
    assert.equal(cli("updates", "status").enabled, true);
  }
  cli("memory", "enable", "--json");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/";
  const opened = await ok("browser_session", { action: "open", profile: label });
  assert.equal(opened.result.experimental, true);
  assert.equal(opened.result.profileLabel, label);
  assert.equal((await runtime.memoryStatus({ sessionId })).result.enabled, true);
  cli("memory", "pause", "--json");
  assert.equal((await runtime.memoryStatus({ sessionId })).result.paused, true);
  cli("memory", "resume", "--json");
  assert.deepEqual(opened.result.tabs, []);
  const first = await ok("browser_session", { action: "new-tab" });
  const second = await ok("browser_session", { action: "new-tab" });
  const firstId = first.activeTabId;
  const secondId = second.activeTabId;
  assert.notEqual(firstId, secondId);
  const claim = await invoke("browser_session", { action: "claim-tab", tabId: firstId });
  const claimAndRun = await invoke("browser_run", {
    tab: { mode: "claim", tabId: firstId },
    steps: [{ action: "navigate", url }],
  });
  const release = await invoke("browser_session", { action: "release-tab", tabId: firstId });
  for (const result of [claim, claimAndRun, release]) {
    assert.equal(result.error?.code, "UNSUPPORTED_CAPABILITY");
  }
  await ok("browser_run", { tab: { tabId: firstId }, steps: [{ action: "navigate", url }] });
  const read = await ok("browser_observe", { mode: "read", tabId: firstId });
  const ref = Number(/\[(\d+)\] button Show result/.exec(read.result.view)?.[1]);
  assert.ok(ref > 0, read.result.view);
  await ok("browser_run", { tab: { tabId: firstId }, steps: [
    { action: "fill", target: { selector: "#entry" }, value: "Ladybird" },
    { action: "click", target: { ref } },
  ] });
  const value = await ok("browser_observe", { mode: "extract", tabId: firstId, target: { selector: "#result" } });
  assert.equal(value.result.text, "Ladybird | true");
  const blank = await ok("browser_observe", { mode: "read", tabId: secondId });
  assert.equal(blank.result.url, "about:blank");
  const png = await ok("browser_observe", { mode: "screenshot", delivery: "inline", tabId: firstId });
  assert.equal(png.result.mimeType, "image/png");
  assert.equal(Buffer.from(png.result.base64, "base64").subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  const found = await ok("browser_observe", { mode: "search", query: "Show result", tabId: firstId });
  assert.ok(found.result.results.some(item => item.selector === "#run"));
  const file = await invoke("browser_run", { tab: { tabId: firstId }, steps: [{ action: "click", target: { selector: "#file-label" } }] });
  assert.equal(file.results[0].error.code, "UNSUPPORTED_CAPABILITY");
  const foreign = await invoke("browser_observe", { mode: "read", tabId: firstId }, "other-session");
  assert.equal(foreign.error.code, "TAB_NOT_OWNED");
  await ok("browser_run", { tab: { tabId: firstId }, steps: [{ action: "reload" }] });
  const stale = await invoke("browser_run", { tab: { tabId: firstId }, steps: [{ action: "click", target: { ref } }] });
  assert.equal(stale.results[0].error.code, "STALE_TARGET");
  const rejected = await invoke("browser_finalize", { keep: [{ tabId: firstId, status: "handoff" }] });
  assert.equal(rejected.error.code, "UNSUPPORTED_CAPABILITY");
  const finalized = await ok("browser_finalize", {});
  assert.equal(finalized.result.closed, true);
  assert.deepEqual(finalized.result.tabs.map(tab => tab.id), [firstId, secondId]);
  const fresh = await ok("browser_session", { action: "open" });
  assert.deepEqual(fresh.result.tabs, []);
  await verifyForcedShutdown();
  const missing = path.join(root, "removed-WebDriver");
  fs.writeFileSync(preview.configPath, JSON.stringify({ driver: missing, profileLabel: label }));
  const unavailable = cli("ladybird", "status");
  assert.equal(unavailable.available, false);
  assert.ok(unavailable.instruction.includes(missing));
  assert.equal(cli("ladybird", "configure", "--driver", driver).profileLabel, label);
  console.log("Ladybird passed profile selection, tab isolation, navigation, read and reference input, lexical search, file-picker blocking, PNG capture, stale references, and finalization.");
} finally {
  await runtime.close();
  if (server.listening) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  fs.rmSync(root, { recursive: true, force: true });
}
