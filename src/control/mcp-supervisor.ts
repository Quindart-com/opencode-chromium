import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { PRODUCT } from "../shared/product.ts";
import { identifyHarness } from "../shared/connections.ts";
import { desiredRuntime } from "../shared/runtime-config.ts";
import { createParticipant,participantBusy,participants,readJournal } from "./leases.ts";
import { McpWorker,lines,type Message } from "./mcp-worker.ts";
import { parseRuntimeActivation } from "./state.ts";

// Development builds can change in place without a version bump.
function buildHash(root: string): string | undefined {
  try { return JSON.parse(fs.readFileSync(path.join(root, "dist/build-manifest.json"), "utf8")).sha256; }
  catch { return undefined; }
}

// Keep client stdio open across compatible updates. Only rotate an idle worker.
export async function superviseMcp(dir: string, args = process.argv.slice(2)) {
  const selected = () => desiredRuntime(parseRuntimeActivation(JSON.parse(fs.readFileSync(path.join(dir, "runtime.json"), "utf8")) as unknown));
  let release = selected(), hash = buildHash(release.root), retryAt = 0;
  const participant = createParticipant(dir, "supervisor", release.version, release.root, { contractVersion: release.contractVersion, harness: "mcp" });
  const env = { ...process.env, [PRODUCT.runtimeEnvironment]: dir, AGENT_BROWSER_SESSION_ID: process.env.AGENT_BROWSER_SESSION_ID ?? process.env.CODEX_SESSION_ID ?? `mcp-${randomUUID()}` };
  let worker: McpWorker | null = null;
  let candidate: McpWorker | null = null;
  let starting: Promise<McpWorker> | null = null;
  let init: Record<string, unknown> | null = null;
  let clientInitialized = false;
  let dispatching = 0;
  let closed = false;
  const serverRequests = new Map<string, { original: string | number }>();
  const write = (message: Message) => process.stdout.write(JSON.stringify(message) + "\n");

  function idle(child: McpWorker) {
    if (serverRequests.size || !clientInitialized) return false;
    try {
      const lease = participants(dir).find(row => row.kind === "runtime" && row.pid === child.child.pid && !row.abandonedAt);
      return !!lease && !participantBusy(lease) && !readJournal(dir);
    } catch { return false; }
  }

  function start(): Promise<McpWorker> {
    if (starting) return starting;
    const desired = selected(), nextHash = buildHash(desired.root);
    const changed = desired.root !== release.root || desired.version !== release.version ||
      desired.contractVersion !== release.contractVersion || (!!nextHash && nextHash !== hash);
    if (participant.state.desiredVersion !== desired.version || participant.state.draining !== changed)
      participant.publish({ desiredVersion: desired.version, draining: changed });
    const previous = worker;
    if (previous?.alive && (!changed || Date.now() < retryAt || dispatching > 1 ||
        desired.contractVersion !== release.contractVersion || !idle(previous))) return Promise.resolve(previous);
    const child = new McpWorker(desired.root, args, env, (message, source) => {
      if (source !== worker) return;
      if (message.method && message.id !== undefined) {
        const id = `${child.identity}:${message.id}`;
        serverRequests.set(id, { original: message.id });
        participant.publish({ inFlight: participant.state.inFlight + 1 });
        write({ ...message, id });
      } else write(message);
    });
    candidate = child;
    starting = (async () => {
      try {
        if (init) await child.initialize(init);
        if (closed) throw new Error("MCP connection closed during worker startup");
        const before = previous?.initialized?.result as { protocolVersion?: string; capabilities?: unknown } | undefined;
        const after = child.initialized?.result as { protocolVersion?: string; capabilities?: { tools?: { listChanged?: boolean } } } | undefined;
        if (before && (before.protocolVersion !== after?.protocolVersion || !isDeepStrictEqual(before.capabilities, after?.capabilities)))
          throw new Error("Updated browser tools require a new MCP handshake");
        if (previous?.alive && (!idle(previous) || selected().root !== desired.root)) throw new Error("Browser runtime changed during update");
        if (clientInitialized) child.notification({ jsonrpc: "2.0", method: "notifications/initialized" });
        participant.publish({ root: desired.root, version: desired.version, contractVersion: desired.contractVersion, draining: false });
        worker = child; release = desired; hash = nextHash; retryAt = 0;
        previous?.close();
        if (previous && after?.capabilities?.tools?.listChanged) write({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
        return child;
      } catch (error) {
        child.close();
        if (!closed && previous?.alive) { retryAt = Date.now() + 15000; return previous; }
        throw error;
      }
    })().finally(() => { starting = null; candidate = null; });
    return starting;
  }

  async function dispatch(message: Message) {
    if (!message.method) {
      const routed = serverRequests.get(String(message.id));
      if (routed && worker) { serverRequests.delete(String(message.id)); worker.send({ ...message, id: routed.original }); participant.leave(); }
      return;
    }
    if (message.method === "notifications/initialized") {
      if (clientInitialized) return;
      clientInitialized = true;
      if (!starting && worker?.alive) worker.notification(message);
      return;
    }
    if (message.id === undefined) { if (worker?.alive) worker.notification(message); return; }
    let admitted = false;
    try {
      await participant.enter(); admitted = true; dispatching++;
      if (message.method === "initialize") {
        if (init) throw new Error("MCP connection already initialized");
        init = message.params ?? {};
        const client = init.clientInfo as { name?: unknown } | undefined;
        participant.publish({ harness: identifyHarness(typeof client?.name === "string" ? client.name : "") });
        const current = await start();
        write({ ...current.initialized!, id: message.id });
      } else {
        if (!init) throw new Error("Initialize the MCP connection first");
        const result = await (await start()).request(message.method, message.params, message.id);
        write({ ...result, id: message.id });
      }
    } catch (error) {
      if (!closed) write({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error), data: { uncertain: true, retryable: false } } });
    } finally { if (admitted) { dispatching--; participant.leave(); } }
  }

  const decode = lines(message => { void dispatch(message); });
  const statusTimer = setInterval(() => {
    try { if (worker?.alive && !participant.state.inFlight) void start().catch(() => participant.publish({ draining: true })); }
    catch { participant.publish({ draining: true }); }
  }, 15000); statusTimer.unref();
  const close = () => {
    if (closed) return;
    closed = true; clearInterval(statusTimer); candidate?.close(); worker?.close(); participant.close();
  };
  process.stdin.on("data", chunk => { try { decode(chunk); } catch (error) { process.stderr.write(String(error) + "\n"); close(); process.exitCode = 1; process.stdin.destroy(); } });
  process.stdin.on("end", close);
  process.once("SIGTERM", () => { close(); process.exit(0); });
  process.once("SIGINT", () => { close(); process.exit(0); });
  process.once("exit", close);
}
