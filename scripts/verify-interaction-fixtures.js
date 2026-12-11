import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createAgentWorld } from "../src/browser/agent-world.ts";
import { createPointerInput } from "../src/browser/pointer-input.ts";
import { createInteractionRuntime } from "../src/browser/operations/interaction-runtime.ts";
import { createSessionOperations } from "../src/browser/operations/operation-groups/session.ts";
import { interactionExpression } from "../src/browser/operations/interaction-helpers.ts";
import { pageStateExpression } from "../src/browser/operations/page-state.ts";
import { settleBrowserStep } from "../src/core/settling.ts";
import { pageException } from "../src/shared/page-error.ts";

const reactFixture = execFileSync("bun", ["build", "--target=browser", "--define", 'process.env.NODE_ENV="production"', fileURLToPath(new URL("./fixtures/reliability-input.jsx", import.meta.url))], { maxBuffer: 4 * 1024 * 1024 });
const server = http.createServer((req, res) => {
  if (req.url === "/react.js") return res.writeHead(200, { "Content-Type": "text/javascript" }).end(reactFixture);
  if (req.url === "/slow-image" || req.url === "/superseded") return;
  if (req.url === "/abort") return req.socket.destroy();
  if (req.url === "/redirect") return res.writeHead(302, { Location: "/destination" }).end();
  if (req.url === "/download") return res.writeHead(200, { "Content-Disposition": 'attachment; filename="fixture.txt"' }).end("fixture");
  res.setHeader("Content-Type", "text/html");
  if (req.url === "/slow") return res.end('<h1>Usable</h1><img src="/slow-image">');
  if (req.url !== "/") return res.end("<h1>Destination</h1>");
  res.end(`<!doctype html><style>
      #moving, #under { position: fixed; left: 280px; top: 130px; width: 100px; height: 40px; }
      #moving { z-index: 1; } #moving.moved { left: 500px; }
      #covered { pointer-events: auto; } #shield { position: absolute; inset: 0; z-index: 2; }
    </style>
    <div style="position:relative;display:inline-block"><button id="covered">Covered</button><div id="shield"></div></div>
    <button id="under" onclick="window.wrongClicks++">Wrong</button><button id="moving">Moving</button>
    <svg width="80" height="80"><rect id="icon" x="10" y="10" width="40" height="40" onclick="window.svgClicks++"/></svg>
    <div id="react"></div><script src="/react.js" defer></script>
    <input id="masked"><input id="redirect-focus"><div id="editable" contenteditable>old</div>
    <div id="shadow"></div><iframe src="/destination"></iframe>
    <button id="dialog" onclick="alert('Fixture dialog')">Dialog</button>
    <a id="popup" href="/destination" target="_blank">Popup</a>
    <script>
      window.wrongClicks = window.svgClicks = window.maskedEdits = 0;
      moving.addEventListener("pointerenter", () => moving.classList.add("moved"), { once: true });
      masked.addEventListener("input", () => { window.maskedEdits++; masked.value = masked.value.replace(/([0-9]{3})([0-9]+)/, "$1-$2"); });
      document.querySelector("#redirect-focus").addEventListener("input", () => masked.focus(), { once: true });
      shadow.attachShadow({mode:"open"}).innerHTML = '<input value="old">';
    </script>`);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
const context = { sessionId: "fixture", inputMode: "pointer" };
let browser;
const failures = [];
const probe = async (name, check) => {
  try { await check(); console.log("Verified:", name); }
  catch (error) { failures.push(name); console.error(name, error.message); }
};
try {
  browser = await chromium.launch({ executablePath: process.env.OPENCODE_TEST_BROWSER_EXECUTABLE || undefined });
  const browserContext = await browser.newContext();
  const page = await browserContext.newPage();
  const client = await browserContext.newCDPSession(page);
  const cdp = (_context, _tab, method, params) => client.send(method, params);
  const world = createAgentWorld({ cdp, key: () => "fixture" });
  const runtimeEvaluate = world.evaluate;
  const inputGesture = async (_context, _tab, steps) => {
    for (const { method, commandParams, delayMs } of steps) {
      const result = await client.send(method, commandParams);
      if (result.exceptionDetails) throw pageException(result.exceptionDetails);
      if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  };
  const noop = async () => {};
  const pointerInput = createPointerInput({
    runtimeEvaluate, inputGesture, agentContextId: world.contextId,
    mouseStep: (commandParams, _cursor, delayMs) => ({ method: "Input.dispatchMouseEvent", commandParams, delayMs }),
    cursorEnabled: async () => false, tabFacts: async () => ({ active: true, hostname: "127.0.0.1" }), key: () => "fixture",
  });
  const runtime = createInteractionRuntime({ cdp, runtimeEvaluate, pointerInput, inputGesture, agentContextId: world.contextId, activate: noop });
  const click = (selector, trusted = true) => trusted
    ? pointerInput.click(context, 1, () => runtime.selectorClickExpression(selector, { trusted: true }))
    : runtimeEvaluate(context, 1, runtime.selectorClickExpression(selector));
  const fill = async (expression, value) => runtime.fillFocusedEditable(context, 1, await runtimeEvaluate(context, 1, expression), value);
  await page.goto(origin);
  await probe("covered target and SVG activation", async () => {
    await assert.rejects(click("#covered"), { code: "TARGET_OBSTRUCTED" });
    await click("#icon", false);
    await click("#icon");
    assert.equal(await page.evaluate(() => window.svgClicks), 2);
  });
  await probe("moving target leaves the unrelated button untouched", async () => {
    const outcome = await click("#moving").catch(error => error);
    assert.equal(await page.evaluate(() => window.wrongClicks), 0);
    assert.equal(outcome.code, "TARGET_OBSTRUCTED");
  });
  await probe("React controlled input and contenteditable", async () => {
    await page.locator("#controlled").waitFor();
    await fill(runtime.selectorEditableExpression("#controlled", { selectAll: true }), "new value");
    assert.equal(await page.locator("#react output").innerText(), "new value");
    await fill(runtime.selectorEditableExpression("#editable", { selectAll: true }), "edited");
    assert.equal(await page.locator("#editable").innerText(), "edited");
  });
  await probe("masked fill is reported as uncertain without replay", async () => {
    await assert.rejects(fill(runtime.selectorEditableExpression("#masked", { selectAll: true }), "123456"), { code: "INPUT_VERIFICATION_FAILED", uncertain: true, retryable: false });
    assert.equal(await page.locator("#masked").inputValue(), "123-456");
    assert.equal(await page.evaluate(() => window.maskedEdits), 1);
  });
  await probe("focus transfer stops a multi-chunk insert", async () => {
    const value = "x".repeat(17000);
    const before = await runtimeEvaluate(context, 1, runtime.selectorEditableExpression("#redirect-focus"));
    await assert.rejects(runtime.insertTextAndVerify(context, 1, before, value), { code: "INPUT_VERIFICATION_FAILED", uncertain: true, retryable: false });
    assert.equal((await page.locator("#redirect-focus").inputValue()).length, 16384);
    assert.equal(await page.locator("#masked").inputValue(), "123-456");
  });
  await probe("focused editable inside open shadow DOM", async () => {
    const node = await runtimeEvaluate(context, 1, interactionExpression('return agentNodeId(document.querySelector("#shadow").shadowRoot.querySelector("input"));'));
    await fill(runtime.domNodeEditableExpression(node, { selectAll: true }), "shadow text");
    assert.equal(await page.locator("#shadow input").inputValue(), "shadow text");
  });
  await probe("iframe, dialog, popup, close and reopen", async () => {
    assert.equal(await page.frameLocator("iframe").locator("h1").textContent(), "Destination");
    const dialog = page.waitForEvent("dialog").then(async dialog => { assert.equal(dialog.message(), "Fixture dialog"); await dialog.dismiss(); });
    await Promise.all([dialog, click("#dialog", false)]);
    const [popup] = await Promise.all([page.waitForEvent("popup"), click("#popup", false)]);
    await popup.waitForURL(origin + "/destination");
    await popup.close();
    const reopened = await browserContext.newPage();
    await reopened.goto(origin + "/destination");
    assert.equal(await reopened.locator("h1").textContent(), "Destination");
    await reopened.close();
  });
  const { browser_navigate } = createSessionOperations({
    cdp, activate: noop, resolveSessionProfileId: async () => "fixture", enableCdpDomains: noop,
    waitForPageReady: async (_ctx, _id, waitUntil) => {
      if (waitUntil === "none") return { waitUntil, readyState: null };
      const ready = await page.waitForFunction(() => document.readyState !== "loading" && document.readyState);
      return { waitUntil, readyState: await ready.jsonValue() };
    },
  });
  const navigate = async pathname => JSON.parse(await browser_navigate.execute({ tabId: 1, url: origin + pathname }, context));
  await probe("redirect and slow load", async () => {
    await Promise.all([page.waitForURL(origin + "/destination"), navigate("/redirect")]);
    const [, slow] = await Promise.all([page.waitForURL(origin + "/slow", { waitUntil: "domcontentloaded" }), navigate("/slow")]);
    assert.equal(slow.readiness.readyState, "interactive");
  });
  await probe("download navigation reports no document load", async () => {
    const [download, result] = await Promise.all([page.waitForEvent("download"), navigate("/download")]);
    assert.equal(download.suggestedFilename(), "fixture.txt");
    assert.equal(result.isDownload, true);
    assert.equal(result.readiness.readyState, null);
  });
  await probe("never-settling page returns a bounded unsettled result", async () => {
    await page.goto(origin);
    await page.evaluate(() => setInterval(() => document.body.dataset.tick = String(performance.now()), 30));
    const result = await settleBrowserStep({
      resolveTarget: async () => ({}), operationScope: { run: (_opts, run) => run() },
      invoke: () => runtimeEvaluate(context, 1, pageStateExpression()),
    }, { action: "click" }, 1, new Map(), context);
    assert.deepEqual(result, { condition: "dom-quiet", settled: false, reason: "page_still_changing" });
  });
  await probe("superseded and aborted navigation report failure", async () => {
    const requested = page.waitForRequest(origin + "/superseded");
    const superseded = assert.rejects(navigate("/superseded"), { code: "NAVIGATION_FAILED" });
    await requested;
    await Promise.all([superseded, navigate("/destination")]);
    assert.equal(page.url(), origin + "/destination");
    await assert.rejects(navigate("/abort"), { code: "NAVIGATION_FAILED" });
  });
  assert.deepEqual(failures, []);
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
