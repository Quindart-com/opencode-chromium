import { embedMemoryTexts } from "../../native-host/src/semantic-search.ts";
import { sessionMemoryCommand } from "../../native-host/src/memory/session-commands.ts";
import { EmbedQueue,MemoryStore,embeddingEnabled,memoryRootDir } from "./index.ts";

export function openLocalMemoryStore() {
  const root = memoryRootDir();
  let queue = null;
  if (embeddingEnabled()) {
    queue = new EmbedQueue({
      embed: async (texts) => embedMemoryTexts(texts),
      onResults: (rows, model, dims, embeddingProfile) => {
        store?.applyEmbeddings(rows, model, dims, embeddingProfile);
      },
    });
    queue.setQueryEmbedder(async (query) => {
      const result = await embedMemoryTexts([query]);
      return { vector: result?.vectors?.[0] ?? null, model: result?.model ?? null, dims: result?.dims ?? null, embeddingProfile: result?.embeddingProfile ?? null };
    });
  }
  const store = new MemoryStore({ root, embedQueue: queue });
  if (queue) queue.onResults = (rows, model, dims, embeddingProfile) => store.applyEmbeddings(rows, model, dims, embeddingProfile);
  return store;
}

export function openProfileMemory(profile: { profileId: string; profileLabel: string; browserName: string }) {
  const store = openLocalMemoryStore();
  try { store.profiles.register(profile); }
  catch (error) { store.close(); throw error; }
  return {
    request: (method: string, params: Record<string, unknown>) => sessionMemoryCommand(store, profile.profileId, method, params),
    close: () => store.close(),
  };
}
