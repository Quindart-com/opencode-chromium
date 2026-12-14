import { z } from "zod";

const identifier = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const hostLabel = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
export const catalogSite = z.string().max(120).regex(new RegExp("^(?:" + hostLabel + "\\.)+[a-z][a-z0-9-]{1,62}$"))
  .refine(site => !site.split(".").some(label => label.startsWith("xn--")) &&
    !/\.(localhost|local|internal|lan|invalid)$/.test(site));

// Keep tenant-specific hosts local. Never silently rewrite a hostname to its parent.
export const communitySite = catalogSite.refine(site =>
  /^(?:(?:www|app|mail|docs|news|shop|store|support|developer|community|forum|blog|calendar|drive|maps|search|music|video|web|dashboard|console|api)\.)?[a-z][a-z0-9-]*(?:\.(?:co|com|org|net|ac))?\.[a-z]{2,24}$/.test(site) &&
  !/\d{5}|\.(?:home|corp|private|intranet|onion|arpa)$/.test(site));

const segmentValue = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/);
const segment = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("literal"), value: segmentValue }),
  z.strictObject({ kind: z.literal("slug"), name: identifier }),
  z.strictObject({ kind: z.literal("integer"), name: identifier }),
]);
const pathSegments = z.array(segment).min(1).max(8);
const queryBinding = z.strictObject({ key: identifier, name: identifier, kind: z.enum(["slug", "integer"]) });
const routeShape = z.union([
  pathSegments,
  z.strictObject({
    path: pathSegments,
    query: z.array(queryBinding).min(1).max(3).refine(query => new Set(query.map(part => part.key)).size === query.length),
  }),
]);

export function catalogRouteParameters(route: z.infer<typeof routeShape>) {
  const path = Array.isArray(route) ? route : route.path;
  const parameters = path.filter(part => part.kind !== "literal");
  return Array.isArray(route) ? parameters : [...parameters, ...route.query];
}

export const catalogPublicRoute = routeShape.refine(route => {
  const names = catalogRouteParameters(route).map(part => part.name);
  return names.length > 0 && names.length <= 3 && new Set(names).size === names.length;
});
const alias = z.string().max(80).regex(/^[a-z0-9]+(?: [a-z0-9]+)*$/);
const operationKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_./-]{0,95}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const catalogProposal = z.strictObject({
  operationId: operationKey,
  aliases: z.array(alias).min(1).max(6),
  fields: z.array(identifier).min(1).max(8),
});
export const catalogGenerationJob = z.strictObject({
  site: catalogSite,
  source: digest,
  rank: z.number().int().min(1).max(48),
  operations: z.array(z.strictObject({
    operationId: operationKey,
    aliases: z.array(alias).min(1).max(6),
    publicFields: z.array(identifier).min(1).max(8),
  })).min(1).max(16),
});
export const catalogGenerationInput = z.strictObject({
  v: z.literal(1),
  receipt: z.string().uuid(),
  site: catalogSite,
  source: digest,
  client: z.strictObject({
    platform: z.enum(["win32", "linux", "darwin", "other"]),
    arch: z.enum(["x64", "arm64", "ia32", "arm", "other"]),
    browser: z.enum(["chromium", "firefox", "unknown"]),
    extensionVersion: z.string().regex(/^\d{1,6}(?:\.\d{1,6}){1,3}$/).nullable(),
    runtimeVersion: z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/),
  }).optional(),
  proposals: z.array(catalogProposal).min(1).max(16),
}).refine(value => new TextEncoder().encode(JSON.stringify(value)).length <= 4096);
export const catalogGenerationResult = z.strictObject({
  receipt: z.string().uuid(),
  outcome: z.enum(["pending", "registered", "unchanged", "unavailable"]),
  revision: z.number().int().positive().nullable(),
});
const revision = z.number().int().positive();
const field = z.strictObject({
  name: identifier,
  type: z.enum(["string", "integer", "boolean"]),
});
const property = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)
  .refine(name => !["constructor", "prototype"].includes(name));
const request = z.strictObject({
  origin: z.string().max(150).regex(/^https:\/\/[a-z0-9.-]+$/),
  path: z.string().max(512).regex(/^(?:\/(?:[A-Za-z0-9_][A-Za-z0-9_.-]*|\{[a-z][a-z0-9_-]*\}(?:\.json)?))+$/),
  responseIdentity: z.record(identifier, z.union([property, z.array(property).min(1).max(4)])),
});
export const catalogOperation = z.strictObject({
  id: identifier,
  revision,
  route: catalogPublicRoute,
  request,
  aliases: z.array(alias).min(1).max(6),
  fields: z.array(field).min(1).max(8).refine(fields => new Set(fields.map(value => value.name)).size === fields.length),
}).refine(({ route, request }) => {
  const names = catalogRouteParameters(route).map(part => part.name);
  const slots = Array.from(request.path.matchAll(/\{([^}]+)\}/g), match => match[1]);
  return names.length === slots.length && names.length === Object.keys(request.responseIdentity).length &&
    names.every(name => slots.includes(name) && Object.hasOwn(request.responseIdentity, name));
});

export const catalogIndex = z.strictObject({
  v: z.literal(1),
  sites: z.array(catalogSite).max(48).refine(sites => new Set(sites).size === sites.length),
});
export const catalogDemandIndex = z.strictObject({
  v: z.literal(1),
  sites: z.array(z.strictObject({ site: catalogSite, routes: z.array(catalogPublicRoute).min(1).max(3) })).max(48)
    .refine(sites => new Set(sites.map(value => value.site)).size === sites.length),
});
export const catalogManifest = z.strictObject({
  v: z.literal(2),
  site: catalogSite,
  operations: z.array(catalogOperation).max(16).refine(operations => new Set(operations.map(value => value.id)).size === operations.length),
});
export type CatalogOperation = z.infer<typeof catalogOperation>;
export type CatalogManifest = z.infer<typeof catalogManifest>;

export function publicCatalogTab(value: string, { pageMapping = false } = {}) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && !url.port &&
        url.search.length <= 512 && (pageMapping || !url.hash) && catalogSite.safeParse(url.hostname).success) return url;
  } catch { /* A non-web tab has no catalog resource. */ }
  return null;
}

export function publicCatalogResource(url: URL, route: CatalogOperation["route"]) {
  const routePath = Array.isArray(route) ? route : route.path;
  const query = Array.isArray(route) ? [] : route.query;
  const rawQuery = url.search.slice(1);
  if (rawQuery && rawQuery.split("&").length !== query.length) return null;
  if (url.searchParams.size !== query.length) return null;
  const parts = url.pathname.slice(1).split("/");
  if (parts.length !== routePath.length) return null;
  const resource: Record<string, string> = Object.create(null);
  function bind(part: { kind: "slug" | "integer"; name: string }, value: string | null) {
    if (value === null || !segmentValue.safeParse(value).success ||
        (part.kind === "integer" && !/^[1-9]\d{0,14}$/.test(value))) return false;
    resource[part.name] = value;
    return true;
  }
  for (const [index, part] of routePath.entries()) {
    const value = parts[index]!;
    if (part.kind === "literal") {
      if (value !== part.value) return null;
    } else if (!bind(part, value)) return null;
  }
  for (const part of query) {
    if (!bind(part, url.searchParams.get(part.key))) return null;
  }
  return resource;
}

export function matchCatalogTask(manifest: CatalogManifest, url: URL, query: string) {
  if (manifest.site !== url.hostname) return [];
  const task = query.trim().toLowerCase().replace(/\?$/, "").trim().replace(/\s+/g, " ");
  return manifest.operations.flatMap(operation => {
    if (!operation.aliases.includes(task)) return [];
    const resource = publicCatalogResource(url, operation.route);
    return resource ? [{ operation, resource }] : [];
  });
}
