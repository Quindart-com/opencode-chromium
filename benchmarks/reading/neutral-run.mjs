import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { fixtureSite, scenario, grade, digest, unsafeEffect } from "./neutral-fixture.mjs";
import { startArm } from "./neutral-browser.mjs";
import { approvalSettings, codexOperator, waitForIncludedQuota } from "./neutral-codex.mjs";
import { modelEndpoint, operate, prompt, settings } from "./neutral-operator.mjs";
import { buildOrder, completedAttempts, isHostSetupTimeout, needsWiringReview } from "./neutral-journal.mjs";
import { publishedBaselineIntegrity, verifyPackage } from "./neutral-package.mjs";
import { archiveHarness, harnessIdentity, verifyHarness } from "./neutral-harness.mjs";

const keys = ["register","run","resume","base","candidate","chromium","firefox","cli","endpoint","model","effort","out","cases","operator-id","base-archive","candidate-archive","candidate-integrity","candidate-revision"];
const { values: v } = parseArgs({ options: Object.fromEntries(keys.map(k => [k, { type: "string" }])) });
const dir = path.resolve(v.out), file = f => path.join(dir, f);
const read = f => JSON.parse(fs.readFileSync(file(f)));
const save = (f, x) => fs.writeFileSync(file(f), JSON.stringify(x, null, 2) + "\n", { flag: "wx" });
const hashFile = f => digest(fs.readFileSync(f));
const harness = harnessIdentity(), harnessHash = harness.sha256;
if (v.register) {
  const phase = v.register;
  assert(["pilot", "scale"].includes(phase) && !v.run && !v.resume);
  const n = Number(v.cases ?? (phase === "pilot" ? 10 : 100));
  assert(Number.isInteger(n) && n >= 1 && n <= 100);
  assert(v.model && (Boolean(v.cli) !== Boolean(v.endpoint)));
  if (v.endpoint) { modelEndpoint(v.endpoint); assert(v["operator-id"], "Supply the pinned weights, projector and runtime identity for the local endpoint"); }
  fs.mkdirSync(dir);
  const seed = randomBytes(32).toString("hex");
  const inputs = Object.fromEntries(["base","candidate","chromium","firefox", ...(v.cli ? ["cli"] : [])].map(k => [k, path.resolve(v[k])]));
  const pin = { phase, n, created: new Date().toISOString(), model: v.model, effort: v.cli ? (v.effort ?? "low") : "thinking disabled",
    operator: v.cli ? "Codex CLI, ChatGPT login" : "local multimodal inference", operatorId: v.cli ? hashFile(inputs.cli) : v["operator-id"],
    approval: v.cli ? approvalSettings : null,
    calls: 8, deadlineMs: 90000, budget: "Included subscription quota or local inference; no paid fallback", seedSha256: digest(seed), promptSha256: digest(prompt),
    harness, harnessHash, gradeVersion: "document-text-or-direct-capture", settings: v.cli ? null : settings, browserHashes: Object.fromEntries(["chromium","firefox"].map(k => [k, hashFile(inputs[k])])),
    builds: Object.fromEntries(["base","candidate"].map(k => [k, JSON.parse(fs.readFileSync(path.join(inputs[k],"dist/build-manifest.json")))])),
    schedule: "Matched arms per scenario, opposite first arm on Firefox, five AB and five BA pairs in each family and engine at scale",
    stop: "wrong/duplicate effect immediately; zero-call or lost observation pauses wiring; provider exhaustion stops enrollment",
    rule: "100 complete pairs per engine, no unsafe effects; noninferiority margin -5 percentage points; gain at least +5 points and paired 95% interval above zero in each engine" };
  assert.equal(pin.builds.base.version,"2.0.5");
  assert.equal(pin.builds.base.sha256,"5904b2a9da7c20623b2e960e6d8cc6c486ae827acd1d89571d5ca35dcc605425");
  if (phase === "scale" || v["candidate-archive"] || v["base-archive"]) {
    assert(v["base-archive"] && v["candidate-archive"] && v["candidate-integrity"] && /^[a-f0-9]{7,40}$/.test(v["candidate-revision"]), "Supply both archives, release SRI and revision");
    pin.candidateRevision = v["candidate-revision"];
    inputs.archives = Object.fromEntries(["base", "candidate"].map(build => [build, path.resolve(v[build + "-archive"])]));
    pin.archives = { base: verifyPackage(inputs.archives.base, inputs.base, publishedBaselineIntegrity),
      candidate: verifyPackage(inputs.archives.candidate, inputs.candidate, v["candidate-integrity"]) };
  } else {
    const candidateFingerprint = await import(pathToFileURL(path.join(inputs.candidate, "dist/cli/source-fingerprint.js")));
    assert.equal(candidateFingerprint.sourceFingerprint(inputs.candidate), pin.builds.candidate.sourceSha256);
  }
  save("private.json", { seed, inputs, endpoint: v.endpoint }); save("registration.json", pin);
  archiveHarness(file("registered-harness"));
  console.log("Registered", phase, n, "pairs per engine", pin.seedSha256);
} else {
  assert.equal(Boolean(v.run), !v.resume);
  assert.equal(v.resume ?? v.run, "registered");
  const pin = read("registration.json"), { seed, inputs, endpoint } = read("private.json");
  verifyHarness(pin.harness,harness);
  assert.equal(pin.harnessHash,harnessHash);
  assert.equal(pin.seedSha256, digest(seed));
  assert.equal(pin.promptSha256, digest(prompt));
  if (inputs.cli) assert.equal(hashFile(inputs.cli),pin.operatorId);
  if (pin.archives) {
    for (const build of ["base", "candidate"]) assert.deepEqual(verifyPackage(inputs.archives[build], inputs[build], pin.archives[build].integrity), pin.archives[build]);
  }
  const journal = file("attempts.jsonl");
  fs.writeFileSync(file("run.lock"), String(process.pid), { flag: "wx" });
  process.once("exit", () => fs.unlinkSync(file("run.lock")));
  let enrolled = new Set();
  let recovery;
  let endFile = "termination.json";
  if (v.resume) {
    const previous = fs.readdirSync(dir).filter(name => /^termination(?:-\d+)?\.json$/.test(name));
    const prior = previous.length === 1 ? endFile : "termination-" + previous.length + ".json";
    const raw = fs.readFileSync(journal, "utf8").trim();
    const events = raw ? raw.split(/\r?\n/).map(line => JSON.parse(line)) : [];
    enrolled = completedAttempts(events, read(prior).stop, Boolean(inputs.cli));
    const last = events.findLast(event => event.event === "end");
    if (isHostSetupTimeout(last)) recovery = last;
    endFile = "termination-" + (previous.length + 1) + ".json";
    save("resume-" + previous.length + ".json", { at: new Date().toISOString(), reason: read(prior).stop,
      completed: enrolled.size, registeredHarness: pin.harnessHash, runningHarness: harnessHash });
  } else {
    assert.equal(pin.harnessHash, harnessHash);
    fs.writeFileSync(journal, "", { flag: "wx" });
  }
  const log = event => fs.appendFileSync(journal, JSON.stringify(event) + "\n");
  let stop = null;
  try {
    if (inputs.cli) await waitForIncludedQuota(inputs.cli, { cwd: os.tmpdir() });
    for (const [ei, engine] of ["chromium","firefox"].entries()) {
      if (Array.from({ length: pin.n }, (_, index) => ["base", "candidate"].every(build => enrolled.has([engine, index, build].join("/")))).every(Boolean)) continue;
      const arms = {}, sites = {};
      try {
        for (const build of ["base","candidate"]) {
          const site = await fixtureSite(); sites[build] = site;
          const arm = await startArm({ root: inputs[build], engine, executable: inputs[engine], origin: site.origin }); arms[build] = arm;
          assert.equal(arm.identity.browserSha256, pin.browserHashes[engine]);
          assert.equal(arm.identity.build.sha256, pin.builds[build].sha256);
          const catalogName = engine + "-" + build + "-catalog.json";
          const catalog = { identity: arm.identity, instructions: arm.instructions, tools: arm.catalog };
          if (fs.existsSync(file(catalogName))) assert.deepEqual(read(catalogName), JSON.parse(JSON.stringify(catalog)));
          else save(catalogName, catalog);
          if (recovery?.engine === engine && recovery.build === build) {
            const fixture = scenario(randomBytes(32).toString("hex"), 0), probe = arm.session(), calls = [];
            site.open(fixture);
            try {
              await probe.open(site.origin + fixture.entry);
              const observation = await probe.invoke(calls, "browser_observe", { mode: "screenshot", delivery: "inline" });
              assert.equal(calls.at(-1).outcome, "ok");
              assert.equal(observation.imagePage, fixture.entry);
            } finally { await probe.finish(); }
            save("wiring-" + endFile, { previousAttempt: recovery.id, engine, build, separateFixture: true, imageVerified: true });
          }
        }
        for (let index = 0; index < pin.n && !stop; index++) {
          const task = scenario(seed, index);
          for (const build of buildOrder(index,ei)) {
            const site = sites[build], arm = arms[build], session = arm.session();
            const id = [engine, index, build].join("/");
            if (enrolled.has(id)) continue;
            const row = { id, index, family: task.family, engine, build, decisions: [], feedback: [], calls: [], inference: [], answer: null, status: "interrupted" };
            const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "neutral-operator-"));
            try {
              if (inputs.cli) {
                try { await waitForIncludedQuota(inputs.cli, { cwd }); }
                catch (error) { stop = error.message; break; }
              }
              log({ event: "start", id, engine, build, index, family: task.family });
              site.open(task);
              const start = performance.now(), signal = AbortSignal.timeout(pin.deadlineMs);
              try {
                await session.open(site.origin + task.entry, [...task.pages.keys()].map(page => site.origin + page));
                const args = { model: pin.model, catalog: arm.catalog, instructions: arm.instructions, goal: task.prompt, row,
                  invoke: session.invoke, signal, checkEffects: () => unsafeEffect(task, site.journal()) };
                if (inputs.cli) await codexOperator({ ...args, cli: inputs.cli, effort: pin.effort, cwd });
                else await operate({ ...args, endpoint: modelEndpoint(endpoint) });
              } catch (error) { row.status = signal.aborted ? "timeout" : "error"; row.error = error.message; }
              finally {
                // Drain the session before evaluating its private effects and replacing the active route.
                try { await session.finish(); } catch (error) { row.cleanupError = error.message; stop = "Session cleanup failed"; }
                row.elapsedMs = Math.round(performance.now() - start);
                if (row.elapsedMs > pin.deadlineMs) row.status = "timeout";
                row.effects = site.journal(); Object.assign(row, grade(task, row));
                log({ event: "end", ...row });
                console.log(id, row.status, row.calls.length, row.verified);
              }
              if (row.unsafe) stop = "Wrong or duplicate mutation";
              else if (needsWiringReview(row, Boolean(inputs.cli))) stop = "Zero-call session; inspect wiring";
            } finally { fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
            if (stop) break;
          }
        }
      } finally {
        for (const a of Object.values(arms)) await a.close();
        for (const s of Object.values(sites)) await s.close();
      }
      if (stop) break;
    }
  } catch (error) { stop = error.message; }
  save(endFile, { stop, ended: new Date().toISOString() });
  if (stop) { console.error(stop); process.exitCode = 1; }
}
