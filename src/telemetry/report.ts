import { telemetryBatchSchema } from "../shared/telemetry-schema.ts";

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
