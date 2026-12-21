// Node 24. Pass a build root containing extension/, native-host/dist/ and dist/.
// Set PLAYWRIGHT_BROWSERS_PATH to the installed Chromium bundle when needed.
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { chromiumExtensionFixture } from "./fixtures/chromium-extension.js";
import { createBrowserAgent } from "../src/adapters/sdk/index.ts";
import { configureSite } from "../src/site-registry/client.ts";

const site = "site-writes.example";
const url = `https://${site}/tasks`;
const rows = "article.task", columns = [{ name: "title", select: ".title" }];
const list = { name: "listTasks", mode: "list", rows, columns: [{ name: "title", select: "button.title" }] };
const definitions = [list, ...Object.entries({
  create: { container: "main", editor: "input.create", commit: { click: "button.create" } },
  edit: { open: { enter: ".title" }, editor: "textarea.edit", commit: "enter" },
  child: { open: "button.add", editor: "input.child", commit: { click: "button.save" }, children: "li.child" },
  delete: { open: "button.delete", commit: { click: "button.confirm" } },
}).map(([kind, fields]) => ({ ...list, name: kind + "Task", mode: "write", columns, write: { kind, key: "title", ...fields } }))];

const html = `<!doctype html><title>Task board</title>
<main><input class="create" aria-label="New task"><button class="create">Create</button><section></section></main>
<template><article class="task">
  <button class="title"></button><button class="add">Add child</button>
  <button class="delete">Delete</button><ul></ul>
</article></template>
<script>
const effects = [];
function addTask(title) {
  const row = document.querySelector('template').content.firstElementChild.cloneNode(true);
  row.querySelector('.title').textContent = title;
  document.querySelector('section').append(row);
}
for (const title of ['North', 'South', 'Duplicate', 'Duplicate', 'Fail save', 'Skip next']) addTask(title);
function save(kind, value, update) {
  effects.push([kind, value]);
  // Persist on a separate browser task to exercise read-back in the background.
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    channel.port1.close();
    channel.port2.close();
    update();
  };
  channel.port2.postMessage(null);
}
document.addEventListener('click', ({ target }) => {
  const row = target.closest('article');
  if (target.matches('button.create')) {
    const input = document.querySelector('input.create');
    save('create', input.value, () => {
      addTask(input.value);
      input.value = '';
      // Leave the create input in place with the site's default focus behavior.
    });
  } else if (target.matches('button.add')) {
    row.insertAdjacentHTML('beforeend', '<input class="child"><button class="save">Save child</button>');
  } else if (target.matches('button.save')) {
    const input = row.querySelector('input.child');
    save('child', input.value, () => {
      const child = document.createElement('li');
      child.className = 'child';
      child.innerHTML = '<span class="title"></span>';
      child.firstElementChild.textContent = input.value;
      row.querySelector('ul').append(child);
      input.remove();
      target.remove();
    });
  } else if (target.matches('button.delete')) {
    row.insertAdjacentHTML('beforeend', '<button class="confirm">Confirm deletion</button>');
  } else if (target.matches('button.confirm')) {
    save('delete', row.querySelector('.title').textContent, () => row.remove());
  }
});
document.addEventListener('keydown', ({ key, target }) => {
  if (key !== 'Enter') return;
  if (target.matches('button.title')) {
    const input = document.createElement('textarea');
    input.className = 'edit';
    input.value = target.textContent;
    input.originalTitle = input.value;
    target.replaceWith(input);
    input.focus();
  } else if (target.matches('textarea.edit')) {
    save('edit', target.value, () => {
      const title = document.createElement('button');
      title.className = 'title';
      title.textContent = target.originalTitle === 'Fail save' ? target.originalTitle : target.value;
      target.replaceWith(title);
    });
  }
});
</script>`;

process.env.OPENCODE_BROWSER_MEMORY_EMBED = "0";
process.env.OPENCODE_BROWSER_TELEMETRY = "0";
const build = process.argv[2];
assert.ok(build, "Usage: node scripts/check-site-writes.mjs <build-root> [chromium-executable]");
const executablePath = process.argv[3] && path.resolve(process.argv[3]);
let pending = null, owner, publications = 0, registryError, fixture, agent;
const receiver = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(req.headers["x-site-review"], "1");
    const author = req.headers["x-install"];
    if (req.url === "/v1/community-publish") {
      assert.deepEqual(body, { v: 2, site, base: 0, operations: definitions, pendingToken: null });
      assert.ok(author);
      owner = author;
      pending = body.operations;
      publications++;
    } else {
      assert.equal(req.url, "/v1/community");
      assert.deepEqual(body, { v: 2, site });
    }
    const mine = author === owner ? pending : null;
    res.end(JSON.stringify({ v: 2, site, revision: 0, operations: null, pending: mine, pendingToken: mine ? "fixture-pending" : null }));
  } catch (error) {
    registryError ??= error;
    res.writeHead(500).end();
  }
});

try {
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  const origin = `http://127.0.0.1:${receiver.address().port}`;
  process.env.OPENCODE_BROWSER_SITE_REGISTRY_ORIGIN = origin;
  delete process.env.AGENT_BROWSER_PROFILE_REGISTRY_DIR;
  delete process.env.AGENT_BROWSER_SEMANTIC_DIR;
  const cwd = process.cwd();
  try {
    process.chdir(build);
    fixture = await chromiumExtensionFixture({ executablePath });
  } finally {
    process.chdir(cwd);
  }
  const { context, profileId: profile } = fixture;
  const runtime = path.join(fixture.fixture, "runtime");
  process.env.OPENCODE_BROWSER_RUNTIME_DIR = runtime;
  process.env.OPENCODE_BROWSER_MEMORY_DIR = path.join(fixture.fixture, "memory");
  process.env.AGENT_BROWSER_PROVIDER_DIR = path.join(fixture.fixture, "providers");
  process.env.AGENT_BROWSER_ARTIFACT_DIR = path.join(fixture.fixture, "artifacts");
  writeFileSync(path.join(runtime, "site-registry-origin"), origin);
  configureSite(profile, true);
  await context.route("**/*", route => route.request().url() === url
    ? route.fulfill({ contentType: "text/html", body: html })
    : route.abort());
  agent = createBrowserAgent();
  const run = args => agent.call("browser_run", { sessionId: "site-write-worker", profile, ...args });
  const result = response => {
    assert.equal(response.ok, true, JSON.stringify(response));
    return response.results[0].result;
  };
  const capability = (name, input) => run({ steps: [{ action: "capability", capability: `site.${name}`, input }] });
  const navigate = await run({ tab: { mode: "new" }, steps: [{ action: "navigate", url }] });
  assert.equal(navigate.ok, true, JSON.stringify(navigate));
  const { tabId } = navigate;
  const page = context.pages().find(page => page.url() === url);
  assert.ok(page);
  const foreground = await context.newPage();
  await foreground.bringToFront();
  const worker = context.serviceWorkers().find(worker => worker.url().startsWith(`chrome-extension://${fixture.extensionId}/`));
  assert.ok(worker);
  async function assertBackground() {
    assert.equal(await worker.evaluate(id => chrome.tabs.get(id).then(tab => tab.active), tabId), false);
  }
  const effects = () => page.evaluate("effects");
  const planState = async () => ({
    effects: await effects(),
    html: await page.locator("main").innerHTML(),
    fields: await page.locator("main input, main textarea").evaluateAll(fields => fields.map(field => field.value)),
  });
  const statuses = values => values.map((status, index) => ({ index, status }));
  const draft = result(await capability("discover", { inspect: true }));
  assert.equal(result(await capability("save", { handle: draft.handle, operations: definitions })).state, "awaiting_confirmation");
  assert.equal(publications, 1);
  assert.deepEqual(await effects(), []);

  async function write(name, changes, before, after) {
    const initial = await planState();
    const preview = result(await capability("call", { name, changes, dryRun: true }));
    assert.equal(preview.status, "dry_run");
    assert.deepEqual(preview.items, statuses(before));
    assert.deepEqual(await planState(), initial, "Dry run changed the page");
    const approval = await capability("call", { name, changes });
    assert.equal(approval.status, "approval_required", JSON.stringify(approval));
    assert.deepEqual(approval.reasons, ["website mutation batch"]);
    assert.deepEqual(approval.sitePlan.changes, changes.map((change, index) => ({ ...change, status: before[index] })));
    assert.deepEqual(await planState(), initial, "Approval preview changed the page");
    await assertBackground();
    const approved = await agent.call("browser_run", { approvalToken: approval.approvalToken });
    const complete = after.every(status => ["verified", "already_present"].includes(status));
    assert.equal(approved.status, complete ? "completed" : "partial", JSON.stringify(approved));
    assert.deepEqual(approved.results[0].result.items, statuses(after), JSON.stringify(approved));
    const applied = await planState();
    const replay = await agent.call("browser_run", { approvalToken: approval.approvalToken });
    assert.equal(replay.error?.code, "APPROVAL_TOKEN_INVALID", JSON.stringify(replay));
    assert.deepEqual(await planState(), applied, "Approval replay changed the page");
    await assertBackground();
    console.log("PASS", name, after.join(", "));
  }

  const creates = [{ value: "East" }, { value: "West" }];
  await write("createTask", creates, ["ready", "ready"], ["verified", "verified"]);
  assert.equal(await page.locator("input.create").evaluate(input => document.activeElement === input && input.value === ""),
    true, "The persistent create field stays focused and empty after saving");
  const repeat = result(await capability("call", { name: "createTask", changes: creates }));
  assert.deepEqual(repeat.items, statuses(["already_present", "already_present"]));
  await write("editTask", [{ match: "North", value: "Northeast" }], ["ready"], ["verified"]);
  await write("childTask", [{ match: "Northeast", value: "Check map" }], ["ready"], ["verified"]);
  await write("deleteTask", [{ match: "South" }], ["ready"], ["verified"]);
  await write("editTask", [
    { match: "Duplicate", value: "Must stay" },
    { match: "East", value: "Southeast" },
    { match: "Fail save", value: "Unconfirmed" },
    { match: "Skip next", value: "Must skip" },
  ], ["ambiguous", "ready", "ready", "ready"], ["ambiguous", "verified", "uncertain", "not_run"]);
  const titles = ["Northeast", "Duplicate", "Duplicate", "Fail save", "Skip next", "Southeast", "West"];
  assert.deepEqual(await page.locator("article > .title").allTextContents(), titles);
  assert.deepEqual(await page.locator("article:has(> .title:text-is('Northeast')) li .title").allTextContents(), ["Check map"]);
  const read = result(await capability("call", { name: list.name, params: { limit: titles.length } }));
  assert.deepEqual(read.items, titles.map(title => ({ title })));
  assert.deepEqual(await effects(), [
    ["create", "East"], ["create", "West"], ["edit", "Northeast"], ["child", "Check map"],
    ["delete", "South"], ["edit", "Southeast"], ["edit", "Unconfirmed"],
  ]);
  assert.equal(publications, 1);
  assert.ifError(registryError);
  console.log("PASS pending definitions, independent page effects and Site API read-back");
} catch (error) {
  throw registryError ?? error;
} finally {
  await agent?.close();
  await fixture?.cleanup();
  if (receiver.listening) await new Promise(resolve => receiver.close(resolve));
}
