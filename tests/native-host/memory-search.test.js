import assert from "node:assert/strict";
import { test } from "bun:test";
import { createMemoryRoot,removeMemoryRoot } from "../fixtures/memory-root.js";
import { EmbedQueue, MemoryStore, SCHEMA_VERSION } from "../../native-host/src/memory/index.ts";
import { chainV2Fingerprint,recipeRecord,shortFingerprint } from "../../native-host/src/memory/recipe.ts";
import { sessionMemoryCommand } from "../../native-host/src/memory/session-commands.ts";
import { candidateRecipes } from "../../native-host/src/memory/store-query.ts";

// Token-overlap embedding: shared tokens give high cosine similarity and
// unrelated texts stay near-orthogonal, so threshold gating is meaningful.
function lexicalVectors(dims = 64) {
  const tokenVector = (token) => {
    let seed = 2166136261;
    for (let index = 0; index < token.length; index += 1) {
      seed ^= token.charCodeAt(index);
      seed = Math.imul(seed, 16777619);
    }
    const values = new Float32Array(dims);
    for (let dim = 0; dim < dims; dim += 1) {
      seed = Math.imul(seed ^ (seed >>> 13), 2654435761);
      values[dim] = ((seed >>> 0) / 4294967295) * 2 - 1;
    }
    const magnitude = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0)) || 1;
    return Array.from(values, (value) => value / magnitude);
  };
  const embed = async (texts) => {
    const vectors = texts.map((text) => {
      const acc = new Float32Array(dims);
      const tokens = String(text).toLowerCase().match(/[a-z0-9]+/g) ?? [];
      for (const token of tokens) {
        const vector = tokenVector(token);
        for (let dim = 0; dim < dims; dim += 1) acc[dim] += vector[dim];
      }
      const magnitude = Math.sqrt(acc.reduce((sum, value) => sum + value * value, 0)) || 1;
      return Array.from(acc, (value) => value / magnitude);
    });
    return { model: "fixture-lexical", dims, vectors, embeddingProfile: "fixture-lexical:q8:d64:prompt-v1" };
  };
  return { embed, query: async (query) => {
    const result = await embed([query]);
    return { vector: result.vectors[0], model: result.model, dims: result.dims, embeddingProfile: result.embeddingProfile };
  } };
}

function openMemory(root = createMemoryRoot()) {
  const { embed, query } = lexicalVectors();
  const queue = new EmbedQueue({ embed, onResults: null });
  queue.setQueryEmbedder(query);
  const store = new MemoryStore({ root, embedQueue: queue });
  queue.onResults = (rows, model, dims, embeddingProfile) => store.applyEmbeddings(rows, model, dims, embeddingProfile);
  store.enable();
  return { root, store, queue };
}

function seedV2Actions(store) {
  store.recordStep({ position: 0, action: "click", hostname: "checkout.stripe.com", target: { label: "Pay now", role: "button" }, success: true });
  store.recordStep({ position: 1, action: "fill", hostname: "checkout.stripe.com", target: { label: "Card number", role: "textbox" }, success: true });
  store.recordStep({ position: 2, action: "click", hostname: "old-broken-site.example", target: { label: "Dead end" }, success: false, errorCode: "timeout" });
}

test("session search filters recipes and uses each profile's action history", async () => {
  const { store, root, queue } = openMemory();
  try {
    const step = { action: "click", hostname: "fixture.test", target: { query: "Open menu" } };
    store.recordStep({ ...step, chainId: "work-run", position: 0, profileId: "work" });
    const work = store.finalizeChain({ chainId: "work-run", profileId: "work" });
    store.recordStep({ ...step, profileId: "personal", success: false });
    store.record({ capability: "browser.input.gesture", hostname: step.hostname, label: "Open menu" });
    await queue.flush();
    const search = (profile, kind) => sessionMemoryCommand(store, profile, "memory.search", {
      query: "fixture.test click Open menu", hostname: step.hostname, kind, includeLegacy: true,
    });
    assert.equal((await search("work", "chain")).results[0]?.id, work.chainId);
    assert.deepEqual((await search("personal", "chain")).results, []);
    assert.deepEqual((await search(null, "all")).results, []);
    const [workAction] = (await search("work", "action")).results;
    const [personalAction] = (await search("personal", "action")).results;
    assert.deepEqual([workAction.confirmed_count, workAction.failed_count, workAction.negative], [1, 0, false]);
    assert.deepEqual([personalAction.confirmed_count, personalAction.failed_count, personalAction.negative], [0, 1, true]);
  } finally { store.close(); removeMemoryRoot(root); }
});

test("scoped metadata query returns v2 actions and honors session and id filters", async () => {
  const { store, root } = openMemory();
  try {
    const hostname = "fixture.test";
    const step = (profileId, chainId, query, success = true) => store.recordStep({ profileId, chainId, success, hostname, action: "click", target: { query } });
    const shared = step("work", "fixture:1", "Open menu").actionId;
    step("work", "fixture:replay:2", "Open menu");
    step("work", "fixture:other:3", "Open another menu");
    step("personal", "fixture:1", "Open menu", false);
    step("personal", "fixture:4", "Personal menu");
    store.record({ capability: "browser.click", hostname, label: "Legacy menu" });
    const query = (profile, params) => sessionMemoryCommand(store, profile, "memory.query", params);
    const work = await query("work", { sessionId: "fixture", hostname, capability: "click", sinceId: shared, untilId: shared });
    assert.equal(work.events.length, 1);
    assert.deepEqual([work.events[0].label, work.events[0].confirmed_count, work.events[0].failed_count], ["Open menu", 2, 0]);
    assert.deepEqual((await query("work", { sessionId: "fixture" })).events.map(row => row.label), ["Open menu"]);
    assert.deepEqual((await query("personal", { limit: 1 })).events.map(row => row.label), ["Personal menu"]);
    assert.equal((await query("personal", { untilId: shared })).events[0].failed_count, 1);
    assert.deepEqual((await query(null, {})).events, []);
  } finally { store.close(); removeMemoryRoot(root); }
});

test("pruning detaches failures before SQLite reuses an action id", async () => {
  const { store, root, queue } = openMemory();
  try {
    const profileId = "work", hostname = "fixture.test", old = "2020-01-01T00:00:00.000Z";
    const record = (query, success) => store.recordStep({ hostname, profileId, action: "click", target: { query }, success }).actionId;
    const expired = record("Expired button", false);
    store.db.prepare("UPDATE memory_actions_v2 SET last_seen = ? WHERE id = ?").run(old, expired);
    store.prune();
    assert.equal(store.db.prepare("SELECT id FROM memory_actions_v2 WHERE id = ?").get(expired), null);
    assert.equal(record("Open menu", true), expired);
    const history = store.db.prepare("SELECT action_id FROM memory_usage_events WHERE event_type = 'action_recorded' AND success = 0").get();
    assert.equal(history.action_id, null);
    // Also ignore events already left behind by an older prune.
    store.usageEvent({ eventType: "action_recorded", actionId: expired, profileId, success: false });
    store.db.prepare("UPDATE memory_usage_events SET occurred_at = ? WHERE action_id = ? AND success = 0").run(old, expired);
    await queue.flush();
    const result = await store.search({ profileId, query: "fixture.test click Open menu", kind: "action" });
    assert.deepEqual(result.results.map(row => [row.confirmed_count, row.failed_count, row.negative]), [[1, 0, false]]);
    assert.equal(store.query({ profileId }).events[0].failed_count, 0);
    assert.equal(store.status({ profileIds: [profileId] }).counts.negative_actions_v2, 0);
  } finally { store.close(); removeMemoryRoot(root); }
});

test("v3 mixed-profile chains and v4 promoted copies are quarantined on upgrade", async () => {
  for (const version of [3, 4]) {
    const { store, root, queue } = openMemory();
    let upgraded;
    try {
      const hostname = "fixture.test", profileId = "work", now = new Date().toISOString();
      const steps = ["Work item", "Personal item", "Unknown item"].map(query => ({ action: "click", target: { query } }));
      const recipe = steps.map((step, position) => recipeRecord({ ...step, hostname, position }));
      // v3 wrote all three steps under one draft id but only attributed its finalized head.
      steps.forEach((step, position) => store.recordStep({
        ...step, hostname, chainId: "mixed:0", profileId: [profileId, "personal", null][position],
      }));
      const canonical = chainV2Fingerprint(recipe);
      const fingerprint = version === 3 ? canonical : `profile:${shortFingerprint(profileId)}:${canonical}`;
      const summary = "fixture.test click Work item click Personal item click Unknown item";
      const { lastInsertRowid } = store.db.prepare(`INSERT INTO memory_chains_v2
        (fingerprint, safe_summary, recipe_json, confirmed_count, first_seen, last_seen) VALUES (?, ?, ?, 1, ?, ?)`)
        .run(fingerprint, summary, JSON.stringify(recipe), now, now);
      store.profiles.attribute("chain", lastInsertRowid, profileId);
      store.usageEvent({ eventType: "chain_recorded", chainId: Number(lastInsertRowid), profileId, success: true });
      queue.push({ fingerprint: `v2:chain:${fingerprint}`, kind: "v2_chain", text: summary });
      await queue.flush();
      assert.ok(store.db.prepare("SELECT embedding FROM memory_chains_v2 WHERE fingerprint = ?").get(fingerprint).embedding);
      store.writeMeta("schema_version", version);
      store.close();
      upgraded = openMemory(root).store;
      assert.equal(upgraded.findRecipe({ profileId, hostname, steps }).match, null);
      assert.deepEqual(candidateRecipes(upgraded, { profileId, hostname, stepCount: steps.length }), []);
      for (const scope of [{ profileId }, {}]) {
        assert.deepEqual((await upgraded.search({ ...scope, query: summary, kind: "chain", hostname })).results, []);
      }
      assert.equal(upgraded.db.prepare("SELECT COUNT(*) AS n FROM memory_chains_v2 WHERE fingerprint = ?").get(fingerprint).n, 1);
    } finally { upgraded?.close(); store.close(); removeMemoryRoot(root); }
  }
});

test("v2 search returns ranked high-level results with confidence semantics", async () => {
  const { store, root } = openMemory();
  seedV2Actions(store);
  await store.embedQueue.flush();
  const result = await store.search({ query: "click pay now on the checkout", limit: 10 });

  assert.ok(result.results.length >= 1, `expected ranked results, got ${result.results.length}`);
  const first = result.results[0];
  assert.equal(typeof first.confidence, "number");
  assert.ok(["action_v2", "chain_v2"].includes(first.kind), `expected v2 kinds, got ${first.kind}`);
  const pay = result.results.find((item) => item.label === "Dead end");
  if (pay) assert.equal(pay.negative, true);
  const second = await store.search({ query: "click pay now on the checkout", limit: 10 });
  assert.deepEqual(result.results.map((item) => item.id), second.results.map((item) => item.id));
  store.close();
  removeMemoryRoot(root);
});

test("unrelated queries return no candidate instead of the least bad match", async () => {
  const { store, root } = openMemory();
  seedV2Actions(store);
  await store.embedQueue.flush();
  const result = await store.search({ query: "entirely unrelated quantum physics query about nothing here", limit: 5 });

  for (const item of result.results) {
    assert.ok(item.similarity >= result.threshold, `result below threshold leaked: ${item.similarity} < ${result.threshold}`);
  }
  store.close();
  removeMemoryRoot(root);
});

test("v2 chains record one step per high-level action and stay replayable", async () => {
  const { store, root } = openMemory();
  store.recordStep({ chainId: "chain-a", position: 0, action: "click", hostname: "checkout.stripe.com", target: { label: "Start checkout", role: "button" }, success: true });
  store.recordStep({ chainId: "chain-a", position: 1, action: "fill", hostname: "checkout.stripe.com", target: { label: "Card number", role: "textbox" }, success: true });
  const finalized = store.finalizeChain({ chainId: "chain-a", success: true });
  assert.ok(finalized.accepted);
  assert.equal(finalized.steps, 2);
  await store.embedQueue.flush();

  const result = await store.search({ query: "start checkout and fill card number", kind: "chain", limit: 5 });
  const chain = result.results.find((item) => item.kind === "chain_v2");
  assert.ok(chain, "chain_v2 result present");
  assert.ok(Array.isArray(chain.steps));
  assert.equal(chain.steps.length, 2);
  assert.equal(chain.steps[0].action, "click");
  assert.equal(chain.steps[1].requiresRuntimeValue, true, "fill steps require a runtime value");
  assert.equal(chain.steps[1].target_label, "Card number");
  store.close();
  removeMemoryRoot(root);
});

test("legacy v1 data is not served as replayable memory by default", async () => {
  const { store, root } = openMemory();
  store.record({ success: true, capability: "browser.tab.create", hostname: "checkout.stripe.com", label: "Start" });
  store.ensureChain({ chainId: "chain-legacy", intent: "legacy checkout" });
  store.record({ success: true, capability: "browser.input.gesture", hostname: "checkout.stripe.com", label: "Pay", chainId: "chain-legacy", stepIndex: 0 });
  await store.embedQueue.flush();

  const modern = await store.search({ query: "legacy checkout pay", kind: "chain", limit: 5 });
  assert.equal(modern.results.find((item) => item.kind === "chain"), undefined, "v1 chains must not surface as replayable");

  const legacy = await store.search({ query: "checkout stripe pay gesture tab", kind: "chain", limit: 5, includeLegacy: true });
  assert.ok(legacy.results.some((item) => item.kind === "chain"), "opt-in legacy view still works");
  store.close();
  removeMemoryRoot(root);
});

test("memory database reports the current additive schema version", async () => {
  const { store, root } = openMemory();
  const status = store.status();
  assert.equal(status.schema_version, SCHEMA_VERSION);
  assert.equal(status.legacy_v1_tagged, false);
  store.close();
  removeMemoryRoot(root);
});

test("search without embed queue degrades with the documented code", async () => {
  const root = createMemoryRoot();
  const store = new MemoryStore({ root });
  store.enable();
  store.recordStep({ position: 0, action: "click", hostname: "x.com", target: { label: "Go" }, success: true });
  const result = await store.search({ query: "anything" });
  assert.equal(result.results.length, 0);
  assert.equal(result.degraded, true);
  assert.equal(result.error, "memory_model_unavailable");
  store.close();
  removeMemoryRoot(root);
});

test("usage events replace the inflated hits counter", async () => {
  const { store, root } = openMemory();
  seedV2Actions(store);
  await store.embedQueue.flush();
  await store.search({ query: "click pay now on the checkout" });
  const usage = store.usageMetrics();
  assert.equal(usage.search_queries, 1);
  assert.equal(usage.matches_returned >= 0, true);
  assert.equal(usage.replay_attempts, 0);
  const status = store.status();
  assert.equal(typeof status.usage.replay_success_rate === "number" || status.usage.replay_success_rate === null, true);
  store.close();
  removeMemoryRoot(root);
});

test("typed values, full URLs, and paths never enter v2 recipes", async () => {
  const { store, root } = openMemory();
  const recorded = store.recordStep({
    chainId: "274b81aa-1234-5678-9abc-def012345678",
    position: 0,
    action: "fill",
    hostname: "example.com",
    target: { label: "user@example.test", selector: "#email[data-account='12345678901234567']", role: "textbox" },
    success: true,
  });
  assert.ok(recorded.accepted);
  const pending = store.db.prepare("SELECT safe_summary FROM memory_chains_v2").get();
  assert.equal(pending.safe_summary, "", "transient chain identifiers must never be persisted as summaries");
  const finalized = store.finalizeChain({ chainId: "274b81aa-1234-5678-9abc-def012345678", success: true });
  assert.ok(finalized.accepted);
  const summary = store.db.prepare("SELECT safe_summary, recipe_json FROM memory_chains_v2 WHERE id = ?").get(finalized.chainId);
  assert.doesNotMatch(summary.safe_summary, /user@example\.test/);
  assert.doesNotMatch(summary.safe_summary, /12345678901234567/);
  const action = store.db.prepare("SELECT recipe_json FROM memory_actions_v2 WHERE id = ?").get(recorded.actionId);
  const recipe = JSON.parse(action.recipe_json);
  assert.notEqual(recipe.target_label, "user@example.test");
  assert.equal(recipe.selector, null, "selector containing PII must be rejected");
  assert.equal(recipe.requiresRuntimeUrl, false);
  store.close();
  removeMemoryRoot(root);
});

test("navigate recipes bind only the live URL and stale embedding profiles are rebuilt", async () => {
  const { store, root } = openMemory();
  const recorded = store.recordStep({ chainId: "navigate-chain", position: 0, action: "navigate", hostname: "example.com", success: true });
  store.finalizeChain({ chainId: "navigate-chain", success: true });
  await store.embedQueue.flush();
  const recipe = JSON.parse(store.db.prepare("SELECT recipe_json FROM memory_actions_v2 WHERE id = ?").get(recorded.actionId).recipe_json);
  assert.equal(recipe.requiresRuntimeValue, false);
  assert.equal(recipe.requiresRuntimeUrl, true);

  const nextProfileEmbed = async (texts) => {
    const result = await lexicalVectors().embed(texts);
    return { ...result, embeddingProfile: "fixture-next:q8:d64:prompt-v1" };
  };
  const result = await store.reindex({ embed: nextProfileEmbed });
  assert.ok(result.v2_embedded >= 1);
  assert.equal(store.db.prepare("SELECT embedding_profile FROM memory_actions_v2 WHERE id = ?").get(recorded.actionId).embedding_profile, "fixture-next:q8:d64:prompt-v1");
  store.close();
  removeMemoryRoot(root);
});

test("embedding queue drops are counted once", () => {
  const root = createMemoryRoot();
  const queue = new EmbedQueue({ embed: async () => ({ vectors: [] }), capacity: 0 });
  const store = new MemoryStore({ root, embedQueue: queue });
  store.enable();
  store.recordStep({ action: "click", target: { label: "Go" } });
  assert.equal(Number(store.meta.embedding_queue_drops), 1);
  store.close();
  removeMemoryRoot(root);
});

test("canonical v2 chains reinforce duplicates and preserve correction lineage", () => {
  const { store, root } = openMemory();
  for (const chainId of ["first-run", "second-run"]) {
    store.recordStep({ chainId, position: 0, action: "click", hostname: "example.com", target: { label: "Start", role: "button" }, success: true });
    store.recordStep({ chainId, position: 1, action: "fill", hostname: "example.com", target: { label: "Name", role: "textbox" }, success: true });
  }
  const first = store.finalizeChain({ chainId: "first-run", success: true });
  const second = store.finalizeChain({ chainId: "second-run", success: true });
  assert.equal(first.chainId, second.chainId);
  assert.equal(store.status().counts.chains_v2, 1);
  assert.equal(store.db.prepare("SELECT confirmed_count FROM memory_chains_v2 WHERE id = ?").get(first.chainId).confirmed_count, 2);

  store.recordStep({ chainId: "corrected", position: 0, action: "click", hostname: "example.com", target: { label: "Start", role: "button" }, success: true });
  store.recordStep({ chainId: "corrected", position: 1, action: "click", hostname: "example.com", target: { label: "Continue", role: "button" }, success: true });
  const corrected = store.finalizeChain({ chainId: "corrected", success: true, supersedes: first.chainId });
  assert.equal(store.db.prepare("SELECT replaced_by FROM memory_chains_v2 WHERE id = ?").get(first.chainId).replaced_by, corrected.chainId);
  assert.equal(store.db.prepare("SELECT supersedes FROM memory_chains_v2 WHERE id = ?").get(corrected.chainId).supersedes, first.chainId);
  store.close();
  removeMemoryRoot(root);
});

test("replay lifecycle and v2 execution metrics exclude rejected candidates", () => {
  const { store, root } = openMemory();
  store.recordStep({ action: "click", hostname: "example.com", target: { label: "Go" }, success: true });
  store.recordStep({ action: "fill", hostname: "example.com", target: { label: "Name" }, success: false });
  store.usageEvent({ eventType: "replay_rejected", reason: "below_similarity" });
  store.usageEvent({ eventType: "replay_rejected", reason: "step_count_mismatch" });
  store.usageEvent({ eventType: "replay_rejected", reason: "below_similarity" });
  store.usageEvent({ eventType: "replay_started", chainId: 1 });
  store.usageEvent({ eventType: "replay_succeeded", chainId: 1, success: true, stepsReused: 2 });
  const status = store.status();
  assert.equal(status.counts.executions_v2, 2);
  assert.equal(status.counts.failed_executions_v2, 1);
  assert.equal(status.counts.negative_actions_v2, 1);
  assert.equal(status.usage.replay_attempts, 1);
  // A skipped replay is not an attempt: the success rate stays about replays
  // that actually ran.
  assert.equal(status.usage.replay_rejections, 3);
  assert.equal(status.usage.replay_fallbacks, 3);
  assert.deepEqual(status.usage.replay_rejections_by_reason, { below_similarity: 2, step_count_mismatch: 1 });
  assert.equal(status.usage.replay_success_rate, 100);
  assert.equal(status.usage.steps_reused, 2);
  store.close();
  removeMemoryRoot(root);
});

test("replay skip reasons keep reading after a reason vocabulary change", () => {
  const { store, root } = openMemory();
  // Rows written by 1.7.2 must stay visible in the breakdown.
  store.usageEvent({ eventType: "replay_rejected", reason: "below_confidence" });
  store.usageEvent({ eventType: "replay_rejected", reason: "recipe_mismatch" });
  store.usageEvent({ eventType: "replay_rejected", reason: null });
  assert.deepEqual(store.status().usage.replay_rejections_by_reason, {
    below_confidence: 1,
    recipe_mismatch: 1,
    unknown: 1,
  });
  assert.equal(store.status().usage.replay_rejections, 3);
  store.close();
  removeMemoryRoot(root);
});

test("same-host v2 fragments merge only across a two-step exact overlap", () => {
  const { store, root } = openMemory();
  const add = (chainId, labels) => {
    labels.forEach((label, position) => store.recordStep({ chainId, position, action: "click", hostname: "example.com", target: { label, role: "button" }, success: true }));
    return store.finalizeChain({ chainId, success: true });
  };
  const first = add("fragment-a", ["A", "B", "C"]);
  const second = add("fragment-b", ["B", "C", "D"]);
  const head = store.db.prepare("SELECT id, recipe_json, merged_of FROM memory_chains_v2 WHERE replaced_by IS NULL").get();
  assert.ok(head.id !== first.chainId || head.id !== second.chainId);
  assert.deepEqual(JSON.parse(head.recipe_json).map((step) => step.target_label), ["A", "B", "C", "D"]);
  const parents = JSON.parse(head.merged_of);
  assert.equal(parents.length, 2);
  assert.equal(parents[0], first.chainId);
  store.close();
  removeMemoryRoot(root);
});

test("embedding identity mismatch returns index_stale and reindexes before search", async () => {
  const root = createMemoryRoot();
  let profile = "fixture-old:q8:d64:prompt-v1";
  let model = "fixture-old";
  const base = lexicalVectors();
  const embed = async (texts) => ({ ...(await base.embed(texts)), model, embeddingProfile: profile });
  const queue = new EmbedQueue({ embed });
  queue.setQueryEmbedder(async (query) => {
    const result = await embed([query]);
    return { vector: result.vectors[0], model: result.model, dims: result.dims, embeddingProfile: result.embeddingProfile };
  });
  const store = new MemoryStore({ root, embedQueue: queue });
  queue.onResults = (rows, nextModel, dims, embeddingProfile) => store.applyEmbeddings(rows, nextModel, dims, embeddingProfile);
  store.enable();
  store.recordStep({ action: "click", hostname: "example.com", target: { label: "Go" }, success: true });
  await queue.flush();
  profile = "fixture-next:q8:d64:prompt-v1";
  model = "fixture-next";
  const stale = await store.search({ query: "click go" });
  assert.equal(stale.error, "index_stale");
  await queue.reindexPromise;
  const recovered = await store.search({ query: "click go" });
  assert.notEqual(recovered.error, "index_stale");
  assert.equal(store.meta.embedding_profile, profile);
  store.close();
  removeMemoryRoot(root);
});
