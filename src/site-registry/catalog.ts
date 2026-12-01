import { z } from "zod";

const identifier = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const hostLabel = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
export const catalogSite = z.string().max(120).regex(new RegExp("^(?:" + hostLabel + "\\.)+[a-z][a-z0-9-]{1,62}$"))
  .refine(site => !site.split(".").some(label => label.startsWith("xn--")) &&
    !/\.(localhost|local|internal|lan|invalid)$/.test(site));

const segmentValue = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/);
const segment = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("literal"), value: segmentValue }),
  z.strictObject({ kind: z.literal("slug"), name: identifier }),
  z.strictObject({ kind: z.literal("integer"), name: identifier }),
]);
export const catalogPublicRoute = z.array(segment).min(1).max(8).refine(route => {
  const names = route.flatMap(part => part.kind === "literal" ? [] : [part.name]);
  return names.length > 0 && names.length <= 3 && new Set(names).size === names.length;
});
const alias = z.string().max(80).regex(/^[a-z0-9]+(?: [a-z0-9]+)*$/);
const revision = z.number().int().positive();
const field = z.strictObject({
  name: identifier,
  type: z.enum(["string", "integer", "boolean"]),
});
export const catalogOperation = z.strictObject({
  id: identifier,
  revision,
  route: catalogPublicRoute,
  aliases: z.array(alias).min(1).max(6),
  fields: z.array(field).min(1).max(8).refine(fields => new Set(fields.map(value => value.name)).size === fields.length),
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
  v: z.literal(1),
  site: catalogSite,
  operations: z.array(catalogOperation).max(16).refine(operations => new Set(operations.map(value => value.id)).size === operations.length),
});
export const catalogReadInput = z.strictObject({
  v: z.literal(1),
  site: catalogSite,
  operation: identifier,
  revision,
  resource: z.record(identifier, segmentValue).refine(resource => {
    const count = Object.keys(resource).length;
    return count > 0 && count <= 3;
  }),
});
export type CatalogOperation = z.infer<typeof catalogOperation>;
export type CatalogManifest = z.infer<typeof catalogManifest>;
export type CatalogReadInput = z.infer<typeof catalogReadInput>;

export function publicCatalogTab(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && !url.port &&
        !url.search && !url.hash && catalogSite.safeParse(url.hostname).success) return url;
  } catch { /* A non-web tab has no catalog resource. */ }
  return null;
}

export function publicCatalogResource(url: URL, route: CatalogOperation["route"]) {
  const parts = url.pathname.slice(1).split("/");
  if (parts.length !== route.length) return null;
  const resource: Record<string, string> = Object.create(null);
  for (const [index, part] of route.entries()) {
    const value = parts[index]!;
    if (part.kind === "literal") {
      if (value !== part.value) return null;
    } else {
      if (!segmentValue.safeParse(value).success || (part.kind === "integer" && !/^[1-9]\d{0,14}$/.test(value))) return null;
      resource[part.name] = value;
    }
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

export function verifiedCatalogResult(response: unknown, input: CatalogReadInput, operation: CatalogOperation) {
  const values = Object.fromEntries(operation.fields.map(({ name, type }) => [
    name,
    type === "string" ? z.string().max(1024) : type === "integer" ? z.number().int() : z.boolean(),
  ]));
  const { data } = z.strictObject({
    v: z.literal(1),
    site: z.literal(input.site),
    operation: z.literal(input.operation),
    revision: z.literal(input.revision),
    resource: z.strictObject(Object.fromEntries(Object.entries(input.resource).map(([key, value]) => [key, z.literal(value)]))),
    data: z.strictObject(values),
  }).parse(response);
  return data;
}
