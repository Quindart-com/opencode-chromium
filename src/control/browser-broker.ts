import { spawn,type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isFile } from "../shared/node-files.ts";
import { FrameDecoder,writeFrame } from "../shared/node-framing.ts";
import { LEGACY_BROWSER_CONTRACT_VERSION,PRODUCT } from "../shared/product.ts";
import { desiredRuntime,type RuntimeRelease } from "../shared/runtime-config.ts";
import { record } from "../shared/values.ts";
import { controlToken } from "./auth.ts";
import { browserCompatibilityStatus,browserContractFromHello,selectBrowserRelease } from "./browser-compatibility.ts";
import { createController } from "./controller.ts";
import { createParticipant } from "./leases.ts";
import { reconcileRuntimeState } from "./reconcile.ts";
import { parseRuntimeActivation } from "./state.ts";
import { networkAvailable } from "./update.ts";

type RpcId = string | number;
type RpcMessage = { jsonrpc?: string; id?: RpcId; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };

/**
 * A routing failure affects one request, not the connection. Requests (id and
 * method) get a retryable JSON-RPC error; notifications and responses get none.
 */
export function routeFailureReply(value: unknown, error: unknown) {
  const message = record(value) as RpcMessage;
  if (message.id === undefined || typeof message.method !== "string") return null;
  const code = record(error).code === "worker_restarting" ? "worker_restarting" : "route_failed";
  return { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error), data: { code, retryable: true, uncertain: false } } };
}

export async function runBrowserBroker(dir: string) {
  let online = true;
  const controller = createController({ dir, online: () => online && networkAvailable() });
  const reconciliationToken = controlToken(dir);
  const activation = () => parseRuntimeActivation(JSON.parse(fs.readFileSync(path.join(dir, "runtime.json"), "utf8")) as unknown);
  let extensionContractVersion = LEGACY_BROWSER_CONTRACT_VERSION;
  const selected = (contractVersion = extensionContractVersion, state = activation()): RuntimeRelease => {
    const release = selectBrowserRelease(state, contractVersion);
    if (release) return release;
    throw Object.assign(new Error(`No installed runtime supports browser contract ${contractVersion}`), { code: "extension_upgrade_required" });
  };
  let release = selected(), child: ChildProcessWithoutNullStreams | null = null, closing = false, swapping = false, maintenanceRunning = false, extensionVersion: string | null = null, lastMaintenanceAt = 0;
  let profileConnected = false;
  const extensionRequests = new Set<RpcId>(), childRequests = new Set<RpcId>(), profileHelloRequests = new Set<RpcId>();
  const tracked = new Set<RpcId>();
  const probes = new Map<string, { resolve(value: Record<string, unknown> | null): void; timer: ReturnType<typeof setTimeout> }>();
  const lease = createParticipant(dir, "host", release.version, release.root, { contractVersion: release.contractVersion, harness: "browser" });

  const sendExtension = (message: unknown) => writeFrame(process.stdout, message);
  const sendChild = (message: unknown) => {
    if (!child?.stdin.writable) throw Object.assign(new Error("Browser worker is restarting"), { code: "worker_restarting" });
    return writeFrame(child.stdin, message);
  };
  const compatibility = () => browserCompatibilityStatus(activation(), release, extensionContractVersion);
  const finishRequest = (id: RpcId) => { if (tracked.delete(id)) lease.leave(); };

  function failForwarded(message = "Browser worker restarted; retry the request") {
    for (const id of extensionRequests) {
      void sendExtension({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32000,
          message,
          data: { code: "worker_restarted", retryable: true, uncertain: false },
        },
      });
    }
    extensionRequests.clear(); childRequests.clear(); profileHelloRequests.clear();
    for (const id of tracked) finishRequest(id);
  }

  function startWorker(next = selected()) {
    release = next;
    const desired = desiredRuntime(activation());
    const entry = path.join(release.root, "native-host", "dist", "runtime.js");
    if (!isFile(entry)) throw new Error("Desired browser worker is incomplete");
    const worker = spawn(process.execPath, [entry], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: { ...process.env, [PRODUCT.runtimeEnvironment]: dir } });
    child = worker;
    lease.publish({ root: release.root,version: release.version,contractVersion: release.contractVersion,
      desiredVersion: desired.version,draining: desired.root !== release.root });
    const output = new FrameDecoder({ onMessage: value => {
      if (closing) return;
      const message = record(value) as RpcMessage;
      if (typeof message.id === "string" && probes.has(message.id) && !message.method) {
        const probe = probes.get(message.id)!; probes.delete(message.id); clearTimeout(probe.timer); probe.resolve(record(message.result)); return;
      }
      if (message.method === "host.versions") value = { ...message,params: { ...record(message.params),browserCompatibility: compatibility() } };
      const profileHello = message.id !== undefined && !message.method && profileHelloRequests.delete(message.id);
      if (profileHello && !message.error) {
        profileConnected = true;
        value = { ...message,result: { ...record(message.result),reconciliationToken,browserCompatibility: compatibility() } };
      }
      if (message.id !== undefined && !message.method) extensionRequests.delete(message.id);
      if (message.id !== undefined && message.method) childRequests.add(message.id);
      void sendExtension(value).catch(() => fatal()).finally(() => {
        if (message.id !== undefined && !message.method) finishRequest(message.id);
      });
    } });
    worker.stdout.on("data", chunk => { try { output.push(chunk); } catch { worker.kill(); } });
    worker.stderr.on("data", chunk => process.stderr.write(chunk));
    worker.once("error", error => process.stderr.write(`[controller] browser worker failed: ${error.message}\n`));
    worker.once("exit", () => {
      if (child !== worker) return;
      child = null;
      if (closing) return;
      failForwarded();
      for (const probe of probes.values()) { clearTimeout(probe.timer); probe.resolve(null); } probes.clear();
      try { startWorker(selected()); } catch (error) { process.stderr.write(`[controller] ${error instanceof Error ? error.message : String(error)}\n`); fatal(); }
    });
  }

  async function control(method: string, params: Record<string, unknown>) {
    if (method === "runtime.updateNow") method = "control.update";
    if (method === "runtime.actionStatus") method = "control.job";
    if (method === "connections.reconnect") method = "control.reconnect";
    if (method === "connections.diagnose") method = "control.diagnose";
    if (method === "runtime.updateConfigure") method = "control.configure";
    if (method === "runtime.updateStatus") {
      const status = controller.status({ extensionVersion });
      return { supported: true,enabled: status.enabled,state: status.state,targetVersion: status.staged?.version ?? status.desired.version,
        installedVersion: status.desired.version,stagedVersion: status.staged?.version,loadedVersions: status.components.filter(item => item.component === "active-worker").map(item => item.version).filter(Boolean),
        blockerCount: status.blockerCount,reason: status.reason,components: status.components,controllerVersion: status.components.find(item => item.component === "controller")?.version };
    }
    return controller.handle(method, { ...params,extensionVersion });
  }

  const legacyControl = new Set(["runtime.updateNow", "runtime.actionStatus", "runtime.updateStatus", "runtime.updateConfigure", "connections.reconnect", "connections.diagnose"]);
  // Inventory polling should not reset the update quiet period. Disconnect
  // checks the same leases for active work, so it cannot hold one itself.
  const leaseExemptMethods = new Set(["ping", "connections.list", "connections.disconnect"]);
  async function route(value: unknown) {
    const message = record(value) as RpcMessage;
    if (message.method === "runtime.networkStatus") {
      if (typeof message.params?.online === "boolean") online = message.params.online;
      return;
    }
    if (message.method && !leaseExemptMethods.has(message.method) && message.id !== undefined &&
      !message.method.startsWith("control.") && !legacyControl.has(message.method)) {
      await lease.enter();
      tracked.add(message.id);
    }
    if (message.method === "profile.hello") {
      const nextContract = browserContractFromHello(message.params);
      if (typeof message.params?.online === "boolean") online = message.params.online;
      try {
        const state = activation(), nextRelease = selected(nextContract, state);
        extensionContractVersion = nextContract;
        const canSelectWorker = !profileConnected && !extensionRequests.size && !childRequests.size;
        if (nextRelease.root !== release.root && (!state.automaticActivation || canSelectWorker)) {
          const previous = child; child = null; previous?.kill("SIGTERM"); startWorker(nextRelease);
        }
      } catch (error) {
        const fields = record(error);
        if (message.id !== undefined) await sendExtension({ jsonrpc: "2.0",id: message.id,error: { code: -32000,
          message: error instanceof Error ? error.message : String(error),data: { code: fields.code ?? "extension_upgrade_required",retryable: false } } });
        if (message.id !== undefined) finishRequest(message.id);
        return;
      }
      if (message.id !== undefined) profileHelloRequests.add(message.id);
      if (typeof record(message.params).extensionVersion === "string") extensionVersion = String(record(message.params).extensionVersion);
    }
    if (message.id !== undefined && !message.method) childRequests.delete(message.id);
    if (message.method && (message.method.startsWith("control.") || legacyControl.has(message.method))) {
      if (message.id === undefined) return;
      try {
        const result = await control(message.method, message.params ?? {});
        if (result === undefined) throw Object.assign(new Error(`Control method not found: ${message.method}`), { code: "method_not_found" });
        await sendExtension({ jsonrpc: "2.0",id: message.id,result });
      } catch (error) {
        const fields = record(error);
        await sendExtension({ jsonrpc: "2.0",id: message.id,error: { code: -32000,message: error instanceof Error ? error.message : String(error),data: { code: fields.code ?? "control_failed",retryable: fields.retryable === true } } });
      }
      return;
    }
    if (message.id !== undefined && message.method) extensionRequests.add(message.id);
    await sendChild(value);
  }

  function probe(): Promise<Record<string, unknown> | null> {
    if (!child || extensionRequests.size || childRequests.size) return Promise.resolve(null);
    const id = `controller-${randomUUID()}`;
    return new Promise(resolve => {
      const timer = setTimeout(() => { probes.delete(id); resolve(null); }, 2000);
      probes.set(id, { resolve,timer });
      void sendChild({ jsonrpc: "2.0",id,method: "runtime.activity",params: {} }).catch(() => { clearTimeout(timer); probes.delete(id); resolve(null); });
    });
  }

  async function reconcile() {
    if (swapping || closing) return;
    if (!maintenanceRunning && Date.now() - lastMaintenanceAt >= 60000) {
      lastMaintenanceAt = Date.now(); maintenanceRunning = true;
      void reconcileRuntimeState(dir).catch(() => {}).finally(() => { maintenanceRunning = false; });
    }
    if (profileConnected) void controller.checkForUpdates().catch(() => { /* Scheduling is best-effort during browser maintenance. */ });
    const state = activation(), desired = desiredRuntime(state), compatible = selectBrowserRelease(state, extensionContractVersion);
    lease.publish({ desiredVersion: desired.version,draining: desired.root !== release.root });
    // A native port can have requests in transit after an idle probe. Keep
    // automatic activations pinned until the browser opens its next port.
    if (!compatible || compatible.root === release.root || state.automaticActivation) return;
    swapping = true;
    try {
      const activity = await probe();
      if (activity?.extensionIdle !== true || Number(activity.clients ?? 0) > 0 || Number(activity.unmanaged ?? 0) > 0 || Number(activity.pending ?? 0) > 0) return;
      if (!child || extensionRequests.size || childRequests.size) return;
      // Reopen the native port so the extension sends its profile hello to the new worker.
      shutdown();
      process.exit(0);
    } finally { swapping = false; }
  }

  const input = new FrameDecoder({ onMessage: value => { void route(value).catch(error => {
    process.stderr.write(`[controller] ${String(error)}\n`);
    const id = record(value).id;
    if (id !== undefined && typeof record(value).method === "string") {
      extensionRequests.delete(id as RpcId);
      finishRequest(id as RpcId);
    }
    const reply = routeFailureReply(value, error);
    if (reply) void sendExtension(reply).catch(() => fatal());
  }); } });
  const timer = setInterval(() => { void reconcile().catch(error => { process.stderr.write(`[controller] ${String(error)}\n`); fatal(); }); }, 5000); timer.unref();
  function shutdown() {
    if (closing) return; closing = true; clearInterval(timer); child?.kill("SIGTERM"); child = null; lease.close();
  }
  function onExtensionEnd() {
    const worker = child;
    if (closing || !worker) return;
    closing = true;
    clearInterval(timer);
    // End the worker's native input so it can finish its bounded shutdown on Windows.
    const deadline = setTimeout(() => { worker.kill(); lease.close(); process.exit(0); }, 6500);
    worker.once("exit", () => { clearTimeout(deadline); lease.close(); process.exit(0); });
    worker.stdin.end();
  }
  // A broker that cannot reach the extension or run a worker is useless and must
  // not linger: exiting lets the browser start a fresh host.
  function fatal(code = 1) { shutdown(); process.exit(code); }
  startWorker(release);
  process.stdin.on("data", chunk => {
    try {
      if (typeof chunk !== "string") input.push(chunk);
    } catch {
      process.stdin.destroy();
      fatal(1);
    }
  });
  process.stdin.on("end", onExtensionEnd);
  process.once("SIGTERM", () => { shutdown(); process.exit(0); });
  process.once("SIGINT", () => { shutdown(); process.exit(0); });
  process.once("exit", shutdown);
}
