import { catalogIndex, catalogManifest, matchCatalogTask, type CatalogOperation } from "./catalog.ts";
import { registryRequest, type CatalogRoute } from "./client.ts";

type RequestCatalog = (profile: string, route: CatalogRoute, input: unknown, signal: AbortSignal, grant: string) => Promise<unknown>;
interface Target {
  profile: string;
  grant: string;
  url: URL;
}

const cacheMs = 60_000;

export function createCatalogClient(request: RequestCatalog = registryRequest, now = Date.now) {
  const cache = new Map<string, { expiry: number; pending: Promise<unknown>; backoff: number }>();

  function load(target: Target, route: "catalog-index" | "catalog-site", site?: string) {
    const key = JSON.stringify([target.profile, target.grant, route, site]);
    const hit = cache.get(key);
    if (hit && hit.expiry > now()) return hit.pending;
    if (!hit && cache.size >= 128) cache.delete(cache.keys().next().value!);
    const pending = request(target.profile, route, site ? { v: 2, site } : { v: 1 }, AbortSignal.timeout(5000), target.grant);
    const entry = { expiry: now() + cacheMs, pending, backoff: 0 };
    cache.set(key, entry);
    const retrySoon = () => {
      entry.backoff = Math.min((hit?.backoff || 2500) * 2, cacheMs);
      entry.expiry = now() + entry.backoff;
    };
    // Newly published operations should appear quickly after a pre-publication miss.
    void pending.then(value => {
      if (route === "catalog-site" && !catalogManifest.safeParse(value).data?.operations.length) retrySoon();
    }, retrySoon);
    return pending;
  }

  async function admits(target: Target) {
    try {
      const { sites } = catalogIndex.parse(await load(target, "catalog-index"));
      return sites.includes(target.url.hostname);
    } catch (error) {
      if (error instanceof Error && [404, 405].includes(Number(Reflect.get(error, "status")))) return false;
      throw error;
    }
  }

  async function manifest(target: Target) {
    if (!(await admits(target))) return null;
    const value = catalogManifest.parse(await load(target, "catalog-site", target.url.hostname));
    if (value.site !== target.url.hostname) throw Error("SITE_CATALOG_MISMATCH");
    return value;
  }

  return {
    invalidate(target: Target) {
      cache.delete(JSON.stringify([target.profile, target.grant, "catalog-site", target.url.hostname]));
      cache.delete(JSON.stringify([target.profile, target.grant, "catalog-index", undefined]));
    },
    async resolve(target: Target, task: string) {
      const current = await manifest(target);
      return current ? matchCatalogTask(current, target.url, task).map(({ operation }) => operation) : [];
    },
    async current(target: Target, operation: CatalogOperation) {
      const value = await manifest(target);
      const match = value?.operations.find(item => item.id === operation.id && item.revision === operation.revision);
      if (!match) throw Error("SITE_REVOKED_OR_MISSING");
      return match;
    },
  };
}
