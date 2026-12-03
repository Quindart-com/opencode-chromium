import { z } from "zod";
import { record } from "../../../src/shared/values.ts";
import { selectRecipe } from "../decisions/recipes.ts";
import { memoryCommandSchema } from "./commands.ts";
import type { MemoryStore } from "./index.ts";
import { candidateRecipes } from "./recipe-candidates.ts";

// Browser-session operations that only need the local store. The extension
// host handles its own tab bindings, contribution grants and admin commands.
export async function sessionMemoryCommand(store: MemoryStore, profileId: string | null, method: string, input: unknown) {
  const params = memoryCommandSchema.parse(input);
  switch (method) {
    case "memory.captureState": return store.captureState();
    case "memory.stats": return store.status(params);
    case "memory.query": return store.query(params);
    case "memory.search": return store.search({ ...params, profileId });
    case "memory.recipe": return store.findRecipe(params);
    case "memory.selectRecipe": {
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
