import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { chromiumExtensionFixture } from "./fixtures/chromium-extension.js";
import { readLocaleMessages } from "./fixtures/extension-locales.js";
import { verifyRepositoryStar } from "./verify-repository-star.js";
import { versionNotice } from "../extension-src/version-status.ts";
import { MemoryStore } from "../native-host/dist/memory/index.js";
import { saveAndTestProvider } from "../native-host/dist/decisions/connection.js";
import { decisionUsage } from "../native-host/dist/decisions/usage.js";
import { SEMANTIC_MODELS } from "../native-host/dist/semantic-models.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const messagesFor = (locale) => readLocaleMessages(path.join(root, "extension", "_locales", locale, "messages.json"));
const fixtureMessages = messagesFor("en");
const storeFixture = process.argv.includes("--store-fixture");
const currentVersion = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
const fixtureVersion = storeFixture ? currentVersion : "1.9.1";
fs.mkdirSync(path.join(root, "reports"), { recursive: true });
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "popup-verification-"));
const stores = [new MemoryStore({ root: fixture }), new MemoryStore({ root: fixture })];
const [store, other] = stores;
store.enable();
store.profiles.register({ profileId: "primary", profileLabel: "Primary" });
store.profiles.register({ profileId: "secondary", profileLabel: "Secondary" });
store.recordStep({ action: "click", hostname: "fixture.test", profileId: "primary" });
other.recordStep({ action: "click", hostname: "fixture.test", profileId: "secondary" });
other.recordStep({ action: "press", hostname: "fixture.test", profileId: "secondary" });
// Skipped replays must be explained rather than shown as a bare placeholder.
store.usageEvent({ eventType: "replay_rejected", reason: "below_similarity", profileId: "primary" });
store.usageEvent({ eventType: "replay_rejected", reason: "below_similarity", profileId: "primary" });
store.usageEvent({ eventType: "replay_rejected", reason: "step_count_mismatch", profileId: "primary" });
const versionStatus = { state: "connected", versionChecked: true, nativeHostVersion: "1.6.5", clientVersions: ["1.6.5"] };
let decisionSettings = { provider: "jev", route: "openrouter", keyEnv: "OPENROUTER_API_KEY", shareText: true, shareImages: false, ready: true };
if (storeFixture) decisionSettings = { ...decisionSettings, provider: "off", shareText: false, ready: false };
let uploadSettings = { allowWithoutConfirmation: false };
const fixtureConsentScope = "a".repeat(64);
let siteSettings = { consentScope: fixtureConsentScope, mergedApisSupported: true, enabled: false, sharing: false, patternChoice: true, patternSharingSupported: true, configured: true };
let siteSettingsBarrier;
const generationSite = "catalog-fixture.example", unsupportedSite = "unlisted.example";
const registryTraffic = [];
const generationProofs = new Map();
let telemetrySettings = { enabled: true, configured: false, environmentDisabled: false, browserAllowed: true };
let uploadReadDelayMs = 0;
let semanticSettings = { enabled: true, modelId: SEMANTIC_MODELS.find(model => model.role === "adaptive").id, deepModelId: SEMANTIC_MODELS.find(model => model.role === "deep").id, strategyPreference: "auto" };
let runtimeUpdates = { supported: true, enabled: true, state: "waiting", targetVersion: "1.9.3", installedVersion: "1.9.2", components: [
  { component: "extension", version: fixtureVersion, state: "current" }, { component: "active-worker", version: "1.9.1", state: "draining" },
] };
let updateSaveBarrier, updateStatusBarrier;
let rejectUpdatePreference = false;
let updateStartCode = null, bridgeReconnects = 0;
let profileLabel = "Primary";
// Set around the rename check so the stored label arrives after the user has typed.
let profileLoad;
const delayedProfileLabel = "Delayed profile";
let polledQuotaBytes;
const failedSummaryTypes = new Set();
let additionalProfiles = [];
const updateParams = [];
let harnessConnections = { observedAt: Date.now(), host: { version: fixtureVersion, pid: 42 }, clients: [
  { id: "fixture-codex", harness: "codex", harnessVersion: "1.2.3", runtimeVersion: "1.10.1", transport: "mcp", pid: 43, phase: "used", connectedAt: Date.now(), lastSeenAt: Date.now(), lastActionAt: Date.now(), pending: 0, state: "responding" },
  { id: "fixture-dsh", harness: "dsh", harnessVersion: "0.2.0", runtimeVersion: "1.9.4", transport: "mcp", pid: 44, phase: "initialized", connectedAt: Date.now() - 60000, lastSeenAt: Date.now() - 60000, lastActionAt: null, pending: 0, state: "stale" },
] };
const previousProviderDir = process.env.AGENT_BROWSER_PROVIDER_DIR;
process.env.AGENT_BROWSER_PROVIDER_DIR = path.join(fixture, "providers");
harnessConnections.harnesses = [{ harness: "codex", installed: true, configured: true, version: "1.2.3" }, { harness: "opencode", installed: true, configured: true, version: "2.0.0" }, { harness: "dsh", installed: true, configured: true, version: "0.2.0" }];
harnessConnections.actions = [];
const localJobs = new Map();
fs.mkdirSync(process.env.AGENT_BROWSER_PROVIDER_DIR, { recursive: true });
const usageRows = [];
for (let day = 0; day < 7; day++) for (const [route, provider, tokens] of [["openrouter", "jev", 100], ["openrouter", "openai-decisions", 900], ["openai", "openai-decisions", 50]]) {
  usageRows.push({ at: Date.now() - day * 86400000, route, provider, purpose: "select", status: "selected", elapsedMs: 120, usage: { input_tokens: tokens, output_tokens: 0 } });
}
usageRows.push({ at: Date.UTC(new Date().getUTCFullYear() - 1, 5, 1), route: "openai", provider: "openai-decisions", purpose: "select", status: "selected", elapsedMs: 200, usage: { input_tokens: 1200000, output_tokens: 333 } });
fs.writeFileSync(path.join(process.env.AGENT_BROWSER_PROVIDER_DIR, "usage.jsonl"), usageRows.map(row => JSON.stringify(row)).join("\n") + "\n");
const server = http.createServer(async (req, res) => {
  try {
    if (req.url.startsWith("/v1/")) {
      registryTraffic.push(req.url);
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/v1/demand-index") return res.end(JSON.stringify({
        v: 1, sites: [{ site: generationSite, routes: [[{ kind: "slug", name: "item" }]] }],
      }));
      if (req.url === "/v1/catalog-request" || req.url === "/v1/catalog-status") {
        let body = "";
        for await (const chunk of req) body += chunk;
        const { receipt } = JSON.parse(body);
        assert.match(receipt, /^[a-f0-9-]{36}$/);
        assert.deepEqual(JSON.parse(body), { v: 2, site: generationSite, receipt });
        assert.ok(req.headers["x-install"]);
        if (req.url === "/v1/catalog-status") {
          assert.equal(req.headers["x-install"], generationProofs.get(receipt));
          return res.end('{"state":"ready"}');
        }
        generationProofs.set(receipt, req.headers["x-install"]);
        await new Promise(resolve => setTimeout(resolve, 400));
        return res.end('{"state":"requested"}');
      }
      throw Error(`Unexpected registry request: ${req.url}`);
    }
    if (req.url === "/fixture-bootstrap.js") { res.setHeader("Content-Type", "text/javascript"); res.end(`globalThis.chrome = { i18n: { getUILanguage: () => "en", getMessage: (key, values) => { let result = (${JSON.stringify(fixtureMessages)})[key] || key; for (const [index, value] of (Array.isArray(values) ? values : values === undefined ? [] : [values]).entries()) result = result.replaceAll("$" + (index + 1), value); return result; } }, storage: { local: { get: async () => ({localModelDeprecationDismissed:${storeFixture}}), set: async () => {} } }, runtime: { id: "fixture", getURL: value => value, getManifest: () => ({version:${JSON.stringify(fixtureVersion)}}), connect: () => ({onMessage:{addListener(){}},onDisconnect:{addListener(){}},disconnect(){}}), sendMessage: message => fetch("/rpc", {method:"POST",body:JSON.stringify(message)}).then(r=>r.json()) } };`); return; }
    if (req.url === "/rpc") {
      let text = "";
      for await (const chunk of req) text += chunk;
      const message = JSON.parse(text);
      if (failedSummaryTypes.has(message.type)) throw new Error("Synthetic unavailable summary");
      let result;
      if (message.type === "GET_HARNESS_CONNECTIONS") result = { result: harnessConnections };
      else if (["START_HARNESS_RECONNECT", "RUN_CONNECTION_DOCTOR", "INSTALL_RUNTIME_UPDATE"].includes(message.type)) {
        const job = { id: randomUUID(), kind: message.type === "START_HARNESS_RECONNECT" ? "reconnect" : message.type === "INSTALL_RUNTIME_UPDATE" ? "update" : "diagnose", target: message.params?.target, state: "queued", code: "queued", updatedAt: Date.now() };
        if (job.kind === "update") {
          updateParams.push(message.params);
          if (updateStartCode && !(updateStartCode === "major_approval_required" && message.params?.approvedMajor === true)) { job.state = "blocked"; job.code = updateStartCode; }
        }
        localJobs.set(job.id, job); harnessConnections.actions.unshift(job);
        setTimeout(() => {
          if (job.state === "blocked") return;
          job.state = job.kind === "update" ? "waiting" : "succeeded"; job.code = job.kind === "update" ? "update_waiting" : job.kind === "diagnose" ? "healthy" : "refreshed"; job.updatedAt = Date.now();
          if (job.kind === "reconnect") {
            const row = harnessConnections.clients.find(client => client.harness === job.target);
            if (row) { row.state = "responding"; row.lastSeenAt = Date.now(); }
          }
        }, 200);
        result = { result: job };
      }
      else if (message.type === "GET_LOCAL_ACTION") result = { result: localJobs.get(message.params.id) ?? null };
      else if (message.type === "DISCONNECT_HARNESS") { harnessConnections = { ...harnessConnections, clients: harnessConnections.clients.filter(client => client.id !== message.params.id) }; result = { result: harnessConnections }; }
      else if (message.type === "RECONNECT_NATIVE_HOST") { bridgeReconnects++; result = { result: { reconnecting: true } }; }
      else if (message.type === "GET_SITE_SETTINGS") {
        result = { result: siteSettings };
        await siteSettingsBarrier;
      }
      else if (message.type === "GET_GENERATION_SITES") result = { result: { sites: [] } };
      else if (message.type === "SET_SITE_APIS") {
        assert.equal(siteSettings.mergedApisSupported, true);
        assert.equal(message.params?.consentScope, fixtureConsentScope, "consent applies to the displayed profile and destination");
        siteSettings = { ...siteSettings, enabled: message.enabled, sharing: message.enabled };
        result = { result: siteSettings };
      }
      else if (message.type === "SET_PATTERN_SHARING" || message.type === "SET_SITE_SETTINGS") {
        assert.equal(siteSettings.mergedApisSupported, undefined);
        assert.equal(message.enabled, false);
        siteSettings = { ...siteSettings, [message.type === "SET_PATTERN_SHARING" ? "sharing" : "enabled"]: false };
        result = { result: siteSettings };
      }
      else if (message.type === "GET_TELEMETRY_SETTINGS") result = { result: telemetrySettings };
      else if (message.type === "SET_TELEMETRY_SETTINGS") { telemetrySettings = { ...telemetrySettings, enabled: message.enabled }; result = { result: telemetrySettings }; }
      else if (message.type === "GET_UPLOAD_SETTINGS") {
        if (uploadReadDelayMs) await new Promise(resolve => setTimeout(resolve, uploadReadDelayMs));
        result = { result: uploadSettings };
      }
      else if (message.type === "GET_RUNTIME_UPDATES") {
        await updateStatusBarrier;
        result = { result: runtimeUpdates };
      } else if (message.type === "SET_RUNTIME_UPDATES") {
        await updateSaveBarrier;
        if (rejectUpdatePreference) result = { result: { supported: false, state: "bridge_required" } };
        else {
          runtimeUpdates = { ...runtimeUpdates, enabled: message.enabled };
          const { components, ...preferenceStatus } = runtimeUpdates;
          result = { result: preferenceStatus };
        }
      }
      else if (message.type === "SET_UPLOAD_SETTINGS") { uploadSettings = { allowWithoutConfirmation: message.allowWithoutConfirmation === true }; result = { result: uploadSettings }; }
      else if (message.type === "MEMORY_CALL") {
        if (message.method === "memory.profiles") result = { currentProfileId: "primary", profiles: [...store.profiles.list().map((profile) => ({ ...profile, connected: true })), ...additionalProfiles] };
        else if (message.method === "memory.stats") {
          result = store.status(message.params);
          if (polledQuotaBytes !== undefined) result.quota_bytes = polledQuotaBytes;
        }
        else if (message.method === "memory.configure") result = store.configure(message.params);
        else if (message.method === "memory.enable") result = store.enable();
        else if (message.method === "memory.disable") result = store.disable();
        else throw new Error("Unexpected fixture method");
        result = { ok: true, result };
      } else if (message.type === "GET_PROFILE" || message.type === "GET_PROFILE_DETAILS") result = { profile: { profileId: "primary", profileLabel: storeFixture ? "Example browser" : profileLabel } };
      else if (message.type === "SET_PROFILE_LABEL") { profileLabel = message.label; result = { profile: { profileId: "primary", profileLabel } }; }
      else if (message.type === "GET_DECISION_SETTINGS") result = { result: { ...decisionSettings, usage: decisionUsage({ provider: message.usage?.provider ?? decisionSettings.route + ":" + decisionSettings.provider, period: message.usage?.period ?? "7d" }) } };
      else if (message.type === "SET_DECISION_SETTINGS") {
        decisionSettings = { ...message.settings, ready: message.settings.shareText };
        result = { result: decisionSettings };
      }
      else if (message.type === "TEST_DECISION_CONNECTION") {
        const check = await saveAndTestProvider({ settings: message.settings, apiKey: message.apiKey }, async (url, init) => {
          if (new Headers(init.headers).get("Authorization")?.includes("invalid-key-fixture")) return new Response("rejected", { status: 401 });
          if (String(url).endsWith("/key")) return new Response("{}");
          if (String(url) === "https://api.openai.com/v1/decisions") return Response.json({ model: "gpt-6-luna", answers: [{ type: "choice", name: "decision", choice: "ready", confidence: 0.99, probabilities: [{ value: "ready", probability: 0.99 }, { value: "__abstain", probability: 0.01 }] }], usage: { input_tokens: 22, output_tokens: 0 } });
          return new Response(JSON.stringify({ model: JSON.parse(String(init.body)).model === "openai/gpt-6-luna-decisions" ? "openai/gpt-6-luna-decisions" : "typesafe/jev-1.13-20260917", answers: { decision: {
            type: "choice", choice: "ready", confidence: 0.99, probabilities: { ready: 0.99, __abstain: 0.01 },
          } }, usage: { input_tokens: 22, output_tokens: 0, cost: 0.000001 } }));
        });
        if (check.ok) decisionSettings = check.settings;
        result = { result: check };
      }
      else if (["GET_SEMANTIC_SETTINGS", "SET_SEMANTIC_SETTINGS"].includes(message.type)) {
        if (message.type === "SET_SEMANTIC_SETTINGS") semanticSettings = { ...semanticSettings, ...Object.fromEntries(Object.entries(message).filter(([key]) => !["type", "preload"].includes(key))) };
        result = { semantic: { settings: semanticSettings, models: SEMANTIC_MODELS.map(model => ({ ...model, cache: { cached: false } })), catalogStatus: "builtin" } };
      }
      else if (message.type === "SNOOZE_VERSION_NOTICE") {
        versionStatus.versionReminder = { key: versionNotice(currentVersion, versionStatus).key, until: Date.now() + 7 * 86400000 };
        result = { ok: true };
      } else result = { status: versionStatus };
      // The reply is computed now but delivered late, like a stale load racing the user's typing.
      if (message.type === "GET_PROFILE" && profileLoad && req.headers["x-fixture-rename"] === "true") {
        result.profile.profileLabel = delayedProfileLabel;
        await profileLoad.promise;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(result));
      return;
    }
    const file = path.resolve(root, "extension", "." + new URL(req.url, "http://localhost").pathname);
    if (!file.startsWith(path.join(root, "extension") + path.sep)) { res.writeHead(403).end(); return; }
    const type = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml" }[path.extname(file)];
    res.setHeader("Content-Type", type ?? "application/octet-stream");
    const data = fs.readFileSync(file);
    res.end(process.argv.includes("--serve") && path.extname(file) === ".html" ? data.toString().replace("<head>", '<head><script src="/fixture-bootstrap.js"></script>') : data);
  } catch (error) { if (!String(error.message).startsWith("Synthetic") && !String(error.message).startsWith("Unexpected fixture method")) console.error("Popup fixture:", error.code ?? error.name); res.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: false, error: "Fixture request failed" })); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
console.log("Popup fixture ready at", server.address().port);

async function verifySiteApis(screenshotDir) {
  const priorRegistry = process.env.OPENCODE_BROWSER_PROFILE_REGISTRY_DIR;
  const { context, fixture, profileId, extensionId, cleanup } = await chromiumExtensionFixture({
    executablePath: process.env.OPENCODE_TEST_BROWSER_EXECUTABLE || undefined,
  });
  try {
    fs.writeFileSync(path.join(fixture, "runtime", "site-registry-origin"), `http://127.0.0.1:${server.address().port}`);
    const panel = await context.newPage();
    await panel.setViewportSize({ width: 380, height: 580 });
    const capture = name => panel.screenshot({ path: path.join(screenshotDir, `site-apis-${name}.png`), animations: "disabled" });
    const message = type => panel.evaluate(type => chrome.runtime.sendMessage({ type }), type);
    await context.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async text => { globalThis.fixtureCopiedText = text; } },
    }));
    await panel.goto('chrome-extension://' + extensionId + '/popup.html');
    await panel.locator("#open-settings").click();
    await panel.locator("#open-assistance").click();
    const enable = panel.getByRole("switch", { name: fixtureMessages.siteApis, exact: true });
    await enable.click();
    await enable.and(panel.locator('[aria-checked="true"]')).waitFor();
    const active = await context.newPage();
    await active.route("https://docs.example.org/**", route => route.fulfill({ contentType: "text/html", body: "<h1>Sample</h1>" }));
    await active.goto("https://docs.example.org/article?token=secret#private");
    await active.bringToFront();
    await panel.goto(`chrome-extension://${extensionId}/popup.html`);
    const list = panel.getByRole("region", { name: fixtureMessages.generateApisTitle });
    const sites = list.getByRole("textbox", { name: fixtureMessages.apiPromptSites });
    await panel.waitForFunction(() => document.querySelector(".api-prompt input")?.value === "docs.example.org");
    const tabId = await panel.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id);
    await panel.bringToFront();
    await list.getByRole("button", { name: fixtureMessages.apiPromptCopy }).click();
    await list.getByText(fixtureMessages.apiPromptCopied).waitFor();
    const current = await panel.evaluate(() => globalThis.fixtureCopiedText);
    assert.ok(current.includes(JSON.stringify({ action: "claim-tab", tabId, profile: profileId })));
    assert.match(current, /one session and tab/);
    assert.doesNotMatch(current, /new-tab|additional pages/);
    assert.doesNotMatch(current, /article|token=secret|#private/);
    await active.close();
    await panel.reload();
    await sites.fill("https://example.org/private?q=secret#test, docs.example.org, example.org");
    await list.getByRole("button", { name: fixtureMessages.apiPromptCopy }).click();
    await list.getByText(fixtureMessages.apiPromptCopied).waitFor();
    const prompt = await panel.evaluate(() => globalThis.fixtureCopiedText);
    assert.ok(prompt.includes(JSON.stringify({ profile: profileId })));
    assert.match(prompt, /https:\/\/example\.org\/, https:\/\/docs\.example\.org\/\./);
    assert.doesNotMatch(prompt, /private\?q|secret|#test|claim-tab/);
    for (const tool of ["browser_session", "browser_observe", "browser_run", "site.discover", "localOnly", "site.test", "validateOnly:true", "site.share", "site.save", "site.call", "browser_finalize"])
      assert.ok(prompt.includes(tool));
    assert.match(prompt, /automatically submit safe definitions/);
    assert.match(prompt, /Never extract or send cookies/);
    assert.doesNotMatch(prompt, /No edits or publishing|ask before publishing/i);
    assert.deepEqual(registryTraffic, [], "Copying requires no actions or registry traffic");

    const memory = new MemoryStore({ root: path.join(fixture, "memory") });
    try {
      memory.enable();
      for (const hostname of [generationSite, generationSite, unsupportedSite])
        assert.equal(memory.recordStep({ action: "navigate", hostname, profileId }).accepted, true);
    } finally { memory.close(); }
    await panel.reload();
    const generate = list.getByRole("button", { name: fixtureMessages.generateApiFor.replace("$1", generationSite) });
    await generate.waitFor();
    await list.getByText(unsupportedSite, { exact: true }).waitFor();
    await generate.click();
    await list.getByText(fixtureMessages.generateApiSending, { exact: true }).waitFor();
    await list.getByText(fixtureMessages.generateApiRequested, { exact: true }).waitFor();
    assert.ok((await panel.evaluate(() => globalThis.fixtureCopiedText)).includes(generationSite));
    await list.getByRole("button", { name: fixtureMessages.generateApiFor.replace("$1", unsupportedSite) }).waitFor();
    const { enabled, sharing } = (await message("GET_SITE_SETTINGS")).result;
    assert.equal(enabled && sharing, true);
    await capture("c-requested");
    await list.getByText(fixtureMessages.generateApiReady, { exact: true }).waitFor();
    assert.deepEqual(registryTraffic, ["/v1/catalog-request", "/v1/catalog-status"]);

    await panel.locator("#open-settings").click();
    await panel.locator("#open-assistance").click();
    const toggle = panel.getByRole("switch", { name: fixtureMessages.siteApis, exact: true });
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute("aria-checked"), "true");
    assert.equal(await panel.locator(".popup-assistance .compact-upload [role=switch]").count(), 1);
    await capture("d-settings");

    await panel.reload();
    await generate.click();
    await list.getByText(fixtureMessages.generateApiRequested, { exact: true }).waitFor();
    await panel.close();
    await new Promise(resolve => setTimeout(resolve, 5200));
    assert.deepEqual(registryTraffic.slice(2), ["/v1/catalog-request"], "Closing a queued popup stops status polling");
    const reopened = await context.newPage();
    await reopened.goto(`chrome-extension://${extensionId}/popup.html`);
    await reopened.getByText(fixtureMessages.generateApiRequested, { exact: true }).waitFor();
    await reopened.getByText(fixtureMessages.generateApiReady, { exact: true }).waitFor();
    assert.deepEqual(registryTraffic.slice(2), ["/v1/catalog-request", "/v1/catalog-status"],
      "Reopening the popup resumes the existing request without generating twice");
  } finally {
    await cleanup();
    if (priorRegistry === undefined) delete process.env.OPENCODE_BROWSER_PROFILE_REGISTRY_DIR;
    else process.env.OPENCODE_BROWSER_PROFILE_REGISTRY_DIR = priorRegistry;
  }
}

if (process.argv.includes("--serve")) {
  versionStatus.nativeHostVersion = fixtureVersion; versionStatus.clientVersions = [fixtureVersion];
  console.log("Live review URL: http://127.0.0.1:" + server.address().port + "/popup.html");
  process.on("SIGINT", () => { server.closeAllConnections(); server.close(); for (const item of stores) item.close(); fs.rmSync(fixture, { recursive: true, force: true }); process.exit(0); });
  await new Promise(() => {});
}
let browser;
try {
  browser = await chromium.launch({ headless: true, timeout: 30000, executablePath: process.env.OPENCODE_TEST_BROWSER_EXECUTABLE || undefined, channel: process.env.OPENCODE_TEST_BROWSER_EXECUTABLE ? undefined : process.env.OPENCODE_TEST_BROWSER_CHANNEL || undefined });
  const page = await browser.newPage({ viewport: { width: 380, height: 580 } });
  page.setDefaultTimeout(15000);
  const errors = [], requests = [], layouts = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => { if (request.url().endsWith("/rpc")) requests.push(request.postDataJSON()); });
  versionStatus.nativeHostVersion = currentVersion; versionStatus.clientVersions = [currentVersion];
  await page.addInitScript(({ messages, version }) => {
    const localeData = JSON.parse(sessionStorage.getItem("review-locale") || "null");
    if (localeData) { globalThis.fixtureMessages = localeData.messages; globalThis.fixtureLocale = localeData.locale; }
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { globalThis.fixtureCopiedText = text; } } });
    globalThis.chrome = { i18n: { getUILanguage: () => globalThis.fixtureLocale ?? "en", getMessage: (key, values) => {
      let result = (globalThis.fixtureMessages ?? messages)[key];
      if (!result) throw new Error("Missing translation: " + key);
      for (const [index, value] of (Array.isArray(values) ? values : values === undefined ? [] : [values]).entries()) result = result.replaceAll("$" + (index + 1), value);
      return result;
    } }, storage: {
      local: {
        get: async keys => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(key => [key, JSON.parse(localStorage.getItem(key) ?? (key === "localModelDeprecationDismissed" ? "true" : "null"))])),
        set: async values => { for (const [key, value] of Object.entries(values)) localStorage.setItem(key, JSON.stringify(value)); },
      },
      session: {
        get: async key => ({ [key]: JSON.parse(sessionStorage.getItem(key) ?? "null") }),
        set: async values => { for (const [key, value] of Object.entries(values)) sessionStorage.setItem(key, JSON.stringify(value)); },
        remove: async key => { sessionStorage.removeItem(key); },
      },
    }, management: { getSelf: async () => JSON.parse(sessionStorage.getItem("store-review-install") || "{}") }, runtime: {
      id: "fixture", getURL: value => value, getManifest: () => ({ version }),
      connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, disconnect() {} }),
      sendMessage: message => fetch("/rpc", {
        method: "POST", body: JSON.stringify(message),
        headers: message.type === "GET_PROFILE" && document.querySelector("#profile-form") ? { "x-fixture-rename": "true" } : {},
      }).then(response => response.json()),
    } };
  }, { messages: fixtureMessages, version: currentVersion });
  const screenshotDir = path.join(root, process.argv.includes("--screenshots") ? "docs/images/extension" : "reports/popup-review");
  fs.mkdirSync(screenshotDir, { recursive: true });
  async function capture(name) {
    await page.locator(".popup-scroll").evaluate(element => { element.scrollTop = 0; });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => [...document.images].every(image => image.complete && image.naturalWidth > 0));
    assert.equal(await page.locator("main").evaluate(element => Math.round(element.getBoundingClientRect().top)), 0, "the native popup stays anchored while forms scroll");
    if (await page.locator(".subpage-header").count()) assert.equal(await page.locator(".subpage-header").evaluate(element => Math.round(element.getBoundingClientRect().top)), 12);
    await page.screenshot({ path: path.join(screenshotDir, name + ".png"), animations: "disabled" });
  }
  const home = async () => { while (await page.locator(".back-button").count()) await page.locator(".back-button").click(); };
  const settings = async () => { await home(); await page.getByRole("button", { name: "Settings", exact: true }).click(); };
  const openGroup = async group => { await settings(); await page.locator("#open-" + group).click(); };
  const section = async title => { await openGroup(["Decision assistance", "Local search and models"].includes(title) ? "assistance" : "maintenance"); await page.locator(".settings-list").getByRole("button", { name: title, exact: false }).click(); };
  const popupUrl = `http://127.0.0.1:${server.address().port}/popup.html`;
  await verifyRepositoryStar(page, popupUrl, screenshotDir, fixtureMessages);
  const agentTools = page.getByRole("region", { name: fixtureMessages.availableToAgent });
  const generateApis = agentTools.getByRole("heading", { level: 3, name: fixtureMessages.generateApisTitle });
  const beforeReview = { sessions: 2, firstDay: 1, multipleDays: true };
  const eligibleReview = { ...beforeReview, sessions: 3 };
  const chromeStoreId = "hdljmmpfnhojebplbbgdgejoobmjcbml";
  const firefoxStoreId = "opencode-browser-plugin@quindart.com";
  const reviewPrompt = page.locator(".store-review");
  const reviewLink = reviewPrompt.getByRole("link");
  let storeChannel = "chrome", storeReads = 0;
  const markerRoute = "**/store-channel.json";
  await page.route(markerRoute, async route => {
    storeReads++;
    await route.fulfill(storeChannel ? { json: storeChannel } : { status: 404 });
  });
  const openReviewFixture = async (usage, id = chromeStoreId, installType = "normal") => {
    await page.goto(popupUrl);
    await page.evaluate(({ usage, id, installType }) => {
      sessionStorage.setItem("store-review-install", JSON.stringify({ id, installType }));
      localStorage.setItem("storeReviewUsage", JSON.stringify(usage));
      localStorage.removeItem("storeReviewDismissed");
    }, { usage, id, installType });
    storeReads = 0;
    await page.reload();
    await page.getByText("Bridge connected", { exact: true }).waitFor();
    await page.waitForLoadState("networkidle");
  };
  const isSiteSettings = request => request.url().endsWith("/rpc") && request.postDataJSON()?.type === "GET_SITE_SETTINGS";
  await Promise.all([page.waitForResponse(response => isSiteSettings(response.request())), openReviewFixture(beforeReview)]);
  assert.equal(await generateApis.count(), 0, "Site APIs are hidden until enabled in Settings");
  assert.equal(requests.some(request => request.type === "GET_GENERATION_SITES"), false);
  siteSettings = { ...siteSettings, enabled: true, sharing: true };
  // The bridge can connect after networkidle. Hold the separate settings reply
  // so both the loading state and the enabled render are observed in order.
  const settingsReply = Promise.withResolvers();
  siteSettingsBarrier = settingsReply.promise;
  try {
    await Promise.all([page.waitForRequest(isSiteSettings), page.reload()]);
    assert.equal(await generateApis.count(), 0, "API generation stays hidden while consent is loading");
    assert.equal(requests.some(request => request.type === "GET_GENERATION_SITES"), false);
  } finally {
    siteSettingsBarrier = undefined;
    settingsReply.resolve();
  }
  await generateApis.waitFor({ state: "visible" });
  assert.equal(await generateApis.count(), 1, "API generation remains available without saved actions");
  const siteInput = agentTools.getByRole("textbox", { name: fixtureMessages.apiPromptSites });
  const copyPrompt = agentTools.getByRole("button", { name: fixtureMessages.apiPromptCopy });
  await siteInput.fill("https://user:secret@example.org/");
  await copyPrompt.click();
  await agentTools.getByText(fixtureMessages.apiPromptInvalid).waitFor();
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw Error("blocked"); }; });
  await siteInput.fill("example.org");
  const profileReads = () => requests.filter(request => request.type === "GET_PROFILE_DETAILS").length;
  assert.equal(profileReads(), 0, "initial display and invalid input never request the identifier");
  await copyPrompt.click();
  assert.match(await agentTools.locator("textarea").inputValue(), /site\.save/);
  assert.equal(profileReads(), 1, "an explicit copy resolves the exact profile once");
  assert.equal(await reviewPrompt.count(), 0);
  assert.equal(storeReads, 0);
  failedSummaryTypes.add("GET_GENERATION_SITES");
  await page.reload();
  const generationRegion = agentTools.getByRole("region", { name: fixtureMessages.generateApisTitle });
  await generationRegion.getByText(fixtureMessages.generateApisLoadFail).waitFor();
  failedSummaryTypes.delete("GET_GENERATION_SITES");
  await generationRegion.getByRole("button", { name: fixtureMessages.retry }).click();
  await generationRegion.getByText(fixtureMessages.generateApisLoadFail).waitFor({ state: "hidden" });
  assert.equal(await copyPrompt.isEnabled(), true);
  siteSettings = { ...siteSettings, enabled: false, sharing: false };
  await openReviewFixture({ ...eligibleReview, multipleDays: false });
  assert.equal(await reviewPrompt.count(), 0);
  await openReviewFixture(eligibleReview, chromeStoreId, "development");
  assert.equal(await reviewPrompt.count(), 0);
  assert.equal(storeReads, 0);
  await openReviewFixture(eligibleReview, "different-store-id");
  assert.equal(await reviewPrompt.count(), 0);
  storeChannel = null;
  await openReviewFixture(eligibleReview);
  assert.equal(await reviewPrompt.count(), 0);
  storeChannel = "chrome";
  await openReviewFixture(eligibleReview);
  assert.match(await reviewLink.getAttribute("href"), /^https:\/\/chromewebstore\.google\.com\/.+\/reviews$/);
  assert.equal(await page.locator(".repository-star").count(), 0);
  const dismiss = reviewPrompt.getByRole("button", { name: fixtureMessages.storeReviewDismiss });
  await dismiss.evaluate(button => button.click());
  assert.equal(await reviewPrompt.count(), 1);
  await page.screenshot({ path: path.join(screenshotDir, "store-review-chrome.png") });
  await dismiss.press("Enter");
  await reviewPrompt.waitFor({ state: "detached" });
  assert.equal(await page.locator(":focus").getAttribute("id"), "footer-setup-guide");
  await page.reload();
  await page.getByText("Bridge connected", { exact: true }).waitFor();
  assert.equal(await reviewPrompt.count(), 0);

  storeChannel = "firefox";
  await page.setViewportSize({ width: 320, height: 580 });
  await openReviewFixture(eligibleReview, firefoxStoreId);
  assert.match(await reviewLink.getAttribute("href"), /^https:\/\/addons\.mozilla\.org\/.+\/reviews\/$/);
  assert.equal(await reviewPrompt.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await page.screenshot({ path: path.join(screenshotDir, "store-review-firefox-narrow.png") });
  const destination = await reviewLink.getAttribute("href");
  await page.context().route(destination, route => route.fulfill({ body: "Synthetic store listing" }));
  const [reviewTab] = await Promise.all([page.waitForEvent("popup"), reviewLink.click()]);
  await reviewTab.waitForURL(destination);
  await reviewTab.close();
  await reviewPrompt.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => localStorage.getItem("storeReviewDismissed")), "true");
  await page.context().unroute(destination);
  await page.unroute(markerRoute);
  await page.evaluate(() => {
    sessionStorage.removeItem("store-review-install");
    localStorage.removeItem("storeReviewUsage");
    localStorage.removeItem("storeReviewDismissed");
  });
  await page.setViewportSize({ width: 380, height: 580 });
  await page.goto(popupUrl);
  const connections = page.getByRole("region", { name: fixtureMessages.connectionsTitle, exact: true });
  await connections.getByText("Codex", { exact: true }).waitFor();
  assert.equal(await page.getByRole("tablist").count(), 0, "compact navigation has no tab bar");
  assert.equal(await connections.locator(".agent-row").count(), 3, "only installed or responding harnesses are shown");
  const gearAlignment = await page.locator("#open-settings").evaluate(button => { const outer = button.getBoundingClientRect(), icon = button.querySelector("img").getBoundingClientRect(); return Math.abs((outer.left + outer.right - icon.left - icon.right) / 2); });
  assert.ok(gearAlignment < 1, "settings icon is centered in its button");
  assert.equal(await connections.locator(".badge-online").count(), 1);
  assert.equal(await connections.getByRole("button", { name: "Reconnect Codex", exact: true }).count(), 0, "healthy connections use plain status text");
  await capture("home");
  const homeSize = await page.locator(".popup-scroll").evaluate(el => ({ height: el.clientHeight, content: el.scrollHeight, rows: Array.from(el.querySelectorAll(".home-stack > *"), row => [row.className, row.offsetHeight]) }));
  assert.ok(homeSize.content <= homeSize.height, "the normal home fits without a scrollbar: " + JSON.stringify(homeSize));
  const alignment = await connections.locator(".agent-row").evaluateAll(rows => rows.map(row => ({ name: row.querySelector("strong").getBoundingClientRect().x, right: row.lastElementChild.getBoundingClientRect().right })));
  assert.equal(new Set(alignment.map(row => row.name)).size, 1);
  assert.equal(new Set(alignment.map(row => row.right)).size, 1);
  const capabilities = page.getByRole("region", { name: fixtureMessages.availableToAgent });
  const captureTool = capabilities.getByRole("button", { name: /Capture/ });
  await captureTool.getByText(fixtureMessages.capabilityAvailable).waitFor();
  await capabilities.getByRole("button", { name: /Find pages/ }).press("Enter");
  await page.getByText(fixtureMessages.findPagesCapabilityHelp, { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#open-find").evaluate(el => el === document.activeElement), true);
  await captureTool.click();
  await page.getByRole("heading", { name: fixtureMessages.screenshotSharing }).waitFor();
  await page.getByText(fixtureMessages.captureCapabilityHelp, { exact: true }).waitFor();
  await page.getByRole("button", { name: fixtureMessages.decisionAssistance, exact: true }).click();
  await page.locator("#decision-provider:not(:disabled)").waitFor();
  await home();

  await page.locator(".profile-trigger").click();
  await page.getByRole("radio", { name: /Primary/ }).waitFor();
  assert.equal(await page.locator('[role="radio"][tabindex="0"]').count(), 1);
  await page.getByRole("radio", { name: /Primary/ }).press("ArrowDown");
  assert.equal(await page.getByRole("radio", { name: /Secondary/ }).getAttribute("aria-checked"), "true");
  await page.getByRole("button", { name: "Copy selector", exact: true }).click();
  assert.equal(await page.evaluate(() => globalThis.fixtureCopiedText), JSON.stringify({ profile: "secondary" }));
  await capture("profiles");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".profile-trigger").evaluate(el => el === document.activeElement), true);
  await page.locator(".profile-trigger").click();
  profileLoad = Promise.withResolvers();
  const profileRequests = [];
  const bothProfileRequests = page.waitForEvent("request", request => {
    if (request.url().endsWith("/rpc") && request.headers()["x-fixture-rename"] === "true") profileRequests.push(request);
    return profileRequests.length === 2;
  });
  const profileInput = page.getByLabel("Profile label", { exact: true });
  try {
    await page.getByRole("button", { name: "Rename this profile", exact: true }).click();
    await bothProfileRequests;
    assert.equal(await page.getByRole("heading", { name: "Browser profile" }).evaluate(el => el === document.activeElement), true);
    assert.equal(profileReads(), 1, "no additional identifier reads before an explicit reveal or copy");
    await profileInput.fill("Testing");
    profileLoad.resolve();
    await Promise.all(profileRequests.map(async request => {
      const response = await request.response();
      assert.ok(response?.ok(), "both held profile reads completed");
      await response.finished();
    }));
    // The shell shows the loaded name, and the form enables Copy selector once its own profile is set.
    await page.locator(".subpage-header p").filter({ hasText: delayedProfileLabel }).waitFor();
    await page.getByRole("button", { name: fixtureMessages.copySelectorAction, exact: true }).and(page.locator(":enabled")).waitFor();
    assert.equal(await profileInput.inputValue(), "Testing", "a slow profile load does not overwrite the typed label");
  } finally {
    profileLoad.resolve();
    profileLoad = undefined;
  }
  await page.getByRole("button", { name: "Save label", exact: true }).click();
  await page.getByText(fixtureMessages.profileSaved, { exact: true }).waitFor();
  failedSummaryTypes.add("SET_PROFILE_LABEL");
  await page.getByLabel("Profile label", { exact: true }).fill("Unsaved name");
  await page.getByRole("button", { name: "Save label", exact: true }).click();
  await page.getByText(fixtureMessages.saveTryAgain, { exact: true }).waitFor();
  assert.equal(profileLabel, "Testing");
  failedSummaryTypes.clear();
  await capture("profile-save-error");
  await page.locator("#open-profileDetails").click();
  await capture("profile-details");
  await home();
  await page.locator(".profile-trigger").getByText("Testing", { exact: false }).waitFor();
  profileLabel = "Primary";

  const dsh = connections.locator("li", { hasText: "DeepSeek Harness" });
  await dsh.getByRole("button", { name: "Connect DeepSeek Harness" }).click();
  await dsh.getByText("Connected", { exact: true }).waitFor();
  assert.equal(harnessConnections.clients.find(client => client.harness === "codex").state, "responding", "reconnect preserves other sessions");
  await section("Connection help");
  await page.getByRole("button", { name: fixtureMessages.runConnectionChecks, exact: true }).click();
  await page.getByText(fixtureMessages.actionHealthy, { exact: true }).waitFor();
  await page.getByRole("button", { name: fixtureMessages.reconnectBridge, exact: true }).click();
  assert.equal(bridgeReconnects, 1);
  const inventory = harnessConnections;
  harnessConnections = { observedAt: Date.now(), host: inventory.host, clients: inventory.clients, controllerSupported: true };
  await home(); await page.reload(); await section("Connection help");
  assert.equal(await page.locator(".connection-upgrade").count(), 0, "current controllers need no legacy inventory upgrade");
  harnessConnections = inventory;

  await home(); await page.locator("#open-activity").click();
  await page.waitForFunction(() => document.querySelector(".usage-metrics dd")?.textContent === (7350).toLocaleString());
  await page.waitForFunction(() => document.querySelector("#memory-actions")?.textContent === "1");
  assert.equal(await page.locator("#memory-replays").textContent(), "0");
  assert.equal(await page.locator("#memory-success").textContent(), "—");
  await capture("activity");
  await page.getByRole("combobox", { name: "Service", exact: true }).selectOption("openai:openai-decisions");
  await page.waitForFunction(() => document.querySelector(".usage-metrics dd")?.textContent === "350");
  await page.getByRole("combobox", { name: "Period", exact: true }).selectOption("last-year");
  await page.waitForFunction(() => document.querySelector(".usage-metrics dd")?.textContent === (1200000).toLocaleString());
  await page.getByText("More statistics", { exact: true }).click();
  await page.selectOption("#statistics-scope", "all");
  await page.waitForFunction(() => document.querySelector("#memory-executions")?.textContent === "3");
  assert.equal(await page.locator("#memory-actions").textContent(), "2");
  await page.selectOption("#statistics-scope", "selected");
  await page.getByLabel("Secondary", { exact: true }).check();
  await page.waitForFunction(() => document.querySelector("#memory-executions")?.textContent === "2");
  await page.locator("#memory-reindex").click();
  await page.getByText("Fixture request failed", { exact: false }).waitFor();

  uploadReadDelayMs = 1100;
  await page.reload();
  await settings();
  await page.locator("#open-uploads").getByText(fixtureMessages.loadingSettings).waitFor();
  await capture("settings-loading");
  await page.locator("#open-uploads").click();
  const ask = page.getByRole("radio", { name: new RegExp(fixtureMessages.alwaysAskUploads) });
  const allow = page.getByRole("radio", { name: new RegExp(fixtureMessages.uploadsWithoutAsking) });
  await ask.waitFor();
  assert.equal(await ask.isChecked(), true);
  uploadReadDelayMs = 0;
  failedSummaryTypes.add("SET_UPLOAD_SETTINGS");
  await allow.click();
  await page.getByRole("alert").getByText(fixtureMessages.uploadSaveFail).waitFor();
  assert.equal(await ask.isChecked(), true, "the saved upload choice survives a failed write");
  failedSummaryTypes.clear();
  await allow.click();
  await page.waitForFunction(() => document.querySelectorAll(".policy-choice input")[1].checked);
  assert.equal(uploadSettings.allowWithoutConfirmation, true);
  await capture("upload-policy");
  await ask.click();
  await page.waitForFunction(() => document.querySelector(".policy-choice input")?.checked);
  await page.locator(".back-button").press("Enter");
  await page.locator("#open-uploads").getByText(fixtureMessages.alwaysAskUploads).waitFor();
  await capture("settings");
  assert.equal(await page.locator("#open-uploads").evaluate(el => el === document.activeElement), true, "Back restores the invoking row");

  await openGroup("maintenance");
  const diagnostics = page.getByRole("switch", { name: fixtureMessages.anonymousDiagnostics, exact: true });
  await diagnostics.waitFor();
  assert.equal(await diagnostics.getAttribute("aria-checked"), "true");
  await page.getByText(fixtureMessages.diagnosticsLocalOnly).waitFor();
  failedSummaryTypes.add("SET_TELEMETRY_SETTINGS");
  await diagnostics.click();
  await page.getByRole("alert").getByText(fixtureMessages.diagnosticsSaveFail).waitFor();
  assert.equal(await diagnostics.getAttribute("aria-checked"), "true");
  failedSummaryTypes.clear();
  await diagnostics.click();
  await page.waitForFunction(() => document.querySelector('[aria-labelledby="diagnostics-title"] [role="switch"]')?.getAttribute("aria-checked") === "false");
  assert.equal(telemetrySettings.enabled, false);
  await openGroup("maintenance");
  await diagnostics.waitFor();
  assert.equal(await diagnostics.getAttribute("aria-checked"), "false", "diagnostics opt-out survives reopening Settings");
  await diagnostics.click();
  await page.waitForFunction(() => document.querySelector('[aria-labelledby="diagnostics-title"] [role="switch"]')?.getAttribute("aria-checked") === "true");
  failedSummaryTypes.add("GET_TELEMETRY_SETTINGS");
  await page.reload();
  await openGroup("maintenance");
  const diagnosticRow = page.locator('[aria-labelledby="diagnostics-title"]');
  await diagnosticRow.getByText(fixtureMessages.diagnosticsLoadFail).waitFor();
  await diagnosticRow.getByRole("button", { name: fixtureMessages.retry }).waitFor();
  assert.equal(await diagnostics.count(), 0, "a failed read does not present an off switch");
  failedSummaryTypes.clear();
  await diagnosticRow.getByRole("button", { name: fixtureMessages.retry }).click();
  await diagnostics.waitFor();
  await openGroup("assistance");
  const memoryToggle = page.getByRole("switch", { name: "Action memory", exact: true });
  await memoryToggle.click();
  await page.waitForFunction(() => document.querySelector("#memory-enabled")?.getAttribute("aria-checked") === "false");
  await memoryToggle.evaluate(element => element.click());
  assert.equal(await memoryToggle.getAttribute("aria-checked"), "false");
  await memoryToggle.click();
  await page.waitForFunction(() => document.querySelector("#memory-enabled")?.getAttribute("aria-checked") === "true");
  const siteApis = page.getByRole("switch", { name: fixtureMessages.siteApis, exact: true });
  failedSummaryTypes.add("SET_SITE_APIS");
  await siteApis.click();
  await page.getByText(fixtureMessages.siteSettingsSaveFail).waitFor();
  assert.equal(await siteApis.getAttribute("aria-checked"), "false");
  failedSummaryTypes.clear();
  await siteApis.click();
  await siteApis.and(page.locator('[aria-checked="true"]')).waitFor();
  await capture("sharing");

  const mergedSiteSettings = siteSettings;
  siteSettings = { ...siteSettings, mergedApisSupported: undefined, enabled: true, sharing: true };
  await page.reload();
  await openGroup("assistance");
  await page.getByText(fixtureMessages.siteApisUpdateRequired).waitFor();
  assert.equal(await siteApis.count(), 0, "a legacy host cannot enable Site APIs");
  const turnOffSiteApis = page.getByRole("button", { name: fixtureMessages.siteApisTurnOff, exact: true });
  failedSummaryTypes.add("SET_PATTERN_SHARING");
  await turnOffSiteApis.click();
  await page.getByText(fixtureMessages.siteSettingsSaveFail).waitFor();
  assert.deepEqual([siteSettings.enabled, siteSettings.sharing], [false, true]);
  failedSummaryTypes.clear();
  await turnOffSiteApis.click();
  await turnOffSiteApis.waitFor({ state: "hidden" });
  assert.deepEqual([siteSettings.enabled, siteSettings.sharing], [false, false]);
  await page.getByText(fixtureMessages.siteApisUpdateRequired).waitFor();
  siteSettings = mergedSiteSettings;

  await section("Storage & cleanup");
  await page.locator("#purge-days").fill("21");
  polledQuotaBytes = 600 * 1024 * 1024;
  // The slider updates in the same effect that would reset the edited purge value.
  await page.locator("#quota-now").filter({ hasText: /^600\.0 MiB$/ }).waitFor();
  await page.waitForFunction(() => document.querySelector("#quota-slider")?.value === "600");
  polledQuotaBytes = undefined;
  assert.equal(await page.locator("#purge-days").inputValue(), "21", "polling preserves unsaved edits");
  await page.locator("#purge-days").blur();
  await page.getByText(fixtureMessages.purgeAfter.replace("$1", "21"), { exact: true }).waitFor();
  await openGroup("maintenance");
  await page.getByRole("button", { name: /Storage & cleanup.*21/ }).waitFor();

  await section("Local search and models");
  await page.locator("#search-model:not(:disabled)").waitFor();
  await capture("models");
  await page.getByRole("switch", { name: fixtureMessages.enableSemantic, exact: true }).click();
  await page.waitForFunction(() => document.querySelector("#semantic-enabled")?.getAttribute("aria-checked") === "false");
  await page.getByText(fixtureMessages.advancedSearch, { exact: true }).click();
  assert.equal(await page.locator("#search-mode").isDisabled(), true);
  await page.locator(".back-button").click();
  await page.getByRole("switch", { name: fixtureMessages.enableSemantic, exact: true }).click();
  await page.waitForFunction(() => document.querySelector("#semantic-enabled")?.getAttribute("aria-checked") === "true" && !document.querySelector("#semantic-enabled")?.disabled);
  await page.locator("#open-advancedModels").click();
  const countSaved = page.waitForResponse(response => response.url().endsWith("/rpc") && response.request().postDataJSON()?.agentResultCount === 8);
  await page.locator("#result-count").selectOption("8");
  await countSaved;
  assert.equal(semanticSettings.agentResultCount, 8);

  await section("Decision assistance");
  await page.locator("#decision-provider:not(:disabled)").waitFor();
  assert.equal(await page.locator("#decision-key-env").isVisible(), false);
  await page.locator("#open-advancedDecision").click();
  await page.locator("#decision-key-env").waitFor();
  await capture("decision-advanced");
  await page.locator(".back-button").click();
  const images = page.getByRole("checkbox", { name: "Allow screenshots", exact: false });
  assert.equal(await images.isChecked(), false);
  await images.check();
  await page.getByText(fixtureMessages.unsavedPreference).waitFor();
  await page.locator("#decision-api-key").fill("invalid-key-fixture");
  await page.getByRole("button", { name: fixtureMessages.saveTest, exact: true }).click();
  await page.locator(".provider-feedback-error").waitFor();
  assert.match(await page.locator(".provider-feedback-error").textContent(), /API key rejected/);
  await capture("provider-error");
  await page.locator("#decision-api-key").fill(`fixture-${randomUUID()}`);
  await page.getByRole("button", { name: fixtureMessages.saveTest, exact: true }).click();
  await page.locator(".provider-feedback-ok").waitFor().catch(async error => { throw Error("Provider feedback: " + await page.locator(".provider-feedback").innerText(), { cause: error }); });
  assert.equal(await page.locator("#decision-api-key").inputValue(), "", "saved keys clear from the input");
  assert.equal(decisionSettings.shareImages, true);
  await home();
  await page.locator(".home-decision").getByText(new RegExp(fixtureMessages.captureSharingOn)).waitFor();
  await section("Decision assistance");
  await page.locator("#decision-provider:not(:disabled)").waitFor();
  assert.equal(await images.isChecked(), true);
  await page.selectOption("#decision-provider", "openai-direct");
  assert.equal(await images.isChecked(), false, "switching services resets screenshot consent");
  await page.locator("#decision-api-key").fill(`fixture-${randomUUID()}`);
  await page.getByRole("button", { name: fixtureMessages.saveTest, exact: true }).click();
  await page.locator(".provider-feedback-ok").waitFor().catch(async error => { throw Error("Provider feedback: " + await page.locator(".provider-feedback").innerText(), { cause: error }); });
  assert.equal(decisionSettings.route, "openai");
  assert.equal(decisionSettings.keyEnv, "OPENAI_API_KEY");
  await capture("provider");
  await page.selectOption("#decision-provider", "off");
  await page.getByRole("button", { name: fixtureMessages.saveSettings, exact: true }).click();
  await page.getByText(fixtureMessages.decisionOff, { exact: false }).waitFor();
  await home();
  await page.locator(".home-decision").getByText(new RegExp(fixtureMessages.captureSharingOff)).waitFor();

  await section("Updates");
  const installUpdate = page.getByRole("button", { name: fixtureMessages.checkInstallUpdates, exact: true });
  async function verifyMajorUpdateApproval(button, scope) {
    updateStartCode = "major_approval_required";
    await button.click();
    await scope.getByText(fixtureMessages.runtimeApprovalRequired, { exact: true }).waitFor();
    const before = updateParams.length;
    page.once("dialog", dialog => dialog.dismiss());
    await button.click();
    assert.equal(updateParams.length, before);
    page.once("dialog", dialog => dialog.accept());
    await button.click();
    await scope.getByText(fixtureMessages.actionUpdateWaiting, { exact: true }).waitFor();
  }
  const automatic = page.getByLabel(fixtureMessages.keepUpdated, { exact: false });
  await page.waitForSelector('[aria-labelledby="runtime-updates-title"] input:not(:disabled)');
  await page.getByText(fixtureMessages.componentWorker, { exact: true }).waitFor();
  await page.getByText(fixtureMessages.componentDraining, { exact: true }).waitFor();
  await capture("updates");
  failedSummaryTypes.add("SET_RUNTIME_UPDATES");
  await automatic.click();
  await page.getByText(fixtureMessages.saveTryAgain, { exact: true }).waitFor();
  assert.equal(await automatic.isChecked(), true, "failed changes restore the saved update preference");
  failedSummaryTypes.clear();
  const components = page.locator(".runtime-components li");
  const installed = await components.allTextContents();
  let releaseSave, releaseStatus;
  updateSaveBarrier = new Promise(resolve => { releaseSave = resolve; });
  updateStatusBarrier = new Promise(resolve => { releaseStatus = resolve; });
  try {
    await automatic.uncheck();
    assert.equal(await automatic.isDisabled(), true, "the toggle waits for the preference save");
    await page.getByText(fixtureMessages.profileSaving, { exact: true }).waitFor();
    assert.deepEqual(await components.allTextContents(), installed, "installed components stay visible while the preference saves");
    releaseSave();
    await page.getByText(fixtureMessages.updatePrefSaved, { exact: true }).waitFor();
    assert.equal(runtimeUpdates.enabled, false);
    assert.deepEqual(await components.allTextContents(), installed, "a partial save reply must not remove installed components");
    assert.equal(await installUpdate.isEnabled(), true);
    runtimeUpdates = { ...runtimeUpdates, components: runtimeUpdates.components.map(component =>
      component.component === "active-worker" ? { ...component, version: "1.9.2" } : component) };
  } finally {
    releaseSave(); releaseStatus();
    updateSaveBarrier = updateStatusBarrier = undefined;
  }
  const worker = components.filter({ hasText: fixtureMessages.componentWorker });
  await worker.getByText("1.9.2", { exact: true }).waitFor({ timeout: 4000 });
  runtimeUpdates.components.find(component => component.component === "active-worker").version = "1.9.3";
  await worker.getByText("1.9.3", { exact: true }).waitFor();
  assert.equal(await page.getByText(fixtureMessages.updatePrefSaved, { exact: true }).isVisible(), true, "successful feedback survives the 10-second update poll");

  failedSummaryTypes.add("GET_RUNTIME_UPDATES");
  await automatic.check();
  await page.getByText(fixtureMessages.updatePrefSaved, { exact: true }).waitFor();
  const retryUpdates = page.locator(".settings-updates").getByRole("button", { name: fixtureMessages.retry, exact: true });
  await retryUpdates.waitFor();
  assert.equal(await components.count(), installed.length, "a failed status refresh keeps the last installed components visible");
  assert.equal(runtimeUpdates.enabled, true);
  failedSummaryTypes.clear();
  await retryUpdates.click();
  await retryUpdates.waitFor({ state: "hidden" });

  rejectUpdatePreference = true;
  await automatic.click();
  await page.getByText(fixtureMessages.saveTryAgain, { exact: true }).waitFor();
  assert.equal(await automatic.isChecked(), true, "unsupported writes do not change the recorded preference");
  assert.equal(await components.count(), installed.length);
  rejectUpdatePreference = false;

  await installUpdate.click();
  await page.getByText(fixtureMessages.actionUpdateWaiting, { exact: true }).waitFor();
  await verifyMajorUpdateApproval(installUpdate, page);
  assert.equal(updateParams.at(-1).approvedMajor, true);
  updateStartCode = null;
  runtimeUpdates = { ...runtimeUpdates, supported: false, controllerSupported: false, state: "bridge_required" };
  await section("Updates");
  await page.locator(".runtime-setup").waitFor();
  assert.equal(await installUpdate.count(), 0);
  await page.getByRole("button", { name: fixtureMessages.copySetup, exact: true }).click();
  assert.equal(await page.evaluate(() => globalThis.fixtureCopiedText), "npx -y opencode-chromium@latest setup --all");

  // The extension can update before any of the compatible 2.0.5 tools do.
  const legacyUpdates = runtimeUpdates;
  runtimeUpdates = { supported: true, enabled: true, state: "ready", desired: { version: "2.0.5" } };
  Object.assign(versionStatus, { browserCompatible: true, nativeHostVersion: "2.0.5", clientVersions: ["2.0.5"] });
  await page.reload();
  const banner = page.locator(".home-stack").getByRole("complementary", { name: fixtureMessages.versionNotice });
  const installFromHome = banner.getByRole("button", { name: fixtureMessages.checkInstallUpdates, exact: true });
  const copyFromHome = banner.getByRole("button", { name: fixtureMessages.copySetup, exact: true });
  await installFromHome.waitFor();
  assert.equal(await banner.evaluate(element => element === element.parentElement.firstElementChild), true, "the notice appears before the rest of Home");
  for (const width of [380, 320]) {
    await page.setViewportSize({ width, height: 580 });
    assert.equal(await banner.evaluate(element => element.scrollWidth <= element.clientWidth), true, "update actions fit the popup");
    await capture(`home-update-${width}`);
  }
  await page.setViewportSize({ width: 380, height: 580 });
  await copyFromHome.click();
  await banner.getByText(fixtureMessages.welcomeCopied, { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => globalThis.fixtureCopiedText), "npx -y opencode-chromium@latest setup --all");
  await verifyMajorUpdateApproval(installFromHome, banner);
  assert.deepEqual(updateParams.at(-1), { approvedMajor: true });

  updateStartCode = null;
  runtimeUpdates = legacyUpdates;
  await page.reload();
  await banner.locator(".runtime-setup").waitFor();
  assert.equal(await installFromHome.count(), 0, "a legacy bridge offers the shell command");
  await copyFromHome.click();
  await banner.getByText(fixtureMessages.welcomeCopied, { exact: true }).waitFor();
  await banner.getByRole("button", { name: fixtureMessages.remindWeek, exact: true }).click();
  await banner.waitFor({ state: "detached" });
  await page.reload();
  await page.getByText(fixtureMessages.runtimeConnected, { exact: true }).waitFor();
  assert.equal(await banner.count(), 0, "a stored reminder hides the Home banner");
  await section("Updates");
  await page.getByRole("complementary", { name: fixtureMessages.versionNotice }).waitFor();
  Object.assign(versionStatus, { nativeHostVersion: currentVersion, clientVersions: ["2.0.5"], versionReminder: null });
  await page.reload();
  await page.getByText(fixtureMessages.runtimeConnected, { exact: true }).waitFor();
  assert.equal(await banner.count(), 0, "an older running client does not prompt after the host updates");

  // A failed bridge must show recovery, not plausible-looking empty statistics.
  versionStatus.state = "disconnected";
  await home(); await page.reload();
  await page.getByText("Local bridge not connected", { exact: true }).waitFor();
  await page.getByText(fixtureMessages.bridgeConnectHelp, { exact: true }).waitFor();
  await captureTool.getByText(fixtureMessages.memoryUnavailableShort).waitFor();
  await capture("disconnected");
  await page.getByRole("button", { name: fixtureMessages.openSetupGuide }).click();
  await page.getByText(fixtureMessages.runtimeSetupHelp, { exact: true }).waitFor();
  await capture("bridge-setup");
  await home();
  await openGroup("assistance");
  await page.getByText(new RegExp(fixtureMessages.lastKnownSetting.split("$1")[0])).waitFor();
  assert.equal(await page.locator("#memory-enabled").count(), 0, "a last-known value cannot be changed while offline");
  await home();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  assert.equal(bridgeReconnects, 2);

  // Long labels and every shipped locale must fit the native popup widths.
  versionStatus.state = "connected";
  failedSummaryTypes.add("GET_DECISION_SETTINGS");
  failedSummaryTypes.add("GET_SEMANTIC_SETTINGS");
  failedSummaryTypes.add("GET_RUNTIME_UPDATES");
  await page.reload();
  await page.getByText(fixtureMessages.assistanceStatusUnavailable, { exact: true }).waitFor();
  await captureTool.getByText(fixtureMessages.capabilityAvailable).waitFor();
  await capture("summary-unavailable");
  failedSummaryTypes.clear();
  await page.locator(".home-decision").getByRole("button", { name: "Retry", exact: true }).click();
  await page.getByText("Local search on · Sharing off", { exact: true }).waitFor();
  failedSummaryTypes.add("GET_DECISION_SETTINGS");
  failedSummaryTypes.add("GET_SEMANTIC_SETTINGS");
  failedSummaryTypes.add("GET_RUNTIME_UPDATES");
  await openGroup("maintenance");
  await page.getByText(fixtureMessages.settingsStatusUnavailable, { exact: true }).waitFor();
  await capture("settings-unavailable");
  failedSummaryTypes.clear();
  await page.locator(".settings-list").getByRole("button", { name: "Retry", exact: true }).click();
  await page.getByText("Automatic updates on", { exact: true }).waitFor();
  additionalProfiles = Array.from({ length: 12 }, (_, index) => ({ profileId: `example-${index}`, profileLabel: `Example profile ${index + 1} with a long descriptive label`, connected: true }));
  await home(); await page.reload();
  await page.getByText("Codex", { exact: true }).waitFor();
  await page.locator(".profile-trigger").click();
  await page.getByRole("radio", { name: /Example profile 12 / }).click();
  await page.getByRole("button", { name: "Copy selector", exact: true }).click();
  assert.equal(await page.evaluate(() => globalThis.fixtureCopiedText), JSON.stringify({ profile: "example-11" }));
  assert.equal(await page.locator(".popup-scroll").evaluate(element => element.scrollHeight > element.clientHeight), true);
  await capture("profiles-many");
  await page.getByRole("button", { name: "Rename this profile", exact: true }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("heading", { name: "Browser profile", exact: true }).waitFor();
  additionalProfiles = [];
  decisionSettings = { ...decisionSettings, provider: "jev", route: "openrouter", shareText: true, ready: true };
  profileLabel = "A deliberately long browser profile label for a compact popup layout check";
  for (const locale of ["en", "fr", "es", "pt_BR", "ru", "zh_CN"]) {
    const messages = messagesFor(locale);
    await page.evaluate(data => sessionStorage.setItem("review-locale", JSON.stringify(data)), { messages, locale });
    for (const width of [320, 380]) {
      await page.setViewportSize({ width, height: 580 }); await page.reload();
      await page.getByText("Codex", { exact: true }).waitFor();
      await page.locator(".profile-trigger").click();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${locale} fits ${width}px`);
      await page.keyboard.press("Escape");
      await page.locator("#open-settings").click();
      await page.getByRole("heading", { name: messages.permissionsTitle, exact: true }).waitFor();
      assert.equal(await page.locator(".settings-list").evaluate(el => el.scrollWidth <= el.clientWidth), true, `${locale} settings fit ${width}px`);
      async function fits(route) {
        const measured = await page.locator(".popup-scroll").evaluate(el => ({ contentWidth: el.scrollWidth, availableWidth: el.clientWidth }));
        assert.ok(measured.contentWidth <= measured.availableWidth, locale + " " + route + " fits " + width + "px");
        layouts.push({ locale, width, route, ...measured });
      }
      async function fitScreens(screens, prefix = "") {
        for (const [trail, selector] of screens) {
          for (const id of trail) await page.locator("#" + prefix + id).click();
          await page.locator(selector).first().waitFor();
          await fits(trail.join("/"));
          for (const _ of trail) await page.locator(".back-button").click();
        }
      }
      const screens = [
        [["uploads"], ".policy-choices"], [["capture"], "#open-sharing"],
        [["assistance"], "#memory-enabled:not(:disabled)"], [["maintenance"], "#diagnostics-title"],
        [["assistance", "decision"], "#decision-provider:not(:disabled)"], [["assistance", "decision", "advancedDecision"], "#decision-key-env"],
        [["assistance", "models"], "#search-model:not(:disabled)"], [["assistance", "models", "advancedModels"], "#search-mode"],
        [["assistance", "models", "advancedModels", "deepModels"], ".model-options"], [["assistance", "models", "developer"], "#semantic-dev-details"],
        [["maintenance", "storage"], "#purge-days:not(:disabled)"], [["maintenance", "updates"], ".release-notes-link"],
        [["maintenance", "connection"], ".bridge-details"],
      ];
      await fitScreens(screens, "open-");
      if (locale === "en") {
        await page.locator("main").evaluate(el => { el.style.zoom = "1.25"; el.style.width = "80%"; });
        await fits("125% settings");
        await page.locator("main").evaluate(el => { el.style.zoom = ""; el.style.width = ""; });
      }
      await page.locator(".back-button").click();
      if (locale === "en") await capture("home-" + width);
      const homeScreens = [
        [["open-profiles", "rename-profile"], "#profile-label"], [["open-profiles", "rename-profile", "open-profileDetails"], ".bridge-details"],
        [["open-find"], ".permission-card"], [["open-fill"], ".permission-card"], [["open-activity"], ".usage-metrics"],
        [["open-activity", "open-statistics"], "#statistics-scope"],
      ];
      if (width === 320) homeScreens.push([["open-connections"], ".agent-row"]);
      await fitScreens(homeScreens);
    }
  }
  assert.deepEqual(errors, []);
  await page.evaluate(() => sessionStorage.removeItem("review-locale"));
  await page.route(/\/chunks\/ProfileMenu-[^/]+\.js$/, route => route.abort(), { times: 1 });
  await page.reload();
  await page.locator("#open-profiles").click();
  await page.getByRole("alert").filter({ hasText: fixtureMessages.assistanceStatusUnavailable }).waitFor();
  assert.equal(await page.locator(".back-button").isVisible(), true);
  assert.equal(await page.locator("#app-footer").isVisible(), true);
  await page.getByRole("button", { name: fixtureMessages.retry, exact: true }).click();
  await page.locator("#rename-profile").waitFor();
  await page.locator(".back-button").click();
  await page.locator("#open-settings").click();
  await page.getByRole("heading", { name: fixtureMessages.permissionsTitle, exact: true }).waitFor();
  const legacyRequests = [];
  let retryAt;
  await page.route("**/rpc", async route => {
    const message = route.request().postDataJSON();
    if (message.type === "GET_GENERATION_SITES") return route.fulfill({ json: { result: { sites: [generationSite], scope: fixtureConsentScope } } });
    if (message.type !== "REQUEST_SITE_GENERATION") return route.fallback();
    if (retryAt) return route.fulfill({ json: { result: { state: "throttled", retryAt } } });
    legacyRequests.push(message.params);
    return route.fulfill({ json: { result: { state: "requested" } } });
  });
  await page.clock.install();
  await page.goto(popupUrl);
  await page.getByRole("button", { name: fixtureMessages.generateApiFor.replace("$1", generationSite) }).click();
  await page.getByText(fixtureMessages.generateApiRequested, { exact: true }).waitFor();
  await page.clock.fastForward(6000);
  assert.deepEqual(legacyRequests, [{ site: generationSite, scope: fixtureConsentScope }], "Older hosts without receipts get no status RPC");
  await page.reload();
  const retryGeneration = page.getByRole("button", { name: fixtureMessages.generateApiFor.replace("$1", generationSite) });
  await retryGeneration.waitFor();
  retryAt = await page.evaluate(() => Date.now() + 60000);
  await retryGeneration.click();
  await page.getByText(fixtureMessages.generateApiRetryAt.split("$1")[0], { exact: false }).waitFor();
  assert.equal(await retryGeneration.count(), 0);
  await page.clock.fastForward(61000);
  await retryGeneration.waitFor();
  assert.deepEqual(errors, []);
  await verifySiteApis(path.join(root, "reports/popup-review"));
  if (!process.argv.includes("--screenshots")) {
    const report = { version: currentVersion, chromium: browser.version(), pageErrors: errors, layouts };
    fs.writeFileSync(path.join(screenshotDir, "verification.json"), JSON.stringify(report, null, 2) + "\n");
  }
  console.log("Popup verified: compact navigation, aligned rows, profiles, scoped SQLite totals, provider consent and key errors, upload safety, local models, storage edits, runtime recovery and major approval, six locales at 320/380px; no page errors.");
} catch (error) { console.error("Popup verification failed:", error); throw error; } finally {
  server.closeAllConnections();
  if (previousProviderDir === undefined) delete process.env.AGENT_BROWSER_PROVIDER_DIR;
  else process.env.AGENT_BROWSER_PROVIDER_DIR = previousProviderDir;
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
  for (const item of stores) item.close();
  assert.equal(path.dirname(path.resolve(fixture)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(fixture).startsWith("popup-verification-"));
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
