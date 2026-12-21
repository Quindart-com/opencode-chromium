// Run with Node 24 and an optional Chromium executable path as the first argument.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { createSiteOperations } from "../../src/browser/site-operations.ts";
import { AgentBrowserRuntime } from "../../src/core/runtime.ts";
import { ArtifactStore } from "../../src/core/artifacts.ts";
import { configureSite } from "../../src/site-registry/client.ts";

const site = "catalog.example", profile = "site-browser-fixture", url = `https://${site}/tasks`;
const columns = [{ name: "title", select: ".title", editor: 'textarea[aria-label="Task title"]' }];
const read = { name: "listTasks", rows: "section.task", mode: "list", columns };
const edit = { ...read, name: "editTasks", mode: "write", write: { kind: "edit", key: "title",
  open: { enter: ".title" }, editor: columns[0].editor, commit: "enter" } };
const counts = { name: "countRows", rows: "tr[role=row]", mode: "count", columns: [] };
let live = [edit, read, counts];
const reads = [];
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  reads.push(JSON.parse(Buffer.concat(chunks).toString()));
  res.end(JSON.stringify({ v: 2, site, revision: 1, operations: live, pending: null }));
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const root = mkdtempSync(path.join(os.tmpdir(), "site-write-chromium-"));
process.env.OPENCODE_BROWSER_RUNTIME_DIR = root;
process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN = `http://127.0.0.1:${server.address().port}`;
let browser, runtime;
try {
  configureSite(profile, true);
  browser = await chromium.launch({ executablePath: process.argv[2], headless: true, timeout: 15000,
    ignoreDefaultArgs: ["--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"] });
  const context = await browser.newContext();
  const page = await context.newPage();
  const sessions = [];
  const api = createSiteOperations(async ctx => {
    sessions.push(ctx.sessionID);
    return { profile, url: page.url(), incognito: false };
  }, (_, __, script) => page.evaluate(script));
  runtime = new AgentBrowserRuntime({ artifactStore: new ArtifactStore({ root: path.join(root, "artifacts") }), operationFactory: async () => ({ tool: api }) });
  runtime.selectProfile = async session => {
    session.profileId = profile;
    return { profileId: profile };
  };
  runtime.ensureTab = async () => 1;
  const caller = { sessionId: "executing-worker" };
  const invoke = (name, input) => runtime.run({ steps: [{ action: "capability", capability: `site.${name}`, input }] }, caller);
  const approve = (approvalToken, client = caller) => runtime.run({ approvalToken }, client);
  const changes = Array.from({ length: 41 }, (_, index) => ({ match: `Task   ${index + 1}`, value: `Updated ${index + 1}` }));
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: `<!doctype html>
    <table><thead><tr role="row"><th>Task list</th></tr></thead>
    <tbody>${Array.from({ length: 350 }, () => '<tr role="row"><td>Row</td></tr>').join('')}</tbody></table>
    <main>${Array.from({ length: 351 }, (_, index) => '<section class="task"><button class="title">Task ' + (index + 1) + '</button></section>').join('')}
      <section class="task"><button class="title">Duplicate</button></section><section class="task"><button class="title">Duplicate</button></section>
      <section class="task"><button class="title">Jordan River</button></section></main>
    <script>
    let opened = 0, saved = 0;
    function begin(button) {
      opened++;
      const input = document.createElement('textarea');
      input.setAttribute('aria-label', 'Task title');
      input.value = button.textContent;
      button.replaceWith(input);
      input.focus();
    }
    document.addEventListener('keydown', event => {
      if (event.key !== 'Enter') return;
      if (event.target.matches('.title')) begin(event.target);
      else if (event.target.matches('textarea')) {
        saved++;
        const title = document.createElement('button');
        title.className = 'title';
        title.textContent = event.target.value;
        event.target.replaceWith(title);
      }
    });
    begin(document.querySelector('.title'));
    </script>` }));
  await page.goto(url);
  const foreground = await context.newPage();
  await foreground.bringToFront();
  assert.equal((await invoke("call", { name: "countRows" })).results[0].result.matched, 350);
  const { results: [{ result: paging }] } = await invoke("call", { name: "listTasks", params: { offset: 349, limit: 2 } });
  assert.deepEqual(paging.items, [{ title: "Task 350" }, { title: "Task 351" }]);
  assert.equal(paging.nextOffset, 351);
  assert.equal(paging.clipped, false);
  const active = await invoke("call", { name: "listTasks", params: { field: "title", equals: "Task   1", limit: 1 } });
  assert.deepEqual(active.results[0].result.items, [{ title: "Task 1" }]);
  const privateName = await invoke("test", { operation: { ...read, name: "listJordanRiver" }, validateOnly: true });
  assert.deepEqual(privateName.results[0].result.issues, ["name"]);
  const preview = await invoke("call", { name: "editTasks", dryRun: true, changes: [...changes, { match: "Duplicate", value: "Changed" }] });
  assert.deepEqual(preview.results[0].result.items.at(-1), { index: 41, status: "ambiguous" });
  assert.deepEqual(await page.evaluate("[opened, saved]"), [1, 0]);
  const stale = await invoke("call", { name: "editTasks", changes });
  assert.equal(stale.status, "approval_required");
  live = [{ ...edit, write: { ...edit.write, commit: "blur" } }, read, counts];
  assert.equal((await approve(stale.approvalToken)).error.code, "SITE_STALE_REVISION");
  assert.deepEqual(await page.evaluate("[opened, saved]"), [1, 0]);
  live = [edit, read, counts];
  const pause = await invoke("call", { name: "editTasks", changes });
  assert.deepEqual(pause.reasons, ["website mutation batch"]);
  assert.deepEqual(pause.sitePlan.changes.map(({ status: _, ...change }) => change), changes);
  assert.equal((await approve(pause.approvalToken, { sessionId: "different-worker" })).error.code, "APPROVAL_SESSION_MISMATCH");
  const start = performance.now();
  const result = await approve(pause.approvalToken);
  const elapsedMs = Math.round(performance.now() - start);
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.deepEqual(result.results[0].result.items, changes.map((_, index) => ({ index, status: "verified" })));
  assert.equal((await approve(pause.approvalToken)).error.code, "APPROVAL_TOKEN_INVALID");
  assert.deepEqual(await page.evaluate("[opened, saved]"), [41, 41]);
  assert.deepEqual((await page.locator("section.task > .title").allTextContents()).slice(0, 41), changes.map(change => change.value));
  assert.ok(sessions.every(session => session === caller.sessionId));
  assert.ok(reads.every(body => JSON.stringify(body) === JSON.stringify({ v: 2, site })));
  process.stdout.write(JSON.stringify({ verified: changes.length, elapsedMs, visibility: await page.evaluate("document.visibilityState") }) + "\n");
} finally {
  await runtime?.close();
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
