#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { chooseActions, nativeCandidates, planGoal } from "../benchmarks/browser/adapters.mjs";
import { schedule, viewport } from "../benchmarks/browser/catalog.mjs";
import { startLedger, verify } from "../benchmarks/browser/ledger.mjs";
import { createMeter, openStdio } from "../benchmarks/browser/transport.mjs";
import { profileRegistryDir, readProfileRegistrations } from "../dist/shared/profile-registry.js";
import { queryRuntimeActivity } from "../dist/control/update.js";
import { activateRelease, rollbackRelease } from "../dist/control/activation.js";
import { verifyOpenCodeConnection } from "./fixtures/installed-opencode.js";

const { values } = parseArgs({ options: {
  runtime: { type: "string" }, tarball: { type: "string" }, browser: { type: "string" }, profile: { type: "string" }, opencode: { type: "string", default: "opencode" },
  "mcp-only": { type: "boolean", default: false },
  "rollback-to": { type: "string" },
  "expect-legacy-claim-denial": { type: "boolean", default: false },
} });
if (!values.runtime || !values.tarball || !values.browser) {
  throw new Error("Usage: node scripts/verify-installed-profile.mjs --runtime DIR --tarball FILE --browser REGISTERED_BROWSER [--profile ID]");
}
const runtime = resolve(values.runtime), tarball = resolve(values.tarball);
const entry = join(runtime, "mcp.mjs");
const env = { ...process.env, OPENCODE_BROWSER_RUNTIME_DIR: runtime, OPENCODE_BROWSER_MEMORY: "0" };
const json = file => JSON.parse(readFileSync(file, "utf8"));
const member = name => execFileSync("tar", ["-xOzf", basename(tarball), "package/" + name], { cwd: dirname(tarball) });
const report = { browser: values.browser, connections: [] };
const fixtures = [];
let phase = "archive_identity", ledger;
try {
  const candidate = JSON.parse(member("package.json"));
  assert.equal(candidate.name, "opencode-chromium");
  report.candidate = candidate.version;
  report.integrity = "sha512-" + createHash("sha512").update(readFileSync(tarball)).digest("base64");
  phase = "installed_runtime";
  const manifest = json(join(runtime, "runtime.json"));
  const desired = manifest.desired ?? manifest;
  report.desired = desired.version;
  report.cli = JSON.parse(execFileSync(process.execPath, [join(desired.root, "dist/cli/index.js"), "version"], { env, encoding: "utf8", timeout: 15000, windowsHide: true })).version;
  const configuredRegistry = manifest.stateIsolation ? join(runtime, "state", manifest.channel, "profiles") : profileRegistryDir();
  env.AGENT_BROWSER_PROFILE_REGISTRY_DIR = configuredRegistry;
  const selected = readProfileRegistrations(configuredRegistry).filter(reg => reg.browserName?.toLowerCase() === values.browser.toLowerCase() && (!values.profile || reg.profileId === values.profile));
  phase = "profile_selection";
  assert.equal(selected.length, 1, selected.length ? "Several registrations match. Pass --profile with its exact ID." : "Connect the requested browser profile first.");
  const profile = selected[0];
  report.extension = profile.extensionVersion;
  if (values["expect-legacy-claim-denial"]) assert.equal(profile.extensionVersion, "2.0.5", "This compatibility case is for the 2.0.5 extension.");
  phase = "archive_matches_installed_runtime";
  assert.equal(report.cli, candidate.version);
  assert.equal(report.desired, candidate.version);
  report.activeWorker = await waitForWorker(configuredRegistry, profile.profileId, candidate.version);
  assert.equal(report.activeWorker, candidate.version);
  assert.ok(profile.extensionVersion, "The browser did not report its extension version.");
  assert.ok(member("dist/build-manifest.json").equals(readFileSync(join(desired.root, "dist/build-manifest.json"))), "Installed build manifest differs from the tested tarball.");
  if (profile.browserName === "Firefox") {
    phase = "firefox_remote_agent";
    const status = JSON.parse(execFileSync(process.execPath, [join(desired.root, "dist/cli/index.js"), "firefox", "status", "--profile", profile.profileId], { env, encoding: "utf8", timeout: 15000, windowsHide: true }));
    report.firefox = { configured: status.configured, reachable: status.reachable };
    assert.ok(status.configured && status.reachable);
  }
  if (!values["mcp-only"]) {
    phase = "installed_opencode";
    report.openCode = await verifyOpenCodeConnection(values.opencode, entry, env);
  }
  ledger = await startLedger();
  const rollback = values["rollback-to"];
  if (rollback) {
    phase = "verify_rollback_target";
    assert.ok(rollback !== candidate.version && manifest.fallback?.version === rollback, "Recorded fallback must match the requested version.");
  }
  for (let round = 0; round < 2; round++) await exercise(profile, round, candidate.version, round === 1 ? rollback : null);
  if (rollback) {
    phase = "fallback_worker";
    report.rollback.worker = await waitForWorker(configuredRegistry, profile.profileId, rollback);
    assert.equal(report.rollback.worker, rollback);
    await exercise(profile, 2, rollback);
    phase = "rollback_suppression";
    assert.equal(json(join(runtime, "runtime.json")).blockedAutomaticVersion, candidate.version);
    assert.equal(await activateRelease(runtime, { root: desired.root, version: candidate.version }), false);
    assert.equal(json(join(runtime, "runtime.json")).desired.version, rollback);
    report.rollback.suppressed = candidate.version;
  }
  phase = "final_ledgers";
  for (const { task, page } of fixtures) assert.deepEqual(verify(task, await page.read()).issues, []);
  report.ok = true;
} catch (error) {
  report.ok = false;
  const code = String(error.code ?? "");
  report.failure = { phase, code: /^(?:[A-Z0-9_]+|-\d+)$/.test(code) ? code : "ACCEPTANCE_FAILED" };
  if (phase === "profile_selection") report.failure.hint = "Connect the requested browser and pass --profile when multiple registrations match.";
  if (phase === "archive_matches_installed_runtime") report.failure.hint = "Select the installed candidate and reconnect the intended worker before running acceptance.";
  if (phase === "firefox_remote_agent") report.failure.hint = "Configure a loopback port with firefox configure and launch the selected test profile with --remote-debugging-port on that port.";
  process.exitCode = 1;
} finally {
  await ledger?.close();
  console.log(JSON.stringify(report, null, 2));
}

async function waitForWorker(registry, profileId, version) {
  const deadline = Date.now() + 45000;
  let observed = null;
  do {
    const profile = readProfileRegistrations(registry).find(reg => reg.profileId === profileId);
    if (profile) observed = (await queryRuntimeActivity(profile))?.nativeHostVersion ?? null;
    if (observed === version) break;
    await delay(500);
  } while (Date.now() < deadline);
  return observed;
}

async function exercise(profile, round, expectedServer, rollback) {
  const sessionId = "release-test-" + randomUUID();
  const result = { reconnect: round > 0, calls: [] };
  report.connections.push(result);
  const candidate = expectedServer === report.candidate;
  // The previous Firefox release predates the deep-read repair. Rehearse
  // fallback using a visible control that is also part of its public contract.
  const task = schedule({ seed: sessionId, suite: "smoke", round, client: 0 }).find(t => t.id === (candidate ? "invoice-late" : "invoice-first"));
  const page = ledger.register(task);
  const calls = [];
  const client = openStdio({ entry, args: ledger.origins.flatMap(origin => ["--allowed-origin", origin]), cwd: runtime, env, deadlineMs: 30000, meter: createMeter() });
  const call = async (stage, name, args, options = {}) => {
    phase = stage;
    const { result: reply, text } = await client.request(calls, stage, "tools/call", {
      name, arguments: { sessionId, ...(args.approvalToken ? {} : { profile: profile.profileId }), ...args },
    }, options);
    return reply.structuredContent ?? JSON.parse(text);
  };
  const session = (stage, args, options) => call(stage, "browser_session", args, options);
  const mutate = { mutating: true };
  let opened = false, finalized = false;
  try {
    phase = "handshake";
    const hello = await client.initialize(calls);
    result.server = hello.server?.version;
    assert.equal(result.server, expectedServer);
    const { result: catalog } = await client.request(calls, "catalog", "tools/list", {});
    assert.deepEqual(catalog.tools.map(tool => tool.name).sort(), ["browser_finalize", "browser_observe", "browser_run", "browser_session"]);
    async function openPage(url) {
      const created = await session("open_fixture_tab", { action: "new-tab" }, mutate);
      opened = true;
      const tabId = created.activeTabId;
      assert.ok(Number.isSafeInteger(tabId));
      await session("size_fixture", { action: "configure", tabId, environment: { viewport } }, mutate);
      await call("navigate_fixture", "browser_run", { tab: { mode: "current", tabId }, memoryMode: "off", steps: [{ action: "navigate", url, waitUntil: "load" }] }, mutate);
      return tabId;
    }
    const legacy = values["expect-legacy-claim-denial"];
    let tabId;
    if (candidate) {
      const claimPage = legacy ? ledger.register(null, "claim") : page;
      tabId = await openPage(claimPage.url);
      await session("release_fixture", { action: "release-tab", tabId }, mutate);
      const claimRequest = () => session("request_fixture_claim", { action: "claim-tab", tabId }, { allowApproval: true });
      if (legacy) {
        await assert.rejects(claimRequest, { code: "TAB_CLAIM_EXTENSION_UPDATE_REQUIRED" });
        assert.deepEqual((await claimPage.read()).events.filter(event => event.type === "effect"), []);
        result.existingTabClaim = "extension_update_required";
        tabId = await openPage(page.url);
      } else {
        const claim = await claimRequest();
        assert.equal(claim.status, "approval_required");
        assert.ok(claim.approvalToken && claim.claimTarget?.id === tabId && claim.claimTarget?.profileId === profile.profileId && claim.claimTarget?.url === page.url);
        await call("approve_fixture_claim", "browser_run", { approvalToken: claim.approvalToken }, { ...mutate, grantedApproval: true });
        await session("configure_fixture", { action: "configure", tabId, environment: { viewport } }, mutate);
        result.existingTabClaim = "approved";
      }
    } else {
      tabId = await openPage(page.url);
    }
    const tab = { mode: "current", tabId };
    const plan = planGoal(task.goal);
    let candidates;
    if (candidate) {
      const read = await call("read_offscreen", "browser_observe", { tabId, mode: "read", query: plan.entity.split(" ")[1], fullPage: true, limit: 12, maxChars: 20000 });
      candidates = nativeCandidates(read.result?.view);
    } else {
      const read = await call("search_visible", "browser_observe", { tabId, mode: "search", query: plan.entity, searchStrategy: "lexical", detail: "full", maxChars: 20000 });
      candidates = (read.result?.results ?? []).filter(item => item.interactive && item.node_id).map(item => ({
        target: { nodeId: item.node_id }, role: item.role ?? item.kind, label: item.label ?? item.name ?? item.text, disabled: item.disabled,
      }));
    }
    const steps = chooseActions(plan, candidates);
    if (rollback) {
      phase = "rollback_with_owned_tab";
      const changed = await rollbackRelease(runtime);
      assert.ok(changed.ok && changed.version === rollback);
      report.rollback = { from: expectedServer, to: changed.version };
    }
    await call("act_by_ref", "browser_run", { tab, memoryMode: "off", steps }, mutate);
    const confirmation = await call("confirm", "browser_observe", { tabId, ...(candidate ? { mode: "read", query: "recorded" } : { mode: "extract", target: { selector: "output" } }), maxChars: 20000 });
    assert.ok(JSON.stringify(confirmation.result).includes("Change recorded"));
    phase = "ledger";
    const outcome = verify(task, await page.read());
    assert.deepEqual(outcome.issues, []);
    assert.equal(outcome.effects.length, 1);
    result.verifiedEffects = outcome.effects.length;
    fixtures.push({ task, page, tabId });
    await session("hand_back", { action: "release-tab", tabId }, mutate);
    await call("finalize", "browser_finalize", {});
    finalized = true;
    const visible = await session("preserved_fixture", { action: "open", scope: "user" });
    assert.ok(fixtures.every(fixture => visible.result?.tabs?.some(item => item.id === fixture.tabId && item.url === fixture.page.url)));
    result.releasedTabPreserved = true;
  } finally {
    const failedAt = phase;
    if (opened && !finalized) {
      try { await call("cleanup", "browser_finalize", {}); }
      catch { result.cleanupFailed = true; }
    }
    phase = failedAt;
    await client.close();
    result.calls = calls.map(({ phase, outcome, code }) => ({ phase, outcome, code }));
  }
}
