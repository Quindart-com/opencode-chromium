import { isLocalDecisionRoute,isLunaDecisionModel } from "../../../src/shared/decision-catalog.ts";

export const DEFAULT_DECISION_TIMEOUT_MS = 1500;

export function decisionTiming(route: string, model: string | null) {
  // Local OneJev runs on this CPU: the warm optimized decision is ~0.5 s, while
  // an uncertain near-tie recomputes in exact FP32 (~1.3 s worst measured).
  if (isLocalDecisionRoute(route)) return { timeoutMs: 3500, imageReserveMs: 1400 };
  // The slowest correct Luna text result in the synthetic sample took 2.54 s.
  // Leave room for local overhead, and reserve time for a second opinion only
  // when the first answer arrives early enough.
  return isLunaDecisionModel(route, model)
    ? { timeoutMs: 3000, imageReserveMs: 1750 }
    : { timeoutMs: DEFAULT_DECISION_TIMEOUT_MS, imageReserveMs: 350 };
}
