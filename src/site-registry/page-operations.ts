import { z } from "zod";
import { catalogSite } from "./catalog.ts";

// Data-only selectors: no IDs, URLs, attribute values from a page, pseudo-classes or combinator lists.
const name = z.string().regex(/^[a-z][a-zA-Z0-9_]{0,31}$/).refine(s => !["constructor", "prototype"].includes(s));
const token = /^(?:[a-z][a-z0-9-]{0,23})?(?:\.[a-zA-Z_][a-zA-Z0-9_-]{0,30}){0,3}(?:\[role=[a-z]{2,24}\])?$/;
export const selector = z.string().min(1).max(96).refine(value => {
  const parts = value.split(" ");
  return parts.length <= 3 && parts.every(part => part.length && token.test(part));
});
const column = z.strictObject({ name, select: z.union([selector, z.literal(":self")]), optional: z.boolean().optional() });
export const pageOperation = z.strictObject({
  name, rows: selector, mode: z.enum(["list", "one", "count"]),
  columns: z.array(column).max(10),
}).refine(op => (op.mode === "count") === !op.columns.length &&
  (op.mode === "count" || op.columns.some(column => !column.optional)) &&
  new Set(op.columns.map(c => c.name)).size === op.columns.length);
export type PageOperation = z.infer<typeof pageOperation>;
export const operations = z.array(pageOperation).min(1).max(12).refine(ops =>
  new Set(ops.map(op => op.name)).size === ops.length && JSON.stringify(ops).length <= 3500);
export const operationLookup = z.strictObject({ v: z.literal(2), site: catalogSite });
// Shared recipes have a closed vocabulary. Syntax checks alone still allow
// account names in a class, tag, role, operation name or column name.
const words = new Set((
  "list get count read find search all visible unread read active updated selected current latest recent new top total " +
  "item items order orders product products result results inbox mail message messages thread threads sender recipient subject " +
  "date time title subtitle heading header body text summary description name label value status price currency rating reviews " +
  "color size brand category quantity amount number published created author link url image tags tag score points rank " +
  "article articles post posts comment comments story stories issue issues project projects task tasks event events " +
  "table row rows cell column grid listitem card cards entry entries content detail details data meta main primary secondary " +
  "a b i p h1 h2 h3 h4 h5 h6 div span tr td th tbody thead ul ol li dl dt dd section aside strong small em role " +
  "gridcell rowheader columnheader option tab treeitem button self"
).split(" "));
export function shareable(value: string) {
  return value.replace(/[A-Z]/g, letter => " " + letter.toLowerCase()).split(/[ ._=:[\]-]+/).every(word => !word || words.has(word));
}
// Return field paths only. Never echo a rejected identifier in diagnostics.
export function privateFields(op: PageOperation) {
  const issues: string[] = [];
  if (!shareable(op.name)) issues.push("name");
  if (!shareable(op.rows)) issues.push("rows");
  op.columns.forEach((column, index) => {
    if (!shareable(column.name)) issues.push(`columns[${index}].name`);
    if (!shareable(column.select)) issues.push(`columns[${index}].select`);
  });
  return issues;
}
export const sharedOperations = operations.refine(ops => ops.every(op => privateFields(op).length === 0));
export const operationChange = operationLookup.extend({ base: z.number().int().nonnegative(), operations: sharedOperations });
export const operationCatalog = operationLookup.extend({
  revision: z.number().int().nonnegative(), operations: operations.nullable(), pending: operations.nullable(),
});
