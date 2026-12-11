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

function createDemandIndex(request = demandIndexBytes, now = Date.now) {
  let cached: { origin: string; until: number; unavailable?: boolean; result: Promise<ReadonlyMap<string, ReturnType<typeof catalogDemandIndex.parse>["sites"][number]["routes"]> | null> } | undefined;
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
  return (origin: string, retryUnavailable = false) => {
    if (cached?.origin !== origin || cached.until <= now() || (retryUnavailable && cached.unavailable)) {
      const result = load(origin).catch(() => {
        if (cached?.result === result) cached.unavailable = true;
        return null;
      });
      cached = { origin, until: now() + 60_000, result };
    }
    return cached.result;
  };
}

export const publisherDemandIndex = createDemandIndex();

function matchDemandPage(index: typeof publisherDemandIndex) {
  return async (origin: string, page: string) => {
    const url = publicCatalogTab(page);
    if (!url) return null;
    const routes = (await index(origin))?.get(url.hostname);
    return routes?.some(route => publicCatalogResource(url, route)) ? url.hostname : null;
  };
}

export const publisherDemandSite = matchDemandPage(publisherDemandIndex);

export function createDemandPolicy(request = demandIndexBytes, now = Date.now) {
  return matchDemandPage(createDemandIndex(request, now));
}
