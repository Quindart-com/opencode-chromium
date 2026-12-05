import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { PassThrough } from "node:stream";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { createRuntimeUpdater, createIdleUpdateCheck, releaseVersion,validateRelease } from "../../src/control/update.ts";
import { activateRelease,rollbackRelease } from "../../src/control/activation.ts";
import { AUTOMATIC_UPDATE_QUIET_MS,createParticipant } from "../../src/control/leases.ts";
import { desiredRuntime } from "../../src/shared/runtime-config.ts";
import { resolveRuntime, activeRuntimeLeases, withRuntimeLock } from "../../src/control/state.ts";
import { RpcRelay } from "../../native-host/src/rpc-relay.ts";
import { FrameDecoder } from "../../src/shared/node-framing.ts";
import { installPublishedUpdate,publishedVersion } from "../../src/management/manual-update.ts";

function release(root, version) {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "opencode-chromium", version, runtimeControllerProtocol: 2,
    toolContractVersion: Number(version.split(".")[0]) >= 2 ? 2 : 1,browserContractVersion: 1,supportedBrowserContractVersions: [1] }));
  const build = path.join(root, "dist/build-manifest.json"); fs.mkdirSync(path.dirname(build), { recursive: true });
  fs.writeFileSync(build, JSON.stringify({ name: "opencode-chromium", version, sha256: "a".repeat(64) }));
  for (const file of ["dist/cli/index.js", "dist/adapters/mcp/server.js", "dist/adapters/opencode/index.js", "native-host/dist/runtime.js", "extension/manifest.json", "extension-firefox/manifest.json"]) {
    const target = path.join(root, file); fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.endsWith(".json") ? JSON.stringify({ version }) : "// fixture\n");
  }
  for (const file of ["browser-broker.js", "browser-compatibility.js", "controller.js", "jobs.js", "mcp-supervisor.js", "mcp-worker.js", "state.js", "leases.js", "update.js"]) {
    const target = path.join(root, "dist/control", file); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, "// fixture\n");
  }
}
function fixture(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-updates-")), root = path.join(dir, "initial");
  release(root, "1.9.2");
  const manifest = path.join(dir, "runtime.json");
  fs.writeFileSync(manifest, JSON.stringify({ root, version: "1.9.2", channel: "production", autoUpdate: true, preserved: "yes" }));
  let installs = 0;
  const updater = createRuntimeUpdater({ dir, online: () => true, syncGlobal: async () => true,
    install: async (stage, version) => { installs++; release(path.join(stage, "node_modules/opencode-chromium"), version); }, ...options });
  return { dir, root, manifest, updater, installs: () => installs, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
test("legacy state migrates to schema v2 and a validated release becomes desired without deleting the fallback", async () => {
  const f = fixture();
  try {
    await f.updater.tick("1.9.3");
    const activation = JSON.parse(fs.readFileSync(f.manifest));
    assert.equal(activation.schemaVersion, 2);
    assert.equal(desiredRuntime(activation).version, "1.9.3");
    assert.equal(activation.fallback.version, "1.9.2");
    assert.equal(activation.preserved, "yes");
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, "package.json"))).version, "1.9.2");
    assert.equal(f.updater.status().state, "ready");
  } finally { f.cleanup(); }
});
test("manual activation remains immediate and keeps busy existing connections pinned", async () => {
  const f = fixture();
  const lease = createParticipant(f.dir, "supervisor", "1.9.2", f.root, { contractVersion: 1, sessions: ["busy"], inFlight: 1, harness: "codex" });
  try {
    await f.updater.tick("1.9.3", { manual: true });
    const activation = JSON.parse(fs.readFileSync(f.manifest));
    assert.equal(desiredRuntime(activation).version, "1.9.3");
    assert.equal(lease.state.version, "1.9.2");
    assert.equal(f.updater.status().state, "draining");
    assert.equal(f.updater.status().blockerCount, 1);
  } finally { lease.close(); f.cleanup(); }
});

test("automatic discovery records a retry, survives a restart, and checks once across profiles", async () => {
  let clock = 1000, checks = 0;
  const metadata = async () => {
    checks++;
    if (checks === 1) throw new Error("private npm error");
    return { name: "opencode-chromium", version: "1.9.3" };
  };
  const f = fixture({ now: () => clock, metadata });
  try {
    await f.updater.checkForUpdates();
    const offline = f.updater.status().releaseCheck;
    assert.equal(offline.lastCheckAt, clock);
    assert.equal(offline.error, "release_unavailable");
    assert.ok(offline.nextCheckAt > clock);
    assert.equal(offline.lastSuccessfulCheckAt, undefined);
    assert.equal(f.installs(), 0);

    const restarted = createRuntimeUpdater({ dir: f.dir, now: () => clock, metadata, online: () => true, syncGlobal: async () => true,
      install: async (stage, version) => { release(path.join(stage, "node_modules/opencode-chromium"), version); } });
    await restarted.checkForUpdates();
    assert.equal(checks, 1);
    clock = offline.nextCheckAt;
    await Promise.all([restarted.checkForUpdates(), f.updater.checkForUpdates()]);
    assert.equal(checks, 2);
    const status = restarted.status();
    assert.equal(status.releaseCheck.lastSuccessfulCheckAt, clock);
    assert.equal(status.releaseCheck.latestVersion, "1.9.3");
    assert.equal(status.releaseCheck.error, undefined);
    assert.equal(status.installedVersion, "1.9.3");
    assert.equal(status.fallback.version, "1.9.2");
    assert.equal(status.state, "ready");
  } finally { f.cleanup(); }
});

test("automatic updates stage once and wait a full quiet window after the last request", async () => {
  let elapsed = 0, globalInstalls = 0;
  const now = () => Date.now() + elapsed;
  const f = fixture({ now, metadata: async () => ({ name: "opencode-chromium", version: "1.9.3" }),
    syncGlobal: async (_dir, { version }) => {
      assert.equal(version, "1.9.3");
      assert.equal(f.updater.status().installedVersion, version);
      globalInstalls++;
      return true;
    } });
  const lease = createParticipant(f.dir, "supervisor", "1.9.2", f.root);
  try {
    await lease.enter();
    await f.updater.checkForUpdates();
    assert.equal(f.updater.status().state, "staged");
    assert.equal(f.updater.status().stagedVersion, "1.9.3");
    assert.equal(f.updater.status().installedVersion, "1.9.2");
    assert.equal(f.installs(), 1);
    assert.equal(globalInstalls, 0);

    elapsed = 2 * AUTOMATIC_UPDATE_QUIET_MS;
    await f.updater.checkForUpdates();
    assert.equal(f.updater.status().installedVersion, "1.9.2");
    assert.equal(lease.state.version, "1.9.2");
    lease.leave();

    elapsed = AUTOMATIC_UPDATE_QUIET_MS / 2;
    await f.updater.checkForUpdates();
    await lease.enter();
    lease.leave();
    lease.close();
    await f.updater.checkForUpdates();
    assert.equal(f.updater.status().installedVersion, "1.9.2");

    elapsed = AUTOMATIC_UPDATE_QUIET_MS;
    await f.updater.checkForUpdates();
    await f.updater.checkForUpdates();
    assert.equal(f.updater.status().installedVersion, "1.9.3");
    assert.equal(f.installs(), 1);
    assert.equal(globalInstalls, 1);
  } finally { lease.close(); f.cleanup(); }
});

test("a request admitted during the atomic commit waits for publication", async () => {
  let admitted;
  const f = fixture({ activate: (dir, next, options) => activateRelease(dir, next, {
    ...options, preparing: () => {
      admitted = lease.enter().then(() => {
        assert.equal(f.updater.status().installedVersion, "1.9.3");
        assert.equal(lease.state.version, "1.9.2");
        lease.leave();
      });
      assert.equal(f.updater.status().installedVersion, "1.9.2");
      options.preparing();
    },
  }) });
  const lease = createParticipant(f.dir, "supervisor", "1.9.2", f.root);
  try {
    await f.updater.tick("1.9.3");
    assert.ok(admitted);
    await admitted;
  } finally { lease.close(); f.cleanup(); }
});

test("offline and development configurations do not make automatic network requests", async () => {
  let online = false, checks = 0;
  const f = fixture({ online: () => online, metadata: async () => { checks++; return { name: "opencode-chromium", version: "1.9.3" }; } });
  try {
    await f.updater.checkForUpdates();
    await f.updater.tick("1.9.3");
    assert.equal(checks, 0);
    assert.equal(f.installs(), 0);
    const current = JSON.parse(fs.readFileSync(f.manifest));
    fs.writeFileSync(f.manifest, JSON.stringify({ ...current, followBranch: true }));
    online = true;
    await f.updater.checkForUpdates();
    await f.updater.tick("1.9.3");
    assert.equal(checks, 0);
    assert.equal(f.installs(), 0);
    assert.equal(f.updater.status().installedVersion, "1.9.2");
  } finally { f.cleanup(); }
});

test("automatic discovery respects opt-out before the npm request and before activation", async () => {
  let checks = 0, inProgress, resolveMetadata;
  const started = new Promise(resolve => { inProgress = resolve; });
  const f = fixture({ metadata: () => {
    checks++;
    inProgress();
    return new Promise(resolve => { resolveMetadata = resolve; });
  } });
  try {
    await f.updater.configure(false);
    await f.updater.checkForUpdates();
    assert.equal(checks, 0);
    await f.updater.configure(true);
    const pending = f.updater.checkForUpdates();
    await started;
    await f.updater.configure(false);
    resolveMetadata({ name: "opencode-chromium", version: "1.9.3" });
    await pending;
    assert.equal(f.installs(), 0);
    assert.equal(f.updater.status().installedVersion, "1.9.2");
  } finally { f.cleanup(); }
});

test("major releases require one explicit approval before blue-green activation", async () => {
  const f = fixture();
  try {
    await f.updater.tick("2.0.0");
    assert.equal(f.updater.status().state, "approval_required");
    assert.equal(desiredRuntime(JSON.parse(fs.readFileSync(f.manifest))).version, "1.9.2");
    await f.updater.tick("2.0.0", { approvedMajor: true });
    const activation = JSON.parse(fs.readFileSync(f.manifest));
    assert.equal(desiredRuntime(activation).version, "2.0.0");
    assert.equal(activation.approvedMajor, 2);
  } finally { f.cleanup(); }
});

test("the shell update waits for major approval before changing the global CLI or reporting success", async () => {
  const f = fixture();
  const changes = [];
  const options = {
    updater: f.updater,
    latest: async () => "2.0.0",
    globalInstall: async version => { changes.push(`global:${version}`); },
    refreshSetup: async () => { changes.push("setup"); },
    refreshMarketplace: async () => { changes.push("marketplace"); return null; },
  };
  try {
    assert.deepEqual(await installPublishedUpdate(f.dir, options), { ok: false, code: "approval_required", version: "2.0.0" });
    assert.deepEqual(changes, []);
    assert.equal(f.installs(), 0);
    assert.equal(f.updater.status().installedVersion, "1.9.2");

    assert.deepEqual(await installPublishedUpdate(f.dir, { ...options, approvedMajor: true }),
      { ok: true, code: "updated", version: "2.0.0", marketplace: null });
    assert.equal(f.installs(), 1);
    assert.equal(f.updater.status().installedVersion, "2.0.0");
    assert.deepEqual(changes, ["global:2.0.0", "setup", "marketplace"]);
  } finally { f.cleanup(); }
});

test("release validation preserves one Web Store compatibility generation", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-browser-contract-"));
  try {
    release(dir, "2.0.0");
    validateRelease(dir, "2.0.0");
    const packageFile = path.join(dir, "package.json"), pkg = JSON.parse(fs.readFileSync(packageFile, "utf8"));
    fs.writeFileSync(packageFile, JSON.stringify({ ...pkg,browserContractVersion: 2,supportedBrowserContractVersions: [2] }));
    assert.throws(() => validateRelease(dir, "2.0.0"), /browser compatibility contract/);
    fs.writeFileSync(packageFile, JSON.stringify({ ...pkg,browserContractVersion: 2,supportedBrowserContractVersions: [1,2] }));
    validateRelease(dir, "2.0.0");
    fs.rmSync(path.join(dir, "dist/control/browser-compatibility.js"));
    assert.throws(() => validateRelease(dir, "2.0.0"), /Incomplete runtime controller/);
  } finally { fs.rmSync(dir, { recursive: true,force: true }); }
});

test("release validation detects changed bytes in a published build", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-integrity-"));
  try {
    release(dir, "1.9.3");
    const dist = path.join(dir, "dist"), manifest = path.join(dist, "build-manifest.json");
    const files = fs.readdirSync(dist, { recursive: true }).map(String).map(file => file.replaceAll(path.sep, "/"))
      .filter(file => file !== "build-manifest.json" && fs.statSync(path.join(dist, file)).isFile()).sort();
    const hash = createHash("sha256");
    for (const file of files) hash.update(file).update(fs.readFileSync(path.join(dist, file)));
    fs.writeFileSync(manifest, JSON.stringify({ name: "opencode-chromium", version: "1.9.3", files: files.length, sha256: hash.digest("hex") }));
    validateRelease(dir, "1.9.3");
    fs.appendFileSync(path.join(dist, "cli/index.js"), "// changed\n");
    assert.throws(() => validateRelease(dir, "1.9.3"), /checksum mismatch/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("rollback assigns fallback as desired and drains through the same path", async () => {
  const f = fixture();
  try {
    await f.updater.tick("1.9.3");
    const result = await rollbackRelease(f.dir);
    assert.equal(result.code, "rollback_started");
    const activation = JSON.parse(fs.readFileSync(f.manifest));
    assert.equal(desiredRuntime(activation).version, "1.9.2");
    assert.equal(activation.fallback.version, "1.9.3");
    await f.updater.tick("1.9.3");
    assert.equal(f.updater.status().installedVersion, "1.9.2");
    await f.updater.tick("1.9.4");
    assert.equal(f.updater.status().installedVersion, "1.9.4");
  } finally { f.cleanup(); }
});

test("concurrent updaters install once and corrupt downloads never change desired", async () => {
  const f = fixture(); let installs = 0;
  try {
    const install = async (stage, version) => { installs++; await new Promise(resolve => setTimeout(resolve, 30)); release(path.join(stage, "node_modules/opencode-chromium"), version); };
    const options = { dir: f.dir, online: () => true, syncGlobal: async () => true, install };
    await Promise.all([createRuntimeUpdater(options).tick("1.9.3"), createRuntimeUpdater(options).tick("1.9.3")]);
    assert.equal(installs, 1);
    const broken = createRuntimeUpdater({ ...options, install: async () => { throw new Error("registry unavailable"); } });
    await broken.tick("1.9.4");
    assert.equal(broken.status().state, "retry");
    assert.equal(broken.status().failurePhase, "install");
    assert.equal(desiredRuntime(JSON.parse(fs.readFileSync(f.manifest))).version, "1.9.3");
    assert.ok(!JSON.stringify(broken.status()).includes("registry unavailable"));
  } finally { f.cleanup(); }
});

test("a failed stage is removed and another updater observes the same download backoff", async () => {
  let clock = 100, attempts = 0;
  const f = fixture();
  const options = { dir: f.dir, online: () => true, syncGlobal: async () => true, now: () => clock,
    install: async (stage, version) => {
      attempts++;
      release(path.join(stage, "node_modules/opencode-chromium"), attempts === 1 ? "1.9.99" : version);
    } };
  const updater = createRuntimeUpdater(options), restarted = createRuntimeUpdater(options);
  try {
    await updater.tick("1.9.3");
    const { retryAt, installedVersion, stagedVersion, failurePhase } = updater.status();
    assert.equal(installedVersion, "1.9.2");
    assert.equal(stagedVersion, null);
    assert.equal(failurePhase, "validation");
    assert.ok(retryAt > clock);
    assert.equal(fs.readdirSync(f.dir).some(name => name.startsWith("update-stage-")), false);
    assert.equal(fs.existsSync(path.join(f.dir, "releases/1.9.3")), false);
    await Promise.all([updater.tick("1.9.3"), restarted.tick("1.9.3")]);
    assert.equal(attempts, 1);
    clock = retryAt;
    await restarted.tick("1.9.3");
    assert.equal(attempts, 2);
    assert.equal(updater.status().installedVersion, "1.9.3");
  } finally { f.cleanup(); }
});

test("a failed activation leaves the current runtime working and retains the validated stage", async () => {
  let clock = 100;
  const f = fixture({ now: () => clock, activate: async () => { throw new Error("failed activation"); } });
  try {
    await f.updater.tick("1.9.3");
    const { retryAt, installedVersion, stagedVersion, failurePhase } = f.updater.status();
    assert.equal(installedVersion, "1.9.2");
    assert.equal(stagedVersion, "1.9.3");
    assert.equal(failurePhase, "activation");
    clock = retryAt;
    const updater = createRuntimeUpdater({ dir: f.dir, now: () => clock, online: () => true, syncGlobal: async () => true,
      install: async () => assert.fail("A validated stage should be reused") });
    await updater.tick("1.9.3");
    assert.equal(updater.status().installedVersion, "1.9.3");
  } finally { f.cleanup(); }
});

test("global CLI retries survive restart without downloading or rolling back the active runtime", async () => {
  let clock = 100, attempts = 0;
  const syncGlobal = async () => {
    attempts++;
    if (attempts === 1) throw new Error("global manager temporarily unavailable");
    return true;
  };
  const f = fixture({ now: () => clock, syncGlobal });
  const other = createRuntimeUpdater({ dir: f.dir, online: () => true, now: () => clock, syncGlobal,
    install: async () => assert.fail("The CLI should reuse the installed release") });
  try {
    await f.updater.tick("1.9.3");
    assert.equal(f.updater.status().installedVersion, "1.9.3");
    assert.equal(f.updater.status().globalUpdateFailed, true);
    await other.tick("1.9.3");
    assert.equal(attempts, 1);
    clock = JSON.parse(fs.readFileSync(path.join(f.dir, "global-update.json"))).retryAt;
    await other.tick("1.9.3");
    assert.equal(attempts, 2);
    assert.equal(other.status().globalUpdateFailed, false);
    assert.equal(f.installs(), 1);
  } finally { f.cleanup(); }
});

test("manual installation accepts only a stable version of the official package", async () => {
  await assert.rejects(publishedVersion(async () => ({ name: "another-package", version: "1.9.3" })));
  await assert.rejects(publishedVersion(async () => ({ name: "opencode-chromium", version: "1.9.4-dev.1" })));
  assert.equal(await publishedVersion(async () => ({ name: "opencode-chromium", version: "1.9.4" })), "1.9.4");
});
test("startup takes a lease under the activation lock; exited-process leases are reaped", async () => {
  const f = fixture();
  try {
    const module = pathToFileURL(path.resolve("src/control/state.ts")).href;
    const child = promisify(execFile);
    await withRuntimeLock(f.dir, async () => {
      const marker = path.join(f.dir, "child-started");
      const pending = child(process.execPath, ["--input-type=module", "-e", `import fs from 'node:fs'; import {resolveRuntime} from ${JSON.stringify(module)}; fs.writeFileSync(${JSON.stringify(marker)},'ready'); await resolveRuntime(${JSON.stringify(f.dir)});`], { windowsHide: true });
      const deadline = Date.now() + 3000;
      while (!fs.existsSync(marker)) { if (Date.now() >= deadline) throw new Error("Child did not start"); await new Promise(resolve => setTimeout(resolve, 20)); }
      // The child cannot create its lease until the parent releases the gate.
      assert.equal(activeRuntimeLeases(f.dir), 0);
      f.pending = pending;
    });
    await f.pending; assert.equal(activeRuntimeLeases(f.dir), 0);
  } finally { f.cleanup(); }
});
test("agent clients cannot configure runtime updates and self-checks count all real connections", async () => {
  let called = false; const messages = [];
  const relay = new RpcRelay({ state: {}, extensionWriter: async () => {}, localHandler: () => { called = true; } });
  const socket = new PassThrough(), decoder = new FrameDecoder({ onMessage: value => messages.push(value) });
  socket.on("data", chunk => decoder.push(chunk)); relay.addClient(socket);
  assert.equal(relay.activity(false).clients, 1); assert.equal(relay.activity().clients, 0);
  await relay.handleClientMessage(socket, { jsonrpc: "2.0", id: 1, method: "runtime.updateConfigure", params: { enabled: true } });
  assert.equal(called, false); assert.equal(messages[0].error.code, -32000);
  socket.destroy();
});
test("host retirement waits for quiet time and rechecks new activity after the extension replies", async () => {
  let clock = 0, active = false, panelIdle = false, retirements = 0, ticks = 0;
  const updater = { status: () => ({ enabled: true, installedVersion: "1.9.3" }), tick: async () => { ticks++; } };
  const check = createIdleUpdateCheck({ updater, nativeVersion: "1.9.2", target: () => "1.9.3", active: () => active,
    canReconnect: async () => { if (panelIdle) active = true; return panelIdle; }, retire: () => { retirements++; }, now: () => clock });
  await check(); assert.equal(ticks, 1);
  clock = 61000; active = true; await check(); active = false;
  clock = 90000; await check(); assert.equal(ticks, 3);
  clock = 122000; await check(); assert.equal(ticks, 4); assert.equal(retirements, 0);
  panelIdle = true; await check(); assert.equal(retirements, 0);
  const ready = createIdleUpdateCheck({ updater, nativeVersion: "1.9.2", target: () => "1.9.3", active: () => false,
    canReconnect: async () => true, retire: () => { retirements++; }, now: () => clock });
  clock += 61000; await ready(); assert.equal(retirements, 1);
});
test("idle probes never create an unknown-client version warning", async () => {
  const broadcasts = [], socket = new PassThrough();
  const relay = new RpcRelay({ state: {}, extensionWriter: async value => broadcasts.push(value), localHandler: async () => ({ clients: 0, pending: 0 }) });
  relay.addClient(socket);
  await relay.handleClientMessage(socket, { jsonrpc: "2.0", id: 1, method: "runtime.activity", params: {} });
  assert.equal(broadcasts.length, 0); socket.destroy();
});

test.each([false, true])("a native browser request keeps its admission until the extension finishes (client closed: %s)", async clientClosed => {
  const f = fixture();
  const participant = createParticipant(f.dir, "host", "1.9.2", f.root);
  const socket = new PassThrough(), forwarded = [];
  const relay = new RpcRelay({ state: {}, extensionWriter: async message => forwarded.push(message),
    admit: async () => { await participant.enter(); return participant.leave; } });
  try {
    relay.addClient(socket);
    await relay.handleClientMessage(socket, { jsonrpc: "2.0", id: 5, method: "getTab", params: {} });
    if (clientClosed) {
      const closed = once(socket, "close");
      socket.destroy();
      await closed;
    }
    assert.equal(participant.state.inFlight, 1);
    assert.equal(relay.activity().pending, 1);
    await f.updater.tick("1.9.3");
    assert.equal(f.updater.status().installedVersion, "1.9.2");
    const request = forwarded.find(message => message.method === "getTab");
    await relay.handleExtensionMessage({ jsonrpc: "2.0", id: request.id, result: { done: true } });
    assert.equal(participant.state.inFlight, 0);
    assert.equal(relay.activity().pending, 0);
  } finally { relay.shutdown(); participant.close(); f.cleanup(); }
});

test("an unanswered request releases its admission after the client closes and the relay times out", async () => {
  const socket = new PassThrough();
  const { promise: released, resolve: leave } = Promise.withResolvers();
  const relay = new RpcRelay({ state: {}, extensionWriter() {}, admit: async () => leave });
  try {
    relay.addClient(socket);
    await relay.handleClientMessage(socket, { jsonrpc: "2.0", id: 5, method: "getTab", params: { deadlineAt: Date.now() - 5000 } });
    const closed = once(socket, "close");
    socket.destroy();
    await closed;
    await released;
    assert.equal(relay.activity().pending, 0);
  } finally { relay.shutdown(); }
});

test("routine no-update ticks do not scan participant files; explicit status still reports them", async () => {
  const f = fixture();
  const original = fs.readdirSync;
  let scans = 0;
  fs.readdirSync = function (directory, ...args) {
    if (String(directory) === path.join(f.dir, "participants")) scans++;
    return original.call(this, directory, ...args);
  };
  try {
    fs.mkdirSync(path.join(f.dir, "participants"));
    const check = createIdleUpdateCheck({ updater: f.updater, nativeVersion: "1.9.2", target: () => "1.9.2", active: () => false,
      canReconnect: async () => assert.fail("Matching versions must not reconnect"), retire: () => assert.fail("Must not retire"), quietMs: 0 });
    f.updater.schedule("1.9.2");
    await f.updater.tick("1.9.2"); await check(); await check();
    assert.equal(scans, 0);
    assert.equal(f.updater.status().blockerCount, 0);
    assert.equal(scans, 1);
  } finally { fs.readdirSync = original; f.cleanup(); }
});
