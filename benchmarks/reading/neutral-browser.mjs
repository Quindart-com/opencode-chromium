import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { browserBinary, disposableDirectory, startExtension } from "../browser/browser.mjs";
import { createMeter, openStdio } from "../browser/transport.mjs";
import { digest } from "./neutral-fixture.mjs";

export function dependencyVersions(root) {
  const pkgPath = path.join(root, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath));
  const resolver = createRequire(pkgPath);
  const versions = {};
  for (const [name, declared] of Object.entries(pkg.dependencies)) {
    const paths = resolver.resolve.paths(name).map(base => path.join(base, name, "package.json"));
    const file = paths.find(p => fs.existsSync(p));
    assert(file, "Missing package dependency " + name);
    const { version } = JSON.parse(fs.readFileSync(file));
    if (/^\d+\.\d+\.\d+$/.test(declared)) assert.equal(version, declared, "Install the measured package's pinned " + name + " version");
    versions[name] = version;
  }
  return versions;
}

const pageActions = new Set(["navigate", "reload", "back", "forward", "find", "click", "doubleClick", "hover", "focus", "scroll", "assert", "screenshot"]);
const pageModes = new Set(["read", "search", "inspect", "visual", "extract", "screenshot", "raw-snapshot", "capabilities", "artifact"]);

export function checkTrialCall(name, args, { tabId, pages }) {
  const fail = () => { throw Error("Use the assigned synthetic tab and its displayed records"); };
  if (!args || typeof args !== "object" || Array.isArray(args)) fail();
  if (args.tabId !== undefined && args.tabId !== tabId) fail();
  if (args.tab && (args.tab.mode && args.tab.mode !== "current" || args.tab.tabId !== undefined && args.tab.tabId !== tabId)) fail();
  if (args.approvalToken || args.approvalDecision) fail();
  if (name === "browser_session" && args.action === "open" && (args.scope ?? "session") === "session") return;
  if (name === "browser_finalize" && !args.keep?.length && !args.keepEnvironment) return;
  const observe = name === "browser_observe" ? args : args.postObserve;
  if (observe && (!pageModes.has(observe.mode) || observe.source === "public" || observe.diagnostic)) fail();
  if (name === "browser_observe") return;
  if (name !== "browser_run" || !Array.isArray(args.steps)) fail();
  for (const step of args.steps) {
    if (!pageActions.has(step?.action) || step.input || step.capability || step.files) fail();
    if (step.action === "navigate" && !pages.has(step.url)) fail();
  }
}

export async function captureReceipt(name, args, request, currentUrl) {
  const direct = name === "browser_observe" && args.mode === "screenshot" ||
    name === "browser_run" && args.steps?.length === 1 && args.steps[0].action === "screenshot" && !args.postObserve;
  if (!direct) return request();
  const before = await currentUrl();
  const reply = await request();
  if (before && reply.result.content?.some(block => block.type === "image") && before === await currentUrl()) {
    reply.imagePage = new URL(before).pathname;
  }
  return reply;
}

export async function startArm({ root, engine, executable, origin }) {
  const dependencies = dependencyVersions(root);
  const isolated = disposableDirectory();
  const binary = await browserBinary({ root, engine, executable });
  const env = isolated.env;
  fs.mkdirSync(env.OPENCODE_BROWSER_RUNTIME_DIR);
  fs.writeFileSync(path.join(env.OPENCODE_BROWSER_RUNTIME_DIR, "update-check.json"), JSON.stringify({ nextCheckAt: Date.now() + 86400000 }));
  const setup = [];
  let browser, client;
  const close = async () => {
    try { await client?.close(); } finally { try { await browser?.close(); } finally { isolated.remove(); } }
  };
  try {
    browser = await startExtension({ root, engine, binary, origins: [origin], headed: false, startupMs: 45000, ...isolated });
    client = openStdio({ entry: browser.launchers.mcp, args: ["--allowed-origin", origin], cwd: isolated.dir, env, deadlineMs: 15000, meter: createMeter(null) });
    const { catalog, instructions, server } = await client.initialize(setup, { includeCatalog: true });
    const build = JSON.parse(fs.readFileSync(path.join(root, "dist/build-manifest.json")));
    const extension = engine === "chromium" ? "extension" : "extension-firefox";
    const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"))).version;
    assert.equal(build.version, version);
    assert.equal(server.version, version);
    assert.equal(browser.extensionVersion, version);
    if (engine === "firefox") assert.match(browser.browserName ?? "", /firefox/i);
    const identity = { version, build, server, dependencies, catalogSha256: digest(JSON.stringify(catalog)),
      instructionsSha256: digest(instructions ?? ""), browserVersion: browser.browserVersion, browserName: browser.browserName,
      browserSha256: binary.sha256, extensionVersion: browser.extensionVersion, backgroundSha256: digest(fs.readFileSync(path.join(root, extension, "background.js"))) };
    const call = async (sessionId, calls, name, args) => {
      // Bind the real session/profile routing to the pre-opened trial. All other arguments and
      // all result blocks reach the production runtime unchanged.
      return client.request(calls, "tool", "tools/call", { name, arguments: { ...args, profile: browser.profileId, sessionId } }, { returnToolErrors: true });
    };
    return { catalog, instructions, identity, close, hostPid: browser.hostPid, mcpPid: client.pid,
      session() {
        const sessionId = "bench-" + randomUUID();
        let tabId;
        const pages = new Set();
        const invoke = async (calls, name, args) => {
          checkTrialCall(name, args, { tabId, pages });
          return captureReceipt(name, args, () => call(sessionId, calls, name, args), async () => {
            const listed = await call(sessionId, setup, "browser_session", { action: "open", scope: "session" });
            const value = listed.result.structuredContent ?? JSON.parse(listed.text);
            const tabs = value.result?.tabs ?? value.result;
            const url = Array.isArray(tabs) && tabs.find(tab => (tab.id ?? tab.tabId) === tabId)?.url;
            return pages.has(url) ? url : null;
          });
        };
        return { invoke, async open(url, allowed = [url]) {
          assert.equal(new URL(url).origin, origin);
          for (const page of allowed) {
            assert.equal(new URL(page).origin, origin);
            pages.add(page);
          }
          for (const [name, args] of [["browser_session", { action: "new-tab" }], ["browser_run", { steps: [{ action: "navigate", url }] }]]) {
            const r = await call(sessionId, setup, name, args);
            assert.equal(setup.at(-1).outcome, "ok", r.text.slice(0, 500));
            if (name === "browser_session") {
              const value = r.result.structuredContent ?? JSON.parse(r.text);
              tabId = value.activeTabId ?? value.result?.id ?? value.result?.tabId;
              assert(Number.isInteger(tabId), "Missing disposable tab identity");
            }
          }
        }, async finish() {
          const r = await call(sessionId, setup, "browser_finalize", {});
          assert.equal(setup.at(-1).outcome, "ok", r.text.slice(0, 500));
        } };
      } };
  } catch (err) { await close(); throw err; }
}
