import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { modelDataDir } from "../model-cache.js";

// Local OneJev reads the already-installed checkpoint and shared Python runtime
// in place. Nothing is downloaded, copied into the repository, or uploaded.

export interface LocalOneJevRuntimeInfo {
  available: boolean;
  worker: string;
  modelDir: string | null;
  python: string | null;
  threads: number;
  missing: string[];
}

export type LocalOneJevWorkerState = "unavailable" | "stopped" | "loading" | "ready" | "error";

export interface LocalOneJevRuntimeStatus {
  available: boolean;
  state: LocalOneJevWorkerState;
  modelDir: string | null;
  threads: number;
  detail?: string;
}

export class LocalOneJevRuntimeError extends Error {
  constructor(readonly code: "unavailable" | "timeout" | "cancelled" | "busy" | "worker_failed" | "invalid_response", message?: string) {
    super(message ?? code);
    this.name = "LocalOneJevRuntimeError";
  }
}

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const workerScript = path.join(moduleDir, "onejev_worker.py");
const DEFAULT_LOAD_TIMEOUT_MS = 60_000;
const MAX_PENDING_REQUESTS = 16;

function firstExisting(candidates: Array<string | undefined>): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try { if (fs.existsSync(candidate)) return candidate; } catch { /* Unreadable candidates are skipped. */ }
  }
  return null;
}

function semanticModelCacheRoot() {
  const semantic = modelDataDir("semantic", process.env.AGENT_BROWSER_SEMANTIC_DIR ?? process.env.OPENCODE_BROWSER_SEMANTIC_DIR);
  return path.join(semantic, "models");
}

function resolveModelDir(): string | null {
  const explicit = process.env.ONEJEV_MODEL_DIR;
  const cache = semanticModelCacheRoot();
  const candidates = explicit ? [explicit] : [
    path.join(cache, "OmniJev", "OneJev1.6-0.8B"),
    path.join(cache, "OneJev", "OneJev1.6-0.8B"),
    path.join(cache, "OneJev1.6-0.8B"),
  ];
  for (const candidate of candidates) {
    for (const folder of [candidate, path.join(candidate, "OneJev1.6-0.8B")]) {
      try {
        if (fs.existsSync(path.join(folder, "model.safetensors")) && fs.existsSync(path.join(folder, "config.json"))) return folder;
      } catch { /* Try the next candidate. */ }
    }
  }
  return null;
}

function resolvePython(): string | null {
  const explicit = process.env.ONEJEV_PYTHON;
  if (explicit) return firstExisting([explicit]);
  const runtime = modelDataDir("onejev", process.env.ONEJEV_RUNTIME_DIR);
  const candidates = process.platform === "win32" ? [
    path.join(runtime, "venv", "Scripts", "python.exe"),
  ] : [
    path.join(runtime, "venv", "bin", "python"),
    path.join(runtime, "venv", "bin", "python3"),
  ];
  return firstExisting(candidates);
}

function resolveThreads(): number {
  const configured = Number(process.env.ONEJEV_THREADS);
  if (Number.isInteger(configured) && configured > 0) return Math.min(configured, 64);
  return Math.max(1, Math.min(os.cpus().length || 4, 32));
}

function resolveIdleMs(): number {
  const configured = Number(process.env.ONEJEV_IDLE_MS);
  if (Number.isFinite(configured) && configured >= 0) return configured;
  return 10 * 60_000;
}

export function localOneJevRuntimeInfo(): LocalOneJevRuntimeInfo {
  const missing: string[] = [];
  if (!fs.existsSync(workerScript)) missing.push("worker");
  const modelDir = resolveModelDir();
  if (!modelDir) missing.push("model");
  const python = resolvePython();
  if (!python) missing.push("python");
  return { available: missing.length === 0, worker: workerScript, modelDir, python, threads: resolveThreads(), missing };
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: LocalOneJevRuntimeError): void;
  timer: ReturnType<typeof setTimeout>;
  cleanup(): void;
}

interface WorkerResponse {
  id?: number;
  ok?: boolean;
  error?: string;
  result?: unknown;
  model?: unknown;
  load_ms?: number;
}

class LocalOneJevRuntime {
  private child: ChildProcessWithoutNullStreams | null = null;
  private state: LocalOneJevWorkerState = "stopped";
  private detail: string | undefined;
  private pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private buffer = "";
  private stderrTail = "";
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private loadPromise: Promise<void> | null = null;
  private exitHandlerInstalled = false;

  info(): LocalOneJevRuntimeInfo {
    return localOneJevRuntimeInfo();
  }

  status(): LocalOneJevRuntimeStatus {
    const info = this.info();
    const available = info.available;
    // An externally killed worker cannot report ready anymore.
    if (!this.child && this.state === "ready") this.state = "stopped";
    return {
      available,
      state: available ? this.state : "unavailable",
      modelDir: info.modelDir,
      threads: info.threads,
      ...(this.detail ? { detail: this.detail } : {}),
    };
  }

  warm(): Promise<void> {
    const info = this.info();
    if (!info.available) return Promise.reject(new LocalOneJevRuntimeError("unavailable", "Local OneJev model or runtime not found"));
    return this.ensureLoaded();
  }

  async decide(payload: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const info = this.info();
    if (!info.available) throw new LocalOneJevRuntimeError("unavailable", "Local OneJev model or runtime not found");
    if (signal?.aborted) throw new LocalOneJevRuntimeError("cancelled");
    if (this.state !== "ready" || !this.child) {
      if (this.pending.size >= MAX_PENDING_REQUESTS) throw new LocalOneJevRuntimeError("busy");
      await raceWithAbort(this.ensureLoaded(), signal);
    }
    if (signal?.aborted) throw new LocalOneJevRuntimeError("cancelled");
    const response = await this.request("decide", payload, timeoutMs, signal) as WorkerResponse;
    const result = response.result;
    if (!result || typeof result !== "object") throw new LocalOneJevRuntimeError("invalid_response");
    return result as Record<string, unknown>;
  }

  shutdown(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    const child = this.child;
    this.child = null;
    this.state = "stopped";
    this.detail = undefined;
    if (child) { try { child.kill(); } catch { /* Already gone. */ } }
    this.rejectPending(new LocalOneJevRuntimeError("worker_failed", "Local OneJev worker stopped"));
  }

  private ensureLoaded(): Promise<void> {
    if (this.state === "ready" && this.child) return Promise.resolve();
    if (this.loadPromise) return this.loadPromise;
    const info = this.info();
    if (!info.available || !info.python || !info.modelDir) {
      return Promise.reject(new LocalOneJevRuntimeError("unavailable", "Local OneJev model or runtime not found"));
    }
    const python = info.python;
    const modelDir = info.modelDir;
    this.state = "loading";
    this.detail = undefined;
    const loading = (async () => {
      try {
        if (!this.child) this.spawnWorker(python, modelDir, info.threads);
        await this.request("load", {}, DEFAULT_LOAD_TIMEOUT_MS);
        this.state = "ready";
        this.scheduleIdle();
      } catch (error) {
        const failure = error instanceof LocalOneJevRuntimeError ? error : new LocalOneJevRuntimeError("worker_failed");
        this.state = "error";
        this.detail = failure.message;
        this.stopWorker();
        throw failure;
      } finally {
        this.loadPromise = null;
      }
    })();
    this.loadPromise = loading;
    return loading;
  }

  private spawnWorker(python: string, modelDir: string, threads: number): void {
    const env: NodeJS.ProcessEnv = {};
    for (const key of ["SystemRoot", "SYSTEMROOT", "windir", "TEMP", "TMP", "PATH", "Path", "HOME", "USERPROFILE",
      "APPDATA", "LOCALAPPDATA", "XDG_CACHE_HOME", "HF_HOME", "HUGGINGFACE_HUB_CACHE",
      "AGENT_BROWSER_SEMANTIC_DIR", "OPENCODE_BROWSER_SEMANTIC_DIR", "ONEJEV_RUNTIME_DIR"]) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    Object.assign(env, {
      PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", PYTHONUNBUFFERED: "1",
      HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1",
      ONEJEV_EXACT_MARGIN: process.env.ONEJEV_EXACT_MARGIN ?? "0.06",
    });
    const args = [workerScript, "--serve", "--model-dir", modelDir, "--threads", String(threads)];
    const child = spawn(python, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env });
    this.child = child;
    this.buffer = "";
    this.stderrTail = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdin.on("error", () => { /* Worker exit is handled by the exit listener. */ });
    child.stdout.on("data", chunk => this.onStdout(String(chunk)));
    child.stderr.on("data", chunk => { this.stderrTail = (this.stderrTail + String(chunk)).slice(-2048); });
    child.on("error", error => this.onWorkerExit(`spawn failed: ${error.message}`));
    child.on("exit", (code, signal) => this.onWorkerExit(`worker exited (${code ?? signal ?? "unknown"})`));
    if (!this.exitHandlerInstalled) {
      this.exitHandlerInstalled = true;
      process.once("exit", () => { try { this.child?.kill(); } catch { /* Best effort on host exit. */ } });
    }
  }

  private stopWorker(): void {
    const child = this.child;
    this.child = null;
    if (child) { try { child.kill(); } catch { /* Already gone. */ } }
  }

  private onWorkerExit(reason: string): void {
    const wasCurrent = this.child !== null;
    this.child = null;
    if (wasCurrent) {
      this.state = "error";
      this.detail = this.stderrTail.trim().slice(-400) || reason;
    }
    this.rejectPending(new LocalOneJevRuntimeError("worker_failed", this.detail || reason));
  }

  private rejectPending(error: LocalOneJevRuntimeError): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.cleanup();
      this.pending.delete(id);
      pending.reject(error);
    }
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline === -1) {
        if (this.buffer.length > 2_000_000) this.buffer = "";
        return;
      }
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let response: WorkerResponse;
      try { response = JSON.parse(line) as WorkerResponse; } catch { continue; }
      if (typeof response.id !== "number") continue;
      const pending = this.pending.get(response.id);
      if (!pending) continue;
      this.pending.delete(response.id);
      clearTimeout(pending.timer);
      pending.cleanup();
      if (response.ok === false) pending.reject(new LocalOneJevRuntimeError("worker_failed", String(response.error ?? "Local OneJev worker error").slice(0, 300)));
      else pending.resolve(response);
      if (this.state === "ready") this.scheduleIdle();
    }
  }

  private request(op: string, payload: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const child = this.child;
    if (!child || !child.stdin.writable) return Promise.reject(new LocalOneJevRuntimeError("unavailable", "Local OneJev worker is not running"));
    if (this.pending.size >= MAX_PENDING_REQUESTS) return Promise.reject(new LocalOneJevRuntimeError("busy"));
    if (signal?.aborted) return Promise.reject(new LocalOneJevRuntimeError("cancelled"));
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        pending.cleanup();
        reject(new LocalOneJevRuntimeError("cancelled"));
      };
      const timer = setTimeout(() => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        pending.cleanup();
        reject(new LocalOneJevRuntimeError("timeout"));
      }, Math.max(1, timeoutMs));
      const cleanup = () => { if (signal) signal.removeEventListener("abort", onAbort); };
      this.pending.set(id, { resolve, reject, timer, cleanup });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        child.stdin.write(`${JSON.stringify({ id, op, ...payload })}\n`);
      } catch {
        this.pending.delete(id);
        clearTimeout(timer);
        cleanup();
        reject(new LocalOneJevRuntimeError("worker_failed", "Could not write to the local OneJev worker"));
      }
    });
  }

  private scheduleIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const idleMs = resolveIdleMs();
    if (idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size === 0 && this.state === "ready") this.shutdown();
    }, idleMs);
    this.idleTimer.unref?.();
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new LocalOneJevRuntimeError("cancelled"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new LocalOneJevRuntimeError("cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      error => { signal.removeEventListener("abort", onAbort); reject(error); });
  });
}

export const onejevLocalRuntime = new LocalOneJevRuntime();

/** Kick off a background load without failing when the local runtime is absent. */
export function warmLocalOneJev(): void {
  if (!onejevLocalRuntime.info().available) return;
  void onejevLocalRuntime.warm().catch(() => {});
}
