import { telemetryReceiverPaths } from "../shared/telemetry-receivers.ts";
import { telemetryBatchSchema,type TelemetryDimensions } from "../shared/telemetry-schema.ts";

export interface CollectorConfig {
  measurementId: string;
  apiSecret: string;
  fetcher?: typeof fetch;
  discard?: boolean;
  releases?: ReadonlySet<string>;
  eventPrefix?: "opencode_";
}

const browserNames = { chromium: "Chromium", firefox: "Firefox", edge: "Edge", opera: "Opera", unknown: undefined };
const osNames = { windows: "Windows", macos: "MacOS", linux: "Linux", other: undefined };

function analyticsDevice(dimensions: TelemetryDimensions) {
  return {
    browser: browserNames[dimensions.browser_family],
    browser_version: dimensions.browser_major > 0 ? String(dimensions.browser_major) : undefined,
    operating_system: osNames[dimensions.os_family],
  };
}

function edgeLocation(request: Request) {
  // Only the Cloudflare Worker runtime can supply this metadata on an incoming request.
  const cf = (request as Request & { cf?: { country?: string | null; regionCode?: string | null } }).cf;
  const country = cf?.country;
  if (!country || !/^[A-Z]{2}$/.test(country) || country === "XX") return undefined;
  const region = cf?.regionCode;
  return { country_id: country, ...(region && /^[A-Z0-9]{1,3}$/.test(region) ? { region_id: country + "-" + region } : {}) };
}

// Measurement Protocol allows 25 event parameters. Keep the full schema at the
// receiver and prefer failure-specific dimensions when several features share a call.
function analyticsParams(dimensions: TelemetryDimensions, count: number, sessionId: number) {
  const params = Object.fromEntries(Object.entries({
    ...dimensions, occurrences: count, schema_version: 1, session_id: sessionId, engagement_time_msec: 1,
  }).filter(([, value]) => value !== undefined));
  if (Object.keys(params).length <= 25) return params;
  const supplemental = [
    ...(!dimensions.browser_major ? ["browser_major"] : []),
    ...(dimensions.recovery === "none" ? ["recovery"] : []),
    ...(dimensions.replay === "none" ? ["replay"] : []),
    "schema_version", "browser_major", "os_family", "browser_family", // Already in GA device metadata.
    "site_destination", "post_observation_mode", "observation_mode", "duration_bucket", "search_selection", "search_result",
    "memory_steps_bucket", "blocker_age_bucket", "command", "command_phase", "approval_reason", "approval_state",
  ];
  for (const key of supplemental) {
    if (Object.keys(params).length <= 25) return params;
    delete params[key];
  }
  // The final guard also covers arbitrary combinations of otherwise valid
  // fields in incoming batches. Required reporting fields always come first.
  const required = ["occurrences", "session_id", "engagement_time_msec", "tool", "operation", "outcome", "error_code",
    "release", "retry_count", "adapter", "failure_stage", "failure_reason", "plugin_version", "extension_version", "host_version", "site_stage",
    "site_status", "site_batch_size", "site_batch_completed", "site_batch_unresolved", "setup_stage", "diagnostic_stage", "exit_phase"];
  return Object.fromEntries([...new Set([...required, ...Object.keys(params)])].filter(key => key in params)
    .slice(0, 25).map(key => [key, params[key]]));
}

/** Deploy behind a request-size limit and infrastructure rate limiting; never log request bodies or IPs. */
export function createTelemetryCollector(config: CollectorConfig) {
  const fetcher = config.fetcher ?? fetch;
  return async function handle(request: Request): Promise<Response> {
    const respond = (status: number) => new Response(null, { status, headers: { "Cache-Control": "no-store" } });
    if (request.method !== "POST") return respond(405);
    if (new URL(request.url).pathname !== telemetryReceiverPaths.collector) return respond(404);
    if (config.discard) return respond(204);
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return respond(415);
    if (!/^G-[A-Z0-9]+$/.test(config.measurementId) || !config.apiSecret) return respond(503);
    if (Number(request.headers.get("content-length")) > 24000) return respond(413);
    let size = 0;
    const chunks: Uint8Array[] = [];
    try {
      for await (const chunk of request.body ?? []) {
        size += chunk.byteLength;
        if (size > 24000) return respond(413);
        chunks.push(chunk);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      let input: unknown;
      try { input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown; } catch { return respond(400); }
      const batch = telemetryBatchSchema.safeParse(input);
      if (!batch.success) return respond(400);
      const events = batch.data.events.filter(({ dimensions }) => !config.releases || config.releases.has(dimensions.release));
      if (!events.length) return respond(204);
      const endpoint = new URL("https://region1.google-analytics.com/mp/collect");
      endpoint.searchParams.set("measurement_id", config.measurementId);
      endpoint.searchParams.set("api_secret", config.apiSecret);
      // GA4 applies location and device to the entire request. An exit marker may
      // describe a different browser version from the host that reports it.
      const groups = new Map<string, { device: ReturnType<typeof analyticsDevice>; events: typeof events }>();
      for (const event of events) {
        const device = analyticsDevice(event.dimensions), key = JSON.stringify(device);
        const group = groups.get(key);
        if (group) group.events.push(event);
        else groups.set(key, { device, events: [event] });
      }
      const location = edgeLocation(request);
      const sessionId = Math.floor(Date.now() / 1000);
      const deliveries = await Promise.all([...groups.values()].map(async group => {
        const payload = {
          client_id: crypto.randomUUID(),
          consent: { ad_user_data: "DENIED", ad_personalization: "DENIED" },
          ...(location ? { user_location: location } : {}),
          device: group.device,
          events: group.events.map(({ dimensions, count }) => ({
            name: (config.eventPrefix ?? "") + (dimensions.tool === "runtime" ? "runtime_health" : "tool_outcome"),
            params: analyticsParams(dimensions, count, sessionId),
          })),
        };
        const response = await fetcher(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
          signal: AbortSignal.timeout(1500), redirect: "error", credentials: "omit", referrerPolicy: "no-referrer" });
        await response.body?.cancel();
        return response.ok;
      }));
      return respond(deliveries.every(Boolean) ? 204 : 502);
    } catch { return respond(502); }
  };
}

/** Cloudflare Worker entry point for the direct collector transport. */
export default {
  fetch(request: Request, env: { GA4_MEASUREMENT_ID?: string; GA4_API_SECRET?: string; COLLECTOR_RELEASES?: string; COLLECTOR_DISCARD?: string }) {
    const { GA4_MEASUREMENT_ID: measurementId = "", GA4_API_SECRET: apiSecret = "" } = env;
    return createTelemetryCollector({
      measurementId,
      apiSecret,
      discard: env.COLLECTOR_DISCARD === "1",
      releases: env.COLLECTOR_RELEASES === undefined ? undefined : new Set(env.COLLECTOR_RELEASES.split(",").map(release => release.trim()).filter(Boolean)),
      eventPrefix: "opencode_",
    })(request);
  },
};

/** Summarize validated counters from one or more batches. */
export function summarizeTelemetryBatches(batches: readonly unknown[]) {
  const outcomes: Record<string, number> = {};
  const errors: Record<string, number> = {};
  const latency: Record<string, number> = {};
  const recovery: Record<string, number> = {};
  const replay: Record<string, number> = {};
  let failed = 0, completed = 0, retries = 0, uncleanExits = 0;
  function add(totals: Record<string, number>, key: string, count: number) {
    totals[key] = (totals[key] ?? 0) + count;
  }
  for (const input of batches) {
    for (const { dimensions, count } of telemetryBatchSchema.parse(input).events) {
      const { outcome, error_code, duration_bucket, retry_count } = dimensions;
      add(outcomes, outcome, count);
      if (outcome === "unclean_exit") { uncleanExits += count; continue; }
      if (dimensions.tool === "runtime") continue;
      add(recovery, dimensions.recovery, count);
      add(replay, dimensions.replay, count);
      retries += retry_count * count;
      if (outcome === "approval_required" || outcome === "authorization_required") continue;
      completed += count;
      add(latency, duration_bucket, count);
      if (outcome === "success") continue;
      failed += count;
      add(errors, error_code, count);
    }
  }
  return { outcomes, completed, failed, failureRate: completed ? failed / completed : null,
    errors: Object.entries(errors).sort(([a, left], [b, right]) => right - left || a.localeCompare(b)),
    latency, retries, recovery, replay, uncleanExits };
}
