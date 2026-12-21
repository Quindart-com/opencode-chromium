import type { Browser,WxtBrowser } from "wxt/browser";
import { beforeDeadline } from "../../../src/shared/deadline.ts";
import { record } from "../../../src/shared/values.ts";
import type { ConnectionVersionStatus } from "../../version-status.ts";
import { commandParamsSchema,type CommandParams } from "./command-schema.ts";
import { GESTURE_CLEANUP_TIMEOUT_MS } from "./gesture-cleanup.ts";

interface Pending {
  resolve(result: unknown): void;
  reject(error: Error): void;
  timeout: ReturnType<typeof setTimeout>;
}

export interface RpcStatusPatch extends ConnectionVersionStatus {
  error?: string | null;
  nextRetryMs?: number | null;
}

export class NativeRpc {
  readonly #handlers = new Map<string, (params: CommandParams) => Promise<unknown>>();
  #nextId = 1;
  readonly #pending = new Map<number, Pending>();
  #activeHandlers = 0;
  #port: Browser.runtime.Port | null = null;
  #markedConnected = false;
  #generation = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly options: {
    chrome: WxtBrowser; hostName: string; timeoutMs: number;
    status(patch: RpcStatusPatch): void;
    connected(): void;
    disconnected(): void;
  };
  constructor(options: NativeRpc["options"]) { this.options = options; }

  register(method: string, handler: (params: CommandParams) => Promise<unknown>): void { this.#handlers.set(method, handler); }
  /** Increments whenever the native connection is torn down or re-established. */
  connectionGeneration(): number { return this.#generation; }
  idle(): boolean { return this.#pending.size === 0 && this.#activeHandlers === 0; }

  connect(): void {
    if (this.#port) return;
    try {
      this.#port = this.options.chrome.runtime.connectNative(this.options.hostName);
      this.#markedConnected = false; this.#generation++;
      this.options.status({ state: "connecting", error: null, nextRetryMs: null, versionChecked: false, nativeHostVersion: null, clientVersions: [], unknownClientVersion: false,
        browserCompatible: undefined,browserContractVersion: undefined,runtimeBrowserContractVersions: undefined });
      const port = this.#port;
      port.onMessage.addListener((message: unknown) => { if (this.#port === port) void this.#handleMessage(port, message).catch(() => {}); });
      port.onDisconnect.addListener(() => {
        if (this.#port !== port) return;
        this.#markedConnected = false; this.#generation++;
        this.options.disconnected();
        const error = this.options.chrome.runtime.lastError;
        this.#port = null;
        this.#rejectPending(error?.message ?? "Native host disconnected");
        this.options.status({ state: "disconnected", error: error?.message ?? null });
        this.#scheduleReconnect();
      });
      this.options.connected();
    } catch (error) {
      this.options.status({ state: "disconnected", error: String(error instanceof Error ? error.message : error) });
      this.#scheduleReconnect();
    }
  }

  reconnect(): void {
    if (!this.idle()) throw new Error("Browser commands are still running");
    const port = this.#port;
    this.#port = null;
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
    port?.disconnect();
    this.#markedConnected = false; this.#generation++;
    this.options.disconnected();
    this.options.status({ state: "reconnecting", nativeHostVersion: null, clientVersions: [], versionChecked: false });
    this.connect();
  }

  async notify(method: string, params: object): Promise<void> {
    try { this.#post({ jsonrpc: "2.0", method, params }); } catch { this.connect(); }
  }

  async request(method: string, params: object, options: { timeoutMs?: number } = {}): Promise<unknown> {
    const id = this.#nextId++;
    const timeoutMs = typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : this.options.timeoutMs;
    const promise = new Promise<unknown>((resolve, reject) => {
      const timeout = setTimeout(() => { this.#pending.delete(id); reject(new Error(`Native host request timed out after ${timeoutMs}ms: ${method}`)); }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timeout });
    });
    try { this.#post({ jsonrpc: "2.0", method, params, id }); } catch (error) {
      const pending = this.#pending.get(id);
      if (pending) clearTimeout(pending.timeout);
      this.#pending.delete(id);
      throw error;
    }
    return promise;
  }

  heartbeat(): void {
    if (!this.#port) { this.connect(); return; }
    const port = this.#port;
    void this.request("ping", { time: new Date().toISOString() }).catch(error => {
      if (this.#port !== port) return;
      this.#markedConnected = false; this.#generation++;
      this.options.status({ state: "disconnected", error: String(error instanceof Error ? error.message : error) });
      this.#rejectPending("Native host heartbeat failed");
      this.#port?.disconnect(); this.#port = null; this.#scheduleReconnect();
    });
  }

  #post(message: object): void {
    if (!this.#port) throw new Error("Native host is not connected");
    this.#port.postMessage(message);
  }

  #scheduleReconnect(): void {
    if (this.#reconnectTimer) return;
    this.options.status({ state: "reconnecting", nextRetryMs: 1000 });
    this.#reconnectTimer = setTimeout(() => { this.#reconnectTimer = null; this.connect(); }, 1000);
  }

  #rejectPending(message: string): void {
    for (const pending of this.#pending.values()) { clearTimeout(pending.timeout); pending.reject(new Error(message)); }
    this.#pending.clear();
  }

  async #handleMessage(port: Browser.runtime.Port, value: unknown): Promise<void> {
    const message = record(value);
    if (typeof message.method === "string") {
      const handler = this.#handlers.get(message.method);
      const id = typeof message.id === "number" || typeof message.id === "string" ? message.id : undefined;
      const reply = (body: object) => {
        if (id === undefined || this.#port !== port) return;
        port.postMessage({ jsonrpc: "2.0", id, ...body });
      };
      if (!handler) { reply({ error: { code: -32601, message: `Method not found: ${message.method}` } }); return; }
      const observer = message.method === "runtime.canReconnect";
      try {
        const params = commandParamsSchema.parse(message.params ?? {});
        const result = await beforeDeadline(async () => {
          if (!observer) this.#activeHandlers++;
          try { return await handler(params); }
          finally { if (!observer) this.#activeHandlers--; }
        }, (params.deadlineAt ?? Date.now() + 120000) + 100 + (message.method === "inputGesture" ? GESTURE_CLEANUP_TIMEOUT_MS : 0), { method: message.method, tabId: params.tabId ?? params.target?.tabId, phase: "extension handler" });
        reply({ result });
      } catch (error) {
        const fields = record(error);
        if (message.method === "inputGesture" && fields.code === "TIMEOUT" && record(fields.details).phase === "extension handler")
          fields.details = { ...record(fields.details), inputCleanup: "pending" };
        reply({ error: { code: -32000, message: error instanceof Error ? error.message : String(error), data: { code: fields.code, uncertain: fields.uncertain, retryable: fields.retryable, executionState: fields.executionState, details: fields.details } } });
      }
      return;
    }
    if (typeof message.id !== "number") return;
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id); clearTimeout(pending.timeout);
    if (message.error) pending.reject(Object.assign(new Error(String(record(message.error).message ?? "RPC error")), record(record(message.error).data)));
    else {
      if (!this.#markedConnected) { this.#markedConnected = true; this.options.status({ state: "connected", error: null, nextRetryMs: null }); }
      pending.resolve(message.result);
    }
  }
}
