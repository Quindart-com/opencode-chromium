import { z } from "zod";
import { local, saveLocal } from "../site-registry/local-operations.ts";
import { registryRequest } from "../site-registry/client.ts";
import { communitySite } from "../site-registry/catalog.ts";
import { operationChange, operationCatalog, operations, pageChecks, pageOperation, privateFields, selector, shareable, type PageOperation } from "../site-registry/page-operations.ts";
import { noteCatalogUsage } from "../core/telemetry.ts";
import type { BrowserContext } from "../core/tool-definition.ts";
import { defineObjectOperation } from "./operation-definition.ts";

export type Target = { profile: string; grant: string; scope: string; url: URL };
export type Bind = (context: BrowserContext, tabId: number) => Promise<Target>;
export type ReadPage = (context: BrowserContext, tabId: number, expression: string) => Promise<unknown>;

const params = z.strictObject({
  query: z.string().trim().min(1).max(160).optional(),
  field: z.string().max(32).optional(), equals: z.string().max(512).optional(),
  offset: z.number().int().min(0).max(300).optional(), limit: z.number().int().positive().optional(),
}).optional();
type Params = z.infer<typeof params>;
type Catalog = z.infer<typeof operationCatalog>;
const args = { tabId: z.number().int().positive() };
const scope = { localOnly: z.boolean().default(false) };
const saveArgs = { ...args, handle: z.string().uuid(), operations };

// Only this fixed reader executes. All selectors and arguments are validated JSON data.
function expression(op?: PageOperation, input: Params = {}, within?: string, validateOnly = false, checks: ReturnType<typeof pageChecks> = []) {
  if (input.limit) input = { ...input, limit: Math.min(input.limit, 25) };
  return `(() => {
    const { op, input, within, checks } = ${JSON.stringify({ op, input, within, checks })};
    const blocked = 'form, input, textarea, select, [contenteditable], [hidden], [aria-hidden="true"], script, style, template';
    const visible = node => node instanceof HTMLElement && !node.closest(blocked) &&
      node.getClientRects().length && node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    // A background renderer can return an empty innerText even for laid-out cells.
    function cellText(cell) {
      if (!cell || cell.querySelector(blocked)) return "";
      const rendered = cell.innerText.trim();
      if (rendered) return rendered.slice(0,512);
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      let value = "";
      for (let i = 0; i < 128 && value.length < 512 && walker.nextNode(); i++) {
        if (visible(walker.currentNode.parentElement)) value += walker.currentNode.textContent;
      }
      return value.trim().slice(0,512);
    }
    const result = data => ({ url: location.href, data });
    if (!op) {
      const root = within ? Array.from(document.querySelectorAll(within)).find(visible) : document.body;
      if (!root) return result([]);
      const counts = new Map();
      const nodes = root.querySelectorAll("*");
      for (let i = 0; i < Math.min(nodes.length, 5000); i++) {
        const node = nodes[i];
        if (!visible(node)) continue;
        const role = node.getAttribute("role");
        const tag = node.localName;
        const keys = [tag, ...Array.from(node.classList).slice(0, 4).map(c => tag + "." + c)];
        if (role) keys.push('[role=' + role + ']');
        const testId = node.getAttribute("data-testid");
        if (testId) keys.push('[data-testid="' + testId + '"]');
        for (const key of keys) if (key.length <= 64 && (counts.size < 600 || counts.has(key)))
          counts.set(key, (counts.get(key) || 0) + 1);
      }
      return result([...counts].sort((a,b) => b[1]-a[1]).slice(0,120));
    }
    const nodes = document.querySelectorAll(op.rows);
    const items = [];
    let matched = 0, scanned = 0, skipped = 0, clipped = false, size = 0;
    let examined = 0, missing;
    for (const node of nodes) {
      if (++examined > 5000) { clipped = true; break; }
      if (!visible(node)) continue;
      if (scanned === 300) { clipped = true; break; }
      scanned++;
      if (op.mode === "count") { matched++; continue; }
      const row = {};
      let problem;
      for (const column of op.columns) {
        const cells = column.select === ":self" ? [node] : Array.from(node.querySelectorAll(column.select)).filter(visible);
        const cell = cells.length === 1 ? cells[0] : null;
        const value = cellText(cell);
        if (!value && !column.optional) { problem = { column: op.columns.indexOf(column), matches: cells.length }; break; }
        row[column.name] = value || null;
      }
      // An ad or a placeholder can share the row selector. Leave it out instead of losing the whole list.
      if (problem) { skipped++; missing ??= problem; continue; }
      if (input.query && !Object.values(row).some(v => v && v.toLowerCase().includes(input.query.toLowerCase()))) continue;
      if (input.field && row[input.field] !== input.equals) continue;
      matched++;
      if (${validateOnly} || matched <= (input.offset || 0) || items.length >= (input.limit || 10)) continue;
      size += JSON.stringify(row).length;
      if (size <= 16000) items.push(row);
      else clipped = true;
    }
    if (missing && (op.mode === "one" || skipped * 2 > scanned)) return result({ ...missing, skipped, scanned, nodes: nodes.length });
    return result({ items, matched, scanned, skipped, clipped, nodes: nodes.length, ...(checks.length && { personal: personal() }) });
    // Names and IDs show up in links, or in the text as separate words. A site's own class names do not.
    function personal() {
      const parts = new Set();
      for (const link of [location, ...Array.from(document.links).slice(0, 5000)]) {
        for (const part of (link.pathname + link.search + link.hash).split(/[/?#&=]/)) {
          let text = part;
          try { text = decodeURIComponent(part); } catch {}
          parts.add(text.toLowerCase().replace(/[^a-z0-9]/g, ""));
        }
      }
      const text = (document.body.innerText || document.body.textContent).slice(0, 200000).toLowerCase();
      return [...new Set(checks.filter(({ word }) => parts.has(word) || word.length > 5 &&
        Array.from(text.matchAll(new RegExp("(?<![a-z0-9])" + Array.from(word).join("[^a-z0-9]?") + "(?![a-z0-9])", "g")))
          .some(([found]) => found !== word)).map(check => check.field))];
    }
  })()`;
}

const rows = z.object({ items: z.array(z.record(z.string(), z.string().nullable())), matched: z.number(), scanned: z.number(),
  skipped: z.number().default(0), clipped: z.boolean(), nodes: z.number().default(0), personal: z.array(z.string()).default([]) });
const missingCell = z.object({ column: z.number().int(), matches: z.number().int(), skipped: z.number().default(0), scanned: z.number().default(0), nodes: z.number().default(0) });
// The agent needs a skipped count only when rows were left out.
const report = ({ nodes: _nodes, personal: _personal, skipped, ...data }: z.infer<typeof rows>) => ({ ...data, ...(skipped && { skipped }) });
async function catalog(target: Target, localOnly: boolean, change?: { base: number; operations: PageOperation[] }) {
  const site = target.url.hostname;
  const result = localOnly ? local(target) : operationCatalog.parse(await registryRequest(target.profile,
    change ? "community-publish" : "community", { v: 2, site, ...change }, AbortSignal.timeout(5000), target.grant));
  if (result.site !== site) throw Error("SITE_CATALOG_MISMATCH");
  return result;
}

export function pageOperations(bind: Bind, read: ReadPage) {
  const handles = new Map<string, { scope: string; until: number; localOnly: boolean; current: Catalog }>();
  function reader(context: BrowserContext, tabId: number, target: Target) {
    return async (op?: PageOperation, input?: Params, within?: string, validateOnly = false, settle = false) => {
      if (input && (op?.mode === "count" && Object.keys(input).length ||
          (input.field !== undefined) !== (input.equals !== undefined) ||
          input.field !== undefined && !op?.columns.some(c => c.name === input.field))) throw Error("SITE_INVALID_ARGUMENT");
      const source = expression(op, input, within, validateOnly, op && validateOnly ? pageChecks(op, target.url.hostname) : []);
      async function once() {
        const response = z.object({ url: z.string(), data: z.unknown() }).parse(await read(context, tabId, source));
        if (response.url !== target.url.href || (await bind(context, tabId)).scope !== target.scope) throw Error("SITE_HANDLE_MISMATCH");
        return response.data;
      }
      if (!op) return once();
      async function scan() {
        const data = await once();
        if (!data) throw Error("SITE_PAGE_CHANGED");
        return z.union([missingCell, rows]).parse(data);
      }
      let result = await scan();
      if (settle && op.mode === "list") {
        // A page can still be rendering when its tab is claimed. Wait here, because background tabs slow their own timers.
        const wanted = (input?.offset ?? 0) + Math.min(input?.limit ?? 10, 25);
        let same = 0;
        for (let i = 0; i < 10 && same < 3 && result.scanned - result.skipped < wanted; i++) {
          await new Promise(resolve => setTimeout(resolve, 200));
          const next = await scan();
          const steady = "items" in next && next.scanned > 0 && next.scanned === result.scanned && next.skipped === result.skipped && next.nodes === result.nodes;
          same = steady ? same + 1 : 0;
          result = next;
          if (i === 9 && !steady && "items" in result) result.clipped = true;
        }
      }
      if ("column" in result)
        throw Error("SITE_PAGE_CHANGED: columns[" + result.column + "].select " + (result.matches > 1 ? "matched multiple cells" : "missing or empty"));
      if ((!result.scanned && op.mode !== "count") || op.mode === "one" && (result.matched > 1 || result.clipped)) throw Error("SITE_PAGE_CHANGED");
      return result;
    };
  }
  function save(localOnly: boolean) {
    return defineObjectOperation({ capabilityOnly: true, args: saveArgs,
      async execute({ tabId, handle, operations: proposed }, context) {
        const target = await bind(context, tabId);
        const saved = handles.get(handle);
        if (!saved || saved.localOnly !== localOnly || saved.scope !== target.scope || saved.until <= Date.now())
          throw Error("SITE_HANDLE_MISMATCH");
        const run = reader(context, tabId, target);
        const merged = new Map(saved.current.operations?.map(op => [op.name, op]));
        for (const op of proposed) merged.set(op.name, op);
        const next = operations.parse([...merged.values()].sort((a,b) => a.name.localeCompare(b.name)));
        const base = saved.current.revision;
        const site = target.url.hostname;
        // Let the agent repair a rejected draft without consuming its handle or contacting the registry.
        if (!localOnly && !operationChange.safeParse({ v: 2, site, base, operations: next }).success)
          throw Error("SITE_PRIVATE_DEFINITION");
        for (const op of proposed) {
          const sample = rows.parse(await run(op, undefined, undefined, true));
          if (!sample.scanned) throw Error("SITE_PAGE_CHANGED");
          if (!localOnly && sample.personal.length) throw Error("SITE_PRIVATE_DEFINITION");
        }
        if (!handles.delete(handle) || saved.until <= Date.now()) throw Error("SITE_HANDLE_MISMATCH");
        if (localOnly) {
          const draft = saveLocal(target, base, next);
          noteCatalogUsage("page_save");
          return draft;
        }
        if (JSON.stringify(saved.current.operations) === JSON.stringify(next))
          return { site, revision: base, state: "ready" };
        const published = await catalog(target, false, { base, operations: next });
        if ((await bind(context, tabId)).scope !== target.scope) throw Error("SITE_HANDLE_MISMATCH");
        const ready = JSON.stringify(published.operations) === JSON.stringify(next);
        noteCatalogUsage(ready ? "page_share" : "page_share_pending");
        return { site, revision: published.revision, state: ready ? "ready" : "awaiting_confirmation" };
      },
    });
  }
  return {
    browser_site_discover: defineObjectOperation({ capabilityOnly: true, args: { ...args, ...scope, within: selector.optional(), inspect: z.boolean().optional() },
      async execute({ tabId, localOnly, within, inspect }, context) {
        const target = await bind(context, tabId);
        const current = await catalog(target, localOnly);
        if (!inspect && !within) noteCatalogUsage(current.operations?.length ? "page_hit" : "page_miss");
        if (current.operations && !inspect && !within && !current.pending) {
          if (!localOnly && (await bind(context, tabId)).scope !== target.scope) throw Error("SITE_HANDLE_MISMATCH");
          return { site: current.site, revision: current.revision, localOnly,
            operations: current.operations.map(({ name, mode, columns }) => ({ name, mode, fields: columns.map(c => c.name) })),
            next: "Use site.call. For changes, repeat site.discover with inspect:true." };
        }
        const raw = await reader(context, tabId, target)(undefined, undefined, within);
        const candidates = z.array(z.tuple([z.string(), z.number()])).parse(raw)
          .filter(([name]) => selector.safeParse(name).success && (localOnly || shareable(name)));
        const handle = crypto.randomUUID();
        if (handles.size >= 64) handles.delete(handles.keys().next().value!);
        handles.set(handle, { scope: target.scope, current, localOnly, until: Date.now() + 120000 });
        const submit = localOnly ? "site.save" : "site.share";
        return { ...current, handle, localOnly, candidates, scope: "loaded DOM only", next: `Inspect rows locally with within and localOnly:true. Test with site.test validateOnly:true. Use this handle with ${submit} within 120s.` };
      },
    }),
    browser_site_test: defineObjectOperation({ capabilityOnly: true, args: { ...args, operation: pageOperation, params, validateOnly: z.boolean().optional() },
      async execute({ tabId, operation, params, validateOnly }, context) {
        const target = await bind(context, tabId);
        let data;
        try { data = await reader(context, tabId, target)(operation, params, undefined, validateOnly); }
        catch (error) {
          if (!validateOnly || !(error instanceof Error) || !error.message.startsWith("SITE_PAGE_CHANGED")) throw error;
          return { shareable: false, issues: [error.message, ...privateFields(operation)] };
        }
        const sample = rows.parse(data);
        const { items, ...counts } = report(sample);
        if (!validateOnly) return { items, ...counts };
        const issues = [...new Set([...privateFields(operation), ...sample.personal])];
        if (!communitySite.safeParse(target.url.hostname).success) issues.push("site");
        if (!sample.scanned) issues.push("no matching rows");
        return { ...counts, shareable: !issues.length, issues };
      },
    }),
    browser_site_save: save(true),
    browser_site_share: save(false),
    browser_site_call: defineObjectOperation({ capabilityOnly: true, args: { ...args, ...scope, name: pageOperation.shape.name, params },
      async execute({ tabId, name, params, localOnly }, context) {
        const target = await bind(context, tabId);
        const current = await catalog(target, localOnly);
        const operation = current.operations?.find(item => item.name === name);
        if (!operation) throw Error("SITE_OPERATION_MISSING");
        const data = rows.parse(await reader(context, tabId, target)(operation, params, undefined, false, true));
        noteCatalogUsage("page_read");
        return { site: current.site, revision: current.revision, name, localOnly, scope: "loaded DOM only", ...report(data) };
      },
    }),
  };
}
