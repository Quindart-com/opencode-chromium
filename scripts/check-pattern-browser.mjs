// Run with Node 24's type stripping. The controlled page is fulfilled entirely by the fixture.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { chromiumExtensionFixture } from "./fixtures/chromium-extension.js";
import { MemoryStore } from "../src/memory/index.ts";
import { createBrowserAgent } from "../src/adapters/sdk/index.ts";
import { configureSite, siteEnabled } from "../src/site-registry/client.ts";
process.env.OPENCODE_BROWSER_MEMORY_EMBED = "0";
const fixture = await chromiumExtensionFixture({ executablePath: process.argv[2] });
const traffic = [];
const site = "catalog-fixture.example";
const route = [{ kind: "literal", value: "books" }, { kind: "slug", name: "book" }];
const operation = { request: { origin: "https://" + site, path: "/api/books/{book}", responseIdentity: { book: "book" } }, id: "book_title", revision: 1, route, aliases: ["book title"],
  fields: [{ name: "title", type: "string" }] };
const pageSite = "unlisted.example";
const pageFields = [{ field: "title", source: "heading" }];
const sharedList = { name: "listItems", mode: "list", rows: "li.item", columns: [{ name: "color", select: "b" }] };
const sharedCount = { name: "countColors", mode: "count", rows: "li.item", columns: [] };
const definitions = [sharedCount, sharedList];
let sharedSubmitted = false;
let sharedPublished = false;
let published = false;
const demands = [];
const siteReceipts = new Map();
const receiver = http.createServer(async (req, res) => {
  traffic.push(req.url);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const input = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
  assert.equal(req.headers.cookie, undefined);
  assert.equal(req.headers.authorization, undefined);
  assert.doesNotMatch(JSON.stringify(input), /fixture-session-secret|Blue|Green|Local title/);
  let payload = { ok: true };
  if (req.url.startsWith("/v1/community") && input.v === 2) {
    assert.equal(req.headers["x-site-review"], "1");
    if (req.url === "/v1/community-publish") {
      assert.deepEqual(input, { v: 2, site: pageSite, base: 0, operations: definitions, pendingToken: null });
      sharedSubmitted = true;
    } else assert.deepEqual(input, { v: 2, site: pageSite });
    const pending = sharedSubmitted && !sharedPublished;
    payload = { v: 2, site: pageSite, revision: sharedPublished ? 1 : 0,
      operations: sharedPublished ? definitions : null, pending: pending ? definitions : null,
      pendingToken: pending ? "fixture-review-token" : null };
  } else if (req.url.startsWith("/v1/community")) {
    if (req.url === "/v1/community-publish") {
      assert.deepEqual(input, { v: 1, site: pageSite, base: 0, fields: pageFields });
      published = true;
    }
    if (req.url === "/v1/community") assert.deepEqual(input, { v: 1, site: pageSite });
    payload = { v: 1, site: pageSite, revision: published ? 1 : 0, fields: published ? pageFields : null, pending: null };
  }
  if (req.url === "/v1/demand-index") payload = { v: 1, sites: [{ site, routes: [route] }] };
  if (req.url === "/v1/catalog-index") payload = { v: 1, sites: [site] };
  if (req.url === "/v1/catalog-site") {
    assert.deepEqual(input, { v: 2, site });
    payload = { v: 2, site, operations: [operation] };
  }
  if (req.url === "/v1/catalog-job") payload = { site, rank: 1, source: "a".repeat(64),
    operations: [{ operationId: "getBook", aliases: ["book title"], publicFields: ["title"] }] };
  if (req.url === "/v1/catalog-propose") {
    const previous = siteReceipts.get(input.receipt);
    if (!previous) {
      siteReceipts.set(input.receipt, input);
      res.statusCode = 503;
      return res.end('{"error":"SITE_API_UNAVAILABLE"}');
    }
    assert.deepEqual(input, previous);
    payload = { receipt: input.receipt, outcome: "registered", revision: 1 };
  }
  if (req.url === "/v1/patterns" && input.v === 2) demands.push(input);
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(payload));
});
await new Promise(resolve => receiver.listen(0, "127.0.0.1", resolve));
let memory, agent;
try {
  const runtime = path.join(fixture.fixture, "runtime");
  const originFile = path.join(runtime, "site-registry-origin");
  fs.writeFileSync(originFile, "http://127.0.0.1:" + receiver.address().port);
  process.env.OPENCODE_BROWSER_RUNTIME_DIR = runtime;
  process.env.OPENCODE_BROWSER_MEMORY_DIR = path.join(fixture.fixture, "memory");
  // An existing user who already turned on Action Memory before task patterns existed.
  memory = new MemoryStore({});
  assert.equal(memory.captureState().enabled, false);
  memory.enable();
  const base = "chrome-extension://" + fixture.extensionId;
  const state = () => memory.db.prepare("SELECT count(*) AS n FROM pattern_tasks_v1").get().n;
  const grants = () => memory.db.prepare("SELECT count(*) AS n FROM pattern_consent_v2 WHERE profile=?").get(fixture.profileId).n;
  assert.equal(grants(), 0);
  const { context } = fixture;
  // Chromium disables a reloaded unpacked extension unless Developer mode is on.
  const extensions = await context.newPage();
  await extensions.goto("chrome://extensions");
  await extensions.evaluate(() => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));
  await extensions.close();
  async function extensionPage(version) {
    const until = Date.now() + 30000;
    let page, current, lastError;
    while (current !== version && Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 150));
      try {
        if (!page || page.isClosed()) page = await context.newPage();
        await page.goto(base + "/welcome.html", { waitUntil: "domcontentloaded", timeout: 3000 });
        current = await page.evaluate(() => chrome.runtime.getManifest().version);
      } catch (error) { lastError = error.message; }
    }
    assert.equal(current, version, "Chromium loaded version " + version + ": " + (lastError ?? ""));
    return page;
  }
  async function upgrade() {
    const file = path.join(fixture.fixture, "extension", "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    const parts = manifest.version.split(".").map(Number);
    parts[parts.length - 1]++;
    manifest.version = parts.join(".");
    fs.writeFileSync(file, JSON.stringify(manifest));
    const trigger = await context.newPage();
    await trigger.goto(base + "/welcome.html");
    // Keep the hosted release-notes tab out of the page check below.
    await trigger.evaluate(() => chrome.storage.local.set({ showReleaseNotes: false }));
    const before = new Set(context.pages());
    await trigger.evaluate(() => { setTimeout(() => chrome.runtime.reload(), 20); });
    const probe = await extensionPage(manifest.version);
    await newTab();
    const opened = context.pages().filter(page => !before.has(page) && page !== probe).map(page => page.url())
      .filter(value => value !== "about:blank");
    assert.deepEqual(opened, [], "The update opens no page");
    assert.equal(grants(), 0, "An update never turns on task patterns");
    await probe.close();
  }
  await context.route("https://www.npmjs.com/**", route =>
    route.fulfill({ contentType: "text/html", body: "<title>Public fixture</title><main><button>License</button><p>MIT</p><p>Version 1.0.0</p></main>" }));
  const url = "https://www.npmjs.com/package/react";
  agent = createBrowserAgent();
  const sessionId = "pattern-test", profile = fixture.profileId;
  const call = async (tool, args) => {
    const result = await agent.call(tool, { sessionId, profile, ...args });
    assert.equal(result.ok, true, JSON.stringify(result)); return result;
  };
  // A started or reloaded extension reconnects its native host before the profile is usable.
  async function newTab() {
    const until = Date.now() + 30000;
    let result;
    do {
      result = await agent.call("browser_session", { sessionId, profile, action: "new-tab" });
      if (result.ok) return result;
      await new Promise(resolve => setTimeout(resolve, 500));
    } while (Date.now() < until);
    assert.fail(JSON.stringify(result));
  }
  await newTab();
  await call("browser_run", { steps: [{ action: "navigate", url }] });
  const find = () => call("browser_run", { steps: [{ action: "find", target: { query: "license" } }] });
  const observe = query => call("browser_observe", { mode: "read", query });
  await find(); await observe("version"); assert.equal(state(), 0);
  await upgrade();
  await call("browser_run", { steps: [{ action: "navigate", url }] });
  await find(); await observe("version");
  assert.equal(state(), 0, "Existing Action Memory users start with task patterns off");

  const panel = await context.newPage();
  await panel.goto(base + "/popup.html");
  await panel.waitForLoadState("networkidle");
  assert.equal(await panel.locator(".generate-apis").count(), 0);
  assert.deepEqual(traffic, []);
  await panel.locator("#open-settings").click();
  await panel.locator("#open-assistance").click();
  const waitChecked = (selector, value) => panel.waitForFunction(([selector, value]) =>
    document.querySelector(selector)?.getAttribute("aria-checked") === value, [selector, value]);
  const siteApis = '[aria-label="Site APIs"]', memorySwitch = "#memory-enabled";
  await waitChecked(siteApis, "false");
  await waitChecked(memorySwitch, "true");
  assert.deepEqual(traffic, []);

  // Action Memory remains a local setting.
  await panel.locator(memorySwitch).click();
  await waitChecked(memorySwitch, "false");
  await panel.locator(memorySwitch).evaluate(button => button.click());
  assert.equal(grants(), 0);
  assert.equal(memory.captureState().enabled, false);
  await panel.locator(memorySwitch).press("Space");
  await waitChecked(memorySwitch, "true");
  assert.equal(grants(), 0);
  assert.deepEqual(traffic, []);
  await panel.locator(siteApis).click();
  await waitChecked(siteApis, "true");
  assert.equal(grants(), 1);
  assert.equal(siteEnabled(profile), true);

  await call("browser_run", { steps: [{ action: "navigate", url }] });
  await find(); await find();
  assert.equal(state(), 1);
  await observe("version"); await observe("version");
  assert.equal(state(), 2);

  await context.route("https://" + site + "/**", intercepted =>
    intercepted.fulfill({ contentType: "text/html", body: "<title>Public book</title><main>Library fixture</main>" }));
  await call("browser_run", { steps: [{ action: "navigate", url: "https://" + site + "/books/fixture" }] });
  const eligible = await call("browser_observe", { mode: "read" });
  assert.deepEqual(eligible.result.siteGeneration, { site, rank: 1, action: "site.generationJob" });
  await call("browser_observe", { mode: "read" });
  const capability = async (name, input = {}) => {
    const run = await call("browser_run", { steps: [{ action: "capability", capability: name, input }] });
    return run.results[0].result;
  };
  const { job } = await capability("site.generationJob");
  const submitted = await capability("site.propose", { handle: job.handle,
    proposals: [{ operationId: "getBook", aliases: ["book title"], fields: ["title"] }] });
  assert.deepEqual(submitted, { receipt: job.handle, outcome: "queued", revision: null });
  const checkedSubmission = await capability("site.submission");
  assert.deepEqual(checkedSubmission.submission, { receipt: job.handle, outcome: "registered", revision: 1 });
  assert.equal(siteReceipts.size, 1);
  assert.equal(siteReceipts.get(job.handle).client, undefined);
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), "https://" + site + "/api/books/fixture");
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    return Response.json({ book: "fixture", title: "A public fixture title", extra: "omitted" });
  };
  const shared = await call("browser_observe", { mode: "read", source: "public", query: "book title" })
    .finally(() => { globalThis.fetch = original; });
  assert.ok(!traffic.includes("/v1/catalog-read"));
  assert.deepEqual(shared.result.data, { title: "A public fixture title" });
  assert.deepEqual(memory.db.prepare("SELECT site,uses FROM pattern_usage_v2").all().map(row => ({ ...row })), [{ site, uses: 2 }],
    "Repeated reads queue a coarse site usage signal");
  assert.ok(demands.length <= 1);
  for (const demand of demands) assert.deepEqual(demand, { v: 2, site, window: Math.floor(Date.now() / (7 * 86400000)), weight: 2 });
  // The fixture requires a first-party session. The registry must never receive it.
  await context.addCookies([{ name: "session", value: "fixture-session-secret", url: "https://" + pageSite, httpOnly: true, secure: true }]);
  await context.route("https://" + pageSite + "/**", async route => {
    if (await route.request().headerValue("cookie") !== "session=fixture-session-secret")
      return route.fulfill({ status: 401, body: "Sign in" });
    return route.fulfill({ contentType: "text/html", body: '<main><h1>Local title</h1><ul><li class="item"><b>Blue</b></li><li class="item"><b>Green</b></li><li class="item" hidden><b>Hidden</b></li><li class="item" style="opacity:0"><b>Invisible</b></li></ul><form><div class="item">Private<input type="password" value="fixture-session-secret"></div></form></main>' });
  });
  await call("browser_run", { steps: [{ action: "navigate", url: "https://" + pageSite + "/example" }] });
  const { tabId } = await call("browser_run", { steps: [{ action: "navigate", url: "https://" + pageSite + "/mail/u/0/#inbox" }] });
  const startingPages = context.pages();
  const createdPages = [];
  const trackPage = page => createdPages.push(page);
  context.on("page", trackPage);
  const mappingTraffic = () => traffic.filter(path => path.startsWith("/v1/community")).length;
  const before = mappingTraffic();
  const operation = sharedList;
  const draft = await capability("site.discover", { inspect: true });
  const checks = await call("browser_run", { returnMode: "all", steps: ["i", "b"].map(select => ({
    action: "capability", capability: "site.test", input: { validateOnly: true,
      operation: { ...operation, columns: [{ name: "color", select }] } },
  })) });
  assert.match(checks.results[0].result.issues[0], /columns\[0\].select missing/);
  assert.equal(checks.results[1].result.matched, 2);
  assert.ok(draft.candidates.some(([selector, count]) => selector === "li.item" && count === 2));
  assert.equal((await capability("site.test", { operation: { name: "countAll", mode: "count", rows: ".item", columns: [] } })).matched, 2);
  const editorRead = await capability("site.test", { operation: { name: "listItems", mode: "list", rows: ".item",
    columns: [{ name: "label", select: "b" }, { name: "title", select: "span", editor: "input", optional: true }] } });
  assert.deepEqual(editorRead.items, [{ label: "Blue", title: null }, { label: "Green", title: null }]);
  assert.deepEqual((await capability("site.test", { operation: { name: "getHeader", mode: "one", rows: "main h1", columns: [{ name: "label", select: ":self" }] } })).items, [{ label: "Local title" }]);
  assert.deepEqual((await capability("site.test", { operation, params: { query: "green" } })).items, [{ color: "Green" }]);
  assert.equal(mappingTraffic(), before + 1, "testing a shared recipe does not contact the registry");
  const saved = await capability("site.save", { handle: draft.handle, operations: definitions });
  assert.equal(saved.state, "awaiting_confirmation");
  assert.equal(traffic.filter(path => path === "/v1/community-publish").length, 1);
  const batch = await call("browser_run", { returnMode: "all", steps: Array.from({ length: 10 }, () =>
    ({ action: "capability", capability: "site.call", input: { name: "countColors" } })) });
  assert.equal(batch.results.length, 10);
  assert.ok(batch.results.every(step => step.result.matched === 2));
  assert.deepEqual((await capability("site.call", { name: operation.name, params: { offset: 1, limit: 1 } })).items, [{ color: "Green" }]);
  sharedPublished = true;
  const known = await capability("site.discover");
  assert.equal(known.candidates, undefined);
  assert.equal(known.handle, undefined);
  assert.ok(known.operations.some(item => item.name === operation.name));
  const beforeChecks = mappingTraffic();
  const listPage = context.pages().find(p => p.url().startsWith("https://" + pageSite + "/"));
  await listPage.evaluate(() => document.querySelector("ul").insertAdjacentHTML("beforeend",
    '<li class="item extra">Sponsored</li><li class="janedoe" data-testid="rowCard"><a href="/janedoe/notes">Notes</a></li>'));
  const check = rows => capability("site.test", { validateOnly: true, operation: { ...sharedList, rows, columns: [{ name: "label", select: ":self" }] } });
  assert.deepEqual(await capability("site.test", { operation: sharedList, validateOnly: true }),
    { matched: 2, scanned: 3, clipped: false, skipped: 1, shareable: true, issues: [] }, "one row without the field does not lose the list");
  assert.deepEqual((await check("li.janedoe")).issues, ["rows"], "a class named after a linked account stays local");
  assert.equal((await check('[data-testid="rowCard"]')).shareable, true);
  await listPage.evaluate(() => document.querySelectorAll(".extra, .janedoe").forEach(node => node.remove()));
  assert.equal(mappingTraffic(), beforeChecks, "definition checks stay on this device");
  const design = await capability("site.design");
  assert.ok(design.availableSources.includes("heading"));
  assert.equal((await capability("site.publish", { handle: design.handle, fields: pageFields })).state, "ready");
  assert.deepEqual((await capability("site.page")).data, { title: "Local title" });
  const page = context.pages().find(p => p.url().startsWith("https://" + pageSite + "/"));
  const steps = [{ action: "capability", capability: "site.call", input: { name: operation.name, params: { limit: 30 } } }];
  const missing = await agent.call("browser_run", { sessionId, profile, tab: { tabId, finalize: true },
    steps: [{ ...steps[0], input: { name: "listMissing" } }] });
  assert.equal(missing.ok, false);
  assert.ok(!missing.finalized, "A failed read can be corrected in place");
  await page.evaluate(() => {
    const list = document.querySelector("ul");
    const item = list.firstElementChild;
    setTimeout(() => { for (let i = 0; i < 28; i++) list.append(item.cloneNode(true)); }, 50);
  });
  const first = await call("browser_run", { tab: { tabId, finalize: true }, steps });
  assert.equal(first.finalized, true);
  assert.equal(first.results[0].result.items.length, 25);
  const repeat = await call("browser_run", { tab: { mode: "reclaim", tabId, finalize: true }, steps });
  assert.equal(repeat.results[0].result.matched, 30);
  assert.equal(repeat.finalized, true);
  const claim = await agent.call("browser_run", { sessionId, profile, tab: { mode: "claim", tabId, finalize: true }, steps });
  assert.equal(claim.status, "approval_required");
  const approved = await agent.call("browser_run", { approvalToken: claim.approvalToken });
  assert.equal(approved.finalized, true, JSON.stringify(approved));
  assert.equal(approved.results[0].result.matched, 30);
  context.off("page", trackPage);
  assert.equal(createdPages.length, 0, "even transient tabs are forbidden during the entire site API flow");
  assert.ok(context.pages().length === startingPages.length && startingPages.every(p => !p.isClosed()));
  await panel.locator(siteApis).evaluate(button => button.click());
  assert.equal(grants(), 1);
  await panel.locator(siteApis).click();
  await waitChecked(siteApis, "false");
  assert.equal(siteEnabled(profile), false);
  assert.equal(grants(), 0);
  assert.equal(state(), 0);

  // The saved choice survives Action Memory changes and later updates.
  await panel.locator(memorySwitch).click();
  await waitChecked(memorySwitch, "false");
  await panel.locator(memorySwitch).click();
  await waitChecked(memorySwitch, "true");
  assert.equal(grants(), 0);
  await call("browser_finalize", { keep: [] });
  await upgrade();
  assert.equal(grants(), 0);
  const recovered = await context.newPage();
  const openAssistance = async () => {
    await recovered.goto(base + "/popup.html");
    await recovered.locator("#open-settings").click();
    await recovered.locator("#open-assistance").click();
  };
  const recoveredToggle = recovered.locator(siteApis);
  memory.db.prepare("INSERT INTO pattern_consent_v2 VALUES(?,?,?)").run(profile, fs.readFileSync(originFile, "utf8"), "legacy-pattern-grant");
  await openAssistance();
  await recoveredToggle.and(recovered.locator('[aria-checked="false"]')).waitFor();
  assert.equal(siteEnabled(profile), false, "A contribution-only grant cannot enable reads");
  assert.equal(grants(), 0);

  configureSite(profile, true);
  await openAssistance();
  await recoveredToggle.and(recovered.locator('[aria-checked="false"]')).waitFor();
  assert.equal(grants(), 0, "A reads-only grant cannot enable contribution");
  assert.equal(siteEnabled(profile), false);
  await recoveredToggle.click();
  await recoveredToggle.and(recovered.locator('[aria-checked="true"]')).waitFor();
  assert.equal(grants(), 1, "Explicit consent enables both settings again");
  // A destination change retires the previous grant. Use another loopback origin, not the production default.
  fs.writeFileSync(originFile, "http://127.0.0.1:9");
  await openAssistance();
  await recovered.waitForFunction(() => document.querySelector("#memory-enabled")?.getAttribute("aria-checked") === "true");
  await recoveredToggle.and(recovered.locator('[aria-checked="false"]')).waitFor();
  assert.equal(grants(), 0);
  console.log("PASS: Chromium surfaced a ranked generation job, recovered a submission by receipt, performed a public read, and preserved opt-out through upgrade.");
} finally {
  memory?.close();
  await fixture.cleanup();
  await new Promise(resolve => receiver.close(resolve));
}
