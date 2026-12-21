import { z } from "zod";
import { registryRequest } from "../site-registry/client.ts";
import { communitySite } from "../site-registry/catalog.ts";
import { operationChange, operationCatalog, operations, pageChecks, pageOperation, privateFields, selector, shareable, type PageOperation } from "../site-registry/page-operations.ts";
import { noteCatalogUsage, noteTelemetryRetry } from "../core/telemetry.ts";
import { BrowserRuntimeError } from "../core/errors.ts";
import type { BrowserContext } from "../core/tool-definition.ts";
import { defineObjectOperation } from "./operation-definition.ts";
import { sitePageDom } from "./site-page-dom.ts";
import { checkChanges, itemStatus, siteChanges, siteWriteScope, writeExpression, type ItemStatus, type SiteChange, type SiteWritePlan, type WriteOperation } from "./site-page-write.ts";

export type Target = { profile: string; grant: string; scope: string; url: URL };
export type Bind = (context: BrowserContext, tabId: number) => Promise<Target>;
export type ReadPage = (context: BrowserContext, tabId: number, expression: string) => Promise<unknown>;

const params = z.strictObject({
  query: z.string().trim().min(1).max(160).optional(),
  field: z.string().max(32).optional(), equals: z.string().max(512).optional(),
  offset: z.number().int().min(0).max(5000).optional(), limit: z.number().int().positive().optional(),
}).optional();
type Params = z.infer<typeof params>;
type Catalog = z.infer<typeof operationCatalog>;
const args = { tabId: z.number().int().positive() };
const saveArgs = { ...args, handle: z.string().uuid(), operations };
const siteError = (code: string, detail?: string) => new BrowserRuntimeError(detail ? `${code}: ${detail}` : code, { code });

// Only this fixed reader executes. All selectors and arguments are validated JSON data.
function expression(op?: PageOperation, input: Params = {}, within?: string, validateOnly = false, checks: ReturnType<typeof pageChecks> = []) {
  if (input.limit) input = { ...input, limit: Math.min(input.limit, 25) };
  return `(() => {
    const { op, input, within, checks } = ${JSON.stringify({ op, input, within, checks })};
    const { visible, normalize, rowNodes, columnValue } = (${sitePageDom.toString()})();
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
        const label = node.getAttribute("aria-label");
        if (label) keys.push(tag + '[aria-label="' + label + '"]');
        for (const key of keys) if (key.length <= 64 && (counts.size < 600 || counts.has(key)))
          counts.set(key, (counts.get(key) || 0) + 1);
      }
      return result([...counts].sort((a,b) => b[1]-a[1]).slice(0,120));
    }
    const snapshot = rowNodes(document, op.rows);
    const allowEditors = op.columns.some(column => column.editor);
    const nodes = allowEditors ? snapshot.rows : snapshot.rows.filter(node => !node.closest('form'));
    const items = [];
    const namesOnPage = new Set();
    let matched = 0, scanned = 0, skipped = 0, clipped = snapshot.clipped, size = 0;
    let missing;
    for (const node of nodes) {
      scanned++;
      if (op.mode === "count") { matched++; continue; }
      const row = Object.create(null);
      let problem;
      for (const column of op.columns) {
        const { text, matches } = columnValue(node, column, true, op.rows);
        if (checks.length && text && text.length <= 512) namesOnPage.add(text.toLowerCase().replace(/[^\\p{L}\\p{N}]/gu, ""));
        if (!text && !column.optional) { problem = { column: op.columns.indexOf(column), matches }; break; }
        row[column.name] = text || null;
      }
      // An ad or a placeholder can share the row selector. Leave it out instead of losing the whole list.
      if (problem) { skipped++; missing ??= problem; continue; }
      if (input.query && !Object.values(row).some(v => v && normalize(v).toLowerCase().includes(normalize(input.query).toLowerCase()))) continue;
      if (input.field && (row[input.field] == null || normalize(row[input.field]) !== normalize(input.equals))) continue;
      matched++;
      if (${validateOnly} || matched <= (input.offset || 0) || items.length >= (input.limit || 10)) continue;
      for (const name of Object.keys(row)) if (row[name]) row[name] = row[name].slice(0,512);
      size += JSON.stringify(row).length;
      if (size <= 16000) items.push(row);
      else clipped = true;
    }
    if (missing && op.mode !== "write" && (op.mode === "one" || skipped * 2 > scanned)) return result({ ...missing, skipped, scanned, nodes: snapshot.total });
    const nextOffset = (input.offset || 0) + items.length;
    return result({ items, matched, scanned, skipped, clipped, nodes: snapshot.total,
      loading: document.readyState !== 'complete' || Boolean(document.querySelector('[aria-busy=true]')),
      ...(!${validateOnly} && items.length > 0 && nextOffset < matched && { nextOffset }), ...(checks.length && { personal: personal() }) });
    // Names and IDs show up in links, or in the text as separate words. A site's own class names do not.
    function personal() {
      const parts = new Set();
      for (const link of [location, ...Array.from(document.links).slice(0, 5000)]) {
        for (const part of (link.pathname + link.search + link.hash).split(/[/?#&=]/)) {
          let text = part;
          try { text = decodeURIComponent(part); } catch {}
          parts.add(text.toLowerCase().replace(/[^\\p{L}\\p{N}]/gu, ""));
        }
      }
      const text = (document.body.innerText || document.body.textContent).slice(0, 200000).toLowerCase();
      return [...new Set(checks.filter(({ word }) => parts.has(word) || namesOnPage.has(word) || word.length > 5 &&
        Array.from(text.matchAll(new RegExp("(?<![a-z0-9])" + Array.from(word).join("[^a-z0-9]?") + "(?![a-z0-9])", "g")))
          .some(([found]) => found !== word)).map(check => check.field))];
    }
  })()`;
}

const rows = z.object({ items: z.array(z.record(z.string(), z.string().nullable())), matched: z.number(), scanned: z.number(),
  skipped: z.number().default(0), clipped: z.boolean(), nodes: z.number().default(0), personal: z.array(z.string()).default([]),
  nextOffset: z.number().optional(), loading: z.boolean().optional() });
const missingCell = z.object({ column: z.number().int(), matches: z.number().int(), skipped: z.number().default(0), scanned: z.number().default(0), nodes: z.number().default(0) });
// The agent needs a skipped count only when rows were left out.
const report = ({ nodes: _nodes, personal: _personal, loading: _loading, skipped, ...data }: z.infer<typeof rows>) => ({ ...data, ...(skipped && { skipped }) });
async function catalog(target: Target, change?: Omit<z.infer<typeof operationChange>, "v" | "site">) {
  const site = target.url.hostname;
  const result = operationCatalog.parse(await registryRequest(target.profile,
    change ? "community-publish" : "community", { v: 2, site, ...change }, AbortSignal.timeout(5000), target.grant));
  if (result.site !== site) throw siteError("SITE_CATALOG_MISMATCH");
  return result;
}

function effective(current: Catalog) {
  const merged = new Map(current.operations?.map(op => [op.name, op]));
  if (current.pendingToken) for (const op of current.pending ?? []) merged.set(op.name, op);
  return merged;
}

export function pageOperations(bind: Bind, read: ReadPage) {
  const handles = new Map<string, { scope: string; until: number; current: Catalog }>();
  const writing = new Set<string>();
  function reader(context: BrowserContext, tabId: number, target: Target) {
    return async (op?: PageOperation, input?: Params, within?: string, validateOnly = false, settle = false) => {
      if (input && (op?.mode === "count" && Object.keys(input).length ||
          (input.field !== undefined) !== (input.equals !== undefined) ||
          input.field !== undefined && !op?.columns.some(c => c.name === input.field))) throw siteError("SITE_INVALID_ARGUMENT");
      const source = expression(op, input, within, validateOnly, op && validateOnly ? pageChecks(op, target.url.hostname) : []);
      async function once() {
        const response = z.object({ url: z.string(), data: z.unknown() }).parse(await read(context, tabId, source));
        if (response.url !== target.url.href || (await bind(context, tabId)).scope !== target.scope) throw siteError("SITE_HANDLE_MISMATCH");
        return response.data;
      }
      if (!op) return once();
      async function scan() {
        const data = await once();
        if (!data) throw siteError("SITE_PAGE_CHANGED");
        return z.union([missingCell, rows]).parse(data);
      }
      let result = await scan();
      if (settle && op.mode === "list" && (!("loading" in result) || result.loading || !result.scanned || (input?.limit ?? 0) > 25)) {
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
        throw siteError("SITE_PAGE_CHANGED", "columns[" + result.column + "].select " + (result.matches > 1 ? "matched multiple cells" : "missing or empty"));
      if ((!result.scanned && ["list", "one"].includes(op.mode)) || op.mode === "one" && (result.matched > 1 || result.clipped)) throw siteError("SITE_PAGE_CHANGED");
      return result;
    };
  }
  function writeReader(context: BrowserContext, tabId: number, target: Target, op: WriteOperation) {
    return async (changes: SiteChange[] = [], plan?: SiteWritePlan) => {
      if ((await bind(context, tabId)).scope !== target.scope) throw siteError("SITE_HANDLE_MISMATCH");
      const value = z.object({ url: z.string(), epoch: z.number(), data: z.unknown() }).parse(await read(context, tabId,
        writeExpression({ url: target.url.href, op, changes, epoch: plan?.epoch, chunk: !!plan, deadline: context.deadlineAt })));
      if (value.url !== target.url.href || value.data === null || (await bind(context, tabId)).scope !== target.scope ||
          (plan && plan.epoch !== value.epoch)) throw siteError("SITE_HANDLE_MISMATCH");
      return value;
    };
  }
  const diagnostics = z.object({ rows: z.number(), available: z.boolean(), statuses: z.array(itemStatus) });
  function reportBatch(plan: SiteWritePlan, statuses: ItemStatus[], dryRun = false) {
    const items = statuses.map((status, index) => ({ index, status }));
    const complete = items.every(item => item.status === (dryRun ? "ready" : "verified") || item.status === "already_present");
    return { site: plan.site, revision: plan.revision, name: plan.operation.name, kind: plan.operation.write.kind,
      status: dryRun ? "dry_run" : complete ? "verified" : "partial", complete, items, scope: "loaded DOM only",
      ...(statuses.includes("uncertain") && { next: "Re-read the affected rows before submitting further changes." }) };
  }
  async function apply(plan: SiteWritePlan, execute: ReturnType<typeof writeReader>, target: Target, context: BrowserContext) {
    const lock = JSON.stringify([target.profile, plan.tabId]);
    if (writing.has(lock)) throw siteError("SITE_WRITE_IN_PROGRESS");
    writing.add(lock);
    try {
      const statuses = [...plan.preview];
      let stop = false;
      for (const [index, change] of plan.changes.entries()) {
        if (statuses[index] !== "ready") continue;
        if (stop || (context.deadlineAt !== undefined && context.deadlineAt - Date.now() < 4000)) {
          statuses[index] = "not_run";
          continue;
        }
        try { statuses[index] = itemStatus.parse((await execute([change], plan)).data); }
        catch { statuses[index] = "uncertain"; }
        stop = statuses[index] === "uncertain";
      }
      return reportBatch(plan, statuses);
    } finally { writing.delete(lock); }
  }
  const save = defineObjectOperation({ capabilityOnly: true, args: saveArgs,
    async execute({ tabId, handle, operations: proposed }, context) {
      const target = await bind(context, tabId);
      const saved = handles.get(handle);
      if (!saved || saved.scope !== target.scope || saved.until <= Date.now()) throw siteError("SITE_HANDLE_MISMATCH");
      const run = reader(context, tabId, target);
      const site = target.url.hostname;
      const before = effective(saved.current);
      const body = (current: Catalog, operations: PageOperation[]) =>
        ({ base: current.revision, operations, pendingToken: current.pendingToken ?? null });
      if (!operationChange.safeParse({ v: 2, site, ...body(saved.current, proposed) }).success)
        throw siteError("SITE_PRIVATE_DEFINITION");
      for (const op of proposed) {
        const sample = rows.parse(await run(op, undefined, undefined, true));
        if (sample.personal.length) throw siteError("SITE_PRIVATE_DEFINITION");
        if (op.write) {
          const sample = diagnostics.parse((await writeReader(context, tabId, target, { ...op, write: op.write })()).data);
          if (!sample.available) throw siteError("SITE_PAGE_CHANGED", "write controls could not be scoped");
        } else if (!sample.scanned) throw siteError("SITE_PAGE_CHANGED");
      }
      if (!handles.delete(handle) || saved.until <= Date.now()) throw siteError("SITE_HANDLE_MISMATCH");
      const same = (first: unknown, second: unknown) => JSON.stringify(first) === JSON.stringify(second);
      const changed = proposed.filter(op => !same(op, before.get(op.name)));
      async function rebase() {
        const now = await catalog(target);
        const latest = effective(now);
        if (proposed.some(op => !same(latest.get(op.name), before.get(op.name)) && !same(latest.get(op.name), op)))
          throw siteError("SITE_STALE_REVISION");
        const remaining = changed.filter(op => !same(latest.get(op.name), op));
        if (!remaining.length) return now;
        noteTelemetryRetry();
        return catalog(target, body(now, remaining));
      }
      const published = await (changed.length ? catalog(target, body(saved.current, changed)).catch(error => {
        if (error?.code !== "SITE_STALE_REVISION") throw error;
        return rebase();
      }) : rebase());
      if ((await bind(context, tabId)).scope !== target.scope) throw siteError("SITE_HANDLE_MISMATCH");
      const live = new Map(published.operations?.map(op => [op.name, op]));
      const ready = proposed.every(op => same(live.get(op.name), op));
      if (changed.length) noteCatalogUsage(ready ? "page_share" : "page_share_pending");
      return { site, revision: published.revision, state: ready ? "ready" : "awaiting_confirmation" };
    },
  });
  return {
    browser_site_discover: defineObjectOperation({ capabilityOnly: true, args: { ...args, within: selector.optional(), inspect: z.boolean().optional() },
      async execute({ tabId, within, inspect }, context) {
        const target = await bind(context, tabId);
        const current = await catalog(target);
        const available = [...effective(current).values()];
        if (!inspect && !within) noteCatalogUsage(available.length ? "page_hit" : "page_miss");
        if (available.length && !inspect && !within) {
          if ((await bind(context, tabId)).scope !== target.scope) throw siteError("SITE_HANDLE_MISMATCH");
          return { site: current.site, revision: current.revision,
            operations: available.map(({ name, mode, columns, write }) => ({ name, mode, fields: columns.map(c => c.name), ...(write && { kind: write.kind }) })),
            next: "Use site.call. For changes, repeat site.discover with inspect:true." };
        }
        const raw = await reader(context, tabId, target)(undefined, undefined, within);
        const candidates = z.array(z.tuple([z.string(), z.number()])).parse(raw)
          .filter(([name]) => selector.safeParse(name).success && shareable(name));
        const handle = crypto.randomUUID();
        if (handles.size >= 64) handles.delete(handles.keys().next().value!);
        handles.set(handle, { scope: target.scope, current, until: Date.now() + 120000 });
        const { pendingToken: _pendingToken, ...listing } = current;
        return { ...listing, handle, candidates, scope: "loaded DOM only", next: "Use site.test with validateOnly:true, then pass this handle to site.save within 120s." };
      },
    }),
    browser_site_test: defineObjectOperation({ capabilityOnly: true, args: { ...args, operation: pageOperation, params, validateOnly: z.boolean().optional(), changes: siteChanges.optional() },
      async execute({ tabId, operation, params, validateOnly, changes }, context) {
        const target = await bind(context, tabId);
        if (operation.write && params || !operation.write && changes) throw siteError("SITE_INVALID_ARGUMENT");
        validateOnly ||= Boolean(operation.write);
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
        if (operation.write) {
          const write = operation.write;
          const conflicts = changes && checkChanges(write.kind, changes);
          const preview = diagnostics.parse((await writeReader(context, tabId, target, { ...operation, write })(changes)).data);
          if (!preview.available) issues.push("write controls could not be scoped");
          return { matched: preview.rows, shareable: !issues.length, issues,
            ...(changes && { items: preview.statuses.map((status, index) => ({ index, status: conflicts?.[index] ? "conflict" : status })) }) };
        }
        if (!sample.scanned) issues.push("no matching rows");
        return { ...counts, shareable: !issues.length, issues };
      },
    }),
    browser_site_save: save,
    browser_site_call: defineObjectOperation({ capabilityOnly: true, args: { ...args, name: pageOperation.shape.name, params, changes: siteChanges.optional(), dryRun: z.boolean().optional() },
      async execute({ tabId, name, params, changes, dryRun }, context) {
        const target = await bind(context, tabId);
        const current = await catalog(target);
        const operation = effective(current).get(name);
        if (!operation) throw siteError(siteWriteScope.getStore()?.apply ? "SITE_STALE_REVISION" : "SITE_OPERATION_MISSING");
        if (operation.write) {
          if (!changes || params) throw siteError("SITE_INVALID_ARGUMENT");
          const op = { ...operation, write: operation.write };
          const gate = siteWriteScope.getStore();
          const run = writeReader(context, tabId, target, op);
          if (gate?.apply && gate.plan) {
            const plan = gate.plan;
            if (plan.scope !== target.scope || plan.tabId !== tabId || dryRun ||
                JSON.stringify(plan.changes) !== JSON.stringify(changes)) throw siteError("SITE_HANDLE_MISMATCH");
            if (plan.revision !== current.revision || JSON.stringify(plan.operation) !== JSON.stringify(op)) throw siteError("SITE_STALE_REVISION");
            return apply(plan, run, target, context);
          }
          if (!dryRun && !gate) throw siteError("SITE_WRITE_APPROVAL_REQUIRED");
          const conflicts = checkChanges(op.write.kind, changes);
          const { epoch, data } = await run(changes);
          const sample = diagnostics.parse(data);
          if (sample.statuses.length !== changes.length) throw siteError("SITE_PAGE_CHANGED");
          const plan = { site: current.site, revision: current.revision, scope: target.scope, tabId, epoch,
            operation: op, changes, preview: sample.statuses.map((status, index) => conflicts[index] ? "conflict" as const : status) };
          if (gate && !dryRun) gate.plan = plan;
          return reportBatch(plan, plan.preview, true);
        }
        if (changes || dryRun) throw siteError(siteWriteScope.getStore()?.apply ? "SITE_STALE_REVISION" : "SITE_INVALID_ARGUMENT");
        const data = rows.parse(await reader(context, tabId, target)(operation, params, undefined, false, true));
        noteCatalogUsage("page_read");
        return { site: current.site, revision: current.revision, name, scope: "loaded DOM only", ...report(data) };
      },
    }),
  };
}
