import { z } from "zod";
import { LOCAL_ONEJEV_MODEL } from "../../../src/shared/decision-catalog.ts";
import { decisionSchema, type DecisionRequest, type DecisionResult } from "./provider.js";
import { localOneJevRuntimeInfo, LocalOneJevRuntimeError, onejevLocalRuntime } from "./local-onejev-runtime.js";

export const LOCAL_ONEJEV_MODEL_ID = LOCAL_ONEJEV_MODEL;
// Calibrated on benchmarks/decision-models (48 dense text tasks, 16 visual
// tasks): text abstains below 0.4 to keep 42/48 while flagging uncertain calls
// for the image fallback; visual choices use 0.3 (11/16 -> 12/16 with fewer
// wrong selections). The worker's exact FP32 fallback preserves near ties.
export const LOCAL_ONEJEV_TEXT_CONFIDENCE = 0.4;
export const LOCAL_ONEJEV_IMAGE_CONFIDENCE = 0.3;
export const LOCAL_ONEJEV_EXACT_MARGIN = 0.06;

const NONE_DESCRIPTIONS = {
  select: "None of the controls matches the request.",
  rank: "None of the options is relevant to the request.",
  verify: "None of the passages confirms the request.",
} as const;

const workerResultSchema = z.object({
  choice: z.string().min(1).max(64),
  probabilities: z.record(z.string(), z.number().min(0).max(1)),
  confidence: z.number().min(0).max(1),
  margin: z.number(),
  input_tokens: z.number().int().nonnegative().optional(),
  exact_recomputed: z.boolean().optional(),
});

export function localOneJevPrompt(request: DecisionRequest) {
  const keys = request.candidates.map((_, index) => `c${index + 1}`);
  const toId = new Map<string, string>();
  const criteria: Record<string, string> = {};
  request.candidates.forEach((candidate, index) => {
    const key = keys[index]!;
    criteria[key] = candidate.description;
    toId.set(key, candidate.id);
  });
  criteria.none = NONE_DESCRIPTIONS[request.purpose];
  const state = request.image ? { request: request.context, screen: "<image:1>" } : { request: request.context };
  return { keys, toId, criteria, state };
}

/** Convert a calibrated confidence cutoff into the worker's top-probability space. */
export function localOneJevProbabilityThreshold(confidenceThreshold: number, optionCount: number): number {
  if (optionCount <= 1) return 1;
  return confidenceThreshold * (1 - 1 / optionCount) + 1 / optionCount;
}

export interface LocalOneJevDecisionOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  onSend?: () => void;
}

function failureResult(error: unknown, started: number, signal?: AbortSignal): DecisionResult {
  const code = error instanceof LocalOneJevRuntimeError ? error.code : "worker_failed";
  const elapsedMs = performance.now() - started;
  if (code === "cancelled" || signal?.aborted) return { status: "abstained", elapsedMs, reason: "cancelled" };
  if (code === "timeout") return { status: "abstained", elapsedMs, reason: "timeout" };
  if (code === "unavailable") return { status: "abstained", elapsedMs, reason: "provider_unavailable" };
  if (code === "invalid_response") return { status: "abstained", elapsedMs, reason: "invalid_decision" };
  return { status: "abstained", elapsedMs, reason: "provider_unavailable_or_invalid_response" };
}

export async function decideLocalOneJev(request: DecisionRequest, options: LocalOneJevDecisionOptions): Promise<DecisionResult> {
  const started = performance.now();
  let parsedRequest: DecisionRequest;
  try { parsedRequest = decisionSchema.parse(request); }
  catch { return { status: "abstained", elapsedMs: performance.now() - started, reason: "invalid_decision" }; }
  if (options.signal?.aborted) return { status: "abstained", elapsedMs: performance.now() - started, reason: "cancelled" };

  const { keys, toId, criteria, state } = localOneJevPrompt(parsedRequest);
  const optionCount = keys.length + 1;
  const thresholds = [...new Set([
    localOneJevProbabilityThreshold(LOCAL_ONEJEV_TEXT_CONFIDENCE, optionCount),
    localOneJevProbabilityThreshold(LOCAL_ONEJEV_IMAGE_CONFIDENCE, optionCount),
  ].map(value => Math.round(value * 1_000_000) / 1_000_000))];
  options.onSend?.();
  let raw: Record<string, unknown>;
  try {
    raw = await onejevLocalRuntime.decide({
      state,
      instructions: parsedRequest.instructions,
      criteria,
      ...(parsedRequest.image ? { image: parsedRequest.image } : {}),
      thresholds,
    }, options.timeoutMs, options.signal);
  } catch (error) {
    return failureResult(error, started, options.signal);
  }
  const parsed = workerResultSchema.safeParse(raw);
  if (!parsed.success) return { status: "abstained", elapsedMs: performance.now() - started, reason: "invalid_decision" };
  const result = parsed.data;
  const elapsedMs = performance.now() - started;
  const confidence = result.confidence;
  const threshold = parsedRequest.image ? LOCAL_ONEJEV_IMAGE_CONFIDENCE : LOCAL_ONEJEV_TEXT_CONFIDENCE;
  const probabilities = result.probabilities;
  const ranking = [...keys].sort((a, b) => (probabilities[b] ?? 0) - (probabilities[a] ?? 0))
    .flatMap(key => { const id = toId.get(key); return id ? [id] : []; });
  const selectedId = toId.get(result.choice) ?? null;
  const common = {
    model: LOCAL_ONEJEV_MODEL_ID, confidence, elapsedMs,
    usage: { input_tokens: result.input_tokens ?? 0, output_tokens: 0, cost: 0 },
  };
  if (result.choice === "none" || selectedId === null || !Number.isFinite(confidence) || confidence < threshold) {
    return { ...common, status: "abstained", reason: "insufficient_confidence" };
  }
  return { ...common, status: "selected", candidateId: selectedId, ranking };
}

export async function verifyLocalOneJev(timeoutMs = 60_000) {
  const started = performance.now();
  const info = localOneJevRuntimeInfo();
  if (!info.available) {
    return { ok: false as const, elapsedMs: 0, result: undefined,
      message: "Local OneJev model or Python runtime was not found. Install the local runtime or set ONEJEV_MODEL_DIR and ONEJEV_PYTHON." };
  }
  const request: DecisionRequest = {
    purpose: "verify", context: "Connection test: select the ready option.",
    instructions: "Select ready.", candidates: [{ id: "ready", description: "Ready" }],
  };
  const result = await decideLocalOneJev(request, { timeoutMs });
  if (result.status === "selected" && result.candidateId === "ready") {
    return { ok: true as const, elapsedMs: Math.round(performance.now() - started), result,
      message: "Local OneJev verified. Inference stays on this computer." };
  }
  return { ok: false as const, elapsedMs: Math.round(performance.now() - started), result,
    message: result.reason === "timeout"
      ? "Local OneJev timed out while loading or deciding. Check the local runtime and try again."
      : "The local OneJev test did not return the expected answer. Check the local runtime and try again." };
}
