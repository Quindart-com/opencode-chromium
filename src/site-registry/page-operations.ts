import { z } from "zod";
import { catalogSite } from "./catalog.ts";

// Keep this file identical in the client and the registry backend.
// Data-only selectors: tags, classes, roles and test IDs. No element IDs, URLs, pseudo-classes or combinator lists.
const name = z.string().regex(/^[a-z][a-zA-Z0-9_]{0,31}$/).refine(s => !["constructor", "prototype"].includes(s));
const token = /^(?:[a-z][a-z0-9-]{0,23})?(?:\.[a-zA-Z_][a-zA-Z0-9_-]{0,30}){0,3}(?:\[role=[a-z]{2,24}\]|\[data-testid="[a-zA-Z][a-zA-Z0-9_-]{0,47}"\])?$/;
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

// Agents on other installations read shared operation and column names, so names use these words only.
// That keeps account names, private labels and instructions out of the catalog. Plurals are implied.
const words = new Set((
  "a add addition account action active activity address age album all amount answer app archive article artist asset assignee " +
  "attachment audio author availability available avatar average b badge balance bar best block blog board body book booking " +
  "bookmark bottom box branch brand breadcrumb build button by byline caption card cart category cell change changed channel " +
  "chapter chat check checkbox city class clip close closed code collection color column comment commit community company " +
  "component condition contact container content contributor conversation copy cost count country course cover create creator currency " +
  "current customer dashboard data date day dd deadline deal default deleted deletion delivery department deployment description " +
  "detail dialog diff difference directory discount discussion distance dl document domain done download draft dropdown dt due " +
  "duration edition email em empty end entry environment episode error event excerpt experience failed feature featured feed " +
  "field file filter find first flag flex flight folder follower following footer for forecast fork format forum free from full " +
  "game gallery genre get goal grid gridcell group guide h1 h2 h3 h4 h5 h6 hashtag head header heading headline height help " +
  "high highlight history home host hotel hour i icon image in inactive inbox index info inner inside insertion invoice issue " +
  "item job key kind label language last latest layout lead league left length lesson level li license like line link list " +
  "listing listitem live location log logo low mail main map market match max media meeting member menu merge merged message " +
  "meta metadata metric milestone min minute mode model modified month more movie music nav navigation name new news next note " +
  "notification number of offer ol old on online open opened option order organization original out outer overview owner p " +
  "package page pagination panel participant payment pending percent percentage person phone photo picture pill place " +
  "player playlist podcast point poll popular position post posted preview previous price primary priority product profile " +
  "program progress project published pull quantity question quote rank rate rating ratio reaction read recent recipe recipient " +
  "recommended record reference region related release removed renamed replies reply report repo repository repost request " +
  "reservation response result review reviewer right role room row rowheader columnheader rule run salary sale schedule score " +
  "screen search season secondary section select selected self seller sender series service session setting severity share " +
  "shipping short show side sidebar size skill sku small snippet song sort source span speaker sponsor sport staff standing " +
  "star start started stat state statistic status step stock store story stream strong style sub subject subscriber subtitle " +
  "subtotal sum summary tab table tag target task tax tbody td team temperature text th thead thread thumbnail ticket tile time " +
  "timeline timestamp title to today toggle top topic total tr track transaction tree treeitem trending tweet type ul " +
  "unread unresolved update updated upload url usage user value vendor venue version video view viewer visible visit visitor " +
  "volume vote watch watcher weather week weight width window with workflow world wrapper year " +
  "alert aside banner combobox div figure listbox menuitem none presentation progressbar radio rowgroup separator slider switch " +
  "tablist tabpanel textbox toolbar tooltip treegrid"
).split(" "));
const known = (word: string) => words.has(word) || word.endsWith("s") && words.has(word.slice(0, -1)) ||
  word.endsWith("ies") && words.has(word.slice(0, -3) + "y") || word.endsWith("es") && words.has(word.slice(0, -2));
const split = (value: string) => value.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
  .toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

// Classes, custom elements and test IDs come from the site's own code, so they need no word list.
// Some sites put account names or record IDs in them. Those must not be shared.
const people = /^(?:user|username|account|member|profile|owner|customer|client|person|people|private|contact|tenant|org|organization|workspace|employee|patient|student)s?\d*$/;
const readable = /^(?:[a-z]+\d{0,3}|\d{1,3}[a-z]{0,2})$/i;
// CSS modules add a build hash, as in file-row__nVsQSE. It identifies a build rather than a record.
const buildHash = /^([a-z][a-zA-Z-]+)__(?=.*\d|.*[A-Z].*[A-Z])[a-zA-Z0-9]{5,8}$/;
const identifiers = (value: string) => value.match(/[a-zA-Z0-9_-]+/g)?.filter(part => part !== "role" && part !== "data-testid") ?? [];
export function shareable(value: string) {
  const role = value.match(/\[role=([a-z]+)/g)?.some(part => !known(part.slice(6)));
  return !role && identifiers(value).every(identifier => {
    const all = split(identifier);
    return identifier.replace(buildHash, "$1").split(/[_-]+/).every(piece => !piece || readable.test(piece)) &&
      !(all.some(word => people.test(word)) && !all.every(known));
  });
}
// Return field paths only. Never echo a rejected identifier in diagnostics.
export function privateFields(op: PageOperation) {
  const issues: string[] = [];
  if (!split(op.name).every(known)) issues.push("name");
  if (!shareable(op.rows)) issues.push("rows");
  op.columns.forEach((column, index) => {
    if (!split(column.name).every(known)) issues.push(`columns[${index}].name`);
    if (!shareable(column.select)) issues.push(`columns[${index}].select`);
  });
  return issues;
}
// The registry cannot tell a site's own class from one named after a person or record.
// The client compares unlisted words with links and text on the live page before sharing.
export function pageChecks(op: PageOperation, site: string) {
  const own = new Set(split(site));
  return [["rows", op.rows] as const, ...op.columns.map((column, index) => [`columns[${index}].select`, column.select] as const)]
    .flatMap(([field, value]) => identifiers(value).flatMap(identifier => {
      const all = split(identifier);
      const rest = all.filter(word => !known(word) && !own.has(word));
      return rest.length ? [...new Set([...rest, rest.join(""), all.join("")])].map(word => ({ field, word })) : [];
    })).filter(check => check.word.length > 2);
}
export const sharedOperations = operations.refine(ops => ops.every(op => privateFields(op).length === 0));
export const operationChange = operationLookup.extend({ base: z.number().int().nonnegative(), operations: sharedOperations });
export const operationCatalog = operationLookup.extend({
  revision: z.number().int().nonnegative(), operations: operations.nullable(),
  // A proposal this version cannot read must not hide the live operations.
  pending: operations.nullable().catch(null),
});
