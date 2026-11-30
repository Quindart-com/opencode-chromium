import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fieldsForTask } from "../../src/site-registry/intent.ts";
import { configureSite, createSiteResolver, siteGrant, validateSiteRead, storyId } from "../../src/site-registry/client.ts";

test("saved read grants fail closed without an origin, including warm cached lookups", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "registry-consent-"));
  const previous = { runtime: process.env.OPENCODE_BROWSER_RUNTIME_DIR, origin: process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN };
  try {
    process.env.OPENCODE_BROWSER_RUNTIME_DIR = root;
    delete process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN;
    const origin = path.join(root, "site-registry-origin");
    fs.writeFileSync(origin, "http://127.0.0.1:45678");
    configureSite("reader", true);
    let requests = 0;
    const resolve = createSiteResolver(async () => { requests++; return { matches: [] }; }, {persist: true});
    await resolve("reader", "author");
    expect((await resolve("reader", "author")).cached).toBe(true);
    fs.unlinkSync(origin);
    expect(siteGrant("reader")).toBeNull();
    await expect(resolve("reader", "author")).rejects.toThrow("SITE_REGISTRY_DISABLED");
    fs.writeFileSync(origin, "https://example.org");
    expect(siteGrant("reader")).toBeNull();
    expect(requests).toBe(1);
    configureSite("reader", false);
    fs.writeFileSync(origin, "http://127.0.0.1:45678");
    expect(siteGrant("reader")).toBeNull();
  } finally {
    if (previous.runtime === undefined) delete process.env.OPENCODE_BROWSER_RUNTIME_DIR;
    else process.env.OPENCODE_BROWSER_RUNTIME_DIR = previous.runtime;
    if (previous.origin === undefined) delete process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN;
    else process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN = previous.origin;
    fs.rmSync(root, { recursive: true, force: true });
  }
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
