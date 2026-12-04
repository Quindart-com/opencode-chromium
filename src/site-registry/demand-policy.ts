import { catalogDemandIndex, publicCatalogResource, publicCatalogTab } from "./catalog.ts";
import { openRegistryResponse } from "./client.ts";

async function* demandIndexBytes(url: string, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const response = await openRegistryResponse(url, { method: "GET", signal });
  if (response.statusCode !== 200) {
    response.destroy();
    throw Error("SITE_DEMAND_POLICY_UNAVAILABLE");
  }
  yield* response;
}

export function createDemandPolicy(request = demandIndexBytes, now = Date.now) {
  let cached: { origin: string; until: number; result: Promise<ReadonlyMap<string, ReturnType<typeof catalogDemandIndex.parse>["sites"][number]["routes"]>> } | undefined;
  async function load(origin: string) {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "", size = 0;
    for await (const value of request(origin + "/v1/demand-index", AbortSignal.timeout(5000))) {
      size += value.byteLength;
      if (size > 32768) throw Error("SITE_DEMAND_POLICY_TOO_LARGE");
      text += decoder.decode(value, { stream: true });
    }
    return new Map(catalogDemandIndex.parse(JSON.parse(text + decoder.decode())).sites.map(entry => [entry.site, entry.routes]));
  }
  return async (origin: string, page: string) => {
    const url = publicCatalogTab(page);
    if (!url) return null;
    if (cached?.origin !== origin || cached.until <= now()) {
      const result = load(origin).catch(() => new Map());
      cached = { origin, until: now() + 60_000, result };
    }
    const routes = (await cached.result).get(url.hostname);
    return routes?.some(route => publicCatalogResource(url, route)) ? url.hostname : null;
  };
}
