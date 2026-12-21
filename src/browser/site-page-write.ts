import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import type { PageOperation } from "../site-registry/page-operations.ts";
import { sitePageDom } from "./site-page-dom.ts";

const text = z.string().trim().min(1).max(512).refine(value => !Array.from(value).some(char => {
  const code = char.charCodeAt(0);
  return code === 127 || code < 32 && code !== 9;
}));
const change = z.strictObject({ match: text.optional(), value: text.optional() });
export const siteChanges = z.array(change).min(1).max(50).refine(items => JSON.stringify(items).length <= 12000);
export type SiteChange = z.infer<typeof change>;
export type WriteOperation = PageOperation & { write: NonNullable<PageOperation["write"]> };
export const itemStatus = z.enum(["ready", "verified", "already_present", "missing", "ambiguous", "conflict", "control_missing", "uncertain", "not_run"]);
export type ItemStatus = z.infer<typeof itemStatus>;
export type SiteWritePlan = {
  scope: string; site: string; tabId: number; revision: number; operation: WriteOperation;
  epoch: number; changes: SiteChange[]; preview: ItemStatus[];
};
// Only the worker that takes the runtime approval token enters an apply scope.
export const siteWriteScope = new AsyncLocalStorage<{ plan?: SiteWritePlan; apply?: true }>();
export const normalizeSiteText = (value: string) => value.replace(/\s+/g, " ").trim();

export function checkChanges(kind: WriteOperation["write"]["kind"], changes: SiteChange[]) {
  for (const item of changes) {
    if ((kind !== "create") !== (item.match !== undefined) || (kind !== "delete") !== (item.value !== undefined) ||
        item.match && item.value && kind === "edit" && normalizeSiteText(item.match) === normalizeSiteText(item.value))
      throw Error("SITE_INVALID_ARGUMENT");
  }
  // A record can be edited/deleted only once per list. Multiple distinct children
  // can be added to the same parent, but the destination key must stay unique.
  const keys = changes.map(({ match, value }) => {
    const old = normalizeSiteText(match ?? "");
    const next = normalizeSiteText(value ?? "");
    return kind === "child" ? [JSON.stringify([old, next])] : [old, next].filter(Boolean);
  });
  const counts = new Map<string, number>();
  for (const key of keys.flat()) counts.set(key, (counts.get(key) ?? 0) + 1);
  return keys.map(list => list.some(key => counts.get(key)! > 1));
}

type DocumentWrite = {
  url: string; op: WriteOperation; epoch?: number; deadline?: number;
  changes: SiteChange[]; chunk?: boolean;
};

export function writeExpression(input: DocumentWrite) {
  return `(${siteWriteDocument.toString()})(${JSON.stringify(input)}, (${sitePageDom.toString()})())`;
}

// Serialized with validated data. No selectors, parameters or page values become code.
async function siteWriteDocument(input: DocumentWrite, dom: ReturnType<typeof sitePageDom>) {
  const { url, op, epoch, deadline, changes, chunk } = input;
  const { pick, unique, normalize, editable, editorText, columnValue, rowNodes, visible } = dom;
  const { kind, container, key, open, editor, commit, children } = op.write;
  const result = (data: unknown) => ({ url: location.href, epoch: performance.timeOrigin, data });
  const current = () => location.href === url && (epoch === undefined || performance.timeOrigin === epoch) &&
    (deadline === undefined || Date.now() < deadline);
  if (!current()) return result(null);
  const root = container ? unique(pick(document, container)) : document;
  if (!root) return result(chunk ? 'control_missing' : { rows: 0, available: false, statuses: changes.map(() => 'control_missing') });
  const keyColumn = op.columns.find(c => c.name === key)!;
  const column = kind === 'edit' && !keyColumn.editor ? { ...keyColumn, editor } : keyColumn;
  const opener = typeof open === 'object' ? open.enter : open;
  const keys = (scope: HTMLElement | Document, selector: string, readEditor = true) => {
    const { rows: entries, clipped } = rowNodes(scope, selector);
    if (clipped) return null;
    const indexed = new Map<string, HTMLElement[]>();
    for (const row of entries) {
      const value = normalize(columnValue(row, column, readEditor, children && selector === op.rows ? `${op.rows},${children}` : selector).text);
      if (!value) continue;
      const previous = indexed.get(value);
      if (previous) previous.push(row);
      else indexed.set(value, [row]);
    }
    return indexed;
  };
  const select = (scope: HTMLElement, selector?: string, allowNested = false) => selector
    ? unique(allowNested || kind === 'create' ? pick(scope, selector) : dom.owned(scope, selector, children ? `${op.rows},${children}` : op.rows))
    : undefined;
  const button = (node?: HTMLElement): node is HTMLElement => Boolean(node && !node.matches(':disabled, input, select, textarea') &&
    !node.closest('[inert], [aria-disabled="true"], [contenteditable]'));
  const initial = keys(root, op.rows);
  function inspect(item: SiteChange, index = initial) {
    if (!index) return { status: 'ambiguous' as const };
    const matching = item.match ? index.get(normalize(item.match)) ?? [] : [];
    if (matching.length > 1) return { status: 'ambiguous' as const };
    const row = matching[0];
    const scope = kind === 'create' ? root : row;
    if (!scope) return { status: 'missing' as const };
    if (!(scope instanceof HTMLElement)) return { status: 'control_missing' as const };
    const destination = kind === 'child' ? keys(scope, children!) : index;
    if (!destination) return { status: 'ambiguous' as const };
    const duplicates = item.value ? destination.get(normalize(item.value))?.length ?? 0 : 0;
    if (duplicates > 1) return { status: 'ambiguous' as const };
    if (duplicates) return { status: kind === 'edit' ? 'conflict' as const : 'already_present' as const };
    return { status: usable(scope) ? 'ready' as const : 'control_missing' as const, scope };
  }
  function usable(scope: HTMLElement) {
    const field = select(scope, editor, kind === 'child' && !open);
    if (editable(field)) return typeof commit !== 'object' || button(select(scope, commit.click, kind === 'child')) || Boolean(open);
    return button(select(scope, opener)) && (kind !== 'delete' || typeof commit !== 'object' || opener !== commit.click);
  }
  if (!chunk) {
    const samples = kind === 'create' ? [root] : initial ? Array.from(initial.values(), entries => entries[0]!) : [];
    return result({ rows: initial ? Array.from(initial.values()).reduce((n, rows) => n + rows.length, 0) : 0,
      available: samples.some(scope => scope instanceof HTMLElement && usable(scope)), statuses: changes.map(item => inspect(item).status) });
  }
  const item = changes[0]!;
  const { status, scope } = inspect(item);
  if (status !== 'ready' || !scope) return result(status);
  let dispatched = false;
  const done = (unstarted: ItemStatus = 'control_missing') => result(dispatched ? 'uncertain' : unstarted);
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const nextTask = () => new Promise<void>(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); channel.port2.close(); resolve(); };
    channel.port2.postMessage(null);
  });
  const bound = () => current() && (root === document || root instanceof HTMLElement && visible(root) && unique(pick(document, container!)) === root);
  const safeFocus = (node?: HTMLElement) => {
    const active = document.activeElement;
    return !(active instanceof HTMLElement) || !active.matches('input,textarea,select,[contenteditable]') ||
      active === node || editable(active) && !normalize(editorText(active));
  };
  const click = (node?: HTMLElement) => {
    if (!button(node) || !bound() || !scope.contains(node) || !visible(node)) return false;
    dispatched = true;
    node.click();
    return true;
  };
  const enter = (node: HTMLElement) => {
    const event = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
    node.dispatchEvent(new KeyboardEvent('keydown', event));
    if (bound() && document.activeElement === node) node.dispatchEvent(new KeyboardEvent('keyup', event));
  };
  let field = select(scope, editor, kind === 'child' && !open);
  if (!safeFocus(field)) return done('conflict');
  if (kind === 'delete' || !editable(field)) {
    const control = select(scope, opener);
    if (typeof open === 'object') {
      if (!button(control) || !bound()) return done();
      dispatched = true;
      control.focus();
      if (document.activeElement !== control || !bound()) return done();
      enter(control);
    } else if (!click(control)) return done();
    const wanted = kind === 'delete' ? typeof commit === 'object' && commit.click : editor;
    if (wanted) {
      const until = Date.now() + 1200;
      do {
        if (!bound() || !scope.isConnected) return done();
        field = select(scope, wanted, kind === 'child');
        if (kind === 'delete' ? button(field) : editable(field)) break;
        await wait(50);
      } while (Date.now() < until);
      if (kind === 'delete' && !click(field)) return done();
    }
  }
  if (kind !== 'delete') {
    if (!editable(field) || !bound() || !safeFocus(field) || !scope.contains(field) || !visible(field)) return done();
    if (typeof commit === 'object' && !button(select(scope, commit.click, kind === 'child'))) return done();
    const value = item.value!;
    dispatched = true;
    field.focus();
    if (document.activeElement !== field || !bound()) return done();
    if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
      const prototype = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, value);
    } else field.textContent = value;
    field.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText', data: value }));
    if (!bound()) return done();
    if (commit === 'enter') {
      if (document.activeElement !== field || !visible(field)) return done();
      enter(field);
    } else if (commit === 'blur') {
      if (document.activeElement !== field) return done();
      field.blur();
    } else if (!click(select(scope, commit?.click, kind === 'child'))) return done();
  }
  function verified() {
    const readable = keys(root!, op.rows);
    if (!readable) return false;
    const old = item.match ? readable.get(normalize(item.match)) ?? [] : [];
    if (kind === 'delete') return !old.length && !scope!.isConnected;
    if (kind === 'edit' && old.length) return false;
    if (kind === 'child' && old.length !== 1) return false;
    const saved = kind === 'child' ? keys(old[0]!, children!, false) : keys(root!, op.rows, false);
    return saved?.get(normalize(item.value!))?.length === 1;
  }
  // Require two confirming reads after dispatch. A failed or timed-out check is
  // uncertain even when the UI was optimistically updated during the attempt.
  const until = Date.now() + 1800;
  let confirmed = false;
  await nextTask();
  do {
    if (!bound()) return done();
    const matched = verified();
    if (matched && confirmed) return result('verified');
    confirmed = matched;
    if (confirmed) await nextTask();
    else await wait(80);
  } while (Date.now() < until);
  return done();
}
