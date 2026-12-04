import { Data,Effect,Result,Semaphore } from "effect";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { decisionChoices,decisionImageCapable,decisionModelMatches,decisionServices } from "../../../src/shared/decision-catalog.ts";
import { boundedJevImage } from "./jev-image.js";

const candidateSchema = z.object({ id: z.string().min(1).max(100).refine(id => id !== "__abstain"), description: z.string().min(1).max(160) });
export const decisionImageSchema = z.string().max(400000).regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/);
export const decisionSchema = z.object({
  purpose: z.enum(["select", "rank", "verify"]), context: z.string().max(32000),
  instructions: z.string().min(1).max(2000), candidates: z.array(candidateSchema).min(1).max(128),
  image: decisionImageSchema.optional(),
}).superRefine((value, ctx) => {
  if (new Set(value.candidates.map(candidate => candidate.id)).size !== value.candidates.length) ctx.addIssue({ code: "custom", message: "Duplicate candidate IDs" });
  if (Buffer.byteLength(JSON.stringify({ ...value, image: undefined })) > 64000) ctx.addIssue({ code: "custom", message: "Decision input exceeds byte budget" });
});
export type DecisionRequest = z.infer<typeof decisionSchema>;
export interface DecisionResult {
  status: "selected" | "abstained" | "unavailable";
  candidateId?: string;
  ranking?: string[];
  model?: string;
  confidence?: number;
  elapsedMs: number;
  reason?: string;
  usage?: { input_tokens: number; output_tokens: number; cost?: number };
}
export interface DecisionProvider { decide(request: DecisionRequest, signal?: AbortSignal): Promise<DecisionResult> }
export class DecisionFailure extends Data.TaggedError("DecisionFailure")<{ code: string }> {}

// Ranking sits on a tool call's critical path, so its budget is a fraction of
// the round trips the recorded usage shows. Connecting a key still uses the
// longer budget in connection.ts.
export const DEFAULT_DECISION_TIMEOUT_MS = 1500;
// GPT-6 Luna reports confidence separately from the choice distribution. A
// clear choice can fall below Jev's confidence cutoff, so require both Luna
// confidence and a strong winner in its normalized distribution.
const LUNA_MIN_CONFIDENCE = 0.65;
const LUNA_MIN_CHOICE_PROBABILITY = 0.70;
const probabilitySchema = z.number().min(0).max(1);
const tokenUsageSchema = z.object({ input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative() });
const choiceSchema = z.object({ type: z.literal("choice"), choice: z.string(), confidence: probabilitySchema });
const responseSchema = z.object({
  model: z.string(),
  answers: z.object({ decision: choiceSchema.extend({ probabilities: z.record(z.string(), probabilitySchema) }) }),
  usage: tokenUsageSchema.extend({ cost: z.number().nonnegative().optional() }),
});
const openAIResponseSchema = z.object({
  model: z.string(),
  answers: z.tuple([z.discriminatedUnion("type", [
    choiceSchema.extend({ name: z.literal("decision"), probabilities: z.array(z.object({ value: z.string(), probability: probabilitySchema })) }),
    z.object({ type: z.literal("refusal"), name: z.literal("decision") }),
  ])]),
  usage: tokenUsageSchema,
});

function parseDecisionResponse(raw: unknown, route: string) {
  if (route !== "openai") {
    const { model, usage, answers } = responseSchema.parse(raw);
    return { model, usage, answer: answers.decision };
  }
  const { model, usage, answers: [answer] } = openAIResponseSchema.parse(raw);
  if (answer.type === "refusal") return { model, usage, answer: null };
  const probabilities = Object.fromEntries(answer.probabilities.map(({ value, probability }) => [value, probability]));
  if (Object.keys(probabilities).length !== answer.probabilities.length) throw new DecisionFailure({ code: "invalid_decision" });
  return { model, usage, answer: { ...answer, probabilities } };
}

const semaphore = Semaphore.makeUnsafe(2);
async function readDecisionJson(response: Response, maxBytes: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new DecisionFailure({ code: "empty_response" });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new DecisionFailure({ code: "oversized_response" });
      }
      chunks.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { reader.releaseLock(); }
}

// OpenAI uses 429 for both exhausted credits and actual rate limits. Read only
// a small bounded error body and never expose provider-supplied text.
async function openAI429Reason(response: Response): Promise<string> {
  try {
    const payload = await readDecisionJson(response, 16384) as { error?: { code?: string; type?: string } } | null;
    const error = payload?.error;
    return ["insufficient_quota", "credit_balance_exhausted"].includes(error?.code ?? "") || error?.type === "insufficient_quota" ? "insufficient_credit" : "rate_limited";
  } catch { return "rate_limited"; }
}
export class JevProvider implements DecisionProvider {
  constructor(private readonly key: string, private readonly fetcher: typeof fetch = fetch,
    private readonly model = decisionChoices.find(choice => choice.route === "typesafe")!.model, private readonly timeoutMs = DEFAULT_DECISION_TIMEOUT_MS,
    private readonly route: "typesafe" | "openrouter" | "openai" = "typesafe", private readonly canSend: () => boolean = () => true, private readonly explicitImageModel = false) {}
  async decide(input: DecisionRequest, signal?: AbortSignal): Promise<DecisionResult> {
    const started = performance.now();
    const operation = Effect.tryPromise({
      try: async (effectSignal) => {
        const request = decisionSchema.parse(input);
        const jevImage = !!request.image && this.route === "typesafe";
        if (request.image && !decisionImageCapable(this.route, this.model) && !this.explicitImageModel) throw new DecisionFailure({ code: "images_not_supported" });
        if (jevImage && !boundedJevImage(request.image!)) throw new DecisionFailure({ code: "invalid_image" });
        const criteria = Object.fromEntries(request.candidates.map(candidate => [candidate.id, candidate.description]));
        criteria.__abstain = "None of the candidates can be selected reliably from this context.";
        const assetId = jevImage ? randomUUID() : undefined;
        const state = assetId ? { text: request.context, screenshot: assetId } : request.image ?
          [request.context, { type: "image_url", image_url: { url: request.image, detail: "low" } }] : request.context;
        const body = this.route === "openai" ? {
          model: this.model, input: request.image ? [{ role: "user", content: [{ type: "input_text", text: request.context }, { type: "input_image", image_url: request.image }] }] : request.context,
          questions: [{ type: "choice", name: "decision", instructions: request.instructions, choices: Object.entries(criteria).map(([value, description]) => ({ value, description })) }],
        } : {
          model: this.model, state,
          ...(assetId ? { assets: { [assetId]: {
            type: "image", format: request.image!.startsWith("data:image/png") ? "png" : "jpeg",
            data_base64: request.image!.split(",")[1],
          } } } : {}),
          questions: { decision: { type: "choice", instructions: request.instructions, criteria } },
        };
        if (!this.canSend()) throw new DecisionFailure({ code: "settings_changed" });
        if (effectSignal.aborted || signal?.aborted) throw new DecisionFailure({ code: "cancelled" });
        const response = await this.fetcher(decisionServices[this.route].endpoint, {
          method: "POST", signal: effectSignal, headers: { Authorization: `Bearer ${this.key}`, "Content-Type": "application/json", ...(assetId ? { "TypeSafe-Danger-Zone-Images": "true" } : {}) },
          body: JSON.stringify(body),
        });
        if (!response.ok) throw new DecisionFailure({ code: response.status === 429 && this.route === "openai" ? await openAI429Reason(response) : ({ 401: "invalid_key", 403: "access_denied", 402: "insufficient_credit", 429: "rate_limited" } as Record<number, string>)[response.status] ?? "provider_http_error" });
        const { model, usage, answer } = parseDecisionResponse(await readDecisionJson(response, 128000), this.route);
        if (!decisionModelMatches(this.model, model, this.route)) throw new DecisionFailure({ code: "invalid_decision" });
        const elapsedMs = performance.now() - started;
        if (!answer) return { model, usage, elapsedMs, status: "abstained" as const, reason: "provider_refusal" };
        const ids = Object.keys(criteria);
        const probabilities = Object.values(answer.probabilities);
        const winner = answer.probabilities[answer.choice];
        if (!ids.includes(answer.choice) || winner !== Math.max(...probabilities) || probabilities.length !== ids.length ||
          ids.some(id => !Object.hasOwn(answer.probabilities, id)) || Math.abs(probabilities.reduce((sum, p) => sum + p, 0) - 1) > 0.01) {
          throw new DecisionFailure({ code: "invalid_decision" });
        }
        const common = { model, confidence: answer.confidence, usage, elapsedMs };
        const luna = this.route === "openai" && this.model === "gpt-6-luna";
        if (answer.choice === "__abstain" || answer.confidence < (luna ? LUNA_MIN_CONFIDENCE : 0.8) ||
          (luna && winner < LUNA_MIN_CHOICE_PROBABILITY)) {
          return { ...common, status: "abstained" as const, reason: "insufficient_confidence" };
        }
        return { ...common, status: "selected" as const, candidateId: answer.choice,
          ranking: request.candidates.map(candidate => candidate.id).sort((a, b) => answer.probabilities[b]! - answer.probabilities[a]!) };
      },
      catch: cause => cause instanceof DecisionFailure ? cause : new DecisionFailure({ code: "invalid_or_failed_response" }),
    });
    try {
      const outcome = await Effect.runPromise(semaphore.withPermits(1)(operation).pipe(Effect.timeout(this.timeoutMs), Effect.result), { signal });
      if (Result.isSuccess(outcome)) return outcome.success;
      return { status: "abstained", elapsedMs: performance.now() - started,
        reason: outcome.failure instanceof DecisionFailure ? outcome.failure.code : "timeout" };
    } catch {
      return { status: "abstained", elapsedMs: performance.now() - started,
        reason: signal?.aborted ? "cancelled" : "provider_unavailable_or_invalid_response" };
    }
  }
}

