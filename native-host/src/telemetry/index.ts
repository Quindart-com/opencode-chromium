import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { funnelOperationSchema,legacyTelemetryDimensions,telemetryBatchSchema,telemetryEnvironment,telemetryExtensionVersion,telemetrySampleSchema,telemetryVersion,type RuntimeTelemetryOperation,type TelemetryDimensions,type TelemetrySample } from "../../../src/shared/telemetry-schema.ts";
import { record } from "../../../src/shared/values.ts";
import { firstRunAgeDays,funnelPath,pendingSetup,setupMilestones,withFunnelClaim,type FunnelMilestone } from "../../../src/telemetry/funnel.ts";
import { setTelemetryPreference,telemetryDirectory,telemetryPreference } from "../../../src/telemetry/settings.ts";
import { telemetryReceiverPaths, type TelemetryTransport } from "../../../src/shared/telemetry-receivers.ts";
import { zarazPayload } from "./zaraz.ts";

type Environment = { browserName?: string | null; browserVersion?: string | null; extensionVersion?: string | null };
type Options = {
  directory?: string; endpoint?: string | null; fetcher?: typeof fetch;
  hostVersion?: string;
  transport?: TelemetryTransport;
  environment(): Environment | null;
  allowed(): Promise<boolean>;
};
type DecisionUsage = { input_tokens?: number; cost?: number };
type BatchEvent = { dimensions: TelemetryDimensions; count: number };
type Counter = { dimensions: TelemetryDimensions; count: number; tokens?: number; cost?: number };
const GROUPS_PER_BATCH = 25;

function sumUsage(total: number | undefined, value: number | undefined) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(1000000, (total ?? 0) + value) : total;
}

function batchEntry({ dimensions, count, tokens, cost }: Counter): BatchEvent {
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
    error_code: unclean ? "HOST_EXIT_UNOBSERVED" : "NONE", duration_bucket: "lt_100ms", adapter: "unknown",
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
  const pendingFunnel = new Map<FunnelMilestone, TelemetryDimensions>();
  const completed = new Set<FunnelMilestone>();
  let generation = "", timer: ReturnType<typeof setInterval> | undefined, sending: Promise<void> | undefined;
  let controller: AbortController | undefined, marker: string | undefined, markerData: Record<string, unknown> | undefined;
  let closed = false, starting = false, shuttingDown = false;
  const hostVersion = telemetryVersion(options.hostVersion);
  const preference = () => telemetryPreference(directory);
  function synchronize() {
    const current = preference();
    if (!current.enabled || generation !== current.generation) { counters.clear(); pendingFunnel.clear(); controller?.abort(); }
    generation = current.generation;
    return current.enabled;
  }
  function decorate(sample: TelemetrySample, environment: Environment, reporterVersion = hostVersion): TelemetryDimensions {
    return { ...sample, ...telemetryEnvironment(environment),
      host_version: reporterVersion, extension_version: telemetryExtensionVersion(environment.extensionVersion),
      os_family: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : process.platform === "linux" ? "linux" : "other" };
  }
  function funnelDimensions(input: TelemetrySample) {
    const sample = telemetrySampleSchema.safeParse(input), environment = options.environment();
    if (sample.success && environment) return decorate(sample.data, { browserName: environment.browserName, extensionVersion: environment.extensionVersion });
  }
  function scheduleFlush() {
    timer ??= setInterval(() => { void flush(); }, 300000);
    timer.unref();
  }
  function recordFunnel(key: FunnelMilestone, input: TelemetrySample) {
    if (closed || !endpoint || pendingFunnel.has(key) || completed.has(key) || !synchronize()) return;
    const dimensions = funnelDimensions(input);
    if (!dimensions) return;
    pendingFunnel.set(key, dimensions);
    scheduleFlush();
  }
  function recordSample(input: unknown, previousEnvironment?: Environment, usage?: DecisionUsage, fromTool = false) {
    if (closed || !endpoint || !synchronize()) return;
    const sample = telemetrySampleSchema.safeParse(input);
    if (!sample.success || funnelOperationSchema.options.some(operation => operation === sample.data.operation) ||
      sample.data.harness_target !== undefined || sample.data.install_age_bucket !== undefined) return;
    const environment = previousEnvironment ?? options.environment();
    if (!environment) return;
    if (fromTool && sample.data.tool.startsWith("browser_") && sample.data.outcome === "success" &&
      !completed.has("first_tool_call") && !pendingFunnel.has("first_tool_call")) {
      recordFunnel("first_tool_call", runtimeSample("first_tool_call", sample.data.release, { adapter: sample.data.adapter, plugin_version: sample.data.plugin_version }));
    }
    const dimensions = decorate(sample.data, environment, previousEnvironment ? sample.data.release : hostVersion);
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
  async function authorized(sentGeneration: string) {
    let allowed = false;
    try { allowed = await options.allowed(); } catch { /* Missing consent fails closed. */ }
    if (!synchronize() || generation !== sentGeneration) return false;
    if (!allowed) { counters.clear(); pendingFunnel.clear(); }
    return allowed;
  }
  async function send(endpoint: string, events: BatchEvent[]) {
    const body = telemetryBatchSchema.parse({ schema_version: 1, events });
    const sentGeneration = generation;
    controller = new AbortController();
    // Allow the initial DNS and TLS connection to complete on slower networks.
    const timeout = setTimeout(() => controller?.abort(), 4000);
    const watch = setInterval(() => { synchronize(); }, 250);
    timeout.unref(); watch.unref();
    try {
      const signal = controller.signal;
      async function post(payload: unknown) {
        const response = await fetcher(endpoint, { method: "POST", headers: { "Content-Type": "application/json", "User-Agent": "OpenCodeBrowserDiagnostics/1" },
          body: JSON.stringify(payload), signal, redirect: "error", credentials: "omit", referrerPolicy: "no-referrer" });
        await response.body?.cancel().catch(() => {});
        return response;
      }
      const response = await post(transport === "zaraz" ? zarazPayload(body, endpoint) : body);
      if (transport !== "collector" || response.status !== 400 || signal.aborted) return response.ok;
      const legacy = { ...body, events: body.events.map(event => ({ ...event, dimensions: legacyTelemetryDimensions(event.dimensions) })) };
      if (JSON.stringify(legacy) === JSON.stringify(body) || !await authorized(sentGeneration) || signal.aborted) return false;
      return (await post(legacy)).ok;
    } catch { return false; }
    finally {
      clearTimeout(timeout); clearInterval(watch); controller = undefined;
      synchronize();
    }
  }
  async function deliverFunnel(endpoint: string, sentGeneration: string, key: FunnelMilestone) {
    const sent = funnelPath(directory, key);
    const file = key === "setup_completed" || key === "setup_failed" ? sent + ".pending" : null;
    if (file && !fs.existsSync(file)) return;
    await withFunnelClaim(directory, key, async () => {
      if (!synchronize() || generation !== sentGeneration) return;
      if (key !== "setup_failed" && fs.existsSync(sent)) {
        completed.add(key);
      } else {
        const setup = file ? pendingSetup(file, sentGeneration) : undefined;
        const dimensions = setup ? funnelDimensions(runtimeSample("setup_completed", setup.release, {
          adapter: "cli", harness_target: setup.harness_target, plugin_version: setup.release,
          ...(key === "setup_failed" ? { outcome: "failure", error_code: setup.error_code ?? "OTHER", setup_stage: setup.setup_stage } : {}),
        })) : pendingFunnel.get(key);
        if (!dimensions || !await authorized(sentGeneration) || !synchronize() || generation !== sentGeneration ||
          !await send(endpoint, [{ dimensions, count: 1 }])) return;
        if (key !== "setup_failed") {
          fs.writeFileSync(sent, "", { flag: "wx", mode: 0o600 });
          completed.add(key);
        }
      }
      if (file) fs.rmSync(file, { force: true });
      pendingFunnel.delete(key);
    });
  }
  async function drain() {
    if (!endpoint || !synchronize()) return;
    const sentGeneration = generation;
    // Bound each flush even while new groups are being recorded.
    for (let remaining = counters.size; remaining > 0 && counters.size && generation === sentGeneration; remaining -= GROUPS_PER_BATCH) {
      if (!await authorized(sentGeneration) || !synchronize() || generation !== sentGeneration) return;
      const entries = [...counters.entries()].slice(0, GROUPS_PER_BATCH);
      if (!entries.length) break;
      for (const [key] of entries) counters.delete(key);
      await send(endpoint, entries.map(([, counter]) => batchEntry(counter)));
    }
    for (const key of [...setupMilestones, ...pendingFunnel.keys()]) {
      if (generation !== sentGeneration) break;
      await deliverFunnel(endpoint, sentGeneration, key);
    }
  }
  function flush() {
    if (!sending) sending = drain().catch(() => {}).finally(() => { sending = undefined; });
    return sending;
  }
  async function start(release: string) {
    if (marker || starting || closed || shuttingDown || !endpoint || !synchronize()) return;
    starting = true;
    try {
      if (!await options.allowed().catch(() => false) || closed || shuttingDown || !synchronize()) return;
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
        const previousVersion = telemetryVersion(data.release);
        if (!previousVersion) continue;
        recordSample(runtimeSample("unclean_exit", previousVersion, {
          exit_phase: data.phase === "running" || data.phase === "shutdown_started" ? data.phase : "unknown",
        }),
          { browserName: ["chromium", "firefox", "edge", "opera"].includes(String(data.browserFamily)) ? String(data.browserFamily) : "unknown",
            extensionVersion: telemetryExtensionVersion(data.extensionVersion),
            browserVersion: typeof data.browserVersion === "string" ? data.browserVersion :
              Number.isInteger(data.browserMajor) && Number(data.browserMajor) > 0 && Number(data.browserMajor) <= 9999 ? String(data.browserMajor) : null });
      }
      const environment = options.environment();
      const { browser_family, browser_major } = telemetryEnvironment(environment);
      const file = path.join(markers, `${process.pid}-${randomUUID()}.json`);
      markerData = { release, generation, browserFamily: browser_family, browserMajor: browser_major,
        extensionVersion: telemetryExtensionVersion(environment?.extensionVersion), phase: "running" };
      fs.writeFileSync(file, JSON.stringify(markerData), { mode: 0o600 });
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
  function beginShutdown() {
    shuttingDown = true;
    if (!marker || !markerData || !synchronize()) return;
    const next = marker + ".shutdown";
    try {
      fs.writeFileSync(next, JSON.stringify({ ...markerData, phase: "shutdown_started" }), { mode: 0o600 });
      fs.renameSync(next, marker);
    } catch { /* An interrupted marker update leaves the original phase available. */ }
    finally { try { fs.rmSync(next, { force: true }); } catch { /* Best effort. */ } }
  }
  async function close() {
    closed = true;
    if (timer) clearInterval(timer);
    if (marker) { try { fs.unlinkSync(marker); } catch { /* Already removed. */ } marker = undefined; }
    await sending; // A running flush can leave groups queued while it was uploading.
    await flush(); counters.clear(); pendingFunnel.clear();
  }
  return { record: (input: unknown) => recordSample(input), recordDecision: (input: TelemetrySample, usage?: DecisionUsage) => recordSample(input, undefined, usage),
    flush, start, beginShutdown, close, status, configure,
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
