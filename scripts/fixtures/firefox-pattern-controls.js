import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";

export async function verifyFirefoxPatternControls({ port, runtimeDir, origin, report }) {
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
  const driverPort = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const driver = spawn(process.env.GECKODRIVER ?? "geckodriver", ["--connect-existing", "--marionette-port", String(port), "--port", String(driverPort)], { windowsHide: true, stdio: "ignore" });
  let startupError;
  driver.on("error", error => { startupError = error; });
  const base = "http://127.0.0.1:" + driverPort;
  async function request(route, body) {
    const response = await fetch(base + route, { method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
    const { value } = await response.json();
    if (!response.ok) throw Error(route + ": " + value.message);
    return value;
  }
  try {
    for (let i = 0; i < 100; i++) {
      if (startupError) throw startupError;
      if (await request("/status").catch(() => null)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const { sessionId } = await request("/session", { capabilities: { alwaysMatch: { browserName: "firefox" } } });
    const call = (route, body) => request("/session/" + sessionId + route, body);
    let panel;
    for (const handle of await call("/window/handles")) {
      await call("/window", { handle });
      const url = await call("/url");
      if (url.startsWith("moz-extension://") && url.endsWith("/popup.html")) { panel = url; break; }
    }
    assert.ok(panel, "Disposable add-on opened its Settings panel");
    const originFile = path.join(runtimeDir, "site-registry-origin");
    const evaluate = expression => call("/execute/sync", { script: "return (" + expression + ")", args: [] });
    async function wait(expression) {
      for (let i = 0; i < 100; i++) {
        if (await evaluate(expression)) return;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.fail("Firefox panel timed out waiting for " + expression);
    }
    async function activate(selector) {
      const element = "document.querySelector(" + JSON.stringify(selector) + ")";
      await wait(element + " && !" + element + ".disabled");
      await evaluate(element + ".focus()");
      await call("/actions", { actions: [{ type: "key", id: "settings", actions: [
        { type: "keyDown", value: " " }, { type: "keyUp", value: " " },
      ] }] });
    }
    async function open() {
      await call("/refresh", {});
      await activate("#open-settings");
      await activate("#open-assistance");
    }
    const contribute = '[aria-label="Contribute task patterns"]', reads = '[aria-label="Shared site reads"]', memory = "#memory-enabled";
    const checked = (selector, value) => wait("document.querySelector(" + JSON.stringify(selector) + ")?.getAttribute('aria-checked') === '" + value + "'");
    // Keep the test registry local; without this file the host uses the production default.
    fs.writeFileSync(originFile, origin);
    await open();
    await checked(memory, true);
    // Existing Action Memory users start with sharing off.
    await checked(contribute, false);
    await activate(memory);
    await checked(memory, false);
    await evaluate("document.querySelector('#memory-enabled').click()");
    await checked(memory, false);
    await checked(contribute, false);
    await activate(memory);
    await checked(contribute, true);
    await activate(reads);
    await checked(reads, true);
    await activate(contribute);
    await checked(reads, false);
    await activate(memory);
    await checked(memory, false);
    await activate(memory);
    await checked(memory, true);
    await open();
    await checked(contribute, false);
    await activate(contribute);
    await checked(contribute, true);
    await activate(reads);
    await checked(reads, true);
    // A destination change retires the grant; use another loopback origin, not the production default.
    fs.writeFileSync(originFile, "http://127.0.0.1:9");
    await open();
    await checked(memory, true);
    await checked(contribute, false);
    fs.writeFileSync(originFile, origin);
    await open();
    await checked(contribute, false);
    await checked(reads, false);
    report.checks.push("existing local memory, synthetic input ignored, trusted keyboard consent, persistent opt-out, origin change and restoration");
  } finally { driver.kill(); }
}
