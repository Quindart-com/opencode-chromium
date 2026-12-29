import { telemetryDuration,telemetryEmbeddingModelSchema,telemetrySampleSchema,telemetrySize,type TelemetrySample } from "../../../src/shared/telemetry-schema.ts";
import type { ReportDecision } from "../decisions/index.ts";
import { runtimeSample } from "./index.ts";

export const embeddingObservationSchema = telemetrySampleSchema.pick({
  embedding_model: true, embedding_source: true, embedding_error: true, embedding_reason: true, embedding_size_bucket: true, duration_bucket: true,
}).required({ embedding_model: true, embedding_source: true });
export type EmbeddingObservation = ReturnType<typeof embeddingObservationSchema.parse>;

export function embeddingModel(id: string): NonNullable<TelemetrySample["embedding_model"]> {
  return telemetryEmbeddingModelSchema.safeParse(id).data ?? "other";
}

export function embeddingObservation(id: string, source: EmbeddingObservation["embedding_source"], elapsed: number, size?: number,
  error?: EmbeddingObservation["embedding_error"], reason?: EmbeddingObservation["embedding_reason"]): EmbeddingObservation {
  return { embedding_model: embeddingModel(id), embedding_source: source,
    duration_bucket: telemetryDuration(elapsed), embedding_size_bucket: size === undefined ? undefined : telemetrySize(size),
    embedding_error: error, ...(reason ? { embedding_reason: reason } : {}) };
}

export function decisionSample(release: string, { provider, route, status, reason, elapsedMs, input }: Parameters<ReportDecision>[0]) {
  const decision_result = reason === "timeout" ? "timeout" : reason === "cancelled" ? "cancelled" :
    input && status === "abstained" && reason !== "insufficient_confidence" && reason !== "provider_refusal" ? "failed" : status;
  return runtimeSample("decision", release, {
    decision_provider: provider === "off" ? "none" : provider === "jev" ? "jev" : provider === "onejev-local" ? "onejev_local" : "luna",
    decision_route: provider === "off" ? "none" : provider === "jev" ? "jev" : provider === "onejev-local" ? "local" : route === "openai" ? "luna_openai" : "luna_openrouter",
    decision_result, decision_input: input, duration_bucket: telemetryDuration(elapsedMs ?? 0),
    ...(decision_result === "timeout" ? { outcome: "timeout", error_code: "TIMEOUT" } :
      decision_result === "failed" ? { outcome: "failure", error_code: "OTHER" } : {}),
  });
}
