// Run with Node 24's type stripping. The controlled page is fulfilled entirely by the fixture.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { chromiumExtensionFixture } from "./fixtures/chromium-extension.js";
import { MemoryStore } from "../src/memory/index.ts";
import { createBrowserAgent } from "../src/adapters/sdk/index.ts";
process.env.OPENCODE_BROWSER_MEMORY_EMBED = "0";
const fixture = await chromiumExtensionFixture({ executablePath: process.argv[2] });
const traffic = [];
const site = "catalog-fixture.example";
const route = [{ kind: "literal", value: "books" }, { kind: "slug", name: "book" }];
const operation = { id: "book_title", revision: 1, route, aliases: ["book title"],
  fields: [{ name: "title", type: "string" }] };
const demands = [];
const siteReceipts = new Map();
const receiver = http.createServer(async (req, res) => {
  traffic.push(req.url);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const input = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
  let payload = { ok: true };
  if (req.url === "/v1/demand-index") payload = { v: 1, sites: [{ site, routes: [route] }] };
  if (req.url === "/v1/catalog-index") payload = { v: 1, sites: [site] };
  if (req.url === "/v1/catalog-site") payload = { v: 1, site, operations: [operation] };
  if (req.url === "/v1/catalog-read") payload = { ...input, data: { title: "A public fixture title" } };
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
  await panel.locator("#open-settings").click();
  await panel.locator("#open-assistance").click();
  const checked = name => panel.locator(`[aria-label="${name}"]`).getAttribute("aria-checked");
  const waitChecked = (selector, value) => panel.waitForFunction(([selector, value]) =>
    document.querySelector(selector)?.getAttribute("aria-checked") === value, [selector, value]);
  const contribute = '[aria-label="Contribute task patterns"]', memorySwitch = "#memory-enabled";
  const note = () => panel.locator(".memory-toggle-row small").innerText();
  await waitChecked(contribute, "false");
  await waitChecked(memorySwitch, "true");
  assert.deepEqual(traffic, []);
  assert.equal(await panel.getByRole("switch", { name: "Shared site reads" }).isDisabled(), true, "Shared reads need task patterns");
  assert.doesNotMatch(await note(), /Also shares/, "No sharing note while Action Memory is already on and sharing is off");

  // Turning Action Memory on beside the note is the agreement.
  await panel.locator(memorySwitch).click();
  await waitChecked(memorySwitch, "false");
  await panel.waitForFunction(() => /Also shares/.test(document.querySelector(".memory-toggle-row small")?.textContent ?? ""));
  await panel.locator(memorySwitch).evaluate(button => button.click());
  assert.equal(grants(), 0);
  assert.equal(memory.captureState().enabled, false);
  await panel.locator(memorySwitch).press("Space");
  await waitChecked(memorySwitch, "true");
  await waitChecked(contribute, "true");
  assert.equal(grants(), 1);
  assert.equal(await panel.getByRole("switch", { name: "Shared site reads" }).isDisabled(), false);
  assert.equal(await checked("Shared site reads"), "false", "Shared reads stay opt-in");

  await call("browser_run", { steps: [{ action: "navigate", url }] });
  await find(); await find();
  assert.equal(state(), 1);
  await observe("version"); await observe("version");
  assert.equal(state(), 2);

  // Turning task patterns off clears the queue and removes shared reads.
  await panel.getByRole("switch", { name: "Shared site reads" }).click();
  await waitChecked('[aria-label="Shared site reads"]', "true");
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
  assert.equal(siteReceipts.get(job.handle).client.browser, "chromium");
  const shared = await call("browser_observe", { mode: "read", source: "public", query: "book title" });
  assert.deepEqual(shared.result.data, { title: "A public fixture title" });
  assert.deepEqual(memory.db.prepare("SELECT site,uses FROM pattern_usage_v2").all().map(row => ({ ...row })), [{ site, uses: 2 }],
    "Repeated reads queue a coarse site usage signal");
  assert.ok(demands.length <= 1);
  for (const demand of demands) assert.deepEqual(demand, { v: 2, site, window: Math.floor(Date.now() / (7 * 86400000)), weight: 2 });
  await panel.locator(contribute).evaluate(button => button.click());
  assert.equal(grants(), 1);
  await panel.getByRole("switch", { name: "Contribute task patterns" }).click();
  await waitChecked(contribute, "false");
  await waitChecked('[aria-label="Shared site reads"]', "false");
  assert.equal(grants(), 0);
  assert.equal(state(), 0);

  // The saved choice survives Action Memory changes and later updates.
  await panel.locator(memorySwitch).click();
  await waitChecked(memorySwitch, "false");
  await panel.locator(memorySwitch).click();
  await waitChecked(memorySwitch, "true");
  assert.equal(grants(), 0);
  assert.doesNotMatch(await note(), /Also shares/);
  await call("browser_finalize", { keep: [] });
  await upgrade();
  assert.equal(grants(), 0);
  const recovered = await context.newPage();
  await recovered.goto(base + "/popup.html");
  await recovered.locator("#open-settings").click();
  await recovered.locator("#open-assistance").click();
  await recovered.locator(contribute).click();
  await recovered.getByRole("switch", { name: "Shared site reads" }).click();
  await recovered.waitForFunction(() => document.querySelector('[aria-label="Shared site reads"]')?.getAttribute("aria-checked") === "true");
  // A destination change retires the previous grant. Use another loopback origin, not the production default.
  fs.writeFileSync(originFile, "http://127.0.0.1:9");
  await recovered.reload();
  await recovered.locator("#open-settings").click();
  await recovered.locator("#open-assistance").click();
  await recovered.waitForFunction(() => document.querySelector("#memory-enabled")?.getAttribute("aria-checked") === "true");
  await recovered.waitForFunction(() => document.querySelector('[aria-label="Contribute task patterns"]')?.getAttribute("aria-checked") === "false");
  assert.equal(grants(), 0);
  console.log("PASS: Chromium surfaced a ranked generation job, recovered a submission by receipt, performed a public read, and preserved opt-out through upgrade.");
} finally {
  memory?.close();
  await fixture.cleanup();
  await new Promise(resolve => receiver.close(resolve));
}
