import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test as bunTest } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import { FrameDecoder, encodeFrame } from "../../src/shared/node-framing.ts";

const test = (name, options, run) => {
  if (typeof options === "function") { run = options; options = undefined; }
  return bunTest(name, options ?? {}, async () => {
  const cleanup = [];
  try { return await run({ after: callback => cleanup.push(callback) }); }
  finally { for (const callback of cleanup.reverse()) await callback(); }
  });
};

function startHost(t, capture = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "host-version-test-"));
  const host = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "native-host", "src", "runtime.ts");
  const upload = path.join(root, "upload.json");
  const preload = path.join(root, "fetch.js");
  if (capture) fs.writeFileSync(preload, `
    import fs from "node:fs";
    globalThis.fetch = async (url, init) => {
      fs.writeFileSync(${JSON.stringify(upload)}, JSON.stringify({ url, body: JSON.parse(init.body) }));
      return new Response(null, { status: 204 });
    };
  `);
  const child = spawn(process.execPath, capture ? ["--preload", preload, host] : [host], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { ...process.env, OPENCODE_BROWSER_RUNTIME_DIR: root, OPENCODE_BROWSER_TELEMETRY: "1", DO_NOT_TRACK: "0",
      OPENCODE_BROWSER_TELEMETRY_URL: capture ? "https://fixture.invalid/diagnostics" : "",
      OPENCODE_BROWSER_MEMORY_DIR: root, OPENCODE_BROWSER_MEMORY_EMBED: "0", AGENT_BROWSER_PROFILE_REGISTRY_DIR: path.join(root, "profiles"), AGENT_BROWSER_INSTANCE_IPC_PATH: process.platform === "win32" ? `\\\\.\\pipe\\opencode-browser-lifecycle-${process.pid}-${Date.now()}` : path.join(root, "host.sock") },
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
  return { child, upload };
}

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
      const { url, body } = JSON.parse(fs.readFileSync(upload, "utf8"));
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
