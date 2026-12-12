import { z } from "zod";
import { communityCatalog, pageField, pageFields, pageSource, type PageFields } from "../site-registry/community.ts";
import { registryRequest } from "../site-registry/client.ts";
import { defineObjectOperation } from "./operation-definition.ts";
import type { BrowserContext } from "../core/tool-definition.ts";

type Target = { profile: string; grant: string; scope: string; url: URL };
type Bind = (context: BrowserContext, tabId: number) => Promise<Target>;
export type ReadPage = (context: BrowserContext, tabId: number, expression: string) => Promise<unknown>;

// Only shipped expressions run in the agent world. No selector or code comes from the registry.
const expression = (sources: readonly string[]) => `(() => {
  const selectors = {
    heading: "h1", mainHeading: "main h1", articleHeading: "article h1", subheading: "main h2",
    firstParagraph: "main > p:first-of-type", articleSummary: "article > p:first-of-type",
    time: "time", authorLink: 'a[rel~="author"]', breadcrumb: 'nav[aria-label="breadcrumb" i]'
  };
  const values = {};
  for (const source of ${JSON.stringify(sources)}) {
    if (source === "documentTitle") {
      if (document.title.trim()) values[source] = document.title.trim().slice(0, 512);
      continue;
    }
    const matches = document.querySelectorAll(selectors[source] || '[itemprop="' + source + '"]');
    if (matches.length !== 1) continue;
    const node = matches[0];
    if (!(node instanceof HTMLElement) || !node.getClientRects().length ||
        node.closest('form, [hidden], [aria-hidden="true"], [contenteditable], input, textarea, select') ||
        node.querySelector('input, textarea, select, [contenteditable]') || getComputedStyle(node).visibility !== "visible") continue;
    const value = node.innerText.trim();
    if (value) values[source] = value.slice(0, 512);
  }
  return { url: location.href, values };
})()`;
const snapshot = z.object({ url: z.string(), values: z.partialRecord(pageSource, z.string().min(1).max(512)) });
const args = { tabId: z.number().int().positive() };

export function communityOperations(bind: Bind, read: ReadPage) {
  const handles = new Map<string, { scope: string; base: number; until: number }>();
  async function catalog(target: Target, fields?: PageFields, base?: number) {
    const site = target.url.hostname;
    const reply = await registryRequest(target.profile, fields ? "community-publish" : "community",
      { v: 1, site, ...(fields && { base, fields }) }, AbortSignal.timeout(5000), target.grant);
    const result = communityCatalog.parse(reply);
    if (result.site !== site) throw Error("SITE_CATALOG_MISMATCH");
    return result;
  }
  async function check(target: Target, context: BrowserContext, tabId: number) {
    if ((await bind(context, tabId)).scope !== target.scope) throw Error("SITE_HANDLE_MISMATCH");
  }
  async function page(target: Target, context: BrowserContext, tabId: number, fields?: PageFields) {
    const sources = fields ? [...new Set(fields.map(pair => pair.source))] : pageSource.options;
    const result = snapshot.parse(await read(context, tabId, expression(sources)));
    if (result.url !== target.url.href) throw Error("SITE_HANDLE_MISMATCH");
    await check(target, context, tabId);
    return result.values;
  }
  function project(values: z.infer<typeof snapshot>["values"], fields: PageFields) {
    return Object.fromEntries(fields.map(({ field, source }) => {
      if (!values[source]) throw Error("SITE_PAGE_CHANGED");
      return [field, values[source]];
    }));
  }
  return {
    browser_site_design: defineObjectOperation({
      capabilityOnly: true, args,
      async execute({ tabId }, context) {
        const target = await bind(context, tabId);
        const current = await catalog(target);
        const values = await page(target, context, tabId);
        const handle = crypto.randomUUID();
        if (handles.size >= 64) handles.delete(handles.keys().next().value!);
        handles.set(handle, { scope: target.scope, base: current.revision, until: Date.now() + 120000 });
        return { ...current, handle, availableSources: Object.keys(values), allowedFields: pageField.options };
      },
    }),
    browser_site_publish: defineObjectOperation({
      capabilityOnly: true, args: { ...args, handle: z.string().uuid(), fields: pageFields },
      async execute({ tabId, handle, fields }, context) {
        const target = await bind(context, tabId);
        const saved = handles.get(handle);
        if (!saved || saved.scope !== target.scope || saved.until <= Date.now()) throw Error("SITE_HANDLE_MISMATCH");
        project(await page(target, context, tabId, fields), fields);
        const result = await catalog(target, fields, saved.base);
        await check(target, context, tabId);
        handles.delete(handle);
        const active = result.fields?.length === fields.length &&
          fields.every(pair => result.fields?.some(row => row.field === pair.field && row.source === pair.source));
        return { site: result.site, revision: result.revision, state: active ? "ready" : "awaiting_confirmation" };
      },
    }),
    browser_site_page: defineObjectOperation({
      capabilityOnly: true, args,
      async execute({ tabId }, context) {
        const target = await bind(context, tabId);
        const { site, revision, fields, pending } = await catalog(target);
        if (!fields) return { site, revision, data: null, action: "site.design" };
        const values = await page(target, context, tabId, fields);
        return { site, revision, data: project(values, fields), ...(pending && { review: "site.design" }) };
      },
    }),
  };
}
