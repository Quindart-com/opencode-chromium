import type { UsageQuery } from "../../../src/shared/decision-catalog.ts";
import { record } from "../../../src/shared/values.ts";
import { decisionBudget } from "./budget.js";
import { reserveImageRequest } from "./image-budget.js";
import { decideLocalOneJev } from "./local-onejev.js";
import type { DecisionRequest,DecisionResult,JevProvider } from "./provider.js";
import { configureProvider,getProviderSettings,providerKey,providerModel,providerStatus,storeProviderKey } from "./settings.js";
import { decisionTiming } from "./timing.js";
import { decisionUsage,recordDecision,usageProviderId } from "./usage.js";

let cached: { key: string; route: string; provider: JevProvider } | undefined;
export type DecisionProvider = "jev" | "openai-decisions" | "onejev-local" | "off";
export type ReportDecision = (value: {
  provider: DecisionProvider; route: "typesafe" | "openai" | "openrouter" | "local";
  status: DecisionResult["status"] | "skipped" | "cache"; reason?: string | null;
  elapsedMs?: number; input?: "text" | "image"; usage?: DecisionResult["usage"];
}) => void;
export async function decide(request: DecisionRequest, signal?: AbortSignal, report?: ReportDecision): Promise<DecisionResult> {
  const settings = getProviderSettings();
  const key = settings.provider === "onejev-local" ? undefined : providerKey(settings);
  if (!providerStatus().ready || (settings.provider !== "onejev-local" && !key)) return { status: "unavailable", elapsedMs: 0, reason: "provider_not_enabled" };
  if (request.image && !settings.shareImages) return { status: "unavailable", elapsedMs: 0, reason: "image_sharing_not_enabled" };
  if (signal?.aborted) return { status: "abstained", elapsedMs: 0, reason: "cancelled" };
  const model = providerModel(settings, !!request.image)!;
  if (settings.provider === "onejev-local") {
    const timeoutMs = request.image ? 5000 : decisionTiming(settings.route, model).timeoutMs;
    let sent = false;
    const result = await decideLocalOneJev(request, { timeoutMs, signal, onSend: () => { sent = true; } });
    recordDecision(result, request.purpose, !!request.image, settings);
    if (sent) report?.({ provider: settings.provider, route: settings.route, status: result.status,
      reason: signal?.aborted && result.reason === "cancelled" ? "timeout" : result.reason,
      elapsedMs: result.elapsedMs, input: request.image ? "image" : "text", usage: result.usage });
    return result;
  }
  if (!key) return { status: "unavailable", elapsedMs: 0, reason: "provider_not_enabled" };
  const { JevProvider } = await import("./provider.js");
  if (signal?.aborted) return { status: "abstained", elapsedMs: 0, reason: "cancelled" };
  if (request.image && !reserveImageRequest()) return { status: "unavailable", elapsedMs: 0, reason: "image_budget_exhausted" };
  // Standalone image evaluations have their own allowance. Search provides the
  // shared deadline for text, capture and any second decision.
  const timeoutMs = request.image ? 5000 : decisionTiming(settings.route, model).timeoutMs;
  const identity = `${settings.provider}:${settings.route}:${settings.shareText}:${settings.shareImages}:${model}:${timeoutMs}`;
  const route = settings.route as Exclude<typeof settings.route, "local">;
  if (!cached || cached.key !== key || cached.route !== identity) cached = { key, route: identity,
    provider: new JevProvider(key, fetch, model, timeoutMs, route, () => {
      const current = getProviderSettings();
      return current.provider === settings.provider && current.route === settings.route && current.keyEnv === settings.keyEnv &&
        current.shareText && current.shareImages === settings.shareImages && current.textModel === settings.textModel && current.imageModelOverride === settings.imageModelOverride && providerKey(current) === key;
    }, settings.imageModelOverride === model) };
  let sent = false;
  const result = await cached.provider.decide(request, signal, () => { sent = true; });
  recordDecision(result, request.purpose, !!request.image, settings);
  if (sent) report?.({ provider: settings.provider, route: settings.route, status: result.status,
    reason: signal?.aborted && result.reason === "cancelled" ? "timeout" : result.reason,
    elapsedMs: result.elapsedMs, input: request.image ? "image" : "text", usage: result.usage });
  return result;
}
export async function handleDecisionHostMethod(method: string, params: unknown, report?: ReportDecision) {
  if (method === "decision.status") {
    const settings = getProviderSettings(), query = record(record(params).usage) as UsageQuery;
    return { ...providerStatus(), usage: decisionUsage({ provider: query.provider ?? usageProviderId(settings), period: query.period ?? "7d" }), efficiency: decisionBudget.stats() };
  }
  if (method === "decision.saveAndTest") return (await import("./connection.js")).saveAndTestProvider(params);
  if (method === "decision.removeKey") { storeProviderKey(getProviderSettings().route, null); cached = undefined; return providerStatus(); }
  if (method === "decision.configure") { cached = undefined; return configureProvider(params); }
  if (method === "decision.evaluate") {
    const provider = providerStatus();
    let sent = false;
    const result = await decide(params as DecisionRequest, undefined, sample => { sent = true; report?.(sample); });
    if (!sent) report?.({ provider: provider.ready ? provider.provider : "off", route: provider.route, status: result.status, reason: result.reason });
    return result;
  }
  return undefined;
}
