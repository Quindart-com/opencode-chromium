import { z } from "zod";
import { record } from "../../../src/shared/values.ts";
import type { MemoryStore } from "./index.ts";
import { candidateRecipes } from "./store-query.ts";

export const memoryCommandSchema = z.object({
  limit: z.number().int().positive().max(200).optional(), capability: z.string().nullable().optional(), hostname: z.string().nullable().optional(),
  sessionId: z.string().nullable().optional(), sinceId: z.number().int().nullable().optional(), untilId: z.number().int().nullable().optional(),
  query: z.string().nullable().optional(), kind: z.string().optional(), modelId: z.string().nullable().optional(), includeLegacy: z.boolean().optional(),
  steps: z.array(z.object({ action: z.string().nullable().optional(), target: z.unknown().optional() })).max(24).optional(),
  quota_bytes: z.number().nullable().optional(), purge_days: z.number().nullable().optional(), power_user: z.boolean().nullable().optional(),
  days: z.number().nullable().optional(), now: z.number().optional(), profileIds: z.array(z.string()).max(50).nullable().optional(), includeUnattributed: z.boolean().optional(),
  observedUrl: z.string().max(2048).optional(),
  tabId: z.number().int().optional(), patternGrant: z.string().uuid().optional(), patternTicket: z.string().uuid().optional(),
  chainId: z.union([z.string(), z.number()]).nullable().optional(), position: z.number().int().nullable().optional(), action: z.string().nullable().optional(),
  target: z.unknown().optional(), success: z.boolean().nullable().optional(), durationMs: z.number().nullable().optional(), errorCode: z.string().nullable().optional(),
  supersedes: z.number().nullable().optional(), eventType: z.string().optional(), actionId: z.number().nullable().optional(), stepsReused: z.number().nullable().optional(), reason: z.string().nullable().optional(),
});

// Browser-session operations that only need the local store. The extension
// host handles its own tab bindings, contribution grants and admin commands.
export async function sessionMemoryCommand(store: MemoryStore, profileId: string | null, method: string, input: unknown, params = memoryCommandSchema.parse(input)) {
  switch (method) {
    case "memory.captureState": return store.captureState();
    case "memory.stats": return store.status({ profileIds: profileId ? [profileId] : [] });
    case "memory.query": return store.query({ ...params, profileId });
    case "memory.search": return store.search({ ...params, profileId });
    case "memory.recipe": return profileId ? store.findRecipe({ ...params, profileId }) : { match: null };
    case "memory.selectRecipe": {
      const { selectRecipe } = await import("../decisions/recipes.ts");
      const { intent, stepCount } = record(input);
      return await selectRecipe(intent, () => candidateRecipes(store, {
        hostname: params.hostname ?? undefined, stepCount: typeof stepCount === "number" ? stepCount : undefined, profileId: profileId ?? undefined,
      })) ?? { match: null };
    }
    case "memory.recordStep": return store.recordStep({ ...params, success: params.success ?? true, profileId });
    case "memory.finalizeChain": return store.finalizeChain({ ...params, success: params.success ?? true, profileId });
    case "memory.usageEvent": return store.usageEvent({ ...params, eventType: z.string().parse(params.eventType), profileId });
    default: throw new Error("Unsupported session memory method: " + method);
  }
}
