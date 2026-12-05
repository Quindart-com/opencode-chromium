import { isLunaDecisionModel } from "../../../src/shared/decision-catalog.ts";

export const DEFAULT_DECISION_TIMEOUT_MS = 1500;

export function decisionTiming(route: string, model: string | null) {
  // The slowest correct Luna text result in the synthetic sample took 2.54 s.
  // Leave room for local overhead, and reserve time for a second opinion only
  // when the first answer arrives early enough.
  return isLunaDecisionModel(route, model)
    ? { timeoutMs: 3000, imageReserveMs: 1750 }
    : { timeoutMs: DEFAULT_DECISION_TIMEOUT_MS, imageReserveMs: 350 };
}
