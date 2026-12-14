import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { FirefoxBackend, remoteValue } from "../native-host/src/firefox/backend.ts";
import { executableCandidates } from "../src/cli/browsers.ts";
import { createUploadFiles } from "../native-host/src/uploads.ts";
import { createUploadConsent } from "../extension-src/entrypoints/background/upload-consent.ts";
import { guardedCdp, uploadTargetUrl } from "../extension-src/entrypoints/background/upload-gate.ts";
import { localeMessages } from "./fixtures/extension-locales.js";

// Real Firefox input/file assignment and the compiled shared consent panel.
// Only synthetic content in a disposable profile is exposed to the test shim.
const browser = process.argv.includes("--librewolf") ? "librewolf" : "firefox";
const framed = process.argv.includes("--frames");
const executable = process.env.OPENCODE_FIREFOX_TEST_EXECUTABLE ?? executableCandidates(browser).find(fs.existsSync);
if (!executable) throw Error("Test browser executable missing");
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "firefox-upload-"));
// Disable first-run modals only in this disposable profile, as web-ext does.
fs.writeFileSync(path.join(fixture, "user.js"), 'user_pref("termsofuse.bypassNotification",true);\nuser_pref("datareporting.policy.firstRunURL","");\nuser_pref("startup.homepage_welcome_url","about:blank");\n');
const file = path.join(fixture, "approved-fixture.txt"); fs.writeFileSync(file, "approved fixture contents");
const locale = JSON.parse(fs.readFileSync("extension-firefox/_locales/en/messages.json", "utf8"));
const version = JSON.parse(fs.readFileSync("extension-firefox/manifest.json", "utf8")).version;
const fixtureMessages = localeMessages(locale);
const windows = new Map(), removed = []; let id = 100, origin, consent, backend, child;
const native = createUploadFiles();
const server = http.createServer(async (req, res) => {
  try {
    if (req.url === "/rpc") {
      let body = ""; for await (const chunk of req) body += chunk;
      const message = JSON.parse(body), window = [...windows.values()].find(w => w.token === message.token);
      let reply;
      try { reply = { result: await consent.message(message, { id: "fixture-extension", url: origin + "/upload-confirm.html?token=" + message.token, tab: { id: window?.id } }) }; }
      catch (error) { reply = { error: error.message }; }
      res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(reply)); return;
    }
    if (req.url === "/website" || req.url === "/input") {
      res.setHeader("Content-Type", "text/html");
      res.end(framed && req.url === "/website" ? `<iframe src="${origin.replace("127.0.0.1", "localhost")}/input"></iframe>` : '<input id="document" type="file"><output id="processed"></output><script>document.addEventListener("change",async e=>{document.querySelector("output").textContent=await e.target.files[0].text()})</script>');
      return;
    }
    const target = path.resolve("extension-firefox", "." + new URL(req.url, origin).pathname);
    if (!target.startsWith(path.resolve("extension-firefox") + path.sep)) { res.writeHead(403).end(); return; }
    res.setHeader("Content-Type", { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png" }[path.extname(target)] ?? "application/octet-stream");
    const content = fs.readFileSync(target);
    const bootstrap = `<script>globalThis.chrome={i18n:{getUILanguage:()=>"en",getMessage:(key,values)=>{let result=(${JSON.stringify(fixtureMessages)})[key]||key;for(const [index,value] of (Array.isArray(values)?values:values===undefined?[]:[values]).entries())result=result.replaceAll("$"+(index+1),value);return result}},runtime:{getManifest:()=>({version:${JSON.stringify(version)}}),sendMessage:m=>fetch("/rpc",{method:"POST",body:JSON.stringify(m)}).then(r=>r.json())},storage:{local:{get:async()=>({})}}}</script>`;
    res.end(path.extname(target) === ".html" ? content.toString().replace("<head>", "<head>" + bootstrap) : content);
  } catch { res.writeHead(500).end(); }
});
await new Promise(resolve => server.listen(0, resolve)); origin = "http://127.0.0.1:" + server.address().port;
const probe = net.createServer(); await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve)); const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
const evaluate = async (context, expression) => {
  try {
    const result = await backend.send("script.evaluate", { target: { context }, expression, awaitPromise: true });
    assert.equal(result.type, "success", "Firefox upload fixture evaluation must succeed");
    return remoteValue(result.result);
  } catch (error) { throw new Error("Firefox upload fixture script.evaluate failed", { cause: error }); }
};
const trustedClick = async (context, label) => {
  const point = await evaluate(context, `(()=>{const e=[...document.querySelectorAll('button')].find(e=>e.textContent===${JSON.stringify(label)});if(!e||e.disabled)return null;const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  assert.ok(point, "Consent button is ready");
  await backend.send("input.performActions", { context, actions: [{ type: "pointer", id: "fixture-consent", parameters: { pointerType: "mouse" }, actions: [{ type: "pointerMove", ...point, origin: "viewport" }, { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }] }] });
};
try {
  child = spawn(executable, ["--headless", "--no-remote", "--profile", fixture, "--remote-debugging-port", String(port), "about:blank"], { windowsHide: true, stdio: "ignore" });
  backend = new FirefoxBackend({ endpoint: "ws://127.0.0.1:" + port + "/session" });
  for (let i = 0; ; i++) { try { await backend.connect(); break; } catch (error) { if (i >= 25 || child.exitCode !== null) throw error; await new Promise(resolve => setTimeout(resolve, 250)); } }
  if (!framed) {
    const guide = (await backend.send("browsingContext.create", { type: "tab" })).context;
    fs.mkdirSync("reports/onboarding-review", { recursive: true });
    for (const width of [320, 1280]) {
      await backend.send("browsingContext.setViewport", { context: guide, viewport: { width, height: 800 } });
      for (const view of ["welcome", "updated"]) {
        await backend.send("browsingContext.navigate", { context: guide, url: origin + "/welcome.html?view=" + view, wait: "complete" });
        await evaluate(guide, "document.fonts.ready.then(() => true)");
        assert.equal(await evaluate(guide, "document.querySelector('h1').textContent"), view === "welcome" ? locale.welcomeIntro.message : locale.welcomeUpdated.message);
        assert.equal(await evaluate(guide, "document.documentElement.scrollWidth > innerWidth"), false);
        const shot = await backend.send("browsingContext.captureScreenshot", { context: guide, origin: "document" });
        fs.writeFileSync(`reports/onboarding-review/${browser}-${view}-${width}.png`, Buffer.from(shot.data, "base64"));
        if (view === "welcome") {
          await evaluate(guide, "document.querySelector('.firefox-link').focus()");
          await backend.send("input.performActions", { context: guide, actions: [{ type: "key", id: "open-guide", actions: [{ type: "keyDown", value: "\uE007" }, { type: "keyUp", value: "\uE007" }] }] });
          assert.equal(await evaluate(guide, "document.activeElement.tagName"), "H1");
          assert.equal(await evaluate(guide, "document.documentElement.scrollWidth > innerWidth"), false);
          const detail = await backend.send("browsingContext.captureScreenshot", { context: guide, origin: "document" });
          fs.writeFileSync(`reports/onboarding-review/${browser}-detail-${width}.png`, Buffer.from(detail.data, "base64"));
        }
      }
    }
    await backend.send("browsingContext.close", { context: guide });
  }
  const website = (await backend.send("browsingContext.create", { type: "tab" })).context;
  await backend.send("browsingContext.navigate", { context: website, url: origin + "/website", wait: "complete" });
  const marker = "a".repeat(32); await evaluate(website, `document.documentElement.setAttribute('data-opencode-bidi-bridge','${marker}')`); await backend.attach(1, marker);
  const frameId = framed ? (await backend.command(1, "Page.getFrameTree", {})).frameTree.childFrames[0].frame.id : undefined;
  const inputContext = framed ? (await backend.send("browsingContext.getTree", { root: website, maxDepth: 1 })).contexts[0].children[0].context : website;
  const command = (method, params) => backend.command(1, method, { ...params, ...(frameId ? { agentFrameId: frameId } : {}) });
  consent = createUploadConsent({ chrome: {
    runtime: { id: "fixture-extension", getURL: page => new URL(page, origin + "/").href }, storage: { local: { get: async () => ({}) } },
    windows: { onRemoved: { addListener: callback => removed.push(callback) },
      create: async ({ url }) => {
        const context = (await backend.send("browsingContext.create", { type: "tab" })).context, windowId = ++id;
        const window = { id: windowId, context, token: new URL(url).searchParams.get("token"), ready: false };
        windows.set(windowId, window);
        await backend.send("browsingContext.navigate", { context, url, wait: "complete" });
        window.ready = true;
        return { id: windowId, tabs: [{ id: windowId }] };
      },
      remove: async windowId => { const window = windows.get(windowId); windows.delete(windowId); if (window) await backend.send("browsingContext.close", { context: window.context }).catch(() => {}); removed.forEach(callback => callback(windowId)); },
    },
  }, describe: files => native("uploads.describe", { files }), snapshot: token => native("uploads.snapshot", { token }), release: token => native("uploads.release", { token }) });
  let object = (await command("Runtime.evaluate", { expression: "document.querySelector('#document')", returnByValue: false })).result.objectId;
  const upload = () => guardedCdp({ method: "DOM.setFileInputFiles", commandParams: { objectId: object, files: [file] }, tabId: 1, consent, getTab: async () => ({ url: await evaluate(website, "location.href") }), inspectTarget: (method, params) => uploadTargetUrl(method, params, command), send: params => command("DOM.setFileInputFiles", params) });
  const confirmation = async () => {
    for (let i = 0; i < 100; i++) {
      const window = [...windows.values()][0];
      if (window?.ready && await evaluate(window.context, "[...document.querySelectorAll('button')].some(button=>button.textContent==='Allow upload'&&!button.disabled)")) return window.context;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw Error("Consent UI did not become ready");
  };
  const denied = upload().then(() => null, error => error); let context = await confirmation();
  assert.equal(await evaluate(context, "document.querySelector('.attachment .size').textContent"), `${fs.statSync(file).size} bytes`);
  fs.mkdirSync("reports/upload-review", { recursive: true });
  for (const width of [320, 1000]) {
    await backend.send("browsingContext.setViewport", { context, viewport: { width, height: 720 } });
    assert.equal(await evaluate(context, "document.documentElement.scrollWidth > innerWidth"), false);
    assert.equal(await evaluate(context, "document.activeElement.textContent"), "Cancel upload");
    const shot = await backend.send("browsingContext.captureScreenshot", { context, origin: "document" });
    fs.writeFileSync(`reports/upload-review/${browser}-${width}.png`, Buffer.from(shot.data, "base64"));
  }
  await evaluate(context, "[...document.querySelectorAll('button')].find(e=>e.textContent==='Allow upload').click()");
  assert.equal(await evaluate(inputContext, "document.querySelector('#document').files.length"), 0);
  await trustedClick(context, "Cancel upload");
  const refusal = await denied;
  assert.equal(refusal?.code, "UPLOAD_USER_DECLINED");
  assert.match(refusal.message, /user declined.*no files were uploaded/);
  const stale = upload().then(() => "unexpected", error => error.message); context = await confirmation();
  await evaluate(inputContext, "document.querySelector('#document').replaceWith(document.querySelector('#document').cloneNode(true))");
  await trustedClick(context, "Allow upload"); assert.match(await stale, /detached|document changed|no such (node|element)/i);
  assert.equal(await evaluate(inputContext, "document.querySelector('#document').files.length"), 0);
  await command("Runtime.releaseObject", { objectId: object });
  object = (await command("Runtime.evaluate", { expression: "document.querySelector('#document')", returnByValue: false })).result.objectId;
  const approved = upload(); context = await confirmation(); await trustedClick(context, "Allow upload"); await approved;
  assert.equal(await evaluate(inputContext, "document.querySelector('#document').files[0].text()"), "approved fixture contents");
  for (let i = 0; i < 50 && await evaluate(inputContext, "document.querySelector('#processed').textContent") !== "approved fixture contents"; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(await evaluate(inputContext, "document.querySelector('#processed').textContent"), "approved fixture contents", "Application processed the selected file");
  fs.mkdirSync("reports", { recursive: true }); fs.writeFileSync("reports/" + browser + (framed ? "-frame" : "") + "-upload-parity.json", JSON.stringify({ browser, framed, checks: ["synthetic approval rejected", "trusted cancel", "replaced target rejected after approval", "trusted approval", "file contents preserved", "application processed contents"] }, null, 2));
  console.log(browser + (framed ? " cross-origin frame" : "") + " upload consent checks passed");
} finally {
  if (backend?.ready) await backend.send("browser.close", {}, 2000).catch(() => {}); await backend?.close();
  if (child && child.exitCode === null) { if (process.platform === "win32") { try { execFileSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" }); } catch {} } else child.kill(); }
  await new Promise(resolve => server.close(resolve));
  assert.equal(path.dirname(path.resolve(fixture)), path.resolve(os.tmpdir())); fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
}
