import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { cpus, platform, arch, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const workerStarted = performance.now();
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const modelDir = join(root, "reports", "local-decision-models", "Snowflake", "snowflake-arctic-embed-xs", "d8c86521100d3556476a063fc2342036d45c106f");
const modelFiles = ["config.json", "tokenizer.json", "tokenizer_config.json", "onnx/model_quantized.onnx"];
const sessionOptions = { intraOpNumThreads: 4, interOpNumThreads: 1, executionMode: "sequential" };

for (const file of modelFiles) {
  assert(existsSync(join(modelDir, file)), `Missing local Snowflake model file: ${join(modelDir, file)}. Run scripts/benchmark-local-decisions.mjs --download first; this benchmark never downloads models.`);
}

const input = JSON.parse(await new Response(process.stdin).text());
const settingsDir = mkdtempSync(join(tmpdir(), "onejev-snowflake-settings-"));
process.env.AGENT_BROWSER_SEMANTIC_DIR = settingsDir;
delete process.env.OPENCODE_BROWSER_MODEL_CATALOG;
delete process.env.AGENT_BROWSER_DISABLE_SEMANTIC_MODEL;
delete process.env.OPENCODE_BROWSER_DISABLE_SEMANTIC_MODEL;

const backgroundRss = process.memoryUsage().rss;
const { rankPageUnitsLocal } = await import("../../native-host/src/semantic-ranking.ts");
const { embeddingPipelines, queryEmbeddingCache, documentEmbeddingCache } = await import("../../native-host/src/semantic-runtime.ts");
const runtime = await import("@huggingface/transformers");
runtime.env.allowRemoteModels = false;
runtime.env.allowLocalModels = true;
runtime.env.useFSCache = false;
const extractor = await runtime.pipeline("feature-extraction", modelDir, {
  dtype: "q8", device: "cpu", session_options: sessionOptions, local_files_only: true,
});
embeddingPipelines.set("snowflake-arctic-embed-xs", extractor);
const loadMs = performance.now() - workerStarted;
const loadedRss = process.memoryUsage().rss;

const fileBytes = modelFiles.reduce((sum, file) => sum + statSync(join(modelDir, file)).size, 0);
const clearCaches = () => {
  queryEmbeddingCache.clear();
  documentEmbeddingCache.clear();
};

// Warmup: the first ONNX session run pays provider initialization costs.
const warmupUnits = [
  { node_id: "w1", role: "button", kind: "button", name: "Open account details", interactive: true, inViewport: true },
  { node_id: "w2", role: "button", kind: "button", name: "Reset preferences", interactive: true, inViewport: true },
];
clearCaches();
const firstStarted = performance.now();
await rankPageUnitsLocal({ query: "Open account details", units: warmupUnits, maxResults: 2, mode: "semantic" });
const firstInferenceMs = performance.now() - firstStarted;
clearCaches();

function rankedSummary(result) {
  return {
    results: result.results.map((unit) => ({
      id: unit.node_id ?? unit.nodeId,
      score: unit.score,
      lexical: unit.scores?.lexical ?? null,
      embedding: unit.scores?.embedding ?? null,
    })),
    model: result.model,
    cache: result.cache,
    degraded: result.degraded === true,
    degradationReason: result.degradationReason ?? null,
  };
}

async function rank(query, units, mode, maxResults) {
  const started = performance.now();
  const result = await rankPageUnitsLocal({ query, units, maxResults, mode });
  const ms = performance.now() - started;
  return { ms, ...rankedSummary(result) };
}

const pageResults = {};
for (const page of input.pages) {
  const pageUnitById = new Map(page.units.map((unit) => [unit.node_id, unit]));
  const taskEntries = new Map();
  for (const task of page.tasks) {
    const slateUnits = task.slate.map((id) => {
      const unit = pageUnitById.get(id);
      assert(unit, `Unknown slate unit ${id} on page ${page.id} for task ${task.id}`);
      return unit;
    });
    const entry = { task, slateUnits };
    taskEntries.set(task.id, entry);
    // Phase 1: head-to-head slate, cold caches; reversed order is a determinism check.
    clearCaches();
    const slate = await rank(task.query, slateUnits, "semantic", slateUnits.length);
    clearCaches();
    const slateReversed = await rank(task.query, slateUnits.slice().reverse(), "semantic", slateUnits.length);
    const lexicalSlate = await rank(task.query, slateUnits, "lexical", slateUnits.length);
    Object.assign(entry, {
      slate: { ...slate, ranked: slate.results.map((row) => row.id) },
      slateReversed: { ...slateReversed, ranked: slateReversed.results.map((row) => row.id) },
      lexicalSlate: { ...lexicalSlate, ranked: lexicalSlate.results.map((row) => row.id) },
    });
  }

  // Phase 2: full-page retrieval. Index the page once (cold), then keep the document
  // embedding cache warm while each task's query embedding stays fresh.
  clearCaches();
  const coldStarted = performance.now();
  await rankPageUnitsLocal({ query: "Open page overview", units: page.units, maxResults: 16, mode: "semantic" });
  const coldIndexMs = performance.now() - coldStarted;
  for (const task of page.tasks) {
    const entry = taskEntries.get(task.id);
    queryEmbeddingCache.clear();
    const full = await rank(task.query, page.units, "semantic", 16);
    const lexical = await rank(task.query, page.units, "lexical", 16);
    Object.assign(entry, {
      full: { ...full, ranked: full.results.map((row) => row.id) },
      lexical: { ...lexical, ranked: lexical.results.map((row) => row.id) },
    });
  }
  pageResults[page.id] = {
    coldIndexMs,
    tasks: Object.fromEntries([...taskEntries.entries()].map(([id, entry]) => [id, {
      slate: entry.slate,
      slateReversed: entry.slateReversed,
      lexicalSlate: entry.lexicalSlate,
      full: entry.full,
      lexical: entry.lexical,
    }])),
  };
}

const afterInferenceRss = process.memoryUsage().rss;
const peakRssKiB = process.resourceUsage().maxRSS;
rmSync(settingsDir, { recursive: true, force: true });
console.log(JSON.stringify({
  environment: {
    os: platform(), arch: arch(), cpu: cpus()[0]?.model, logicalCpus: cpus().length,
    node: process.version, runtimeVersion: runtime.env.version, session_options: sessionOptions,
  },
  model: { id: "snowflake-arctic-embed-xs", path: modelDir, fileBytes, dtype: "q8", dimensions: 384, parameters: "22.6M" },
  loadMs,
  firstInferenceMs,
  backgroundRss,
  loadedRss,
  afterInferenceRss,
  peakRssKiB,
  pages: pageResults,
}));
