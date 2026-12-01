import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { createSiteOperations } from "../../src/browser/site-operations.ts";
import { configureSite, pilotSite } from "../../src/site-registry/client.ts";
import { catalogManifest, publicCatalogResource, publicCatalogTab } from "../../src/site-registry/catalog.ts";
import { createDemandPolicy } from "../../src/site-registry/demand-policy.ts";

const site = "catalog.example";
const route = [{ kind: "literal", value: "projects" }, { kind: "slug", name: "project" }];
const manifest = catalogManifest.parse({ v: 1, site, operations: [{
  id: "project_stars", revision: 1, route, aliases: ["project stars"],
  fields: [{ name: "stars", type: "integer" }],
}] });
const temporary: string[] = [];
const env = { ...process.env };

afterEach(() => {
  for (const key of ["OPENCODE_BROWSER_RUNTIME_DIR", "OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN"]) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test("a generated catalog answers another resource without any site-specific runtime code", async () => {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  let siteName = "private-customer.example", project = "alpha", incognito = false, incorrect = false;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const resource = body.resource as { project?: string } | undefined;
    requests.push({ path: request.url!, body });
    const payload = request.url === "/v1/catalog-index" ? { v: 1, sites: [site] } :
      request.url === "/v1/catalog-site" ? manifest :
        { ...body, ...(incorrect ? { resource: { project: "other" } } : {}), data: { stars: resource?.project === "alpha" ? 3 : 12 } };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(payload));
  });
  try {
    await new Promise<void>(ready => server.listen(0, "127.0.0.1", () => ready()));
    const address = server.address() as { port: number };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "generated-catalog-"));
    temporary.push(dir);
    process.env.OPENCODE_BROWSER_RUNTIME_DIR = dir;
    process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN = "http://127.0.0.1:" + address.port;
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
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("demand considers only admitted routes and does not transmit the visited hostname or resource during discovery", async () => {
  const seen: string[] = [];
  const policy = createDemandPolicy((async (input: string | URL) => {
    seen.push(String(input));
    return Response.json({ v: 1, sites: [{ site, routes: [route] }] });
  }) as typeof fetch);
  const registry = "http://127.0.0.1:43210";
  expect(await policy(registry, "https://secret.example/projects/example")).toBeNull();
  expect(await policy(registry, "https://catalog.example/private/example")).toBeNull();
  expect(await policy(registry, "https://catalog.example/projects/example?key=private")).toBeNull();
  expect(await policy(registry, "https://catalog.example/projects/example")).toBe(site);
  expect(seen).toEqual([registry + "/v1/demand-index"]);
  const url = publicCatalogTab("https://catalog.example/projects/%2Fexample")!;
  expect(publicCatalogResource(url, manifest.operations[0]!.route)).toBeNull();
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
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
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
  try {
    await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "story-catalog-"));
    temporary.push(dir);
    process.env.OPENCODE_BROWSER_RUNTIME_DIR = dir;
    process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN = "http://127.0.0.1:" + (server.address() as { port: number }).port;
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
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
