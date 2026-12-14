import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { dispatchCdpCommand } from "../extension-src/entrypoints/background/runtime-cdp.ts";
import { createAgentWorld } from "../src/browser/agent-world.ts";
import { createPointerInput } from "../src/browser/pointer-input.ts";
import { createInteractionRuntime } from "../src/browser/operations/interaction-runtime.ts";
import { createSessionOperations } from "../src/browser/operations/operation-groups/session.ts";
import { interactionExpression } from "../src/browser/operations/interaction-helpers.ts";
import { VERIFIED_MOUSE_PRESS } from "../src/shared/cdp.ts";

const reactFixture = execFileSync("bun", ["build", "--target=browser", "--define", 'process.env.NODE_ENV="production"', fileURLToPath(new URL("./fixtures/reliability-input.jsx", import.meta.url))], { maxBuffer: 4 * 1024 * 1024 });
const server = http.createServer((req, res) => {
  if (req.url === "/react.js") return res.writeHead(200, { "Content-Type": "text/javascript" }).end(reactFixture);
  if (req.url === "/superseded") { server.emit("pending-navigation"); return; }
  if (req.url === "/abort") return req.socket.destroy();
  if (/^\/20[45]$/.test(req.url)) return res.writeHead(Number(req.url.slice(1))).end();
  if (req.url === "/redirect") return res.writeHead(302, { Location: "/destination" }).end();
  if (req.url === "/download") return res.writeHead(200, { "Content-Disposition": 'attachment; filename="fixture.txt"' }).end("fixture");
  res.setHeader("Content-Type", "text/html");
  if (req.url !== "/") return res.end("<h1>Destination</h1>");
  res.end(`<!doctype html><style>
      #moving, #under { position: fixed; left: 280px; top: 130px; width: 100px; height: 40px; }
      #moving { z-index: 1; } #moving.moved { left: 500px; }
    </style>
    <button id="under" onpointerdown="window.wrongPresses++" onclick="window.wrongClicks++">Wrong</button><button id="moving">Moving</button>
    <div id="react"></div><script src="/react.js" defer></script>
    <input id="masked"><input id="redirect-focus"><div id="editable" contenteditable>old</div>
    <div id="shadow"></div>
    <script>
      window.wrongPresses = window.wrongClicks = window.maskedEdits = 0;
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
const probe = async (name, check) => {
  await check();
  console.log("Verified:", name);
};
try {
  browser = await chromium.launch({ executablePath: process.env.OPENCODE_TEST_BROWSER_EXECUTABLE || undefined });
  const browserContext = await browser.newContext();
  const page = await browserContext.newPage();
  const client = await browserContext.newCDPSession(page);
  const cdp = (_context, _tab, method, params) => client.send(method, params);
  const world = createAgentWorld({ cdp, key: () => "fixture" });
  const runtimeEvaluate = world.evaluate;
  let moveAtDispatch = false;
  const chrome = { runtime: {}, debugger: { sendCommand: (_target, method, params, done) => {
    void (async () => {
      if (moveAtDispatch && params.type === "mousePressed") await page.evaluate(() => moving.classList.add("moved"));
      return client.send(method, params);
    })().then(done, error => {
      chrome.runtime.lastError = error;
      try { done(); } finally { delete chrome.runtime.lastError; }
    });
  } } };
  const inputGesture = async (_context, _tab, steps) => {
    for (const { method, commandParams } of steps) {
      if (method === VERIFIED_MOUSE_PRESS) {
        await dispatchCdpCommand(chrome, { dialog() {}, track() {} }, 1, method, commandParams, { deadlineAt: Date.now() + 5000 });
      } else await client.send(method, commandParams);
    }
  };
  const noop = async () => {};
  const pointerInput = createPointerInput({
    runtimeEvaluate, inputGesture, agentContextId: world.contextId,
    mouseStep: (commandParams, _cursor, delayMs) => ({ method: "Input.dispatchMouseEvent", commandParams, delayMs }),
    cursorEnabled: async () => false, tabFacts: async () => ({ active: true, hostname: "127.0.0.1" }), key: () => "fixture",
  });
  const runtime = createInteractionRuntime({ cdp, runtimeEvaluate, pointerInput, inputGesture, agentContextId: world.contextId, activate: noop });
  const click = () => pointerInput.click(context, 1, () => runtime.selectorClickExpression("#moving", { trusted: true }));
  const fill = async (expression, value) => runtime.fillFocusedEditable(context, 1, await runtimeEvaluate(context, 1, expression), value);
  await page.goto(origin);
  await probe("moving target leaves the unrelated button untouched", async () => {
    await assert.rejects(click(), { code: "TARGET_OBSTRUCTED" });
    assert.equal(await page.evaluate(() => window.wrongClicks), 0);
    await page.evaluate(() => moving.classList.remove("moved"));
    await click();
    moveAtDispatch = true;
    try { await assert.rejects(click(), { code: "CLICK_UNVERIFIED", uncertain: true, retryable: false }); }
    finally {
      moveAtDispatch = false;
      await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: -1, y: -1, button: "left", clickCount: 1 });
    }
    assert.equal(await page.evaluate(() => window.wrongPresses), 1);
    assert.equal(await page.evaluate(() => window.wrongClicks), 0);
  });
  await probe("React, contenteditable, masked input, and focus transfer", async () => {
    await page.locator("#controlled").waitFor();
    await fill(runtime.selectorEditableExpression("#controlled", { selectAll: true }), "new value");
    assert.equal(await page.locator("#react output").innerText(), "new value");
    await fill(runtime.selectorEditableExpression("#editable", { selectAll: true }), "edited");
    assert.equal(await page.locator("#editable").innerText(), "edited");
    await assert.rejects(fill(runtime.selectorEditableExpression("#masked", { selectAll: true }), "123456"), { code: "INPUT_VERIFICATION_FAILED", uncertain: true, retryable: false });
    assert.equal(await page.locator("#masked").inputValue(), "123-456");
    assert.equal(await page.evaluate(() => window.maskedEdits), 1);
    const value = "x".repeat(17000);
    const before = await runtimeEvaluate(context, 1, runtime.selectorEditableExpression("#redirect-focus"));
    await assert.rejects(runtime.insertTextAndVerify(context, 1, before, value), { code: "INPUT_VERIFICATION_FAILED", uncertain: true, retryable: false });
    assert.equal((await page.locator("#redirect-focus").inputValue()).length, 16384);
    assert.equal(await page.locator("#masked").inputValue(), "123-456");
    const node = await runtimeEvaluate(context, 1, interactionExpression('return agentNodeId(document.querySelector("#shadow").shadowRoot.querySelector("input"));'));
    await fill(runtime.domNodeEditableExpression(node, { selectAll: true }), "shadow text");
    assert.equal(await page.locator("#shadow input").inputValue(), "shadow text");
  });
  const events = [];
  client.on("Network.responseReceived", params => events.push({ params }));
  await client.send("Page.enable");
  await client.send("Network.enable");
  const { browser_navigate } = createSessionOperations({
    cdp, activate: noop, resolveSessionProfileId: async () => "fixture", enableCdpDomains: noop,
    extensionRequest: async (_ctx, _method, { documentLoaderId }) => ({ events: events.filter(({ params }) => params.loaderId === documentLoaderId) }),
    waitForPageReady: async (_ctx, _id, waitUntil) => {
      if (waitUntil === "none") return { waitUntil, readyState: null };
      const ready = await page.waitForFunction(() => document.readyState !== "loading" && document.readyState);
      return { waitUntil, readyState: await ready.jsonValue() };
    },
  });
  const navigate = async pathname => JSON.parse(await browser_navigate.execute({ tabId: 1, url: origin + pathname }, context));
  await probe("redirect and HTTP 204/205 navigation", async () => {
    await Promise.all([page.waitForURL(origin + "/destination"), navigate("/redirect")]);
    await page.evaluate(() => { window.documentMarker = true; });
    for (const statusCode of [204, 205]) {
      const result = await navigate("/" + statusCode);
      assert.equal(result.statusCode, statusCode);
      assert.equal(result.documentLoaded, false);
      assert.equal(result.readiness.readyState, null);
      assert.equal(page.url(), origin + "/destination");
      assert.equal(await page.evaluate(() => window.documentMarker), true);
    }
  });
  await probe("download navigation reports no document load", async () => {
    const [download, result] = await Promise.all([page.waitForEvent("download"), navigate("/download")]);
    assert.equal(download.suggestedFilename(), "fixture.txt");
    assert.equal(result.isDownload, true);
    assert.equal(result.readiness.readyState, null);
  });
  await probe("superseded and aborted navigation report failure", async () => {
    const requested = once(server, "pending-navigation", { signal: AbortSignal.timeout(5000) });
    const superseded = assert.rejects(navigate("/superseded"), { code: "NAVIGATION_FAILED" });
    await requested;
    await Promise.all([superseded, page.goto(origin + "/destination?wins")]);
    await assert.rejects(navigate("/abort"), { code: "NAVIGATION_FAILED" });
  });
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
