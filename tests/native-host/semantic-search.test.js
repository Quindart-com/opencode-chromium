import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { deleteSemanticModel, handleSemanticHostMethod, rankPageUnits, semanticDataDir, setSemanticSettings } from "../../native-host/src/semantic-search.ts";

function withSemanticDirectory(run, { disableModel = false } = {}) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-browser-semantic-test-"));
    const overrides = { OPENCODE_BROWSER_SEMANTIC_DIR: dir };
    if (disableModel) overrides.OPENCODE_BROWSER_DISABLE_SEMANTIC_MODEL = "1";
    const previous = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
    Object.assign(process.env, overrides);
    try {
      await run(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  };
}

test("persists semantic settings in configured local directory", withSemanticDirectory((dir) => {
  const status = setSemanticSettings({ enabled: true, modelId: "qwen3-0.6b-retrieval" });

  assert.equal(semanticDataDir(), dir);
  assert.equal(status.settings.enabled, true);
  assert.equal(status.settings.version, 5);
  assert.equal(status.settings.strategy, "semantic");
  assert.equal(status.settings.modelId, "snowflake-arctic-embed-xs");
  assert.equal(status.settings.deepModelId, "qwen3-0.6b-retrieval");
  assert.equal(fs.existsSync(path.join(dir, "settings.json")), true);
}));

test("lexical page-unit ranking works without loading a model", withSemanticDirectory(async () => {
  setSemanticSettings({ enabled: false, modelId: "qwen3-0.6b-retrieval" });

  const result = await rankPageUnits({
    query: "delete repository danger zone",
    mode: "lexical",
    units: [
      { node_id: "node-1", kind: "button", text: "Save changes", interactive: true },
      { node_id: "node-2", kind: "button", text: "Delete this repository", headingPath: ["Danger Zone"], interactive: true },
    ],
  });

  assert.equal(result.model.used, false);
  assert.equal(result.results[0].node_id, "node-2");
}));

test("lexical ranking keeps tokenless and repeated-token queries stable", async () => {
  const units = [
    { node_id: "short", kind: "button", text: "x", interactive: true },
    { node_id: "unicode", kind: "button", text: "東京", interactive: true },
    { node_id: "repeat", kind: "button", text: "save save", interactive: true },
  ];
  for (const [query, expected] of [["x", "short"], ["東京", "unicode"], ["save save", "repeat"]]) {
    const result = await rankPageUnits({ query, mode: "lexical", units });
    assert.equal(result.results[0].node_id, expected);
  }
});

test("lexical search prefers the requested control action and requires textual evidence", async () => {
  const units = [
    { node_id: "on", text: "Enable activity notifications", interactive: true, inViewport: true },
    { node_id: "off-other", text: "Mute invoice notifications", interactive: true, inViewport: true },
    { node_id: "off", text: "Mute activity alerts", interactive: true, inViewport: true },
    { node_id: "archive", text: "Archive workspace", interactive: true, inViewport: true },
    { node_id: "restore", text: "Restore workspace", headingPath: ["Archived projects"], interactive: true },
  ];
  for (const [query, expected] of [["switch off activity notifications", "off"], ["reinstate the archived workspace", "restore"], ["enable activity notifications", "on"]]) {
    const ranking = await rankPageUnits({ query, mode: "lexical", units });
    assert.equal(ranking.results[0].node_id, expected);
  }
  const absent = await rankPageUnits({ query: "astronomical ephemeris", mode: "lexical", units });
  assert.deepEqual(absent.results, []);
});

test("semantic is the default ranking strategy while lexical remains explicit", withSemanticDirectory(async () => {
  setSemanticSettings({ enabled: true });
  const semantic = await rankPageUnits({
    query: "workspace members",
    units: [{ node_id: "node-1", text: "Workspace member permissions" }],
  });
  const lexical = await rankPageUnits({
    query: "workspace members",
    mode: "lexical",
    units: [{ node_id: "node-1", text: "Workspace member permissions" }],
  });

  assert.equal(semantic.searchStrategy, "semantic");
  assert.equal(semantic.degraded, true);
  assert.equal(lexical.searchStrategy, "lexical");
  assert.equal(lexical.model.used, false);
}, { disableModel: true }));

test("semantic host method returns model metadata", async () => {
  const result = await handleSemanticHostMethod("semantic.listModels", {});

  assert.equal(result.models.length, 4);
  const byId = Object.fromEntries(result.models.map((model) => [model.id, model]));
  assert.equal(result.models[0].id, "snowflake-arctic-embed-xs");
  assert.equal(result.models[0].dimensions, 384);
  assert.equal(result.models[1].id, "snowflake-arctic-embed-m");
  assert.equal(result.models[1].dimensions, 768);
  assert.equal(result.models[1].embedding.id, "Snowflake/snowflake-arctic-embed-m");
  const qwen = byId["qwen3-0.6b-retrieval"];
  assert.ok(qwen, "Qwen3 deep model must remain in the registry");
  assert.equal(qwen.role, "deep");
  assert.ok(qwen.embedding.id.includes("Qwen3-Embedding"));
  assert.ok(qwen.reranker.id.includes("Qwen3-Reranker"));
  assert.ok(result.models[0].embedding.id);
});

test("any adaptive model can be selected as the active retrieval model while deep stays fixed", withSemanticDirectory(async () => {
  const status = setSemanticSettings({ enabled: true, modelId: "snowflake-arctic-embed-m" });
  assert.equal(status.settings.modelId, "snowflake-arctic-embed-m");

  const ranked = await rankPageUnits({
    query: "workspace members",
    units: [{ node_id: "node-1", text: "Workspace member permissions" }],
  });
  assert.equal(ranked.model.id, "snowflake-arctic-embed-m");

  const rejected = setSemanticSettings({ enabled: true, modelId: "qwen3-0.6b-retrieval" });
  assert.equal(rejected.settings.modelId, "snowflake-arctic-embed-m");
}, { disableModel: true }));

test("legacy model settings migrate to Snowflake-default retrieval while retaining Qwen for deep search", withSemanticDirectory(() => {
  const status = setSemanticSettings({ enabled: true, modelId: "Xenova/bge-small-en-v1.5" });

  assert.equal(status.settings.modelId, "snowflake-arctic-embed-xs");
  assert.equal(status.settings.deepModelId, "qwen3-0.6b-retrieval");
  assert.equal(status.settings.strategy, "semantic");
  assert.equal(status.settings.enabled, true);
}));

test("model failure degrades to useful lexical results", withSemanticDirectory(async () => {
  setSemanticSettings({ enabled: true });
  const result = await rankPageUnits({
    query: "member access",
    mode: "auto",
    units: [
      { node_id: "node-1", text: "Billing details" },
      { node_id: "node-2", text: "Workspace member permission" },
      { node_id: "node-3", text: "Workspace settings" },
    ],
  });
  assert.equal(result.degraded, true);
  assert.equal(result.mode, "lexical");
  assert.equal(result.results[0].node_id, "node-2");
}, { disableModel: true }));

test("model preparation handles cache setup failure without an unhandled rejection", withSemanticDirectory((dir) => {
  fs.writeFileSync(path.join(dir, "models"), "blocks cache directory creation");
  const runtime = new URL("../../native-host/src/semantic-runtime.ts", import.meta.url);
  const result = spawnSync(process.execPath, ["-e", `
    import assert from "node:assert/strict";
    import { setImmediate } from "node:timers/promises";
    import { configureEmbeddingDiagnostics, loadState, prepareSemanticModelLocal } from ${JSON.stringify(runtime.href)};
    const unhandled = [];
    const observations = [];
    configureEmbeddingDiagnostics(sample => observations.push(sample));
    process.on("unhandledRejection", error => unhandled.push(error));
    await assert.rejects(prepareSemanticModelLocal("snowflake-arctic-embed-xs"), { code: "EEXIST" });
    await setImmediate();
    assert.equal(loadState.state, "error");
    assert.deepEqual(unhandled, []);
    assert.deepEqual(observations.map(sample => [sample.embedding_error, sample.embedding_reason]), [["load_failed", "cache"]]);
  `], { env: { ...process.env, AGENT_BROWSER_SEMANTIC_DIR: dir }, encoding: "utf8", timeout: 15000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
}));

test("delete semantic model removes cached embedding and reranker directories", withSemanticDirectory(async (dir) => {
  setSemanticSettings({ enabled: true, modelId: "qwen3-0.6b-retrieval" });
  const embeddingDir = path.join(dir, "models", "onnx-community", "Qwen3-Embedding-0.6B-ONNX");
  const rerankerDir = path.join(dir, "models", "onnx-community", "Qwen3-Reranker-0.6B-ONNX");
  fs.mkdirSync(embeddingDir, { recursive: true });
  fs.mkdirSync(rerankerDir, { recursive: true });
  fs.writeFileSync(path.join(embeddingDir, "marker"), "x");
  fs.writeFileSync(path.join(rerankerDir, "marker"), "x");

  const status = await deleteSemanticModel("qwen3-0.6b-retrieval");

  assert.equal(fs.existsSync(embeddingDir), false);
  assert.equal(fs.existsSync(rerankerDir), false);
  assert.equal(status.deleted.length, 2);
}));

test("semantic status and model listing never expose the raw cache path", withSemanticDirectory(async (dir) => {
  setSemanticSettings({ enabled: true, modelId: "snowflake-arctic-embed-xs" });

  const status = await handleSemanticHostMethod("semantic.status");
  assert.equal(status.cacheDir, undefined);
  assert.equal(status.cache?.kind, "local");

  const listing = await handleSemanticHostMethod("semantic.listModels");
  assert.equal(listing.cacheDir, undefined);
  assert.equal(listing.cache?.kind, "local");

  const diagnostics = await handleSemanticHostMethod("semantic.cacheDiagnostics");
  assert.equal(typeof diagnostics.cacheDir, "string");
  assert.equal(path.dirname(diagnostics.cacheDir), dir);
}));

function embeddingGemma() {
  return handleSemanticHostMethod("semantic.listModels", {}).then((result) => result.models.find((model) => model.id === "embeddinggemma-300m"));
}

test("EmbeddingGemma is an adaptive model that can never become the deep strategy", async () => {
  const gemma = await embeddingGemma();

  assert.ok(gemma, "EmbeddingGemma must appear in the model registry");
  assert.equal(gemma.role, "adaptive");
  assert.equal(gemma.id, "embeddinggemma-300m");
  assert.equal(gemma.embedding.id, "onnx-community/embeddinggemma-300m-ONNX");
  assert.notEqual(gemma.id, "qwen3-0.6b-retrieval");
});

test("EmbeddingGemma supports q4 and q8 only and rejects fp16", async () => {
  const gemma = await embeddingGemma();

  assert.deepEqual(gemma.supportedDtypes, ["q4", "q8"]);
  assert.equal(gemma.supportedDtypes.includes("fp16"), false);
  assert.equal(gemma.embedding.dtype, "q4");
});

test("EmbeddingGemma MRL dimensions are restricted and 256 is the default", async () => {
  const gemma = await embeddingGemma();

  assert.deepEqual(gemma.supportedDimensions, [128, 256, 512, 768]);
  assert.equal(gemma.defaultDimensions, 256);
  assert.equal(gemma.dimensions, 256);
  assert.equal(gemma.nativeDimensions, 768);
});

test("MRL truncation returns the requested length and re-normalizes", async () => {
  const { truncateAndRenormalize } = await import("../../native-host/src/semantic-search.ts");
  const vector = Array.from({ length: 768 }, (_, index) => (index % 2 === 0 ? 0.5 : -0.25));

  const truncated = truncateAndRenormalize(vector, 256);

  assert.equal(truncated.length, 256);
  const norm = Math.sqrt(truncated.reduce((sum, value) => sum + value * value, 0));
  assert.ok(Math.abs(norm - 1) < 1e-6, `expected unit norm, got ${norm}`);
  assert.deepEqual(truncateAndRenormalize(vector, 768).length, 768);
  assert.deepEqual(truncateAndRenormalize(vector, 2048).length, 768);
});

test("EmbeddingGemma uses distinct query and document prompts", async () => {
  const gemma = await embeddingGemma();

  assert.ok(gemma.embedding.queryPrefix.startsWith("task: search result"));
  assert.ok(gemma.embedding.documentPrefix.startsWith("title:"));
  assert.notEqual(gemma.embedding.queryPrefix, gemma.embedding.documentPrefix);
  assert.equal(gemma.embedding.promptVersion, "prompt-v1");
});

test("embedding profiles encode model, dtype, dimensions, and prompt version", async () => {
  const { embeddingProfileFor } = await import("../../native-host/src/semantic-search.ts");
  const gemma = await embeddingGemma();

  assert.equal(embeddingProfileFor(gemma), "embeddinggemma-300m:q4:d256:prompt-v1");
  const wide = { ...gemma, embedding: { ...gemma.embedding, dimensions: 768 } };
  assert.equal(embeddingProfileFor(wide), "embeddinggemma-300m:q4:d768:prompt-v1");
  const snowflake = await handleSemanticHostMethod("semantic.listModels", {}).then((result) => result.models[0]);
  assert.notEqual(embeddingProfileFor(snowflake), embeddingProfileFor(gemma));
});

test("embedding dimension settings validate against the active model and persist", withSemanticDirectory(async () => {
  const accepted = setSemanticSettings({ enabled: true, modelId: "embeddinggemma-300m", embeddingDims: 512 });
  assert.equal(accepted.settings.modelId, "embeddinggemma-300m");
  assert.equal(accepted.settings.embeddingDims, 512);

  const rejected = setSemanticSettings({ enabled: true, modelId: "embeddinggemma-300m", embeddingDims: 96 });
  assert.equal(rejected.settings.embeddingDims, 512, "invalid dimensions must be rejected while retaining the previous value");

  const status = await handleSemanticHostMethod("semantic.status", {});
  const gemma = status.models.find((model) => model.id === "embeddinggemma-300m");
  assert.equal(gemma.dimensions, 512, "status must report the configured effective dimensions");
}));
