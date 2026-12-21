import { routeFailureReply } from "../../src/control/browser-broker.ts";
import { spawn } from "node:child_process";
import { EventEmitter,once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { expect,test } from "bun:test";
import { activateRelease } from "../../src/control/activation.ts";
import { AUTOMATIC_UPDATE_QUIET_MS,createParticipant,participants } from "../../src/control/leases.ts";
import type { ConnectionSnapshot } from "../../src/shared/connections.ts";
import { FrameDecoder,writeFrame } from "../../src/shared/node-framing.ts";

function startBroker(entry: string, dir: string, responseTimeoutMs = 4000) {
  const child = spawn(process.execPath, [entry,dir], { stdio: ["pipe","pipe","inherit"], windowsHide: true });
  const events = new EventEmitter();
  const decoder = new FrameDecoder({ onMessage: value => events.emit(`reply:${(value as { id?: number }).id}`, value) });
  child.stdout.on("data", chunk => decoder.push(chunk));
  return {
    child,
    async request(id: number, method: string, params?: Record<string, unknown>) {
      const response = once(events, `reply:${id}`, { signal: AbortSignal.timeout(responseTimeoutMs) });
      await writeFrame(child.stdin, { jsonrpc: "2.0", id, method, params });
      return (await response)[0];
    },
  };
}

async function waitForLease(dir: string, ready: (rows: ReturnType<typeof participants>) => boolean) {
  const deadline = AbortSignal.timeout(4000);
  while (!ready(participants(dir))) await setTimeout(10, undefined, { signal: deadline });
}

test.each([[false], [true]])("a browser profile adopts the desired release on a new port (automatic: %s)", async automatic => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-broker-upgrade-"));
  const previous = { root: path.join(dir, "previous"), version: "2.0.3" };
  const next = { root: path.join(dir, "next"), version: "2.0.5" };
  const entry = path.join(dir, "broker.ts");
  const broker = new URL("../../src/control/browser-broker.ts", import.meta.url).href;
  const framing = new URL("../../src/shared/node-framing.ts", import.meta.url).href;
  const children: ReturnType<typeof startBroker>["child"][] = [];
  try {
    fs.writeFileSync(entry, `
      import { runBrowserBroker } from ${JSON.stringify(broker)};
      // Run the broker's maintenance callback on a shorter interval in this child.
      const schedule = globalThis.setInterval;
      globalThis.setInterval = (callback, ms, ...args) => schedule(callback, ms === 5000 ? 25 : ms, ...args);
      await runBrowserBroker(process.argv[2]);
    `);
    for (const { root,version } of [previous,next]) {
      const runtime = path.join(root, "native-host", "dist");
      fs.mkdirSync(runtime, { recursive: true });
      fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
      fs.writeFileSync(path.join(runtime, "runtime.js"), `
        import { FrameDecoder,writeFrame } from ${JSON.stringify(framing)};
        const decoder = new FrameDecoder({ onMessage({ id,method }) {
          const result = method === "runtime.activity" ? { extensionIdle: true } : { nativeHostVersion: ${JSON.stringify(version)} };
          void writeFrame(process.stdout, { jsonrpc: "2.0", id, result });
        } });
        process.stdin.on("data", chunk => decoder.push(chunk));
      `);
    }
    fs.writeFileSync(path.join(dir, "runtime.json"), JSON.stringify(previous));
    fs.writeFileSync(path.join(dir, "update-check.json"), JSON.stringify({ nextCheckAt: Date.now() + 60000 }));

    const original = startBroker(entry, dir);
    children.push(original.child);
    expect(await original.request(1, "profile.hello", { browserContractVersion: 1 })).toMatchObject({ result: { nativeHostVersion: previous.version } });
    await waitForLease(dir, rows => rows.some(row => row.harness === "browser") && rows.every(row => row.inFlight === 0));
    const originalClosed = once(original.child, "close", { signal: AbortSignal.timeout(8000) });
    void originalClosed.catch(() => {});
    expect(await activateRelease(dir, next, { automatic, now: () => Date.now() + AUTOMATIC_UPDATE_QUIET_MS })).toBe(true);
    if (automatic) {
      await waitForLease(dir, rows => rows.some(row => row.harness === "browser" && row.draining && row.desiredVersion === next.version));
      expect(await original.request(2, "ping")).toMatchObject({ result: { nativeHostVersion: previous.version } });
      expect(await original.request(3, "profile.hello", { browserContractVersion: 1 })).toMatchObject({ result: { nativeHostVersion: previous.version } });
      original.child.stdin.end();
    }
    expect(await originalClosed).toEqual([0,null]);

    const replacement = startBroker(entry, dir);
    children.push(replacement.child);
    expect(await replacement.request(1, "profile.hello", { browserContractVersion: 1 })).toMatchObject({ result: { nativeHostVersion: next.version } });
    const closed = once(replacement.child, "close", { signal: AbortSignal.timeout(4000) });
    replacement.child.stdin.end();
    expect(await closed).toEqual([0,null]);
  } finally {
    await Promise.all(children.filter(child => child.exitCode === null && child.signalCode === null).map(async child => {
      const closed = once(child, "close");
      child.kill();
      await closed;
    }));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}, 15000);

test("the broker forwards idle harness disconnects without counting connection controls as browser work", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-broker-disconnect-"));
  const runtime = path.join(dir, "native-host", "dist");
  const entry = path.join(dir, "broker.ts"), version = "2.0.3";
  const broker = new URL("../../src/control/browser-broker.ts", import.meta.url).href;
  const framing = new URL("../../src/shared/node-framing.ts", import.meta.url).href;
  const leases = new URL("../../src/control/leases.ts", import.meta.url).href;
  const relay = new URL("../../native-host/src/rpc-relay.ts", import.meta.url).href;
  let browser: ReturnType<typeof startBroker> | undefined;
  let work: ReturnType<typeof createParticipant> | undefined;
  try {
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
    fs.writeFileSync(path.join(dir, "runtime.json"), JSON.stringify({ root: dir, version }));
    fs.writeFileSync(entry, `import { runBrowserBroker } from ${JSON.stringify(broker)}; await runBrowserBroker(process.argv[2]);`);
    fs.writeFileSync(path.join(runtime, "runtime.js"), `
      import { PassThrough } from "node:stream";
      import { FrameDecoder,writeFrame } from ${JSON.stringify(framing)};
      import { participantActive,participantBusy,participants } from ${JSON.stringify(leases)};
      import { RpcRelay } from ${JSON.stringify(relay)};
      const relay = new RpcRelay({
        state: { startedAt: "fixture", profile: null, nativeHostVersion: ${JSON.stringify(version)} },
        extensionWriter: value => writeFrame(process.stdout, value),
        canDisconnect: () => !participants(process.env.OPENCODE_BROWSER_RUNTIME_DIR).some(row => participantActive(row) && participantBusy(row)),
      });
      const socket = new PassThrough();
      relay.addClient(socket);
      await relay.handleClientMessage(socket, { id: 1, method: "host.status", clientInfo: { harness: "sdk", transport: "sdk", pid: process.pid } });
      const decoder = new FrameDecoder({ onMessage: value => { void relay.handleExtensionMessage(value); } });
      process.stdin.on("data", chunk => decoder.push(chunk));
    `);
    browser = startBroker(entry, dir, 8000);
    const listed = await browser.request(1, "connections.list") as { result: ConnectionSnapshot };
    const id = listed.result.clients[0]!.id;

    work = createParticipant(dir, "runtime", version);
    await work.enter();
    expect(await browser.request(2, "connections.disconnect", { id })).toMatchObject({ error: { message: expect.stringContaining("still running") } });
    work.leave();
    work.close();

    expect(await browser.request(3, "connections.disconnect", { id })).toMatchObject({ result: { clients: [] } });
    const brokerLease = participants(dir).find(row => row.harness === "browser");
    expect(brokerLease).toMatchObject({ inFlight: 0 });
    expect(brokerLease?.activityAt).toBeUndefined();
  } finally {
    work?.close();
    if (browser) {
      const closed = once(browser.child, "close", { signal: AbortSignal.timeout(4000) });
      browser.child.stdin.end();
      await closed;
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}, 15000);

test("a failed request gets a retryable error instead of shutting the broker down", () => {
  const restarting = Object.assign(new Error("Browser worker is restarting"), { code: "worker_restarting" });
  expect(routeFailureReply({ jsonrpc: "2.0", id: 7, method: "ping" }, restarting)).toEqual({ jsonrpc: "2.0", id: 7,
    error: { code: -32000, message: "Browser worker is restarting", data: { code: "worker_restarting", retryable: true, uncertain: false } } });
  const other = routeFailureReply({ id: "a", method: "tabs.list" }, new Error("boom")) as { error: { data: { code: string } } };
  expect(other.error.data.code).toBe("route_failed");
});

test("notifications and responses never get an error reply", () => {
  const error = new Error("x");
  expect(routeFailureReply({ method: "event" }, error)).toBeNull();
  expect(routeFailureReply({ id: 1, result: {} }, error)).toBeNull();
  expect(routeFailureReply(null, error)).toBeNull();
});
