/** Fixed service URLs are a credential boundary; model choices are explicit settings. */
export const decisionServices = {
  typesafe: { label: "TypeSafe", keyEnv: "TYPESAFE_API_KEY", endpoint: "https://api.typesafe.ai/v1/systemone" },
  openrouter: { label: "OpenRouter", keyEnv: "OPENROUTER_API_KEY", endpoint: "https://openrouter.ai/api/alpha/decisions" },
  openai: { label: "OpenAI Platform", keyEnv: "OPENAI_API_KEY", endpoint: "https://api.openai.com/v1/decisions" },
} as const;
export type DecisionRoute = keyof typeof decisionServices;
/** Local inference has no service, endpoint, credential or network boundary. */
export const decisionLocalRoute = "local" as const;
export type DecisionSettingRoute = DecisionRoute | typeof decisionLocalRoute;
export type DecisionFamily = "jev" | "openai-decisions" | "onejev-local";
export const decisionFamilies = { jev: "Jev", "openai-decisions": "Luna", "onejev-local": "OneJev" } as const;
export const decisionChoices = [
  { id: "jev-openrouter", provider: "jev", route: "openrouter", model: "typesafe/jev-1.13-20260917", imageModel: "typesafe/jev-1.14", aliases: ["typesafe/jev-1.13"] },
  { id: "jev-typesafe", provider: "jev", route: "typesafe", model: "jev-1.13.0", imageModel: "jev-1.14.0", aliases: [] },
  { id: "openai-decisions", provider: "openai-decisions", route: "openrouter", model: "openai/gpt-6-luna-decisions", imageModel: "openai/gpt-6-luna-decisions", aliases: [] },
  { id: "openai-direct", provider: "openai-decisions", route: "openai", model: "gpt-6-luna", imageModel: "gpt-6-luna", aliases: [] },
  { id: "onejev-local", provider: "onejev-local", route: "local", model: "onejev1.6-0.8b", imageModel: "onejev1.6-0.8b", aliases: [] },
] satisfies Array<{ id: string; provider: DecisionFamily; route: DecisionSettingRoute; model: string; imageModel: string; aliases: string[] }>;
export const LOCAL_ONEJEV_MODEL = "onejev1.6-0.8b";
export function decisionChoice(settings: { provider: string; route: string }) { return decisionChoices.find(choice => choice.provider === settings.provider && choice.route === settings.route); }
export function isLocalDecisionRoute(route: string): boolean { return route === decisionLocalRoute; }
export function decisionServiceLabel(route: string): string | undefined {
  if (isLocalDecisionRoute(route)) return "Local (this computer)";
  return Object.hasOwn(decisionServices, route) ? decisionServices[route as DecisionRoute].label : undefined;
}
export function decisionFamilyLabel(provider: string): string { return Object.hasOwn(decisionFamilies, provider) ? decisionFamilies[provider as DecisionFamily] : ""; }
function datedModel(model: string, base: string) {
  return model.startsWith(base + "-") && /^(?:\d{8}|\d{4}-\d{2}-\d{2})$/.test(model.slice(base.length + 1));
}
export function isLunaDecisionModel(route: string, model: string | null) {
  return model !== null && decisionChoices.some(choice => choice.provider === "openai-decisions" && choice.route === route &&
    [choice.model, choice.imageModel, ...choice.aliases].some(id => model === id || datedModel(model, id)));
}
export function decisionModelMatches(requested: string, returned: string, route: string) {
  if (requested === returned) return true;
  if (isLunaDecisionModel(route, requested)) {
    return decisionChoices.some(choice => choice.provider === "openai-decisions" && choice.route === route &&
      [choice.model, choice.imageModel, ...choice.aliases].includes(requested)) && isLunaDecisionModel(route, returned);
  }
  const aliases = decisionChoices.filter(choice => choice.route === route).flatMap(choice => [...choice.aliases, choice.imageModel, choice.model]);
  return route === "openrouter" && aliases.includes(requested) && /^\d{8}$/.test(returned.slice(requested.length + 1)) && returned.startsWith(requested + "-");
}
export function decisionImageCapable(route: string, model: string) { return isLocalDecisionRoute(route) || isLunaDecisionModel(route, model) || decisionChoices.some(choice => choice.route === route && choice.imageModel === model); }
export function legacyDecisionIdentity(model: string | null) {
  if (!model) return undefined;
  const found = decisionChoices.filter(choice => [choice.model, choice.imageModel, ...choice.aliases].some(candidate => decisionModelMatches(candidate, model, choice.route)));
  return found.length === 1 ? { route: found[0]!.route, provider: found[0]!.provider } : undefined;
}

export type UsagePeriod = "7d" | "30d" | "last-week" | "last-year" | "all";
export interface UsageQuery { provider?: string; period?: UsagePeriod }
export interface UsageTotals {
  calls: number; selected: number; abstained: number; tests: number; inputTokens: number; outputTokens: number;
  reportedCost: number; costReportedCalls: number; usageReportedCalls: number; averageMs: number; lastMs: number;
}
export interface UsageProvider extends UsageTotals { id: string; provider: string; route: string; model: string | null }
export interface UsageDay extends UsageTotals { date: string; endDate?: string }
export interface UsageReport extends UsageTotals {
  window: string; period: UsagePeriod; selectedProvider: string; providers: UsageProvider[]; daily: UsageDay[];
}
