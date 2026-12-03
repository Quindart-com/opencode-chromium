import { catalogDemandIndex, publicCatalogResource, publicCatalogTab } from "./catalog.ts";

export function createDemandPolicy(request = fetch, now = Date.now) {
  let cached: { origin: string; until: number; result: Promise<ReadonlyMap<string, ReturnType<typeof catalogDemandIndex.parse>["sites"][number]["routes"]>> } | undefined;
  async function load(origin: string) {
    const response = await request(origin + "/v1/demand-index", {
      redirect: "error", credentials: "omit", signal: AbortSignal.timeout(1800),
    });
    if (!response.ok || !response.body) throw Error("SITE_DEMAND_POLICY_UNAVAILABLE");
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "", size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 32768) throw Error("SITE_DEMAND_POLICY_TOO_LARGE");
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      await reader.cancel().catch(() => {});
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
