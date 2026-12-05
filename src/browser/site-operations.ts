import { randomUUID } from "node:crypto";
import { z } from "zod";
import { noteCatalogUsage } from "../core/telemetry.ts";
import { PLUGIN_VERSION } from "../core/versions.ts";
import {
  createSiteResolver,
  pilotSite,
  validateSiteRead,
  readSiteTask,
  registryRequest,
  siteGrant,
  storyId,
} from "../site-registry/client.ts";
import { createCatalogClient } from "../site-registry/catalog-client.ts";
import { catalogGenerationInput, catalogGenerationJob, catalogProposal, publicCatalogTab, type CatalogOperation } from "../site-registry/catalog.ts";
import { createDemandPolicy } from "../site-registry/demand-policy.ts";
import { generationOutbox } from "../site-registry/generation-outbox.ts";
import { fieldsForTask } from "../site-registry/intent.ts";
import { packageField, packageResource, readPackage, type PackageField } from "../site-registry/package-read.ts";
import type { BrowserContext } from "../core/tool-definition.ts";
import { defineObjectOperation } from "./operation-definition.ts";
import { assertNavigationAllowed } from "./url-policy.ts";

export const resolveArgs = { tabId: z.number().int().positive(), task: z.string().trim().min(1).max(100) };
export const readArgs = {
  tabId: z.number().int().positive(),
  handle: z.string().uuid().optional(),
  task: resolveArgs.task.optional(),
};
type TabBinding = { profile: string; url: string; incognito?: boolean; pending?: boolean };
type Handle = { scope: string; until: number } & (
  { kind: "legacy"; version: number; key: string; fields: string[] } |
  { kind: "catalog"; operation: CatalogOperation } |
  { kind: "generation"; job: z.infer<typeof catalogGenerationJob> }
);
export function createSiteOperations(
  getTab: (context: BrowserContext, tabId: number) => Promise<TabBinding>,
  getClient: (profile: string) => Promise<{ browserName?: string | null; extensionVersion?: string | null }> = async () => ({}),
) {
  const resolve = createSiteResolver();
  const catalog = createCatalogClient();
  const demandSite = createDemandPolicy();
  const submissions = generationOutbox();
  const hintAfter = new Map<string, number>();
  // Cache only verified capability metadata. Public package values are always fetched fresh.
  const packages = new Map<string, { revision: number | null; until: number }>();
  const packageStarts: number[] = [];
  let packageRetryAt = 0;
  async function fetchPackage(name: NonNullable<ReturnType<typeof packageResource>>, field: PackageField) {
    const now = Date.now();
    while (packageStarts.length && packageStarts[0]! <= now - 60000) packageStarts.shift();
    if (now < packageRetryAt || packageStarts.length >= 12) throw Object.assign(Error("SITE_PROVIDER_THROTTLED"), { retryable: false });
    packageStarts.push(now);
    try { return await readPackage(name, field); } catch (error) {
      if (error instanceof Error && [403, 429].includes(Number(Reflect.get(error, "status")))) {
        const header = Reflect.get(error, "retryAfter");
        const retry = typeof header === "string" && /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(String(header));
        packageRetryAt = Math.max(now + 60000, Number.isFinite(retry) ? retry : 0);
      }
      throw error;
    }
  }
  async function packageRevision(profile: string, grant: string, field: PackageField) {
    const key = JSON.stringify([profile, grant, field]);
    const hit = packages.get(key);
    if (hit && hit.until > Date.now()) return { revision: hit.revision, cached: true };
    const { revision } = z.strictObject({ revision: z.number().int().positive().nullable() }).parse(
      await registryRequest(profile, "lookup", { site: "npm", field }));
    if (packages.size >= 64) packages.delete(packages.keys().next().value!);
    packages.set(key, { revision, until: Date.now() + (revision ? 60000 : 5000) });
    return { revision, cached: false };
  }
  const handles = new Map<string, Handle>();
  function storeHandle(entry: Handle) {
    const id = randomUUID();
    if (handles.size >= 256) handles.delete(handles.keys().next().value!);
    handles.set(id, entry);
    return id;
  }
  async function binding(context: BrowserContext, tabId: number) {
    const { profile, url, incognito, pending } = await getTab(context, tabId);
    if (incognito || pending) throw Error("SITE_TAB_UNAVAILABLE");
    const grant = siteGrant(profile);
    if (grant === null) throw Error("SITE_REGISTRY_DISABLED");
    assertNavigationAllowed(url, context.urlPolicy);
    const name = packageResource(url);
    if (name && !grant.endsWith("\npublic-packages-v1")) throw Error("SITE_REGISTRY_DISABLED");
    const session = context.sessionId ?? context.sessionID;
    if (!session) throw Error("SITE_SESSION_REQUIRED");
    const scope = JSON.stringify([session, profile, grant, tabId, url]);
    if (name) return { kind: "legacy" as const, profile, grant, name, item: undefined, scope };
    const publicTab = publicCatalogTab(url);
    if (new URL(url).origin === "https://" + pilotSite) {
      if (!publicTab || incognito !== false || !(await catalog.admits({ profile, grant, url: publicTab })))
        return { kind: "legacy" as const, profile, grant, name, item: storyId(url), scope };
    }
    if (!publicTab || incognito !== false) throw Error("SITE_UNSUPPORTED_RESOURCE");
    return { kind: "catalog" as const, profile, grant, url: publicTab, scope };
  }
  type CatalogTarget = Extract<Awaited<ReturnType<typeof binding>>, { kind: "catalog" }>;
  function eligible(target: CatalogTarget) {
    return demandSite(target.grant.split("\n")[0]!, target.url.href).then(site => site === target.url.hostname);
  }
  async function jobFor(target: CatalogTarget, timeout = 3500) {
    const site = target.url.hostname;
    const response = await registryRequest(target.profile, "catalog-job", { v: 1, site }, AbortSignal.timeout(timeout), target.grant);
    if (response === null) return null;
    const job = catalogGenerationJob.parse(response);
    if (job.site !== site) throw Error("SITE_CATALOG_MISMATCH");
    return job;
  }
  async function resume(target: CatalogTarget, signal?: AbortSignal) {
    const submission = await submissions.resume(target, signal);
    if (submission?.outcome === "registered") catalog.invalidate(target);
    return submission;
  }
  return {
    browser_site_generation_hint: defineObjectOperation({
      capabilityOnly: true,
      args: { tabId: resolveArgs.tabId, observedUrl: z.string() },
      async execute({ tabId, observedUrl }, context) {
        const target = await binding(context, tabId);
        if (target.kind !== "catalog" || target.url.href !== observedUrl) return null;
        const key = JSON.stringify([target.profile, target.grant, target.url.hostname]);
        const now = Date.now();
        if ((hintAfter.get(key) ?? 0) > now) return null;
        if (hintAfter.size >= 128) hintAfter.delete(hintAfter.keys().next().value!);
        hintAfter.set(key, now + 30_000);
        if (!await eligible(target) || (await binding(context, tabId)).scope !== target.scope) return null;
        const submission = await resume(target, AbortSignal.timeout(750));
        if (submission && ["queued", "pending"].includes(submission.outcome))
          return { receipt: submission.receipt, action: "site.submission" };
        const job = await jobFor(target, 750);
        if (!job || (await binding(context, tabId)).scope !== target.scope) return null;
        return { site: job.site, rank: job.rank, action: "site.generationJob" };
      },
    }),
    browser_site_generation_job: defineObjectOperation({
      capabilityOnly: true,
      args: { tabId: resolveArgs.tabId },
      async execute({ tabId }, context) {
        const current = await binding(context, tabId);
        if (current.kind !== "catalog" || !await eligible(current)) return { job: null };
        if ((await binding(context, tabId)).scope !== current.scope) throw Error("SITE_HANDLE_MISMATCH");
        const submission = await resume(current);
        if (submission && ["queued", "pending"].includes(submission.outcome)) return { job: null, submission };
        const job = await jobFor(current);
        if ((await binding(context, tabId)).scope !== current.scope) throw Error("SITE_HANDLE_MISMATCH");
        if (!job) return { job: null, ...(submission ? { submission } : {}) };
        const handle = storeHandle({ kind: "generation", job, scope: current.scope, until: Date.now() + 120000 });
        return { job: { handle, site: job.site, rank: job.rank, operations: job.operations } };
      },
    }),
    browser_site_propose: defineObjectOperation({
      capabilityOnly: true,
      args: { tabId: resolveArgs.tabId, handle: z.string().uuid(), proposals: z.array(catalogProposal).min(1).max(16) },
      async execute({ tabId, handle, proposals }, context) {
        const current = await binding(context, tabId);
        const hit = handles.get(handle);
        if (current.kind !== "catalog" || !hit || hit.kind !== "generation" ||
            hit.scope !== current.scope || hit.until <= Date.now()) throw Error("SITE_HANDLE_MISMATCH");
        for (const proposal of proposals) {
          const allowed = hit.job.operations.find(choice => choice.operationId === proposal.operationId);
          if (!allowed || proposal.fields.some(field => !allowed.publicFields.includes(field)) ||
              proposal.aliases.some(alias => !allowed.aliases.includes(alias))) throw Error("SITE_PROPOSAL_NOT_APPROVED");
        }
        const { browserName, extensionVersion } = await getClient(current.profile);
        const browser = /firefox|waterfox|librewolf|zen/i.test(browserName ?? "") ? "firefox" :
          /chrom|brave|edge|vivaldi|opera/i.test(browserName ?? "") ? "chromium" : "unknown";
        const input = catalogGenerationInput.parse({
          v: 1, receipt: handle, site: hit.job.site, source: hit.job.source, proposals,
          client: {
            platform: ["win32", "linux", "darwin"].includes(process.platform) ? process.platform : "other",
            arch: ["x64", "arm64", "ia32", "arm"].includes(process.arch) ? process.arch : "other",
            browser, extensionVersion: /^\d{1,6}(?:\.\d{1,6}){1,3}$/.test(extensionVersion ?? "") ? extensionVersion : null,
            runtimeVersion: PLUGIN_VERSION,
          },
        });
        if ((await binding(context, tabId)).scope !== current.scope) throw Error("SITE_HANDLE_MISMATCH");
        const result = await submissions.submit(current, input);
        if (result.outcome === "registered") catalog.invalidate(current);
        return result;
      },
    }),
    browser_site_submission: defineObjectOperation({
      capabilityOnly: true,
      args: { tabId: resolveArgs.tabId },
      async execute({ tabId }, context) {
        const current = await binding(context, tabId);
        if (current.kind !== "catalog" || !await eligible(current)) return { submission: null };
        if ((await binding(context, tabId)).scope !== current.scope) throw Error("SITE_HANDLE_MISMATCH");
        return { submission: await resume(current) };
      },
    }),
    browser_site_resolve: defineObjectOperation({
      capabilityOnly: true,
      args: resolveArgs,
      description: "Find verified public reads for the current site and resource.",
      async execute({ tabId, task }, context) {
        const current = await binding(context, tabId);
        const { scope } = current;
        const until = Date.now() + 60000;
        if (current.kind === "catalog") {
          const operations = await catalog.resolve(current, task);
          if ((await binding(context, tabId)).scope !== scope) throw Error("SITE_HANDLE_MISMATCH");
          noteCatalogUsage(operations.length ? "resolve_hit" : "resolve_miss");
          return { matches: operations.slice(0, 3).map(operation => ({
            handle: storeHandle({ kind: "catalog", operation, scope, until }),
            key: operation.id,
            version: operation.revision,
            title: operation.aliases[0],
          })) };
        }
        const { profile, grant, item, name } = current;
        const field = name ? packageField(task) : null;
        const { revision, cached: packageCached } = field ? await packageRevision(profile, grant, field) : { revision: null, cached: false };
        const { matches, cached } = name
          ? { matches: field && revision ? [{ key: field, version: revision, title: "Read package " + field }] : [], cached: packageCached }
          : await resolve(profile, task, item);
        const fields = name ? (field ? [field] : []) : fieldsForTask(task, item);
        return {
          cached,
          matches: matches.map(({ key, version, title }) => {
            const handle = storeHandle({ kind: "legacy", scope, key, version, fields, until });
            return { handle, key, title, version };
          }),
        };
      },
    }),
    browser_site_read: defineObjectOperation({
      capabilityOnly: true,
      args: readArgs,
      description: "Invoke a verified read using a task or its session-bound handle.",
      async execute({ tabId, handle, task }, context) {
        const current = await binding(context, tabId);
        const { scope } = current;
        if (Boolean(task) === Boolean(handle)) throw Error("Pass exactly one of task or handle.");
        const hit = handle ? handles.get(handle) : undefined;
        if (handle && (!hit || hit.kind !== current.kind || hit.scope !== scope || hit.until <= Date.now())) throw Error("SITE_HANDLE_MISMATCH");
        if (current.kind === "catalog") {
          const operations = hit?.kind === "catalog" ? [hit.operation] : await catalog.resolve(current, task!);
          if (operations.length !== 1) {
            noteCatalogUsage("resolve_miss");
            throw Error("SITE_TASK_UNSUPPORTED_OR_AMBIGUOUS");
          }
          if ((await binding(context, tabId)).scope !== scope) throw Error("SITE_HANDLE_MISMATCH");
          if (!hit) noteCatalogUsage("resolve_hit");
          const data = await catalog.read(current, operations[0]!);
          if ((await binding(context, tabId)).scope !== scope) throw Error("SITE_HANDLE_MISMATCH");
          noteCatalogUsage("read");
          return { data, source: "Verified public API for " + current.url.hostname, retrievedAt: new Date().toISOString() };
        }
        const { profile, grant, item, name } = current;
        const legacy = hit?.kind === "legacy" ? hit : undefined;
        if (name) {
          const field = packageField(task ?? legacy!.key);
          if (!field) throw Error("SITE_TASK_UNSUPPORTED");
          const { revision } = await packageRevision(profile, grant, field);
          if (!revision || (legacy && revision !== legacy.version)) throw Error("SITE_REVOKED_OR_MISSING");
          if ((await binding(context, tabId)).scope !== scope) throw Error("SITE_HANDLE_MISMATCH");
          const data = await fetchPackage(name, field);
          if ((await binding(context, tabId)).scope !== scope) throw Error("SITE_HANDLE_MISMATCH");
          return { data, source: "Public npm registry", retrievedAt: new Date().toISOString() };
        }
        if (item === undefined) throw Error("SITE_UNSUPPORTED_RESOURCE");
        const response = task
          ? await readSiteTask(profile, task, item)
          : await registryRequest(profile, "read", { key: legacy!.key, version: legacy!.version, item });
        if ((await binding(context, tabId)).scope !== scope) throw Error("SITE_HANDLE_MISMATCH");
        const { data } = validateSiteRead(response, item, task ? fieldsForTask(task, item) : legacy!.fields);
        return { data, source: "Hacker News public API", retrievedAt: new Date().toISOString() };
      },
    }),
  };
}
