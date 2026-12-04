import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import net from 'node:net';
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { executableCandidates,nativeMessagingDir } from '../src/cli/browsers.ts';
import { FirefoxBackend } from '../native-host/src/firefox/backend.ts';
import { verifyFirefoxDispatch } from './fixtures/firefox-dispatch.js';
import { verifyFirefoxPatternControls } from './fixtures/firefox-pattern-controls.js';

// This test owns a disposable browser/profile and a unique native-host registration.
// It cannot replace the installed host or connect to personal browser profiles.
const browser = ['librewolf', 'waterfox', 'zen'].find(name => process.argv.includes('--' + name)) ?? 'firefox';
const signedXpi = process.env.OPENCODE_FIREFOX_TEST_SIGNED_XPI;
if (signedXpi && (process.platform !== 'linux' || !path.isAbsolute(signedXpi))) throw Error('The signed XPI check requires Linux with an isolated home and an absolute archive path');
const executable = process.env.OPENCODE_FIREFOX_TEST_EXECUTABLE ?? executableCandidates(browser).find(fs.existsSync);
if (!executable) throw Error('Test browser executable missing');
const root = process.cwd();
const packageRoot = path.resolve(process.env.OPENCODE_FIREFOX_TEST_PACKAGE ?? root);
const dispatchOnly = process.argv.includes('--dispatch-only');
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-firefox-extension-'));
const profile = path.join(fixture, 'profile'); fs.mkdirSync(profile);
const patternTest = process.argv.includes('--patterns');
fs.writeFileSync(path.join(profile, 'user.js'), 'user_pref("browser.download.useDownloadDir",true);\nuser_pref("browser.download.dir",' + JSON.stringify(path.join(fixture, 'downloads')) + ');\nuser_pref("browser.download.folderList",2);\nuser_pref("browser.helperApps.neverAsk.saveToDisk","text/plain,application/octet-stream");\n');
// web-ext's temporary-add-on installer uses Firefox's separate developer RDP
// server. LibreWolf disables that by default; enable it only in this disposable
// QA profile, keeping its listener local. Production automation uses BiDi.
if (browser === 'librewolf') fs.writeFileSync(path.join(profile, 'librewolf.overrides.cfg'), 'pref("devtools.debugger.remote-enabled", true);\npref("devtools.chrome.enabled", true);\npref("devtools.debugger.force-local", true);\npref("devtools.debugger.prompt-connection", false);\n');
const popupOnly = process.argv.includes('--popup-only');
// A new Zen profile normally shows a browser-chrome introduction over the tab.
// This disposable profile represents a user who already finished that introduction.
if (browser === 'zen') fs.appendFileSync(path.join(profile, 'user.js'), 'user_pref("zen.welcome-screen.seen",true);\n');
const source = path.join(fixture, 'extension'); fs.cpSync(path.join(packageRoot, 'extension-firefox'), source, { recursive: true });
const host = signedXpi ? 'com.opencode.browser.plugin' : 'com.opencode.browser.test' + randomBytes(4).toString('hex');
const background = path.join(source, 'background.js');
fs.writeFileSync(background, fs.readFileSync(background, 'utf8').replaceAll('com.opencode.browser.plugin', host));
if (popupOnly || process.argv.includes('--visual')) {
  // Open the real action document from the disposable extension's own origin.
  fs.appendFileSync(background, '\nglobalThis.browser.tabs.create({url: globalThis.browser.runtime.getURL("popup.html")});\n');
}
// Firefox BiDi cannot navigate to extension pages. Open the real panel from the disposable add-on.
if (patternTest) fs.appendFileSync(background, '\nbrowser.runtime.onInstalled.addListener(() => browser.tabs.create({url:browser.runtime.getURL("popup.html")}));\n');
const registry = path.join(fixture, 'registry'); fs.mkdirSync(registry);
const runtimeDir = path.join(fixture, 'runtime');
const env = { ...process.env, OPENCODE_BROWSER_PROFILE_REGISTRY_DIR: registry, OPENCODE_BROWSER_RUNTIME_DIR: runtimeDir, OPENCODE_BROWSER_MEMORY_DIR: path.join(fixture, 'memory'), AGENT_BROWSER_PROVIDER_DIR: path.join(fixture, 'providers'), OPENCODE_BROWSER_SEMANTIC_DIR: path.join(fixture, 'models') };
const { MemoryStore } = await import(pathToFileURL(path.join(packageRoot, 'native-host/dist/memory/index.js')).href);
const fixtureMemory = new MemoryStore({ root: env.OPENCODE_BROWSER_MEMORY_DIR }); fixtureMemory.enable(); fixtureMemory.close();
if (browser === 'librewolf') {
  env.USERPROFILE = fixture; env.HOME = fixture;
  const overrides = path.join(fixture, '.librewolf'); fs.mkdirSync(overrides);
  fs.writeFileSync(path.join(overrides, 'librewolf.overrides.cfg'), fs.readFileSync(path.join(profile, 'librewolf.overrides.cfg'), 'utf8') + 'pref("librewolf.devHelpers", true);\n');
}
const launcher = path.join(fixture, process.platform === 'win32' ? 'native.cmd' : 'native.sh');
const variables = ['OPENCODE_BROWSER_PROFILE_REGISTRY_DIR', 'OPENCODE_BROWSER_RUNTIME_DIR', 'OPENCODE_BROWSER_MEMORY_DIR', 'AGENT_BROWSER_PROVIDER_DIR', 'OPENCODE_BROWSER_SEMANTIC_DIR'];
fs.writeFileSync(launcher, process.platform === 'win32' ? '@echo off\r\n' + variables.map(k => 'set "' + k + '=' + env[k] + '"').join('\r\n') + '\r\n"' + process.execPath + '" "' + path.join(packageRoot, 'native-host/dist/runtime.js') + '"\r\n' : '#!/bin/sh\n' + variables.map(k => 'export ' + k + '=' + JSON.stringify(env[k])).join('\n') + '\nexec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(packageRoot, 'native-host/dist/runtime.js')) + '\n', { mode: 0o700 });
const manifest = path.join(fixture, 'native.json');
fs.writeFileSync(manifest, JSON.stringify({ name: host, description: 'Disposable extension verification host', path: launcher, type: 'stdio', allowed_extensions: ['opencode-browser-plugin@quindart.com'] }));
let nativeKey, nativeFile, child, agent, profileId;
const denseRows = Array.from({ length: 500 }, (_, index) =>
  '<p>Item ' + index + ': ' + '配送 — réception — 🧪 '.repeat(14) + '</p>').join('');
const oversizedValue = '配送🧪'.repeat(150_000);
const server = http.createServer((req, res) => {
  if (req.url === '/read-fixture') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<title>Deep read fixture</title>' + denseRows + '<section id="deep">' +
      '<button id="read-action">Confirm delivery</button><p id="read-result">Awaiting confirmation</p>' +
      '<textarea aria-label="Delivery notes">' + oversizedValue + '</textarea></section>' + denseRows +
      '<script>document.getElementById("read-action").onclick = event => {' +
      'document.getElementById("read-result").textContent = event.isTrusted ? "Delivery confirmed" : "Synthetic confirmation";};</script>');
    return;
  }
  if (req.url === '/frame') { res.setHeader('Content-Type', 'text/html'); res.end('<p>Frame fixture</p><button id="frame-choice" onclick="document.querySelector(\'#frame-result\').textContent=event.isTrusted?\'Trusted frame\':\'Synthetic frame\'">Frame choose</button><input id="frame-name"><button id="frame-prompt" onclick="prompt(123)">Frame prompt</button><p id="frame-result">Ready</p><iframe src="/leaf"></iframe>'); return; }
  if (req.url === '/leaf') { res.setHeader('Content-Type', 'text/html'); res.end('<p>Nested frame fixture</p>'); return; }
  if (req.url === '/download') { res.setHeader('Content-Type', 'text/plain'); res.setHeader('Content-Disposition', 'attachment; filename="fixture.txt"'); res.end('owned fixture'); return; }
  res.setHeader('Content-Type', 'text/html');
  res.end(req.url === '/next' ? '<h1>Next page</h1>' : '<title>Extension parity fixture</title><button id="choose" onclick="document.querySelector(\'#result\').textContent=event.isTrusted?\'Trusted choice\':\'Synthetic choice\'">Choose blue</button><p id="result">Ready</p><input id="name" aria-label="Your name"><button id="dialog" onclick="alert(\'Owned fixture dialog\')">Open dialog</button><div id="drag" style="width:60px;height:60px;background:blue" onpointerdown="window.dragged=event.isTrusted" onpointerup="window.released=event.isTrusted"></div><a id="next" href="/next">Next</a><a id="download" href="/download">Download fixture</a><iframe src="/frame"></iframe><iframe src="http://127.0.0.1:' + frameServer.address().port + '/frame"></iframe>');
});
const frameServer = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(req.url === '/leaf' ? '<p>Nested frame fixture</p>' : '<p>Frame fixture</p><button id="frame-choice" onclick="document.querySelector(\'#frame-result\').textContent=event.isTrusted?\'Trusted frame\':\'Synthetic frame\'">Frame choose</button><input id="frame-name"><button id="frame-prompt" onclick="prompt(123)">Frame prompt</button><p id="frame-result">Ready</p><iframe src="/leaf"></iframe>'); });
await new Promise(resolve => frameServer.listen(0, '127.0.0.1', resolve));
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
const probe = net.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
let marionettePort;
if (patternTest) {
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); marionettePort = probe.address().port; await new Promise(resolve => probe.close(resolve));
  fs.appendFileSync(path.join(profile, 'user.js'), 'user_pref("marionette.port",' + marionettePort + ');\n');
}
const report = { browser, version: JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')).version, checks: [] };
try {
  if (process.platform === 'win32') {
    const candidateKey = 'HKCU\\Software\\Mozilla\\NativeMessagingHosts\\' + host;
    let exists = false; try { execFileSync('reg', ['query', candidateKey], { stdio: 'ignore' }); exists = true; } catch {}
    assert.equal(exists, false, 'Never overwrite an existing native host');
    execFileSync('reg', ['add', candidateKey, '/ve', '/t', 'REG_SZ', '/d', manifest, '/f'], { stdio: 'ignore', windowsHide: true });
    nativeKey = candidateKey;
  } else {
    env.HOME = fixture;
    env.XDG_CONFIG_HOME = path.join(fixture, '.config');
    const relative = path.relative(os.homedir(), nativeMessagingDir(browser) ?? nativeMessagingDir('firefox'));
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'The native manifest must be below the disposable home');
    const dir = path.join(fixture, relative); fs.mkdirSync(dir, { recursive: true });
    nativeFile = path.join(dir, host + '.json');
    if (signedXpi) {
      delete env['OPENCODE_BROWSER_' + browser.toUpperCase() + '_NATIVE_MESSAGING_DIR'];
      execFileSync(process.execPath, [path.join(packageRoot, 'dist/cli/native-host.js'), '--auto', '--browsers', browser, '--host-path', launcher], { env, encoding: 'utf8' });
      const installed = JSON.parse(fs.readFileSync(nativeFile, 'utf8'));
      assert.deepEqual(installed.allowed_extensions, ['opencode-browser-plugin@quindart.com']);
      assert.equal(installed.path, launcher);
    } else fs.copyFileSync(manifest, nativeFile);
  }
  const headless = !process.argv.includes('--visual') && !process.argv.includes('--wayland');
  const browserArgs = ['--no-remote', '--profile', profile, '--remote-debugging-port', String(port), ...(headless ? ['--headless'] : []), 'about:blank'];
  const webExtArgs = [path.join(root, 'node_modules/web-ext/bin/web-ext.js'), 'run', '--source-dir', source, '--firefox', executable, '--firefox-profile', profile, '--keep-profile-changes', '--no-reload', '--no-input', '--no-config-discovery', '--verbose', ...(headless ? ['--args=--headless'] : []), ...(patternTest ? ['--args=--marionette'] : []), ...(patternTest || popupOnly || process.argv.includes('--visual') ? ['--args=--remote-allow-system-access'] : []), '--args=--remote-debugging-port=' + port];
  child = spawn(signedXpi ? executable : process.execPath, signedXpi ? browserArgs : webExtArgs, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = ''; for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { logs = (logs + data).slice(0, 20000); });
  let registration;
  if (signedXpi) {
    const installer = new FirefoxBackend({ endpoint: 'ws://127.0.0.1:' + port + '/session' });
    try {
      for (let attempt = 0; ; attempt++) {
        try { await installer.connect(); break; }
        catch (error) {
          if (attempt >= 60 || child.exitCode !== null || !/connection unavailable/i.test(error.message)) throw error;
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      }
      const { extension } = await installer.send('webExtension.install', { extensionData: { type: 'archivePath', path: signedXpi }, 'moz:permanent': true });
      assert.equal(extension, 'opencode-browser-plugin@quindart.com');
      report.engineVersion = installer.browserVersion;
      report.checks.push('permanent install of signed Firefox add-on in a disposable profile');
    } finally { await installer.close(); }
  }
  for (let i = 0; i < 100; i++) { const file = fs.readdirSync(registry).find(f => f.endsWith('.json')); if (file) { registration = JSON.parse(fs.readFileSync(path.join(registry, file), 'utf8')); break; } if (child.exitCode !== null) throw Error('Test browser exited: ' + logs); await new Promise(resolve => setTimeout(resolve, 300)); }
  if (!registration) throw Error('Native extension connection did not register: ' + logs);
  profileId = registration.profileId;
  assert.equal(registration.extensionId, 'opencode-browser-plugin@quindart.com');
  Object.assign(report, { platform: process.platform, arch: process.arch, node: process.versions.node, browserVersion: registration.browserVersion, extensionVersion: registration.extensionVersion });
  report.checks.push('real extension and native messaging handshake');
  const configure = JSON.parse(execFileSync(process.execPath, [path.join(packageRoot, 'dist/cli/index.js'), 'firefox', 'configure', '--profile', profileId, '--port', String(port)], { env, encoding: 'utf8' }));
  assert.equal(configure.endpoint, 'ws://127.0.0.1:' + port + '/session');
  Object.assign(process.env, { OPENCODE_BROWSER_PROFILE_REGISTRY_DIR: registry });
  const { createBrowserAgent } = await import(pathToFileURL(path.join(packageRoot, 'dist/adapters/sdk/index.js')).href); agent = createBrowserAgent();
  const sessionId = 'firefox-extension-verification';
  async function call(name, args) { const result = await agent.call(name, { profile: profileId, sessionId, ...args }); if (!result.ok) throw Error(name + ': ' + JSON.stringify(result)); return result; }
  async function verifyClaims() {
    const { activeTabId: tabId } = await call('browser_session', { action: 'new-tab' });
    await call('browser_run', { tabId, memoryMode: 'off', steps: [{ action: 'navigate', url: origin }] });
    const neighborSession = 'firefox-claim-neighbor';
    const neighbor = await call('browser_session', { action: 'new-tab', sessionId: neighborSession });
    await call('browser_run', { sessionId: neighborSession, tabId: neighbor.activeTabId, memoryMode: 'off', steps: [{ action: 'navigate', url: origin }] });
    const borrower = 'firefox-tab-borrower';
    const discover = async () => (await call('browser_session', { action: 'open', scope: 'user', sessionId: borrower })).result.tabs;
    await call('browser_finalize', { keep: [{ tabId, status: 'handoff' }] });
    assert.ok(!(await discover()).some(tab => tab.id === tabId));
    await call('browser_finalize', {});
    assert.ok((await discover()).some(tab => tab.id === tabId));
    const request = await agent.call('browser_run', { profile: profileId, sessionId: borrower, tab: { mode: 'claim', tabId }, memoryMode: 'off', steps: [{ action: 'click', target: { selector: '#choose' } }] });
    assert.equal(request.status, 'approval_required', JSON.stringify(request));
    assert.equal(request.claimTarget.id, tabId);
    assert.ok(!(await discover()).some(tab => tab.id === neighbor.activeTabId));
    const approved = await agent.call('browser_run', { approvalToken: request.approvalToken });
    assert.equal(approved.ok, true, JSON.stringify(approved));
    const extraction = (sessionId, tabId) => call('browser_observe', { sessionId, tabId, mode: 'extract', target: { selector: '#result' } });
    assert.equal((await extraction(borrower, tabId)).result.text, 'Trusted choice');
    assert.equal((await extraction(neighborSession, neighbor.activeTabId)).result.text, 'Ready');
    await call('browser_session', { action: 'release-tab', sessionId: borrower, tabId });
    assert.ok((await discover()).some(tab => tab.id === tabId));
    await call('browser_finalize', { sessionId: neighborSession });
    report.checks.push('approved reclaim after handoff and finalization, isolated trusted click, and release');
  }
  async function verifyDeepRead(tabId) {
    await call('browser_run', {
      tabId, memoryMode: 'off', steps: [{ action: 'navigate', url: origin + '/read-fixture#deep' }],
    });
    if (process.argv.includes('--wayland')) {
      const display = new FirefoxBackend({ endpoint: 'ws://127.0.0.1:' + port + '/session' });
      try {
        await display.connect();
        const tree = await display.send('browsingContext.getTree', { maxDepth: 0 });
        const context = tree.contexts.find(entry => entry.url === origin + '/read-fixture#deep')?.context;
        assert.ok(context, 'the disposable deep-read tab is present');
        const geometry = async () => {
          const reply = await display.send('script.evaluate', { target: { context }, expression: 'JSON.stringify({width: innerWidth, height: innerHeight, visibility: document.visibilityState})', awaitPromise: false });
          return JSON.parse(reply.result.value);
        };
        report.backgroundViewport = await geometry();
        await display.send('browsingContext.activate', { context });
        for (let i = 0; i < 50; i++) {
          report.foregroundViewport = await geometry();
          if (report.foregroundViewport.width && report.foregroundViewport.height && report.foregroundViewport.visibility === 'visible') break;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        const { width, height, visibility } = report.foregroundViewport;
        assert.ok(width > 0 && height > 0 && visibility === 'visible', 'Wayland must present the test tab before reading: ' + JSON.stringify({ initial: report.backgroundViewport, presented: report.foregroundViewport }));
      } finally { await display.close(); }
    }
    const read = await call('browser_observe', { tabId, mode: 'read', detail: 'full' });
    const view = read.result.view;
    assert.match(view, /Awaiting confirmation/);
    const ref = view.match(/\[(\d+)\] button "Confirm delivery"/);
    assert.ok(ref, view);
    const confirmed = await call('browser_run', {
      tabId, memoryMode: 'off', steps: [{ action: 'click', target: { ref: Number(ref[1]) } }],
      postObserve: { mode: 'read' },
    });
    assert.match(confirmed.observation.view, /Delivery confirmed/);
    const unchanged = await call('browser_observe', { tabId, mode: 'read' });
    assert.match(unchanged.result.view, /no visible change/i);
    const inspected = await call('browser_observe', { tabId, mode: 'inspect', target: { selector: '#read-result' } });
    assert.match(JSON.stringify(inspected.result), /Delivery confirmed/);
    report.checks.push('deep viewport read and trusted ref click with oversized multilingual form text, followed by delta and inspection');
  }
  const verifyDispatch = tabId => verifyFirefoxDispatch(
    (name, args) => agent.call(name, { profile: profileId, sessionId, ...args }), tabId);
  if (dispatchOnly) {
    const tab = await call('browser_session', { action: 'new-tab' });
    report.dispatch = await verifyDispatch(tab.activeTabId);
    await call('browser_finalize', {});
  }
  else if (patternTest) await verifyFirefoxPatternControls({ port: marionettePort, runtimeDir, origin, report });
  else if (process.argv.includes('--claims-only')) await verifyClaims();
  else if (process.argv.includes('--read-only')) {
    const tab = await call('browser_session', { action: 'new-tab' });
    await verifyDeepRead(tab.activeTabId);
    const started = performance.now();
    await call('browser_finalize', {});
    report.finalizeMs = Math.round(performance.now() - started);
    report.checks.push('finalized the session after the verified read and click');
  }
  else if (!popupOnly) {
  const tab = await call('browser_session', { action: 'new-tab' }); const tabId = tab.activeTabId;
  await call('browser_run', { tabId, steps: [{ action: 'navigate', url: origin }, { action: 'click', target: { selector: '#choose' } }], postObserve: { mode: 'inspect', target: { selector: '#result' } } });
  const chosen = await call('browser_observe', { tabId, mode: 'inspect', target: { selector: '#result' } }); assert.match(JSON.stringify(chosen), /Trusted choice/); report.checks.push('navigation and trusted click through four tools');
  await call('browser_run', { tabId, steps: [{ id: 'choice', action: 'find', target: { query: 'Choose blue' } }, { action: 'click', target: { fromStep: 'choice' }, settle: { condition: 'contains', target: { selector: '#result' }, value: 'Trusted choice' } }] }); report.checks.push('find action and settle');
  await call('browser_run', { tabId, steps: [{ action: 'fill', target: { selector: '#name' }, value: 'Luna fixture' }, { action: 'press', target: { selector: '#name' }, key: 'End' }, { action: 'type', target: { selector: '#name' }, value: ' complete' }, { action: 'hover', target: { selector: '#choose' } }] }); report.checks.push('forms keyboard and hover');
  const shot = await call('browser_observe', { tabId, mode: 'screenshot', format: 'jpeg', quality: 45, delivery: 'artifact' }); assert.ok(shot); report.checks.push('screenshot through runtime');
  const captured = await call('browser_run', { tabId, memoryMode: 'off', steps: [{ action: 'capability', capability: 'visual.capture', input: { kind: 'both', clip: { x: 0, y: 0, width: 600, height: 400 } } }] });
  const baseline = captured.results[0].result.baseline;
  await call('browser_run', { tabId, steps: [{ action: 'fill', target: { selector: '#name' }, value: 'Diff fixture' }] });
  const diff = await call('browser_run', { tabId, memoryMode: 'off', steps: [{ action: 'capability', capability: 'visual.diff', input: { baseline } }] });
  assert.ok(diff.results[0].result.snapshot.counts.changed > 0); assert.ok(diff.results[0].result.pixels.changedPixels > 0); report.checks.push('session-scoped semantic and pixel diffs');
  const frames = await call('browser_run', { tabId, memoryMode: 'off', steps: [{ action: 'capability', capability: 'frames.list', input: { maxDepth: 3, maxFrames: 10 } }] });
  const frameId = frames.results[0].result.frames[0].frameId;
  assert.equal(typeof frameId, 'string', 'frame discovery must return an actionable frame ID');
  const inspectedFrame = await call('browser_run', { tabId, memoryMode: 'off', steps: [{ action: 'capability', capability: 'frames.inspect', input: { frameId } }] });
  assert.match(inspectedFrame.results[0].result.text, /Choose blue/); report.checks.push('bounded frame discovery and inspection');
  assert.equal(frames.results[0].result.frames.length, 5);
  for (const frame of frames.results[0].result.frames.filter(item => item.depth === 1)) {
    const inspected = await call('browser_run', { tabId, memoryMode: 'off', steps: [{ action: 'capability', capability: 'frames.inspect', input: { frameId: frame.frameId } }] });
    assert.match(inspected.results[0].result.text, /Frame fixture/);
  }
  for (const frame of frames.results[0].result.frames.filter(item => item.depth === 1)) {
    const frameId = frame.frameId;
    const found = await call('browser_observe', { mode: 'search', target: { frameId }, query: 'Frame choose', searchStrategy: 'lexical', detail: 'compact' });
    const button = found.result.results.find(item => item.selector === '#frame-choice'); assert.ok(button, JSON.stringify({ frame, result: found.result }));
    await call('browser_run', { memoryMode: 'off', steps: [{ action: 'click', target: { frameId, nodeId: button.node_id }, settle: { condition: 'contains', target: { frameId, selector: '#frame-result' }, value: 'Trusted frame' } }, { action: 'fill', target: { frameId, selector: '#frame-name' }, value: 'Frame input' }, { action: 'press', target: { frameId, selector: '#frame-name' }, key: 'End' }] });
    const extracted = await call('browser_observe', { mode: 'extract', target: { frameId, selector: '#frame-result' } });
    assert.equal(extracted.result.text, 'Trusted frame');
    const prompting = agent.call('browser_run', { profile: profileId, sessionId, tabId, memoryMode: 'off', steps: [{ action: 'click', target: { frameId, selector: '#frame-prompt' }, timeoutMs: 1500 }] });
    let opened = false;
    for (let i = 0; i < 40; i++) {
      const events = await call('browser_observe', { mode: 'events' });
      if (events.result.dialogs.open?.type === 'prompt') { opened = true; break; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(opened, true, 'Embedded native prompt is observable');
    await call('browser_run', { memoryMode: 'off', steps: [{ action: 'handleDialog', target: { frameId }, value: 'dismiss' }] });
    await prompting;
  }
  report.checks.push('high-level same-origin and cross-origin frame search, trusted clicks, settling, keyboard input, and prompt recovery');
  const bounded = await call('browser_run', { tabId, memoryMode: 'off', steps: [{ action: 'capability', capability: 'frames.list', input: { maxDepth: 0, maxFrames: 1 } }] });
  assert.equal(bounded.results[0].result.frames.length, 1); report.checks.push('nested and cross-origin frames across reconnects');
  const webmcp = await call('browser_run', { tabId, memoryMode: 'off', steps: [{ action: 'capability', capability: 'webmcp.discover', input: { limit: 3 } }] });
  assert.equal(webmcp.results[0].result.supported, false); report.checks.push('unavailable WebMCP reports its support accurately');
  await call('browser_session', { action: 'name', name: 'Extension parity' }); report.checks.push('custom session group name');
  await call('browser_run', { tabId, steps: [{ action: 'drag', path: [{ x: 20, y: 110 }, { x: 35, y: 125 }] }] }); report.checks.push('drag through runtime');
  await call('browser_run', { tabId, steps: [{ action: 'click', target: { selector: '#download' } }] });
  let downloads;
  for (let i = 0; i < 30; i++) {
    downloads = (await call('browser_observe', { tabId, mode: 'downloads' })).result;
    const unsupported = downloads.unsupported ?? [];
    if (unsupported.includes('downloads.started') || downloads.events.some(event => event.filename === 'fixture.txt' && (event.status === 'complete' || unsupported.includes('downloads.complete')))) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (downloads.unsupported?.includes('downloads.started')) {
    assert.equal(downloads.events.length, 0);
    report.checks.push('unsupported download lifecycle explicitly reported');
  } else {
    const started = downloads.events.find(event => event.filename === 'fixture.txt' && event.status === 'started');
    assert.ok(started, 'controlled-tab download start was captured');
    if (!downloads.unsupported?.includes('downloads.complete')) assert.ok(downloads.events.some(event => event.id === started.id && event.status === 'complete'), 'same download reaches completion');
    assert.ok(downloads.events.every(event => event.tabId === tabId && !/[\\/]/.test(event.filename ?? '')));
    report.checks.push('attributed download events through runtime');
  }
  await call('browser_run', { tabId, steps: [{ action: 'click', target: { selector: '#next' } }, { action: 'back' }], postObserve: { mode: 'inspect', target: { selector: '#choose' } } }); report.checks.push('history and navigation target renewal');
  const remembered = { tabId, steps: [{ action: 'hover', target: { selector: '#choose' } }, { action: 'click', target: { selector: '#choose' } }] };
  await call('browser_run', remembered);
  const replayed = await call('browser_run', remembered);
  assert.equal(replayed.status, 'memory_replay'); report.checks.push('local action memory replay through runtime');
  await call('browser_session', { action: 'configure', tabId, environment: { viewport: { width: 800, height: 600 } } }); await call('browser_session', { action: 'configure', tabId, environment: { reset: true } }); report.checks.push('viewport configuration and reset');
  await verifyDeepRead(tabId);
  report.dispatch = await verifyDispatch(tabId);
  const second = await call('browser_session', { action: 'new-tab', sessionId: 'firefox-second-session' });
  await call('browser_run', { sessionId: 'firefox-second-session', tabId: second.activeTabId, steps: [{ action: 'navigate', url: origin }] });
  const secondDownloads = await call('browser_observe', { sessionId: 'firefox-second-session', tabId: second.activeTabId, mode: 'downloads' });
  assert.equal(secondDownloads.result.events.length, 0); report.checks.push('download observations exclude another session');
  const finalized = await call('browser_finalize', {}); assert.equal(finalized.status, 'finalized'); report.checks.push('session finalization');
  await call('browser_observe', { sessionId: 'firefox-second-session', tabId: second.activeTabId, mode: 'inspect', target: { selector: '#choose' } });
  report.checks.push('another concurrent session survives finalization');
  await call('browser_finalize', { sessionId: 'firefox-second-session' });
  }
  if (process.argv.includes('--visual') || popupOnly) {
    const visual = new FirefoxBackend({ endpoint: 'ws://127.0.0.1:' + port + '/session' });
    await visual.connect();
    try {
      const command = async (method, params) => {
        try { return await visual.send(method, params); } catch (error) { throw Error(method + ': ' + error.message); }
      };
      const tree = await command('browsingContext.getTree', {});
      const context = tree.contexts.find(tab => tab.url.startsWith('moz-extension://') && new URL(tab.url).pathname === '/popup.html')?.context;
      assert.ok(context, 'the packaged action popup opened in the disposable Firefox profile');
      const evaluate = async (expression, target = context) => {
        const result = await command('script.evaluate', { target: { context: target }, expression, awaitPromise: true });
        if (result.type === 'exception') throw Error(result.exceptionDetails?.text ?? 'Popup evaluation failed');
        return result.result?.value;
      };
      assert.equal(await evaluate('browser.extension.isAllowedIncognitoAccess()'), false, 'The Firefox add-on must exclude private windows');
      report.checks.push('private-window access unavailable to the installed Firefox extension');
      const waitFor = async (expression, target = context) => {
        for (let attempt = 0; attempt < 90; attempt++) {
          if (await evaluate(expression, target)) return;
          await new Promise(resolve => setTimeout(resolve, 150));
        }
        throw Error('Firefox popup did not reach ' + expression);
      };
      const capture = async suffix => {
        const image = await evaluate('browser.tabs.getCurrent().then(tab => browser.tabs.captureTab(tab.id, {format:"png", rect:{x:0,y:0,width:document.body.clientWidth,height:document.querySelector("main").offsetHeight}}))');
        assert.match(image, /^data:image\/png;base64,/, 'Firefox returned a PNG from the actual action document');
        fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
        fs.writeFileSync(path.join(root, 'reports', 'popup-live-' + browser + '-' + suffix + '.png'), Buffer.from(image.split(',')[1], 'base64'));
      };
      const resize = async width => {
        await evaluate(`document.body.style.width = "${width}px"`);
        await waitFor(`document.querySelector("main").offsetWidth === ${width}`);
      };
      await waitFor('Boolean(document.querySelector(".bridge-strip"))');
      await resize(380);
      await capture('overview');
      await evaluate('document.getElementById("open-settings").click()');
      await waitFor('Boolean(document.getElementById("open-maintenance"))');
      await resize(320);
      await capture('settings-narrow');
      await evaluate('document.getElementById("open-maintenance").click()');
      await waitFor('Boolean(document.querySelector(\'[aria-labelledby="diagnostics-title"] [role="switch"]\'))');
      const permission = await evaluate('browser.permissions.contains({data_collection:["technicalAndInteraction"]})');
      const preference = await evaluate('browser.runtime.sendMessage({type:"GET_TELEMETRY_SETTINGS"}).then(result => result.result.enabled && !result.result.environmentDisabled)');
      const displayed = await evaluate('document.querySelector(\'[aria-labelledby="diagnostics-title"] [role="switch"]\').getAttribute("aria-checked")');
      assert.equal(displayed, String(Boolean(permission && preference)), 'Firefox displays the effective combination of runtime preference and real browser permission: ' + JSON.stringify({permission, preference}));
      await capture('maintenance');
      report.checks.push('real Firefox extension popup and native bridge at 380/320 px, with Firefox technical-data permission reflected in diagnostics');
      if (browser === 'firefox' && popupOnly) {
        // Change the disposable add-on's optional permission through Firefox's own visible settings.
        const manager = (await command('browsingContext.create', { type: 'tab' })).context;
        await command('browsingContext.navigate', { context: manager, url: 'about:addons', wait: 'complete' });
        const click = async selector => {
          const expression = `(() => {
            const find = root => root.querySelector(${JSON.stringify(selector)}) || Array.from(root.querySelectorAll("*"), el => el.shadowRoot).filter(Boolean).map(find).find(Boolean);
            const control = find(document);
            if (!control) return false;
            (control.shadowRoot?.querySelector("button") ?? control).click();
            return true;
          })()`;
          await waitFor(expression, manager);
        };
        await click("#category-extension");
        await click('addon-card[addon-id="opencode-browser-plugin@quindart.com"] .addon-name-link');
        await click('button[name="permissions"]');
        const toggle = 'moz-toggle[permission-key="technicalAndInteraction"]';
        const state = 'document.querySelector(\'[aria-labelledby="diagnostics-title"] [role="switch"]\')?.getAttribute("aria-checked")';
        await click(toggle);
        await waitFor('browser.permissions.contains({data_collection:["technicalAndInteraction"]})');
        await waitFor(state + ' === "true"');
        await click(toggle);
        await waitFor('browser.permissions.contains({data_collection:["technicalAndInteraction"]}).then(granted => !granted)');
        await waitFor(state + ' === "false"');
        await command('browsingContext.close', { context: manager });
        report.checks.push('granting and revoking technical data in Firefox Add-ons updates the open popup');
      }
      await visual.send('browsingContext.close', { context });
    } finally { await visual.close(); }
  }
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  const suite = dispatchOnly ? 'dispatch' : patternTest ? 'patterns' : popupOnly ? 'popup' : signedXpi ? 'signed-reading' : process.argv.includes('--claims-only') ? 'claims' : process.argv.includes('--read-only') ? 'reading' : 'extension';
  fs.writeFileSync(path.join(root, 'reports', `${browser}-${suite}-parity.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  agent?.close();
  if (child && child.exitCode === null) { if (process.platform === 'win32') { try { execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true }); } catch {} } else child.kill(); }
  if (nativeKey) { try { execFileSync('reg', ['delete', nativeKey, '/f'], { stdio: 'ignore', windowsHide: true }); } catch {} }
  if (nativeFile) fs.rmSync(nativeFile, { force: true });
  await new Promise(resolve => server.close(resolve));
  await new Promise(resolve => frameServer.close(resolve));
  assert.equal(path.dirname(path.resolve(fixture)), path.resolve(os.tmpdir()));
  try { fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 }); } catch { console.error('Owned temporary fixture cleanup pending:', fixture); }
}
