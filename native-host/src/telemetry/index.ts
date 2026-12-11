import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { funnelOperationSchema,telemetryBatchSchema,telemetryEnvironment,telemetrySampleSchema,type RuntimeTelemetryOperation,type TelemetryDimensions,type TelemetrySample } from "../../../src/shared/telemetry-schema.ts";
import { record } from "../../../src/shared/values.ts";
import { claimFunnelMilestone,firstRunAgeDays,type FunnelMilestone } from "../../../src/telemetry/funnel.ts";
import { setTelemetryPreference,telemetryDirectory,telemetryPreference } from "../../../src/telemetry/settings.ts";
import { telemetryReceiverPaths, type TelemetryTransport } from "../../../src/shared/telemetry-receivers.ts";
import { zarazPayload } from "./zaraz.ts";

type Options = {
  directory?: string; endpoint?: string | null; fetcher?: typeof fetch;
  transport?: TelemetryTransport;
  environment(): { browserName?: string | null; browserVersion?: string | null } | null;
  allowed(): Promise<boolean>;
};
type DecisionUsage = { input_tokens?: number; cost?: number };
type Counter = { dimensions: TelemetryDimensions; count: number; tokens?: number; cost?: number };
const GROUPS_PER_BATCH = 25;

function sumUsage(total: number | undefined, value: number | undefined) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(1000000, (total ?? 0) + value) : total;
}

function batchEntry({ dimensions, count, tokens, cost }: Counter) {
  const decision_tokens_bucket = tokens === undefined ? undefined : tokens === 0 ? "zero" :
    tokens < 1000 ? "lt_1k" : tokens < 10000 ? "lt_10k" : tokens < 100000 ? "lt_100k" : "gte_100k";
  const decision_cost_bucket = cost === undefined ? undefined : cost === 0 ? "zero" :
    cost < 0.01 ? "lt_0_01" : cost < 0.10 ? "lt_0_10" : cost < 1 ? "lt_1" : "gte_1";
  return { dimensions: { ...dimensions, decision_tokens_bucket, decision_cost_bucket }, count };
}
function deliveryConfig() {
  const override = process.env.OPENCODE_BROWSER_TELEMETRY_URL;
  try {
    const packageJson: unknown = JSON.parse(fs.readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
    const config = record(record(packageJson).telemetry);
    return { endpoint: override ?? config.collectorUrl, transport: config.transport ?? "collector" };
  } catch { return { endpoint: override, transport: "collector" }; }
}
function safeEndpoint(value: unknown, transport: unknown) {
  if (transport !== "collector" && transport !== "zaraz") return null;
  try {
    const url = new URL(String(value));
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
    // Zaraz supports custom HTTP Events API paths, including our existing deployment.
    const matches = transport === "zaraz"
      ? url.pathname !== "/" && url.pathname !== telemetryReceiverPaths.collector
      : url.pathname === telemetryReceiverPaths.collector;
    return matches ? url.href : null;
  } catch { return null; }
}

export function runtimeSample(operation: RuntimeTelemetryOperation, release: string,
  fields: Partial<Omit<TelemetrySample, "tool" | "operation" | "release">> = {}): TelemetrySample {
  const unclean = operation === "unclean_exit";
  return { tool: "runtime", operation, release, outcome: unclean ? "unclean_exit" : "success",
    error_code: unclean ? "OTHER" : "NONE", duration_bucket: "lt_100ms", adapter: "unknown",
    recovery: "none", replay: "none", retry_count: 0, ...fields };
}

/** Per-host memory-only counters. Nothing identifies a user, profile, page, or installation. */
export function createTelemetry(options: Options) {
  const directory = options.directory ?? telemetryDirectory();
  const config = options.endpoint === undefined ? deliveryConfig() : undefined;
  const transport = options.transport ?? config?.transport ?? "collector";
  const endpoint = safeEndpoint(options.endpoint === undefined ? config?.endpoint : options.endpoint, transport);
  const fetcher = options.fetcher ?? fetch;
  const counters = new Map<string, Counter>();
  const pendingFunnel = new Map<FunnelMilestone | "setup_failed", TelemetryDimensions>();
  const attempted = new Set<FunnelMilestone>();
  let generation = "", timer: ReturnType<typeof setInterval> | undefined, sending: Promise<void> | undefined;
  let controller: AbortController | undefined, marker: string | undefined, closed = false, starting = false;
  const preference = () => telemetryPreference(directory);
  function synchronize() {
    const current = preference();
    if (!current.enabled || generation !== current.generation) { counters.clear(); pendingFunnel.clear(); controller?.abort(); }
    generation = current.generation;
    return current.enabled;
  }
  function decorate(sample: TelemetrySample, environment: Parameters<typeof telemetryEnvironment>[0]): TelemetryDimensions {
    return { ...sample, ...telemetryEnvironment(environment),
      os_family: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : process.platform === "linux" ? "linux" : "other" };
  }
  function scheduleFlush() {
    timer ??= setInterval(() => { void flush(); }, 300000);
    timer.unref();
  }
  function recordFunnel(key: FunnelMilestone | "setup_failed", input: TelemetrySample) {
    if (closed || !endpoint || pendingFunnel.has(key) || (key !== "setup_failed" && attempted.has(key)) || !synchronize()) return false;
    const sample = telemetrySampleSchema.safeParse(input), environment = options.environment();
    if (!sample.success || !environment) return false;
    pendingFunnel.set(key, decorate(sample.data, environment));
    scheduleFlush();
    return true;
  }
  function recordSample(input: unknown, previousEnvironment?: { browserName?: string | null; browserVersion?: string | null }, usage?: DecisionUsage, fromTool = false) {
    if (closed || !endpoint || !synchronize()) return;
    const sample = telemetrySampleSchema.safeParse(input);
    if (!sample.success || funnelOperationSchema.options.some(operation => operation === sample.data.operation) ||
      sample.data.harness_target !== undefined || sample.data.install_age_bucket !== undefined) return;
    const environment = previousEnvironment ?? options.environment();
    if (!environment) return;
    if (fromTool && sample.data.tool.startsWith("browser_") && sample.data.outcome === "success" &&
      !attempted.has("first_tool_call") && !pendingFunnel.has("first_tool_call")) {
      recordFunnel("first_tool_call", runtimeSample("first_tool_call", sample.data.release, { adapter: sample.data.adapter }));
    }
    const dimensions = decorate(sample.data, environment);
    const key = JSON.stringify(dimensions);
    let counter = counters.get(key);
    if (!counter) {
      if (counters.size >= 250) return;
      counter = { dimensions, count: 0 };
      counters.set(key, counter);
    }
    if (counter.count < 1000000) {
      counter.count++;
      if (dimensions.operation === "decision" && dimensions.decision_input && usage) {
        counter.tokens = sumUsage(counter.tokens, usage.input_tokens);
        counter.cost = sumUsage(counter.cost, usage.cost);
      }
    }
    scheduleFlush();
  }
  async function deliver(endpoint: string, sentGeneration: string, funnel = false) {
    let allowed = false;
    try { allowed = await options.allowed(); } catch { /* Missing consent fails closed. */ }
    if (!synchronize() || generation !== sentGeneration) return;
    if (!allowed) { counters.clear(); pendingFunnel.clear(); return; }
    const events = [];
    if (funnel || transport === "zaraz") {
      for (const [key, dimensions] of pendingFunnel) {
        if (key !== "setup_failed") {
          attempted.add(key);
          if (!claimFunnelMilestone(directory, key)) continue;
        }
        events.push({ dimensions, count: 1 });
      }
      pendingFunnel.clear();
    }
    if (!funnel) {
      for (const [key, counter] of counters) {
        events.push(batchEntry(counter));
        counters.delete(key);
        if (events.length === GROUPS_PER_BATCH) break;
      }
    }
    if (!events.length) return;
    const body = telemetryBatchSchema.parse({ schema_version: 1, events });
    controller = new AbortController();
    // Allow the initial DNS and TLS connection to complete on slower networks.
    const timeout = setTimeout(() => controller?.abort(), 4000);
    const watch = setInterval(() => { synchronize(); }, 250);
    timeout.unref(); watch.unref();
    try {
      const payload = transport === "zaraz" ? zarazPayload(body, endpoint) : body;
      const response = await fetcher(endpoint, { method: "POST", headers: { "Content-Type": "application/json", "User-Agent": "OpenCodeBrowserDiagnostics/1" }, body: JSON.stringify(payload),
        signal: controller.signal, redirect: "error", credentials: "omit", referrerPolicy: "no-referrer" });
      await response.body?.cancel();
      // Diagnostic delivery is lossy: never duplicate batches or grow a retry backlog.
    } catch { /* Offline or blocked diagnostics never interfere with browser work. */ }
    finally {
      clearTimeout(timeout); clearInterval(watch); controller = undefined;
      synchronize();
    }
  }
  async function drain() {
    if (!endpoint || !synchronize()) return;
    const sentGeneration = generation;
    // Bound each flush even while new groups are being recorded.
    for (let remaining = counters.size + pendingFunnel.size; remaining > 0 && counters.size && generation === sentGeneration; remaining -= GROUPS_PER_BATCH) {
      await deliver(endpoint, sentGeneration);
    }
    // Older standalone collectors reject the new operations. Keep existing
    // counters in their own batches so they remain deliverable.
    if (pendingFunnel.size && generation === sentGeneration) await deliver(endpoint, sentGeneration, true);
  }
  function flush() {
    if (!sending) sending = drain().catch(() => {}).finally(() => { sending = undefined; });
    return sending;
  }
  async function start(release: string) {
    if (marker || starting || closed || !endpoint || !synchronize()) return;
    starting = true;
    try {
      if (!await options.allowed().catch(() => false) || closed || !synchronize()) return;
      const markers = path.join(directory, "running");
      fs.mkdirSync(markers, { recursive: true, mode: 0o700 });
      for (const name of fs.readdirSync(markers).slice(0, 200)) {
        if (!/^\d+-[a-f0-9-]+\.json$/.test(name)) continue;
        const file = path.join(markers, name);
        let value: unknown;
        try { value = JSON.parse(fs.readFileSync(file, "utf8")); } catch { continue; }
        const data = record(value);
        const pid = Number(name.split("-")[0]);
        try { process.kill(pid, 0); continue; } catch (error) { if (record(error).code !== "ESRCH") continue; }
        // Atomic claim prevents two starting profiles from counting the same exit.
        const claimed = `${file}.claimed-${process.pid}`;
        try { fs.renameSync(file, claimed); } catch { continue; }
        fs.unlinkSync(claimed);
        if (data.generation !== generation) continue;
        recordSample(runtimeSample("unclean_exit", typeof data.release === "string" ? data.release : release),
          { browserName: ["chromium", "firefox", "edge", "opera"].includes(String(data.browserFamily)) ? String(data.browserFamily) : "unknown",
            browserVersion: typeof data.browserVersion === "string" ? data.browserVersion :
              Number.isInteger(data.browserMajor) && Number(data.browserMajor) > 0 && Number(data.browserMajor) <= 9999 ? String(data.browserMajor) : null });
      }
      const environment = options.environment();
      const { browser_family, browser_version } = telemetryEnvironment(environment);
      const file = path.join(markers, `${process.pid}-${randomUUID()}.json`);
      fs.writeFileSync(file, JSON.stringify({ release, generation, browserFamily: browser_family, browserVersion: browser_version }), { mode: 0o600 });
      marker = file;
      recordSample(runtimeSample("host_start", release));
      recordFunnel("extension_connected", runtimeSample("extension_connected", release));
      const age = firstRunAgeDays(directory);
      if (age !== undefined) for (const [days, bucket] of [[7, "d7_plus"], [30, "d30_plus"]] as const) {
        if (age >= days) recordFunnel(bucket, runtimeSample("install_returned", release, { install_age_bucket: bucket }));
      }
    } catch { /* Runtime health reporting is optional. */ }
    finally { starting = false; }
  }
  function status() {
    synchronize();
    return { enabled: preference().enabled, configured: !!endpoint, environmentDisabled: process.env.OPENCODE_BROWSER_TELEMETRY === "0" || process.env.DO_NOT_TRACK === "1" };
  }
  function configure(enabled: boolean) {
    setTelemetryPreference(enabled, directory); synchronize();
    return status();
  }
  async function close() {
    closed = true;
    if (timer) clearInterval(timer);
    if (marker) { try { fs.unlinkSync(marker); } catch { /* Already removed. */ } marker = undefined; }
    await sending; // A running flush can leave groups queued while it was uploading.
    await flush(); counters.clear(); pendingFunnel.clear();
  }
  return { record: (input: unknown) => recordSample(input), recordDecision: (input: TelemetrySample, usage?: DecisionUsage) => recordSample(input, undefined, usage),
    recordSetup(release: string, harness_target: NonNullable<TelemetrySample["harness_target"]>, succeeded: boolean) {
      const queued = recordFunnel(succeeded ? "setup_completed" : "setup_failed", runtimeSample("setup_completed", release,
        { harness_target, adapter: "cli", ...(succeeded ? {} : { outcome: "failure", error_code: "OTHER" }) }));
      if (queued && succeeded) firstRunAgeDays(directory);
    },
    flush, start, close, status, configure,
    handle(method: string, params: Record<string, unknown> = {}) {
      if (method === "telemetry.status") return status();
      if (method === "telemetry.configure") return configure(params.enabled as boolean);
      if (method === "telemetry.record") {
        const { deadlineAt: _deadlineAt, ...sample } = params; // The browser IPC client adds this to every request.
        recordSample(sample, undefined, undefined, true);
        return { ok: true };
      }
      return undefined;
    },
  };
}
export type { TelemetrySample };
