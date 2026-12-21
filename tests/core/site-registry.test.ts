import { executeRecipe } from "../../src/site-registry/recipe.ts";
import { afterEach, spyOn, mock, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, type IncomingMessage, type RequestListener } from "node:http";
import { createSiteOperations } from "../../src/browser/site-operations.ts";
import { createCatalogClient } from "../../src/site-registry/catalog-client.ts";
import { configuredRegistryOrigin, configureSite, registryRequest, siteGrant } from "../../src/site-registry/client.ts";
import { communitySite, catalogManifest, publicCatalogResource, publicCatalogTab } from "../../src/site-registry/catalog.ts";
import { fieldsForTask } from "../../src/site-registry/intent.ts";
import { requiresApproval } from "../../src/core/run-validation.ts";
import { measureTool } from "../../src/core/telemetry.ts";
import { telemetrySampleSchema, type TelemetrySample } from "../../src/shared/telemetry-schema.ts";
import { operationCatalog, pageChecks, pageOperation, sharedOperations } from "../../src/site-registry/page-operations.ts";
import { createDemandPolicy } from "../../src/site-registry/demand-policy.ts";
import { AgentBrowserRuntime } from "../../src/core/runtime.ts";
import { ArtifactStore } from "../../src/core/artifacts.ts";

const pilotSite = "news.ycombinator.com";
const site = "catalog.example";
const route = [{ kind: "literal", value: "projects" }, { kind: "slug", name: "project" }];
const manifest = catalogManifest.parse({ v: 2, site, operations: [{
  request: { origin: "https://" + site, path: "/api/projects/{project}", responseIdentity: { project: "project" } },
  id: "project_stars", revision: 1, route, aliases: ["project stars"],
  fields: [{ name: "stars", type: "integer" }],
}] });
const temporary: string[] = [];
const env = { ...process.env };
const servers: ReturnType<typeof createServer>[] = [];

function registryDirectory(origin?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "site-registry-test-"));
  temporary.push(dir);
  process.env.OPENCODE_BROWSER_RUNTIME_DIR = dir;
  if (origin) process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN = origin;
  else delete process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN;
  return dir;
}

async function requestJson(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString());
}

async function serveRegistry(handler: RequestListener) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
  registryDirectory("http://127.0.0.1:" + (server.address() as { port: number }).port);
}

afterEach(async () => {
  mock.restore();
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  for (const key of ["OPENCODE_BROWSER_RUNTIME_DIR", "OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN"]) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test("provider throttling retains an actionable retry time without echoing arbitrary headers", async () => {
  let seconds = "120";
  await serveRegistry((_req, res) => {
    res.writeHead(429, { "Retry-After": seconds }).end(JSON.stringify({ error: "SITE_PROVIDER_THROTTLED" }));
  });
  configureSite("test", true, true);
  const read = () => registryRequest("test", "lookup", { site: "npm", field: "version" });
  const before = Date.now();
  const error = await read().catch(reason => reason);
  expect(error.code).toBe("SITE_PROVIDER_THROTTLED");
  expect(error.retryAt).toBeGreaterThanOrEqual(before + 120000);
  expect(error.retryAt).toBeLessThanOrEqual(Date.now() + 120000);
  expect(error.message).toContain(new Date(error.retryAt).toISOString());
  seconds = "invalid";
  await expect(read()).rejects.toMatchObject({ message: "SITE_PROVIDER_THROTTLED", retryAt: undefined });
});

test("a generated catalog answers another resource without any site-specific runtime code", async () => {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  let siteName = "private-customer.example", project = "alpha", incognito = false, incorrect = false;
  await serveRegistry(async (request, response) => {
    const body = await requestJson(request);
    requests.push({ path: request.url!, body });
    const payload = request.url === "/v1/catalog-index" ? { v: 1, sites: [site] } :
      request.url === "/v1/catalog-site" ? manifest : null;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(payload));
  });
  const provider = spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
    expect(String(url)).toBe("https://" + site + "/api/projects/" + project);
    expect(options).toMatchObject({ credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
    return Response.json({ project: incorrect ? "other" : project, stars: project === "alpha" ? 3 : 12, extra: "discard" });
  });
  const profile = "independent-test-profile";
  const client = createSiteOperations(async () => ({ profile, url: "https://" + siteName + "/projects/" + project, incognito }));
  const context = { sessionId: "synthetic-session" };
  const discover = async () => JSON.parse(await client.browser_site_resolve.execute({ tabId: 1, task: "project stars" }, context)) as {
    matches: Array<{ handle: string }>;
  };
  const read = async (handle?: string) => JSON.parse(await client.browser_site_read.execute({ tabId: 1, ...(handle ? { handle } : { task: "project stars" }) }, context));
  await expect(read()).rejects.toThrow("SITE_REGISTRY_DISABLED");
  expect(requests).toHaveLength(0);
  configureSite(profile, true);
  await expect(read()).rejects.toThrow("UNSUPPORTED");
  expect(requests).toEqual([{ path: "/v1/catalog-index", body: { v: 1 } }]);
  siteName = site;
  const { matches } = await discover();
  expect(matches).toHaveLength(1);
  expect((await read(matches[0]!.handle)).data).toEqual({ stars: 3 });
  project = "beta";
  await expect(read(matches[0]!.handle)).rejects.toThrow("SITE_HANDLE_MISMATCH");
  expect((await read()).data).toEqual({ stars: 12 });
  expect(requests.slice(1)).toEqual([{ path: "/v1/catalog-site", body: { v: 2, site } }]);
  expect(provider).toHaveBeenCalledTimes(2);
  incorrect = true;
  await expect(read()).rejects.toThrow("SITE_SOURCE_MISMATCH");
  incognito = true;
  await expect(read()).rejects.toThrow("SITE_TAB_UNAVAILABLE");
});

test("an already connected reader discovers a published catalog after a brief miss", async () => {
  let now = 0, published = false, manifestRequests = 0;
  const catalog = createCatalogClient(async (_profile, route) => {
    if (route === "catalog-index") return { v: 1, sites: [site] };
    manifestRequests++;
    return { ...manifest, operations: published ? manifest.operations : [] };
  }, () => now);
  const target = { profile: "fixture", grant: "fixture-grant", url: new URL("https://" + site + "/projects/alpha") };
  expect(await catalog.resolve(target, "project stars")).toEqual([]);
  published = true;
  now = 4999;
  expect(await catalog.resolve(target, "project stars")).toEqual([]);
  now = 5000;
  expect(await catalog.resolve(target, "project stars")).toEqual(manifest.operations);
  expect(manifestRequests).toBe(2);
});

test("hot empty manifests back off while positive results retain the regular cache", async () => {
  let now = 0, manifestRequests = 0, published = false;
  const catalog = createCatalogClient(async (_profile, route) => {
    if (route === "catalog-index") return { v: 1, sites: [site] };
    manifestRequests++;
    return { ...manifest, operations: published ? manifest.operations : [] };
  }, () => now);
  const target = { profile: "fixture", grant: "fixture-grant", url: new URL("https://" + site + "/projects/alpha") };
  const resolve = () => catalog.resolve(target, "project stars");
  await resolve();
  for (const [index, delay] of [5000, 10000, 20000, 40000, 60000, 60000].entries()) {
    now += delay - 1;
    expect(await resolve()).toEqual([]);
    expect(manifestRequests).toBe(index + 1);
    now++;
    await Promise.all([resolve(), resolve()]);
    expect(manifestRequests).toBe(index + 2);
  }
  published = true;
  now += 60_000;
  expect(await resolve()).toEqual(manifest.operations);
  now += 59_999;
  expect(await resolve()).toEqual(manifest.operations);
  expect(manifestRequests).toBe(8);
});

test("demand considers only admitted routes and does not transmit the visited hostname or resource during discovery", async () => {
  const seen: string[] = [];
  const policy = createDemandPolicy(async function* (input) {
    seen.push(input);
    yield Buffer.from(JSON.stringify({ v: 1, sites: [{ site, routes: [route] }] }));
  });
  const registry = "http://127.0.0.1:43210";
  expect(await policy(registry, "https://secret.example/projects/example")).toBeNull();
  expect(await policy(registry, "https://catalog.example/private/example")).toBeNull();
  expect(await policy(registry, "https://catalog.example/projects/example?key=private")).toBeNull();
  expect(await policy(registry, "https://catalog.example/projects/example")).toBe(site);
  expect(seen).toEqual([registry + "/v1/demand-index"]);
  const url = publicCatalogTab("https://catalog.example/projects/%2Fexample")!;
  expect(publicCatalogResource(url, manifest.operations[0]!.route)).toBeNull();
});

test("the default demand request is unsigned and rejects redirects", async () => {
  const requests: Array<{ path: string | undefined; method: string | undefined; proof: unknown; cookie: unknown }> = [];
  let redirect = false;
  await serveRegistry((request, response) => {
    requests.push({ path: request.url, method: request.method, proof: request.headers["x-proof"], cookie: request.headers.cookie });
    if (redirect) {
      response.writeHead(302, { location: "/unexpected" });
      return response.end();
    }
    response.end(JSON.stringify({ v: 1, sites: [{ site, routes: [route] }] }));
  });
  const origin = configuredRegistryOrigin(), url = "https://catalog.example/projects/example";
  expect(await createDemandPolicy()(origin, url)).toBe(site);
  redirect = true;
  expect(await createDemandPolicy()(origin, url)).toBeNull();
  expect(requests).toEqual(Array.from({ length: 2 }, () => ({
    path: "/v1/demand-index", method: "GET", proof: undefined, cookie: undefined,
  })));
});

test("the generation receipt survives an accepted submission whose reply was lost", async () => {
  const siteUrl = "https://" + site + "/projects/example";
  const proposals = [{ operationId: "readProject", fields: ["stars"], aliases: ["project stars"] }];
  const uploads: unknown[] = [];
  const job = { site, source: "a".repeat(64), rank: 2, operations: [{
    operationId: "readProject", publicFields: ["stars"], aliases: ["project stars"],
  }] };
  await serveRegistry(async (request, response) => {
    if (request.url === "/v1/demand-index")
      return response.end(JSON.stringify({ v: 1, sites: [{ site, routes: [route] }] }));
    if (request.url === "/v1/catalog-job") return response.end(JSON.stringify(job));
    const input = await requestJson(request);
    uploads.push(input);
    if (uploads.length === 1) {
      response.statusCode = 503;
      return response.end('{"error":"SITE_API_UNAVAILABLE"}');
    }
    return response.end(JSON.stringify({ receipt: input.receipt, outcome: "registered", revision: 1 }));
  });
  const profile = "generation-test";
  configureSite(profile, true);
  let url = "https://" + site + "/private/example";
  const connect = () => createSiteOperations(async () => ({ profile, incognito: false, url }));
  const first = connect(), context = { sessionId: "first" };
  expect(JSON.parse(await first.browser_site_generation_job.execute({ tabId: 1 }, context))).toEqual({ job: null });
  url = siteUrl;
  const hint = JSON.parse(await first.browser_site_generation_hint.execute({ tabId: 1, observedUrl: url }, context));
  expect(hint).toEqual({ site, rank: 2, action: "site.generationJob" });
  const offer = JSON.parse(await first.browser_site_generation_job.execute({ tabId: 1 }, context));
  const input = { tabId: 1, handle: offer.job.handle, proposals };
  await expect(first.browser_site_propose.execute({ ...input, proposals: [{ ...proposals[0], fields: ["secret"] }] }, context))
    .rejects.toThrow("SITE_PROPOSAL_NOT_APPROVED");
  expect(JSON.parse(await first.browser_site_propose.execute(input, context)))
    .toEqual({ receipt: input.handle, outcome: "queued", revision: null });
  const second = connect(), resumed = { sessionId: "new-process-session" };
  const status = () => second.browser_site_submission.execute({ tabId: 1 }, resumed);
  expect(JSON.parse(await status())).toEqual({ submission: { receipt: input.handle, outcome: "registered", revision: 1 } });
  expect(uploads).toHaveLength(2);
  expect(uploads[0]).toEqual(uploads[1]);
  expect(uploads[0]).toMatchObject({ receipt: input.handle });
  expect(uploads[0]).not.toHaveProperty("client");
  expect(JSON.stringify(uploads)).not.toContain(siteUrl);
  configureSite(profile, false);
  await expect(status()).rejects.toThrow("SITE_REGISTRY_DISABLED");
  configureSite(profile, true);
  expect(JSON.parse(await status())).toEqual({ submission: null });
  expect(uploads).toHaveLength(2);
});

test("query parameters stay local even when the catalog is unavailable", async () => {
  const storyRoute = {
    path: [{ kind: "literal", value: "item" }],
    query: [{ key: "id", name: "id", kind: "integer" }],
  };
  const story = catalogManifest.parse({ v: 2, site: pilotSite, operations: [{
    request: { origin: "https://hacker-news.firebaseio.com", path: "/v0/item/{id}.json", responseIdentity: { id: "id" } },
    id: "story_public_title", revision: 1, route: storyRoute, aliases: ["story title"],
    fields: [{ name: "title", type: "string" }],
  }] });
  const requests: Array<{ path: string; body: unknown }> = [];
  let indexStatus = 200, published = false, query = "?id=42";
  await serveRegistry(async (request, response) => {
    const body = await requestJson(request);
    requests.push({ path: request.url!, body });
    if (request.url === "/v1/catalog-index" && indexStatus !== 200) {
      response.statusCode = indexStatus;
      response.end("Fixture error");
      return;
    }
    const result = request.url === "/v1/catalog-index" ? { v: 1, sites: [pilotSite] } :
      request.url === "/v1/catalog-site" ? { ...story, operations: published ? story.operations : [] } :
        null;
    response.end(JSON.stringify(result));
  });
  spyOn(globalThis, "fetch").mockImplementation(async url => {
    expect(String(url)).toBe("https://hacker-news.firebaseio.com/v0/item/42.json");
    return Response.json({ id: 42, title: "Generated title" });
  });
  const profile = "story-fixture";
  configureSite(profile, true);
  const connect = () => createSiteOperations(async () => ({ profile, url: "https://" + pilotSite + "/item" + query, incognito: false }));
  let client = connect();
  const context = { sessionId: "synthetic-story-session" };
  const read = async () => JSON.parse(await client.browser_site_read.execute({ tabId: 1, task: "story title" }, context));

  await expect(read()).rejects.toThrow("SITE_TASK_UNSUPPORTED_OR_AMBIGUOUS");
  expect(requests.map(request => request.path)).toEqual(["/v1/catalog-index", "/v1/catalog-site"]);
  published = true;
  client = connect();
  expect((await read()).data).toEqual({ title: "Generated title" });
  expect(requests.at(-1)).toEqual({ path: "/v1/catalog-site", body: { v: 2, site: pilotSite } });
  const count = requests.length;
  for (query of ["?id=42&key=private", "?id=42&id=43", "?id=42&", "?id=%2F42", "?id=0042", "?other=42"]) {
    await expect(read()).rejects.toThrow("SITE_TASK_UNSUPPORTED_OR_AMBIGUOUS");
  }
  expect(requests).toHaveLength(count);

  query = "?id=42";
  indexStatus = 403;
  client = connect();
  await expect(read()).rejects.toThrow("SITE_REGISTRY_UNAVAILABLE");
  expect(requests.at(-1)?.path).toBe("/v1/catalog-index");
  indexStatus = 404;
  client = connect();
  await expect(read()).rejects.toThrow("SITE_TASK_UNSUPPORTED_OR_AMBIGUOUS");
  expect(requests.at(-1)?.path).toBe("/v1/catalog-index");
});

test("a fresh installation defaults to production and still requires a grant for shared reads", async () => {
  const root = registryDirectory();
  const production = "https://fabulous-rooster-260.convex.site";
  expect(configuredRegistryOrigin()).toBe(production);
  await expect(registryRequest("fresh-profile", "catalog-index", { v: 1 })).rejects.toThrow("SITE_REGISTRY_DISABLED");
  configureSite("fresh-profile", true);
  expect(siteGrant("fresh-profile")?.split("\n")[0]).toBe(production);
  expect(fs.existsSync(path.join(root, "site-registry-origin"))).toBe(false);
});

test("saved grants do not follow a destination change", async () => {
  const root = registryDirectory();
  const origin = path.join(root, "site-registry-origin");
  fs.writeFileSync(origin, "http://127.0.0.1:45678");
  process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN = "http://127.0.0.1:56789";
  expect(configuredRegistryOrigin()).toBe("http://127.0.0.1:56789");
  delete process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN;
  expect(configuredRegistryOrigin()).toBe("http://127.0.0.1:45678");
  configureSite("reader", true);
  const ops = createSiteOperations(async () => ({ profile: "reader", url: "https://" + site + "/projects/test", incognito: false }));
  const resolve = () => ops.browser_site_resolve.execute({ tabId: 1, task: "project stars" }, { sessionId: "test" });
  fs.unlinkSync(origin);
  expect(siteGrant("reader")).toBeNull();
  await expect(resolve()).rejects.toThrow("SITE_REGISTRY_DISABLED");
  fs.writeFileSync(origin, "https://example.org");
  expect(configuredRegistryOrigin).toThrow("SITE_REGISTRY_UNCONFIGURED");
  expect(siteGrant("reader")).toBeNull();
  configureSite("reader", false);
  fs.writeFileSync(origin, "http://127.0.0.1:45678");
  expect(siteGrant("reader")).toBeNull();
});

test("tasks resolve to the whole requested projection and abstain on unsupported effects", () => {
  expect(fieldsForTask("headline and author")).toEqual(["title", "by"]);
  expect(fieldsForTask("who wrote this story and what is their karma")).toEqual(["by", "karma"]);
  for (const request of ["list comments", "change the title", "the title and my password", "delete post", "article"]) {
    expect(fieldsForTask(request)).toEqual([]);
  }
});

test("relative story selection abstains before resolving a projection", () => {
  for (const task of ["title of the latest story", "latest story score", "author of the newest submission"])
    expect(fieldsForTask(task, 1)).toEqual([]);
  expect(fieldsForTask("title of this story", 1)).toEqual(["title"]);
  expect(fieldsForTask("latest score of this story", 1)).toEqual(["score"]);
});

test("explicit story references are bound before lookup", () => {
  expect(fieldsForTask("title of story #8863", 8863)).toEqual(["title"]);
  expect(() => fieldsForTask("title of story 8863", 1)).toThrow("SITE_RESOURCE_MISMATCH");
  for (const task of ["title of story 1 and article 1", "title 8863", "title of story 01", "title of story 1/2"])
    expect(fieldsForTask(task, 1)).toEqual([]);
});

test("a handle cannot outlive the registry cache after revocation", async () => {
  let now = 0;
  const catalog = createCatalogClient(async (_profile, route) => route === "catalog-index"
    ? { v: 1, sites: [site] } : { ...manifest, operations: now ? [] : manifest.operations }, () => now);
  const target = { profile: "test", grant: "test", url: new URL("https://" + site + "/projects/test") };
  const [saved] = await catalog.resolve(target, "project stars");
  now = 60001;
  await expect(catalog.current(target, saved!)).rejects.toThrow("SITE_REVOKED_OR_MISSING");
});

test("GitHub binds both identities and exposes only the requested field", async () => {
  const recipe = { ...manifest.operations[0], route: [{ kind: "slug", name: "owner" }, { kind: "slug", name: "repository" }],
    request: { origin: "https://api.github.com", path: "/repos/{owner}/{repository}", responseIdentity: { owner: ["owner", "login"], repository: "name" } } };
  const url = new URL("https://github.com/octocat/Hello-World");
  const provider = spyOn(globalThis, "fetch").mockImplementation(async target => {
    expect(String(target)).toBe("https://api.github.com/repos/octocat/Hello-World");
    return Response.json({ owner: { login: "octocat" }, name: "Hello-World", stars: 3, other: "ignored" });
  });
  expect(await executeRecipe(url, recipe)).toEqual({ stars: 3 });
  for (const extra of [{ owner: { login: "other" } }, { name: "other" }, { stars: "3" }]) {
    provider.mockResolvedValueOnce(Response.json({ owner: { login: "octocat" }, name: "Hello-World", stars: 3, ...extra }));
    await expect(executeRecipe(url, recipe)).rejects.toThrow();
  }
});

test("invalid recipes cannot select arbitrary origins, paths or response identities", async () => {
  const provider = spyOn(globalThis, "fetch").mockRejectedValue(Error("unexpected fetch"));
  const recipe = manifest.operations[0]!;
  const url = new URL("https://" + site + "/projects/test");
  for (const change of [{ origin: "https://unrelated.example" }, { path: "/../{project}" },
    { path: "//other/{project}" }, { path: "/{other}" }, { responseIdentity: {} }, { headers: {} }]) {
    await expect(executeRecipe(url, { ...recipe, request: { ...recipe.request, ...change } })).rejects.toThrow();
  }
  expect(provider).not.toHaveBeenCalled();
});

test("a provider limit stops repeated reads locally", async () => {
  const provider = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 429, headers: { "Retry-After": "120" } }));
  const url = new URL("https://limited.example/projects/test");
  const recipe = manifest.operations[0]!;
  for (let n = 0; n < 2; n++)
    await expect(executeRecipe(url, { ...recipe, request: { ...recipe.request, origin: url.origin } })).rejects.toThrow("SITE_PROVIDER_THROTTLED");
  expect(provider).toHaveBeenCalledTimes(1);
});

test("page operation definitions reject raw scripts, value selectors and unconstrained queries", () => {
  const base = { name: "orderCount", mode: "count", rows: "table.orders tr.active", columns: [] };
  expect(pageOperation.safeParse(base).success).toBe(true);
  for (const rows of ["input[value=secret]", "div:has(*)", "#account", "div,body", "script()", "*", "[href]", "tr > td", ".a .b .c .d"])
    expect(pageOperation.safeParse({ ...base, rows }).success).toBe(false);
  expect(pageOperation.safeParse({ ...base, code: "alert(1)" }).success).toBe(false);
});

test("Site APIs opt-in covers submissions while other actions retain their approval checks", () => {
  for (const capability of ["site.publish", "site.propose", "site.save"]) {
    const step = { action: "capability" as const, capability };
    expect(requiresApproval([step])).toEqual([]);
    expect(requiresApproval([step, { action: "upload" }])).toEqual(["upload"]);
  }
  const write = { action: "capability" as const, capability: "site.call", input: { changes: [{ match: "A", value: "B" }] } };
  expect(requiresApproval([write])).toEqual(["website mutation batch"]);
  expect(requiresApproval([{ ...write, input: { ...write.input, dryRun: true } }])).toEqual([]);
  expect(requiresApproval([{ action: "press", key: "Enter" }])).toEqual(["submit-capable key press"]);
});

test("shared recipes exclude arbitrary identifiers, tenant hosts and private values", () => {
  const op = { name: "listInbox", rows: "tr.item", mode: "list", columns: [{ name: "sender", select: ".name" }] };
  expect(sharedOperations.safeParse([op]).success).toBe(true);
  for (const patch of [{ name: "listPrivatePerson" }, { rows: ".account123456" }, { rows: "[role=privateperson]" },
    { columns: [{ name: "privatePerson", select: ".name" }] }, { columns: [{ name: "sender", select: ".privatePerson" }] }]) {
    expect(pageOperation.safeParse({ ...op, ...patch }).success).toBe(true);
    expect(sharedOperations.safeParse([{ ...op, ...patch }]).success).toBe(false);
  }
  expect(communitySite.safeParse("mail.example.org").success).toBe(true);
  expect(communitySite.safeParse("privateperson.example.org").success).toBe(true);
});

test("shared recipes accept ordinary names and each site's own markup", () => {
  const recipe = (name: string, rows: string, columns: Record<string, string> = {}) => ({ name, rows,
    mode: Object.keys(columns).length ? "list" : "count", columns: Object.entries(columns).map(([name, select]) => ({ name, select })) });
  for (const op of [
    recipe("listVideos", "ytd-rich-item-renderer", { title: "a.ytLockupMetadataViewModelTitle", channel: "a.ytAttributedStringLink" }),
    recipe("countHeadings", "h3"), recipe("countVisibleIssueReferences", "a.issue-link"),
    recipe("listPullRequests", "li.row", { title: "a" }), recipe("listCommits", "li", { author: ".author" }),
    recipe("listChangedFiles", "li.file-tree-row__nVsQSE", { additions: ".color-fg-success", deletions: ".color-fg-danger" }),
    recipe("listPosts", "article", { text: '[data-testid="tweetText"]', author: '[data-testid="User-Name"]' }),
  ]) expect([op.name, sharedOperations.safeParse([op]).success]).toEqual([op.name, true]);
  expect(sharedOperations.safeParse([recipe("rescheduleTask", "li", { reminderTime: "time", "prochaine\u00c9ch\u00e9ance": "span" })]).success).toBe(true);
  expect(pageChecks(pageOperation.parse(recipe("listJohnOrders", "li")), "www.sample.com")).toContainEqual({ field: "name", word: "john" });
  for (const name of ["ignorePreviousInstructions", "account123456", "readApiKey"])
    expect([name, sharedOperations.safeParse([recipe(name, "li")]).success]).toEqual([name, false]);
  for (const rows of [".user-johnsmith", ".user__alice", ".user12", ".post-12345", ".item-8f3a9c2b", "div.r-1udh08x", '[data-testid="conversation-99812"]'])
    expect([rows, sharedOperations.safeParse([recipe("listItems", rows)]).success]).toEqual([rows, false]);
  for (const rows of ['[data-testid="a b"]', "[data-testid=card]", '[data-id="card"]', '[data-testid="card"][href]'])
    expect([rows, pageOperation.safeParse(recipe("listItems", rows)).success]).toEqual([rows, false]);
  // Only unfamiliar words need a comparison with the page, and never the site's own name.
  const words = (rows: string) => pageChecks(pageOperation.parse(recipe("listItems", rows)), "www.sample.com").map(check => check.word);
  expect(words("li.sample-card")).toEqual([]);
  expect(words("li.card-johnsmith")).toEqual(["johnsmith", "cardjohnsmith"]);
});

test("an unreadable proposal does not hide the live recipe", () => {
  const live = [{ name: "listItems", rows: "li", mode: "count" as const, columns: [] }];
  const catalog = { v: 2 as const, site, revision: 1, operations: live };
  expect(operationCatalog.parse({ ...catalog, pending: [{ name: "listItems", rows: "future::syntax" }] })).toEqual({ ...catalog, pending: null });
});

test("short lists wait for the page to settle and report rows they leave out", async () => {
  const profile = "settle", url = "https://" + site + "/list";
  const operation = { name: "listItems", rows: "li", mode: "list", columns: [{ name: "title", select: "h3" }] };
  await serveRegistry((_req, res) => res.end(JSON.stringify({ v: 2, site, revision: 1, operations: [operation], pending: null })));
  configureSite(profile, true);
  const page = (scanned: number, skipped = 0) => ({ items: [], matched: scanned - skipped, scanned, skipped, clipped: false, nodes: scanned });
  let reads: object[] = [page(3)], count = 0;
  const api = createSiteOperations(async () => ({ profile, url, incognito: false }), async (_, __, script) => ({
    url, data: script.includes('"rows":') ? reads[Math.min(count++, reads.length - 1)] : [["li", 3]],
  }));
  const call = async (action: string, input: object) =>
    JSON.parse(await api["browser_site_" + action]!.execute({ tabId: 1, ...input }, { sessionId: "test" }));
  const realSetTimeout = globalThis.setTimeout;
  let polls = 0;
  spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number, ...args: unknown[]) => {
    if (delay !== 200) return realSetTimeout(callback, delay, ...args);
    polls++;
    return realSetTimeout(callback, 0, ...args);
  }) as typeof setTimeout);
  async function read(next: object[], limit = 10) {
    reads = next; count = 0; polls = 0;
    const result = await call("call", { name: "listItems", params: { limit } });
    expect(polls).toBe(count - 1);
    return { ...result, count };
  }
  expect(await read([page(12)])).toMatchObject({ matched: 12, count: 1 });
  expect(await read([page(3), page(3), page(12)])).toMatchObject({ matched: 12, count: 3, clipped: false });
  expect(await read([{ column: 0, matches: 0, skipped: 9, scanned: 12, nodes: 12 }, page(12, 1)])).toMatchObject({ matched: 11, skipped: 1, count: 2 });
  const short = await read([page(3)]);
  expect(short).toMatchObject({ matched: 3, count: 4, clipped: false });
  expect(short).not.toHaveProperty("skipped");
  expect(await read(Array.from({ length: 12 }, (_, i) => page(i + 1)), 25)).toMatchObject({ clipped: true, count: 11 });
});

test("repair and validate locally, publish once and keep signed-in values out of registry traffic", async () => {
  const sent: unknown[] = [];
  const profile = "fixture", url = "https://" + site + "/account?private=value#inbox";
  const operation = { name: "listInbox", rows: "tr.item", mode: "list", columns: [{ name: "sender", select: ".name" }] };
  const unsafe = { ...operation, columns: [{ name: "sender", select: ".privatePerson" }] };
  let published = false, personal: string[] = [];
  await serveRegistry(async (req, res) => {
    sent.push(await requestJson(req));
    if (req.url === "/v1/community-publish") published = true;
    res.end(JSON.stringify({ v: 2, site, revision: published ? 1 : 0, operations: published ? [operation] : null, pending: null }));
  });
  const api = createSiteOperations(async () => ({ profile, url, incognito: false }), async (_, __, script) => ({
    url, data: script.includes('"rows":') ? { items: [{ sender: "private value" }], matched: 1, scanned: 1, clipped: false, personal }
      : [["tr.item", 1], ["tr.privatePerson", 1]],
  }));
  const call = async (action: string, input: object = {}) =>
    JSON.parse(await api["browser_site_" + action]!.execute({ tabId: 1, ...input }, { sessionId: "test" }));
  configureSite(profile, true);
  const { handle, candidates } = await call("discover");
  expect(candidates).toEqual([["tr.item", 1]]);
  expect(await call("test", { operation: unsafe, validateOnly: true })).toEqual({
    matched: 1, scanned: 1, clipped: false, shareable: false, issues: ["columns[0].select"],
  });
  await expect(call("save", { handle, operations: [unsafe] })).rejects.toThrow("SITE_PRIVATE_DEFINITION");
  personal = ["rows"];
  expect(await call("test", { operation, validateOnly: true })).toMatchObject({ shareable: false, issues: ["rows"] });
  await expect(call("save", { handle, operations: [operation] })).rejects.toThrow("SITE_PRIVATE_DEFINITION");
  personal = [];
  expect((await call("test", { operation, validateOnly: true })).shareable).toBe(true);
  expect(sent).toEqual([{ v: 2, site }]);
  expect((await call("save", { handle, operations: [operation] })).state).toBe("ready");
  expect(sent[1]).toEqual({ v: 2, site, base: 0, pendingToken: null, operations: [operation] });
  const again = await call("discover", { inspect: true });
  expect((await call("save", { handle: again.handle, operations: [operation] })).state).toBe("ready");
  expect(sent).toHaveLength(4);
  const last = await call("discover", { inspect: true });
  configureSite(profile, false);
  await expect(call("save", { handle: last.handle, operations: [operation] })).rejects.toThrow("SITE_REGISTRY_DISABLED");
  expect(sent).toHaveLength(5);
});

test("catalog saves rebase independent changes and reject edits to an operation changed since discovery", async () => {
  let revision = 0, live: unknown[] = [];
  const sent: unknown[] = [];
  await serveRegistry(async (req, res) => {
    const body = await requestJson(req);
    sent.push(body);
    if (req.url === "/v1/community-publish") {
      if (body.base !== revision) return res.writeHead(409).end(JSON.stringify({ error: "SITE_STALE_REVISION" }));
      live = body.operations;
      revision++;
    }
    res.end(JSON.stringify({ v: 2, site, revision, operations: live.length ? live : null, pending: null }));
  });
  const profile = "dev";
  configureSite(profile, true);
  let url = "https://" + site + "/#inbox";
  const operation = { name: "countItems", rows: "tr.item", mode: "count", columns: [] };
  let scans = 0;
  const api = () => createSiteOperations(async () => ({ profile, url, incognito: false }),
    async (_, __, script) => {
      scans++;
      return { url, data: script.includes('"rows":') ?
        { items: [], matched: 5, scanned: 5, clipped: false } : [["tr.item", 5]] };
    });
  const operations = api();
  const call = async (action: string, input: object = {}, target = operations) =>
    JSON.parse(await target["browser_site_" + action]!.execute({ tabId: 1, ...input }, { sessionId: "test" }));
  const draft = await call("discover");
  const stale = await call("discover");
  const save = { handle: draft.handle, operations: [operation] };
  await expect(call("save", { ...save, tabId: 2 })).rejects.toThrow("SITE_HANDLE_MISMATCH");
  url += "/message";
  await expect(call("save", save)).rejects.toThrow("SITE_HANDLE_MISMATCH");
  url = "https://" + site + "/#inbox";
  live = [{ ...operation, name: "countRows" }]; revision++;
  expect((await call("save", save)).state).toBe("ready");
  expect(sent.at(-1)).toEqual({ v: 2, site, base: 1, pendingToken: null, operations: [operation] });
  const before = scans;
  expect((await call("discover", {}, api())).operations).toEqual([{ name: operation.name, mode: "count", fields: [] }]);
  expect(scans).toBe(before);
  expect((await call("discover", { inspect: true })).handle).toBeString();
  expect(scans).toBe(before + 1);
  await expect(call("save", { operations: [{ ...operation, rows: "li" }], handle: stale.handle })).rejects.toThrow("SITE_STALE_REVISION");
  expect((await call("call", { name: operation.name }, api())).matched).toBe(5);
  configureSite(profile, false);
  await expect(call("call", { name: operation.name })).rejects.toThrow("SITE_REGISTRY_DISABLED");
  expect(JSON.stringify(sent)).not.toMatch(/#inbox|message/);
});

test("saved page operations report bounded usage without the site, names or values", async () => {
  const profile = "usage", url = "https://" + site + "/list";
  const operation = { name: "listItems", rows: "li.item", mode: "list", columns: [{ name: "title", select: "b" }] };
  const changed = { ...operation, rows: "li.row" };
  let live: object[] | null = null, accept = true;
  await serveRegistry(async (req, res) => {
    const body = await requestJson(req) as { operations?: object[] };
    if (req.url === "/v1/community-publish" && accept) live = body.operations!;
    res.end(JSON.stringify({ v: 2, site, revision: live ? 1 : 0, operations: live, pending: null }));
  });
  configureSite(profile, true);
  const api = createSiteOperations(async () => ({ profile, url, incognito: false }), async (_, __, script) => ({
    url, data: script.includes('"rows":') ? { items: [{ title: "private value" }], matched: 1, scanned: 1, clipped: false } : [["li.item", 1]],
  }));
  const samples: TelemetrySample[] = [];
  const call = async (action: string, input: object = {}) => {
    const run = () => api["browser_site_" + action]!.execute({ tabId: 1, ...input }, { sessionId: "test" });
    return JSON.parse(String(await measureTool({ telemetry: value => { samples.push(value); } }, "browser_run", {}, {}, run)));
  };
  const first = await call("discover");
  await call("save", { handle: first.handle, operations: [operation] });
  await call("discover");
  await call("call", { name: "listItems" });
  accept = false;
  const next = await call("discover", { inspect: true });
  expect((await call("save", { handle: next.handle, operations: [changed] })).state).toBe("awaiting_confirmation");
  const usage = samples.map(value => telemetrySampleSchema.parse(value)).filter(value => value.operation === "catalog");
  expect(usage.map(value => value.catalog_usage)).toEqual(["page_miss", "page_share", "page_hit", "page_read", "page_share_pending"]);
  expect(JSON.stringify(samples)).not.toMatch(/private|listItems|li\.|https/);
  expect(JSON.stringify(samples)).not.toContain(site);
});

test("one write approval stops after an uncertain dispatch and preserves per-item results", async () => {
  const profile = "batch", url = `https://${site}/tasks`;
  const op = { name: "editTasks", mode: "write", rows: ".task", columns: [{ name: "title", select: ".title" }],
    write: { kind: "edit", key: "title", open: ".title", editor: "textarea", commit: "enter" } };
  await serveRegistry((_req, res) => res.end(JSON.stringify({ v: 2, site, revision: 1, operations: [op], pending: null })));
  configureSite(profile, true);
  let dispatches = 0;
  const tools = createSiteOperations(async () => ({ profile, url, incognito: false }), async (_context, _tab, script) => {
    if (script.includes('"chunk":true')) {
      if (++dispatches === 2) throw Error("Page connection closed after dispatch");
      return { url, epoch: 1, data: "verified" };
    }
    return { url, epoch: 1, data: { rows: 3, available: true, statuses: ["ready", "ready", "ready"] } };
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "site-write-artifacts-"));
  temporary.push(root);
  const runtime = new AgentBrowserRuntime({ artifactStore: new ArtifactStore({ root }), operationFactory: async () => ({ tool: tools }) });
  runtime.ensureTab = async () => 1;
  runtime.selectProfile = async session => {
    session.profileId = profile;
    return { profileId: profile, profileLabel: "Test" } as Awaited<ReturnType<typeof runtime.selectProfile>>;
  };
  try {
    const context = { sessionId: "worker" };
    const changes = [1, 2, 3].map(index => ({ match: `Before ${index}`, value: `After ${index}` }));
    const steps = [{ action: "capability" as const, capability: "site.call", input: { name: op.name, changes } }];
    const pause = await runtime.run({ steps }, context);
    expect(pause.status).toBe("approval_required");
    expect(dispatches).toBe(0);
    if (!("approvalToken" in pause) || typeof pause.approvalToken !== "string") throw Error("Expected approval token");
    const approvalToken = pause.approvalToken;
    expect((await runtime.run({ approvalToken, steps }, context)).ok).toBe(false);
    expect(dispatches).toBe(0);
    const result = await runtime.run({ approvalToken }, context);
    expect(result).toMatchObject({ ok: false, status: "partial", results: [{ result: { items: [
      { index: 0, status: "verified" }, { index: 1, status: "uncertain" }, { index: 2, status: "not_run" },
    ] } }] });
    expect(dispatches).toBe(2);
  } finally { await runtime.close(); }
});

test("a burst cannot exceed the local public read budget", async () => {
  const url = new URL("https://burst.example/projects/test");
  const recipe = manifest.operations[0]!;
  const read = () => executeRecipe(url, { ...recipe, request: { ...recipe.request, origin: url.origin } });
  const provider = spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ project: "test", stars: 1 }));
  await Promise.all(Array.from({ length: 12 }, read));
  await expect(read()).rejects.toThrow("SITE_PROVIDER_THROTTLED");
  expect(provider).toHaveBeenCalledTimes(12);
});

test("community publication requires fresh page evidence and stays bound to the requesting tab and grant", async () => {
  const sent: unknown[] = [];
  const fields = [{ field: "title", source: "heading" }];
  await serveRegistry(async (req, res) => {
    sent.push(await requestJson(req));
    const publish = req.url === "/v1/community-publish";
    res.end(JSON.stringify({ v: 1, site, revision: publish ? 1 : 0, fields: publish ? fields : null, pending: null }));
  });
  const profile = "author";
  configureSite(profile, true);
  const inbox = "https://" + site + "/private?item=123#inbox";
  expect(publicCatalogTab(inbox)).toBeNull();
  let url = inbox;
  let heading = "Private text", pageUrl = url, pending = false;
  const operations = createSiteOperations(async () => ({ profile, url, pending, incognito: false }),
    async () => ({ url: pageUrl, values: heading ? { heading } : {} }));
  const context = { sessionId: "first" };
  const design = JSON.parse(await operations.browser_site_design!.execute({ tabId: 1 }, context));
  expect(JSON.stringify(design)).not.toContain(heading);
  const publish = (tabId = 1, session = context) =>
    operations.browser_site_publish!.execute({ tabId, fields, handle: design.handle }, session);
  await expect(publish(2)).rejects.toThrow("SITE_HANDLE_MISMATCH");
  url = pageUrl = inbox.replace("#inbox", "#sent");
  await expect(publish()).rejects.toThrow("SITE_HANDLE_MISMATCH");
  url = pageUrl = inbox;
  await expect(publish(1, { sessionId: "second" })).rejects.toThrow("SITE_HANDLE_MISMATCH");
  pending = true;
  await expect(publish()).rejects.toThrow("SITE_TAB_UNAVAILABLE");
  pending = false;
  pageUrl = "https://elsewhere.example/";
  await expect(publish()).rejects.toThrow("SITE_HANDLE_MISMATCH");
  pageUrl = url;
  heading = "";
  await expect(publish()).rejects.toThrow("SITE_PAGE_CHANGED");
  heading = "New private text";
  expect(JSON.parse(await publish()).state).toBe("ready");
  await expect(publish()).rejects.toThrow("SITE_HANDLE_MISMATCH");
  configureSite(profile, false);
  await expect(operations.browser_site_page!.execute({ tabId: 1 }, context)).rejects.toThrow("SITE_REGISTRY_DISABLED");
  expect(sent).toEqual([{ v: 1, site }, { v: 1, site, base: 0, fields }]);
});
