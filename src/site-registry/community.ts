import { z } from "zod";
import { catalogSite } from "./catalog.ts";

// The wire format has no free text, selectors, scripts, addresses or page values.
export const pageField = z.enum(["title", "subtitle", "author", "date", "price", "currency", "availability",
  "rating", "reviews", "brand", "description", "category", "sku", "version", "status", "name", "location", "duration"]);
export const pageSource = z.enum(["documentTitle", "heading", "mainHeading", "articleHeading", "subheading",
  "firstParagraph", "articleSummary", "time", "authorLink", "breadcrumb", "headline", "name", "author",
  "datePublished", "dateModified", "price", "priceCurrency", "availability", "ratingValue", "reviewCount",
  "brand", "description", "category", "sku", "version", "location", "duration"]);
export const pageFields = z.array(z.strictObject({ field: pageField, source: pageSource })).min(1).max(12)
  .refine(rows => new Set(rows.map(row => row.field)).size === rows.length);
export type PageFields = z.infer<typeof pageFields>;
export const communityLookup = z.strictObject({ v: z.literal(1), site: catalogSite });
export const communityChange = communityLookup.extend({ base: z.number().int().nonnegative(), fields: pageFields });
export const communityCatalog = communityLookup.extend({
  revision: z.number().int().nonnegative(), fields: pageFields.nullable(), pending: pageFields.nullable(),
});
