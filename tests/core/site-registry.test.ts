import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, type IncomingMessage, type RequestListener } from "node:http";
import { createSiteOperations } from "../../src/browser/site-operations.ts";
import { createCatalogClient } from "../../src/site-registry/catalog-client.ts";
import { configuredRegistryOrigin, configureSite, createSiteResolver, pilotSite, registryRequest, siteGrant, storyId, validateSiteRead } from "../../src/site-registry/client.ts";
import { catalogManifest, publicCatalogResource, publicCatalogTab } from "../../src/site-registry/catalog.ts";
import { fieldsForTask } from "../../src/site-registry/intent.ts";
import { createDemandPolicy } from "../../src/site-registry/demand-policy.ts";

const site = "catalog.example";
const route = [{ kind: "literal", value: "projects" }, { kind: "slug", name: "project" }];
const manifest = catalogManifest.parse({ v: 1, site, operations: [{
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
    const resource = body.resource as { project?: string } | undefined;
    requests.push({ path: request.url!, body });
    const payload = request.url === "/v1/catalog-index" ? { v: 1, sites: [site] } :
      request.url === "/v1/catalog-site" ? manifest :
        { ...body, ...(incorrect ? { resource: { project: "other" } } : {}), data: { stars: resource?.project === "alpha" ? 3 : 12 } };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(payload));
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
  expect(requests.filter(request => request.path.endsWith("catalog-site"))).toHaveLength(1);
  incorrect = true;
  await expect(read()).rejects.toThrow();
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
  const connect = () => createSiteOperations(async () => ({ profile, incognito: false, url }),
    async () => ({ browserName: "Firefox", extensionVersion: "2.0.6" }));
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
  expect(uploads[0]).toMatchObject({ receipt: input.handle, client: { browser: "firefox", extensionVersion: "2.0.6" } });
  expect(JSON.stringify(uploads)).not.toContain(siteUrl);
  configureSite(profile, false);
  await expect(status()).rejects.toThrow("SITE_REGISTRY_DISABLED");
  configureSite(profile, true);
  expect(JSON.parse(await status())).toEqual({ submission: null });
  expect(uploads).toHaveLength(2);
});

test("a query-based public catalog takes precedence when advertised and preserves the older pilot", async () => {
  const storyRoute = {
    path: [{ kind: "literal", value: "item" }],
    query: [{ key: "id", name: "id", kind: "integer" }],
  };
  const story = catalogManifest.parse({ v: 1, site: pilotSite, operations: [{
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
      request.url === "/v1/catalog-read" ? { ...body, data: { title: "Generated title" } } :
        { data: { id: 42, title: "Legacy title" } };
    response.end(JSON.stringify(result));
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
  expect(requests.at(-1)).toEqual({ path: "/v1/catalog-read", body: {
    v: 1, site: pilotSite, operation: "story_public_title", revision: 1, resource: { id: "42" },
  } });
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
  expect((await read()).data).toEqual({ id: 42, title: "Legacy title" });
  expect(requests.at(-1)?.path).toBe("/v1/read");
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

test("saved grants and cached lookups do not follow a destination change", async () => {
  const root = registryDirectory();
  const origin = path.join(root, "site-registry-origin");
  fs.writeFileSync(origin, "http://127.0.0.1:45678");
  process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN = "http://127.0.0.1:56789";
  expect(configuredRegistryOrigin()).toBe("http://127.0.0.1:56789");
  delete process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN;
  expect(configuredRegistryOrigin()).toBe("http://127.0.0.1:45678");
  configureSite("reader", true);
  let requests = 0;
  const resolve = createSiteResolver(async () => { requests++; return { matches: [] }; }, {persist: true});
  await resolve("reader", "author");
  expect((await resolve("reader", "author")).cached).toBe(true);
  fs.unlinkSync(origin);
  expect(siteGrant("reader")).toBeNull();
  await expect(resolve("reader", "author")).rejects.toThrow("SITE_REGISTRY_DISABLED");
  fs.writeFileSync(origin, "https://example.org");
  expect(configuredRegistryOrigin).toThrow("SITE_REGISTRY_UNCONFIGURED");
  expect(siteGrant("reader")).toBeNull();
  expect(requests).toBe(1);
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

test("only the exact HTTPS story origin and one unambiguous numeric resource are accepted", () => {
  expect(storyId("https://news.ycombinator.com/item?id=8863")).toBe(8863);
  for (const url of ["https://example.org/item?id=1","http://news.ycombinator.com/item?id=1","https://news.ycombinator.com/item?id=1&id=2","https://news.ycombinator.com/user?id=pg"]) {
    expect(()=>storyId(url)).toThrow("UNSUPPORTED_RESOURCE");
  }
});

test("explicit story references are bound before lookup and responses must be exact projections", () => {
  expect(fieldsForTask("title of story #8863", 8863)).toEqual(["title"]);
  expect(() => fieldsForTask("title of story 8863", 1)).toThrow("SITE_RESOURCE_MISMATCH");
  for (const task of ["title of story 1 and article 1", "title 8863", "title of story 01", "title of story 1/2"])
    expect(fieldsForTask(task, 1)).toEqual([]);
  expect(validateSiteRead({ data: { id: 1, score: 30 } }, 1, ["score"]).data.score).toBe(30);
  for (const data of [{ id: 2, score: 30 }, { id: 1 }, { id: 1, score: "30" }, { id: 1, score: 30, text: "extra" }])
    expect(() => validateSiteRead({ data }, 1, ["score"])).toThrow();
});
