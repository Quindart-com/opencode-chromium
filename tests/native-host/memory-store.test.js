import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach,test } from "bun:test";
import { createMemoryRoot,removeMemoryRoot } from "../fixtures/memory-root.js";
import { appendOverlap, chainLengthWeight, composeChainFor, correctChainStep, EmbedQueue, MemoryStore, mergeChains, negativeValue, negligibleThreshold, recencyWeight } from "../../native-host/src/memory/index.ts";

const openedStores = [];

afterEach(() => {
  for (const { root, store } of openedStores.splice(0)) {
    try { store.close(); } finally { removeMemoryRoot(root); }
  }
});

function fakeEmbedder() {
  return {
    embed: async (texts) => {
      const vectors = texts.map((text) => {
        // Deterministic pseudo-embedding: 16-dim unit-ish vectors, stable per string.
        let seed = 2166136261;
        for (let index = 0; index < text.length; index += 1) {
          seed = Math.imul(seed ^ text.charCodeAt(index), 16777619);
        }
        const values = new Float32Array(16);
        let hash = seed;
        for (let dim = 0; dim < 16; dim += 1) {
          hash = Math.imul(hash ^ (hash >>> 15), 2246822519);
          values[dim] = ((hash >>> 0) / 4294967295) * 2 - 1;
        }
        return Array.from(values);
      });
      return { model: "fixture", dims: 16, vectors };
    },
  };
}

function openMemory(embedder = null) {
  const root = createMemoryRoot();
  let queue = null;
  let store = null;
  if (embedder) {
    queue = new EmbedQueue({ embed: embedder.embed, onResults: null });
    queue.setQueryEmbedder(async (query) => (await embedder.embed([query])).vectors[0]);
  }
  store = new MemoryStore({ root, embedQueue: queue });
  if (queue) queue.onResults = (rows, model, dims) => store.applyEmbeddings(rows, model, dims);
  openedStores.push({ root, store });
  store.enable();
  return { root, store, queue };
}

test("enable initializes the store and capture accepts records", () => {
  const { store } = openMemory();
  assert.equal(store.status().enabled, true);
  const result = store.record({ success: true, capability: "browser.tab.create", hostname: "example.com", label: "Start" });
  assert.equal(result.accepted, true);
  const status = store.status();
  assert.equal(status.counts.signatures, 1);
  assert.equal(status.counts.confirmed_total, 1);
});

test("success never duplicates: same signature reinforces counters only", () => {
  const { store } = openMemory(fakeEmbedder());
  store.record({ success: true, capability: "browser.input.gesture", hostname: "stripe.com", label: "Pay" });
  store.record({ success: true, capability: "browser.input.gesture", hostname: "stripe.com", label: "Pay" });
  store.record({ success: true, capability: "browser.input.gesture", hostname: "stripe.com", label: "Pay" });
  const status = store.status();
  assert.equal(status.counts.signatures, 1);
  assert.equal(status.counts.confirmed_total, 3);
});

test("failures append negative lessons and dedupe by error code and step", () => {
  const { store } = openMemory(fakeEmbedder());
  store.record({ success: false, capability: "browser.cdp.execute", hostname: "accounts.google.com", label: "Login", errorCode: "timeout", stepIndex: 2 });
  store.record({ success: false, capability: "browser.cdp.execute", hostname: "accounts.google.com", label: "Login", errorCode: "timeout", stepIndex: 2 });
  store.record({ success: false, capability: "browser.cdp.execute", hostname: "accounts.google.com", label: "Login", errorCode: "rpc-32603", stepIndex: 2 });
  const status = store.status();
  assert.equal(status.counts.signatures, 1);
  assert.equal(status.counts.failed_total, 3);
  assert.equal(status.counts.failure_contexts, 2);
  const listed = store.list({ limit: 10 });
  assert.equal(listed.events[0].failed_count, 3);
});

test("query supports filters and bounded slices", () => {
  const { store } = openMemory();
  store.record({ success: true, capability: "browser.tab.create", hostname: "a.com", label: "A" });
  store.record({ success: true, capability: "browser.tab.claim", hostname: "b.com", label: "B" });
  const byCapability = store.query({ capability: "browser.tab.claim" });
  assert.equal(byCapability.events.length, 1);
  assert.equal(byCapability.events[0].hostname, "b.com");
  const byHostname = store.query({ hostname: "a.com" });
  assert.equal(byHostname.events.length, 1);
  assert.equal(store.query({ limit: 200 }).events.length, 2);
});

test("bug: labels never leak as signatures themselves", () => {
  const { store } = openMemory();
  store.record({ success: true, capability: "browser.input.gesture", hostname: "x.com", label: "a".repeat(200) + "sensitive-token" });
  const listed = store.list();
  assert.equal(listed.events[0].label.length <= 64, true);
  assert.equal(listed.events[0].signature.includes("sensitive-token"), false);
});

test("memory import and export are not exposed", () => {
  const { store } = openMemory();
  assert.equal(store.exportJson, undefined);
  assert.equal(store.importJson, undefined);
});

test("configure validates quota, purge days, and power user bounds", () => {
  const { store } = openMemory();
  store.configure({ purge_days: 3, power_user: true, quota_bytes: 256 * 1024 * 1024 });
  const status = store.status();
  assert.equal(status.purge_days, 3);
  assert.equal(status.power_user, true);
  assert.equal(status.quota_bytes, 256 * 1024 * 1024);
  assert.throws(() => store.configure({ quota_bytes: 11 * 1024 * 1024 * 1024 }));
  assert.throws(() => store.configure({ purge_days: 0 }));
});

test("hardDelete removes the database, its sidecars and migration backups", async () => {
  const { root, store } = openMemory();
  store.record({ success: true, capability: "browser.tab.create", hostname: "x.com" });
  store.writeMeta("schema_version", 3);
  store.close();
  const migrated = new MemoryStore({ root });
  assert.ok(fs.readdirSync(root).some(name => name.startsWith("memory.db.backup-")));
  fs.writeFileSync(path.join(root, "unrelated.txt"), "");
  assert.equal((await migrated.hardDelete()).deleted, true);
  assert.deepEqual(fs.readdirSync(root), ["unrelated.txt"]);
});

// Recorded action chains
function record(store, { success, capability, hostname, label, chainId = null, stepIndex = null, errorCode = null }) {
  return store.record({ success, capability, hostname, label, chainId, stepIndex, errorCode });
}

test("chain recording captures ordered steps and confirms counters", () => {
  const { store } = openMemory();
  store.ensureChain({ chainId: "chain-1", intent: "submit an order", sessionId: "s1" });
  record(store, { success: true, capability: "browser.tab.create", hostname: "shop.example", label: "Product", chainId: "chain-1", stepIndex: 0 });
  record(store, { success: true, capability: "browser.input.gesture", hostname: "checkout.example", label: "Pay", chainId: "chain-1", stepIndex: 1 });
  record(store, { success: false, capability: "browser.cdp.execute", hostname: "checkout.example", label: "Pay", errorCode: "timeout", chainId: "chain-1", stepIndex: 1 });
  const shown = store.chainShow("chain-1");
  assert.ok(shown.chain);
  assert.equal(shown.chain.steps.length, 2);
  assert.equal(shown.chain.confirmed_count, 2);
  assert.equal(shown.chain.failed_count, 1);
  const list = store.chainsList();
  assert.equal(list.chains.length, 1);
  assert.equal(list.chains[0].head, true);
});

test("appendOverlap merges shared boundaries", () => {
  const base = [
    { fingerprint: "a", position: 0 },
    { fingerprint: "b", position: 1 },
    { fingerprint: "c", position: 2 },
  ];
  const incoming = [
    { fingerprint: "b", position: 0 },
    { fingerprint: "c", position: 1 },
    { fingerprint: "d", position: 2 },
  ];
  const merged = appendOverlap(base, incoming);
  assert.deepEqual(merged.map((step) => step.fingerprint), ["a", "b", "c", "d"]);
});

test("mergeChains creates a superseding head and links lineage", () => {
  const { store } = openMemory();
  store.ensureChain({ chainId: "base", intent: "checkout", sessionId: "s1" });
  store.ensureChain({ chainId: "incoming", intent: "checkout", sessionId: "s2" });
  record(store, { success: true, capability: "browser.tab.create", hostname: "shop.example", label: "A", chainId: "base", stepIndex: 0 });
  record(store, { success: true, capability: "browser.input.gesture", hostname: "checkout.example", label: "B", chainId: "base", stepIndex: 1 });
  record(store, { success: true, capability: "browser.input.gesture", hostname: "checkout.example", label: "B", chainId: "incoming", stepIndex: 0 });
  record(store, { success: true, capability: "browser.session.finalize", hostname: "checkout.example", label: "C", chainId: "incoming", stepIndex: 1 });

  const merged = mergeChains(store, { baseFingerprint: "base", incomingFingerprint: "incoming", intent: "checkout" });
  assert.equal(merged.ok, true);
  assert.equal(merged.merged_of.length, 2);
  const head = store.chainShow(merged.fingerprint);
  assert.equal(head.chain.head, true);
  assert.equal(head.chain.merged_of.length, 2);
  assert.equal(store.chainShow("base").chain.head, false, "base is superseded");
  assert.equal(store.chainShow("incoming").chain.head, false, "incoming is superseded");
});

test("correction replaces a failed step and supersedes the chain", () => {
  const { store } = openMemory();
  store.ensureChain({ chainId: "chain-cor", intent: "login", sessionId: "s1" });
  record(store, { success: true, capability: "browser.tab.create", hostname: "login.example", label: "Open", chainId: "chain-cor", stepIndex: 0 });
  record(store, { success: false, capability: "browser.input.gesture", hostname: "login.example", label: "Submit", errorCode: "timeout", chainId: "chain-cor", stepIndex: 1 });
  const correctedWith = record(store, { success: true, capability: "browser.cdp.execute", hostname: "login.example", label: "Click submit" });

  const corrected = correctChainStep(store, { chainFingerprint: "chain-cor", position: 1, replacementSignatureFingerprint: correctedWith.fingerprint });
  assert.equal(corrected.ok, true);
  assert.equal(corrected.by, correctedWith.fingerprint);
  assert.equal(typeof corrected.replaced, "string");
  const head = store.chainShow(corrected.fingerprint);
  assert.equal(head.chain.head, true);
  const steps = head.chain.steps;
  assert.equal(steps[1].fingerprint, correctedWith.fingerprint);
  assert.equal(store.chainShow("chain-cor").chain.head, false, "failed chain is superseded");
});

test("composeChainFor builds a fresh chain from confirmed signature seeds", () => {
  const { store } = openMemory();
  const first = record(store, { success: true, capability: "browser.tab.create", hostname: "a.example", label: "One" });
  const second = record(store, { success: true, capability: "browser.input.gesture", hostname: "b.example", label: "Two" });
  const composed = composeChainFor(store, { intent: "flow", seedSignatures: [first.fingerprint, second.fingerprint] });
  assert.equal(composed.ok, true);
  assert.equal(composed.steps.length, 2);
  const again = composeChainFor(store, { intent: "flow", seedSignatures: [first.fingerprint, second.fingerprint] });
  assert.equal(again.existing, true, "composing the same chain is idempotent");
});

// Retention and quota
function recordFailure(store, { capability = "browser.cdp.execute", hostname = "x.com", label = "Act", errorCode = "timeout", stepIndex = null, daysAgo = 0, hitsAgo = null } = {}) {
  const now = Date.now();
  const occurred = new Date(now - daysAgo * 24 * 60 * 60 * 1000).toISOString();
  store.record({ success: false, capability, hostname, label, errorCode, stepIndex });
  if (daysAgo > 0 || hitsAgo != null) {
    const context = store.db.prepare("SELECT id, signature_id FROM failure_contexts ORDER BY id DESC LIMIT 1").get();
    if (!context) return; // eviction already reclaimed this lesson under quota pressure
    const hitAt = hitsAgo != null ? new Date(now - hitsAgo * 24 * 60 * 60 * 1000).toISOString() : null;
    store.db.prepare("UPDATE failure_contexts SET occurred_at = ?, last_hit_at = ? WHERE id = ?").run(occurred, hitAt, context.id);
  }
}

test("scoring function rewards long chains and penalizes age", () => {
  assert.equal(chainLengthWeight(0), 1 + Math.log2(1));
  assert.ok(chainLengthWeight(8) > chainLengthWeight(1), "longer negative chains are more valuable");
  assert.ok(recencyWeight(1, 7) > recencyWeight(6, 7), "recent lessons outrank stale ones");
  assert.ok(negativeValue({ chainLength: 5, ageDays: 1, purgeDays: 7 }) > negativeValue({ chainLength: 1, ageDays: 7, purgeDays: 7 }));
  assert.ok(negligibleThreshold(7) > 0);
});

test("aged negatives are removed; confirmed signatures keep only their stale contexts", () => {
  const { store } = openMemory();
  recordFailure(store, { hostname: "stale.example", label: "Old", errorCode: "timeout", daysAgo: 30 });
  store.record({ success: true, capability: "browser.tab.create", hostname: "kept.example", label: "Kept" });
  recordFailure(store, { hostname: "kept.example", label: "Kept", errorCode: "timeout", daysAgo: 30 });
  const before = store.status();
  assert.ok(before.counts.failure_contexts >= 2);
  store.prune({ days: 7 });
  const after = store.status();
  assert.equal(after.counts.failure_contexts, 0);
  assert.equal(after.counts.signatures, 1, "purely negative signature is dropped, confirmed one stays");
  assert.equal(after.counts.confirmed_total, 1);
  assert.equal(after.counts.failed_total, 0, "confirmed signature's failed counter recomputed from remaining contexts");
});

test("recently hit negative lessons survive the age purge", () => {
  const { store } = openMemory();
  recordFailure(store, { hostname: "hit.example", label: "Recently hit", errorCode: "timeout", daysAgo: 30, hitsAgo: 2 });
  store.prune({ days: 7 });
  assert.equal(store.status().counts.failure_contexts, 1);
});

test("size-based eviction removes lowest-value failures first and never confirmed actions", () => {
  const { store } = openMemory();
  // Deterministic pressure fixture: eviction frees space as contexts disappear, so confirmed inserts continue.
  let extraBytes = 0;
  store.bytesUsed = () => 1024 * 1024 + extraBytes + (store.db.prepare("SELECT COUNT(*) AS c FROM failure_contexts").get().c > 0 ? 32 * 1024 * 1024 : 0);
  store.writeMeta("quota_bytes", 1024 * 1024);
  for (let index = 0; index < 60; index += 1) {
    recordFailure(store, { hostname: `fail-${index}.example`, label: `Failure ${index}`, errorCode: "timeout", daysAgo: index % 3 });
  }
  for (let index = 0; index < 60; index += 1) {
    store.record({ success: true, capability: "browser.tab.create", hostname: `ok-${index}.example`, label: `Ok ${index}` });
  }
  const after = store.status();
  assert.equal(after.counts.failure_contexts, 0, "all negative lessons evicted before anything else");
  assert.ok(after.counts.signatures >= 60, "confirmed signatures are never auto-purged");
  const confirmed = store.db.prepare("SELECT COALESCE(SUM(confirmed_count),0) AS c FROM signatures").get().c;
  assert.ok(confirmed >= 60);
  // once only confirmed data remains and the store is still over quota, capture pauses
  extraBytes = 32 * 1024 * 1024;
  store.configure({ quota_bytes: 1024 * 1024 });
  assert.equal(store.status().health, "quota_reached");
});

test("prune records last run and returns counts", () => {
  const { store } = openMemory();
  recordFailure(store, { daysAgo: 30 });
  const result = store.prune({ days: 7 });
  assert.ok(result.removed >= 1);
  assert.equal(result.evicted >= 0, true);
  assert.ok(store.status().last_prune_at);
});
