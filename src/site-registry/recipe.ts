import { catalogOperation, publicCatalogResource, publicCatalogTab } from "./catalog.ts";
import { publicJson } from "./public-json.ts";

// Only these reviewed providers may receive a resource from an unrelated site.
const providers = new Map([
  ["github.com", "https://api.github.com/repos/{owner}/{repository}"],
  ["news.ycombinator.com", "https://hacker-news.firebaseio.com/v0/item/{id}.json"],
]);

export async function executeRecipe(url: URL, recipe: unknown) {
  const { request: { origin, path, responseIdentity }, route, fields } = catalogOperation.parse(recipe);
  const resource = publicCatalogTab(url.href) && publicCatalogResource(url, route);
  if (!resource) throw Error("SITE_HANDLE_MISMATCH");
  const provider = providers.get(url.hostname);
  if (provider ? origin + path !== provider : origin !== url.origin && origin !== "https://api." + url.hostname)
    throw Error("SITE_PROVIDER_MISMATCH");
  const target = origin + path.replace(/\{([^}]+)\}/g, (_, name: string) => encodeURIComponent(resource[name]!));
  const data = await publicJson(target);
  for (const [name, keys] of Object.entries(responseIdentity)) {
    let value = data;
    for (const key of [keys].flat()) {
      if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, key))
        throw Error("SITE_SOURCE_MISMATCH");
      value = Reflect.get(value, key);
    }
    if ((typeof value !== "string" && !Number.isSafeInteger(value)) || String(value) !== resource[name])
      throw Error("SITE_SOURCE_MISMATCH");
  }
  return Object.fromEntries(fields.map(({ name, type }) => {
    const value = data && typeof data === "object" && Object.hasOwn(data, name) ? Reflect.get(data, name) : undefined;
    if (type === "string" ? typeof value !== "string" || value.length > 1024 :
      type === "integer" ? !Number.isSafeInteger(value) : typeof value !== "boolean") throw Error("SITE_SCHEMA_MISMATCH");
    return [name, value];
  }));
}
