import { z } from "zod";
import { catalogSite } from "./catalog.ts";

// Keep this file identical in the client and the registry backend.
// Data-only selectors: tags, classes, roles and test IDs. No element IDs, URLs, pseudo-classes or combinator lists.
const name = z.string().max(32).regex(/^\p{L}[\p{L}\p{M}\p{N}_]*$/u).refine(s => !["constructor", "prototype"].includes(s));
const token = /^(?:[a-z][a-z0-9-]{0,29})?(?:\.[a-zA-Z_][a-zA-Z0-9_-]{0,40}){0,3}(?:\[role=[a-z]{2,24}\]|\[role="[a-z]{2,24}"\]|\[data-testid="[a-zA-Z][a-zA-Z0-9_-]{0,47}"\]|\[aria-label="\p{L}[\p{L}\p{M} -]{0,39}"\]|\[contenteditable\]|\[type="text"\])?$/u;
export const selector = z.string().min(1).max(96).refine(value => {
  const parts = value.match(/(?:[^" ]|"[^"]*")+/g) ?? [];
  return parts.length <= 3 && parts.join(" ") === value && parts.every(part => token.test(part));
});
const scopedSelector = z.union([selector, z.literal(":self")]);
const column = z.strictObject({ name, select: scopedSelector, optional: z.boolean().optional(), editor: scopedSelector.optional() });
const write = z.strictObject({
  kind: z.enum(["create", "edit", "delete", "child"]), key: name,
  container: selector.optional(), open: z.union([scopedSelector, z.strictObject({ enter: scopedSelector })]).optional(), editor: scopedSelector.optional(),
  commit: z.union([z.enum(["enter", "blur"]), z.strictObject({ click: scopedSelector })]).optional(),
  children: selector.optional(),
});
export const pageOperation = z.strictObject({
  name, rows: selector, mode: z.enum(["list", "one", "count", "write"]),
  columns: z.array(column).max(10), write: write.optional(),
}).refine(op => {
  if ((op.mode === "count") !== !op.columns.length ||
      (op.mode !== "count" && !op.columns.some(column => !column.optional)) ||
      new Set(op.columns.map(c => c.name)).size !== op.columns.length) return false;
  const action = op.write;
  if (!action) return op.mode !== "write";
  if (op.mode !== "write" || !op.columns.some(c => c.name === action.key && !c.optional) ||
      (action.kind === "child") !== Boolean(action.children) || (action.kind === "create" && !action.container)) return false;
  return action.kind === "delete" ? Boolean(action.open) && !action.editor && (!action.commit || typeof action.commit === "object")
    : Boolean(action.editor && action.commit);
});
export type PageOperation = z.infer<typeof pageOperation>;
export const operations = z.array(pageOperation).min(1).max(12).refine(ops =>
  new Set(ops.map(op => op.name)).size === ops.length && JSON.stringify(ops).length <= 3500);
export const operationLookup = z.strictObject({ v: z.literal(2), site: catalogSite });

// Common structural words are excluded from comparisons with account values on a live page.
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
  "tablist tabpanel textbox toolbar tooltip treegrid input form textarea contenteditable editor edit delete child parent"
).split(" "));
const known = (word: string) => words.has(word) || word.endsWith("s") && words.has(word.slice(0, -1)) ||
  word.endsWith("ies") && words.has(word.slice(0, -3) + "y") || word.endsWith("es") && words.has(word.slice(0, -2));
const split = (value: string) => value.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2").replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
  .toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);

// Classes, custom elements and test IDs come from the site's own code, so they need no word list.
// Some sites put account names or record IDs in them. Those must not be shared.
const people = /^(?:user|username|account|member|profile|owner|customer|client|person|people|private|contact|tenant|org|organization|workspace|employee|patient|student)s?\d*$/;
const readable = /^(?:[a-z]+\d{0,3}|\d{1,3}[a-z]{0,2})$/i;
// CSS modules add a build hash, as in file-row__nVsQSE. It identifies a build rather than a record.
const buildHash = /^([a-z][a-zA-Z-]+)__(?=.*\d|.*[A-Z].*[A-Z])[a-zA-Z0-9]{5,8}$/;
const identifiers = (value: string) => value.match(/[\p{L}\p{M}\p{N}_-]+/gu)?.filter(part => !["role", "data-testid", "aria-label"].includes(part)) ?? [];
const privateName = (value: string) => /\d{4,}|(?:ignore|override)(?:previous|system)?instructions|password|passcode|apikey|accesstoken|credential|(?:^|\s)private(?:\s|$)/i
  .test(value.toLowerCase()) || split(value).includes("private");
export function shareable(value: string) {
  const role = Array.from(value.matchAll(/\[role="?([a-z]+)/g)).some(([, role]) => !known(role!));
  const labels = Array.from(value.matchAll(/\[aria-label="([^"]+)"\]/g), ([, label]) => label!);
  return !role && !labels.some(privateName) && identifiers(value.replace(/\[aria-label="[^"]+"\]/g, "")).every(identifier => {
    const all = split(identifier);
    return identifier.replace(buildHash, "$1").split(/[_-]+/).every(piece => !piece || readable.test(piece)) &&
      !(all.some(word => people.test(word)) && !all.every(known));
  });
}
// Return field paths only. Never echo a rejected identifier in diagnostics.
export function privateFields(op: PageOperation) {
  const issues: string[] = [];
  if (privateName(op.name)) issues.push("name");
  op.columns.forEach((column, index) => {
    if (privateName(column.name)) issues.push(`columns[${index}].name`);
  });
  for (const [field, value] of selectors(op)) if (!shareable(value)) issues.push(field);
  return issues;
}
function selectors(op: PageOperation): Array<[string, string]> {
  const fields: Array<[string, string | undefined]> = [["rows", op.rows]];
  op.columns.forEach(({ select, editor }, index) => fields.push([`columns[${index}].select`, select], [`columns[${index}].editor`, editor]));
  const write = op.write;
  if (write) fields.push(["write.container", write.container], ["write.open", typeof write.open === "object" ? write.open.enter : write.open], ["write.editor", write.editor],
    ["write.children", write.children], ["write.commit.click", typeof write.commit === "object" ? write.commit.click : undefined]);
  return fields.filter((field): field is [string, string] => field[1] !== undefined);
}
// The registry cannot tell a site's own class from one named after a person or record.
// The client compares unlisted words with links and text on the live page before sharing.
export function pageChecks(op: PageOperation, site: string) {
  const own = new Set(split(site));
  return [...selectors(op), ["name", op.name] as const, ...op.columns.map((column, index) => [`columns[${index}].name`, column.name] as const)]
    .flatMap(([field, value]) => identifiers(value).flatMap(identifier => {
      const all = split(identifier);
      const rest = all.filter(word => !known(word) && !own.has(word));
      return rest.length ? [...new Set([...rest, rest.join(""), all.join("")])].map(word => ({ field, word })) : [];
    })).filter(check => check.word.length > 2);
}
export const sharedOperations = operations.refine(ops => ops.every(op => privateFields(op).length === 0));
const pendingToken = z.string().min(1).max(128).nullable().optional();
export const operationChange = operationLookup.extend({ base: z.number().int().nonnegative(), operations: sharedOperations, pendingToken });
export const operationCatalog = operationLookup.extend({
  revision: z.number().int().nonnegative(), operations: operations.nullable(),
  // A proposal this version cannot read must not hide the live operations.
  pending: operations.nullable().catch(null),
  pendingToken,
});
