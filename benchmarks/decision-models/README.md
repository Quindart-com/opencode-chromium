# OneJev1.6-0.8B vs Snowflake Arctic Embed XS — text + screenshot decision benchmark

Compares the full multimodal **OmniJev/OneJev1.6-0.8B** checkpoint (BF16 Transformers, vision tower included) with the embedded Snowflake Arctic Embed XS + lexical page ranker. It covers:

- **48 complex-page text tasks** across four dense synthetic pages, using the same corpus as the earlier text-only trial.
- **16 screenshot tasks** on a high-contrast visual workspace page (toolbar icon/color recognition, spatial position, status symbols, bar-chart comparison, visual no-match) using production-sized 326×339 JPEGs.

Run `node benchmarks/decision-models/render-report.mjs` to generate the visual report at the git-ignored `reports/onejev-vs-snowflake/report.html` (self-contained; screenshots, prepared model inputs and charts are embedded). Raw run data is also written to that git-ignored directory.

## Results

### Complex-page text suite (48 tasks, 40 answerable, 8 no-match)

| Method | Correct / 48 | Answerable / 40 | No-match / 8 | Wrong picks | p50 | p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Snowflake · slate | 31 (64.6%) | 31 (77.5%) | 0 (0%) | 17 | 14.9 ms | 20.9 ms |
| OneJev · slate (text only) | 41 (85.4%) | 37 (92.5%) | 4 (50%) | 7 | 753 ms | 890 ms |
| OneJev + screenshot · slate | 41 (85.4%) | 37 (92.5%) | 4 (50%) | 7 | 1114 ms | 1248 ms |
| Snowflake · full page | 31 (64.6%) | 31 (77.5%) | 0 (0%) | 17 | 3.2 ms | 20.1 ms |
| Snowflake → OneJev (top 16 rerank) | 42 (87.5%) | 38 (95.0%) | 4 (50%) | 6 | 1085 ms | 1352 ms |
| Lexical · full page | 29 (60.4%) | 29 (72.5%) | 0 (0%) | 18 | 1.0 ms | 1.3 ms |
| Lexical → OneJev (top 16 rerank) | 40 (83.3%) | 36 (90.0%) | 4 (50%) | 7 | 986 ms | 1250 ms |

### Screenshot suite (16 tasks, 15 answerable, 1 no-match)

| Method | Correct / 16 | Answerable / 15 | No-match / 1 | Wrong picks | Abstained | p50 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Snowflake · slate (text only) | 3 (18.8%) | 3 (20.0%) | 0 (0%) | 13 | 0 | 8.6 ms |
| OneJev · text only | 3 (18.8%) | 3 (20.0%) | 0 (0%) | 9 | 4 | 551 ms |
| **OneJev + screenshot** | **11 (68.8%)** | **11 (73.3%)** | 0 (0%) | 5 | 0 | 888 ms |

### Key points

- **Text score stays higher:** 41/48 (85.4%) vs Snowflake 31/48 (64.6%), +20.8 percentage points. This matches the earlier text-only int8 ONNX export's 41/48 text score; the full checkpoint additionally improves the full-page rerank pipeline from 40/48 to **42/48** (38/40 answerable, 95%).
- **Vision is real and clear:** on the screenshot suite the same candidate slate goes from 3/16 text-only OneJev and 3/16 Snowflake to **11/16 with the screenshot** (+50 pp over both). Toolbar colors 4/5, icon-only tasks 2/2, status cards 4/4, tallest bar 1/3; relative chart comparisons, the rightmost-position task, the blue mail button, and the visual no-match task still fail.
- **Adding a screenshot does not hurt complex-page text accuracy:** the complex-suite image arm matches the text arm on correctness (41/48), changing only the order within two already-accepted ranking answers; image latency rises from 753 ms to 1114 ms p50.
- **Cost:** full checkpoint is **1646.1 MiB** on disk (weights 1627.0 MiB) vs 22.59 MiB Snowflake — 72.9× larger. Load is 1.95 s (plus 4.56 s imports); working set is 2127 MiB after load, 3053 MiB after inference, 3336 MiB peak.
- **Order sensitivity:** OneJev changed 4/48 text-slate decisions on reversed candidate order (91.7% consistent); Snowflake was 48/48 consistent.
- **Confidence:** at text threshold 0.4, OneJev reaches 42/48 with 6 wrong selections and 5 abstentions; at 0.8, 33/48 with 2 wrong selections. The image arm produces lower-confidence visual choices; an 0.8 threshold removes all wrong selections on the text suite but leaves only 21/40 answerable. A visual no-match failure (chose the amber lock instead of abstaining) shows confidence alone is not a safe visual abstention gate.

### Optimized local worker (`native-host/src/decisions/onejev_worker.py`)

The shippable worker for the local provider cuts request latency while preserving every decision above:

| Arm | Baseline BF16 worker | Optimized worker | Change |
| --- | ---: | ---: | ---: |
| OneJev · text slate p50 / p95 | 753 / 890 ms | 481 / 649 ms | −36% / −27% |
| OneJev + screenshot · complex p50 / p95 | 1114 / 1248 ms | 662 / 912 ms | −41% / −27% |
| Snowflake → OneJev pipeline p50 / p95 | 1085 / 1352 ms | 693 / 935 ms | −36% / −31% |
| Visual suite · OneJev text-only p50 | 551 ms | 760 ms | +38% (ambiguous prompts hit exact fallback) |
| Visual suite · OneJev + screenshot p50 | 888 ms | 517 ms | −42% |

All 224 text-arm decisions and all visual-suite decisions are unchanged (41/48 text slate, 42/48 Snowflake → OneJev, 11/16 screenshot suite). Exact recomputes ran for 21 of 272 jobs (7.7%), which is why flat/ambiguous text-only visual prompts can be slower than baseline; screenshots are served from the vision-feature cache (59 hits / 6 misses) and confident or normal page requests avoid the FP32 fallback.

Optimizations: last-token hidden state with answer-slot-only output projection (skips the 248,320-token lm_head over all positions), optimized BF16 chunked gated-delta-rule with FP32 inverse solve and chunk-first 3-D batched matmuls, pre-sliced slot weights, per-screenshot vision-feature/expanded-token cache, and automatic exact FP32 recompute when the top-two probability margin is under 0.06 (or near an acceptance cutoff). Run it with:

```bash
ONEJEV_WORKER=native-host/src/decisions/onejev_worker.py ONEJEV_THREADS=16 \
  ONEJEV_BENCH_OUT=reports/onejev-vs-snowflake/results-optimized.json \
  node benchmarks/decision-models/run.mjs
```

`reports/onejev-vs-snowflake/results-baseline-bf16.json` and `results-optimized-v2.json` hold the two runs compared above; `ONEJEV_FAST_DELTA=0` restores the reference delta rule for A/B checks.

## Model paths and no-download rule

- OneJev is read in place from `%LOCALAPPDATA%\Benson\Models\OneJev\OneJev1.6-0.8B` (`model.safetensors`, `config.json`, tokenizer/processor files), using the shared Benson Python runtime (`%LOCALAPPDATA%\Benson\Runtime\onejev\venv`) with PyTorch and Transformers on CPU. No model files are downloaded or copied.
- Snowflake is read from the existing `reports/local-decision-models` cache.
- The earlier text-only ONNX trial is preserved in `reports/onejev-vs-snowflake/results-onnx-int8.json` and `report-onnx-int8.html`.

## Screenshot pipeline

The benchmark resizes each captured page exactly as the extension's `decision-image.ts` does for Jev image requests: scale to at most 110,592 pixels, keep both sides between 280 and 768 px, JPEG quality 0.45, at most 200 KiB. All five pages became 326×339 JPEGs (6.5–10.0 KiB). For each visual task, OneJev is evaluated twice with identical option descriptions:

1. text only — no `screen` in state and no `media`;
2. multimodal — `screen: "<image:1>"` in state and the prepared JPEG in `media`.

The visual page shows visible keys (`A`–`H`, `1`–`4`, `Q1`–`Q4`) beside its icons/bars so each screenshot element maps to its neutral option label (`Action A`, `Status indicator 1`, `Q1 bar`). No bounding-box hints are appended; candidate descriptions are identical between text and image arms.

## Files

- `fixtures.json` — 5 pages, 48 text tasks, 16 visual tasks.
- `pages/visual-workspace.html` — high-contrast icon/status/chart page for screenshot decisions.
- `pages/{cloud-console,commerce-admin,inbox-calendar,repo-settings}.html` — the four complex pages.
- `run.mjs` — captures pages and prepared images, runs Snowflake and OneJev workers, computes summaries, writes `reports/onejev-vs-snowflake/results.json`.
- `snowflake_worker.mjs` — production `rankPageUnitsLocal` pipeline from the local Snowflake cache.
- `onejev_worker.py` — baseline full OmniJev/OneJev1.6-0.8B inference (BF16 CPU Transformers, onejev-labels-v2 prompt/readout, image media support).
- `../../native-host/src/decisions/onejev_worker.py` — optimized local worker used by the local OneJev provider (same prompt/readout and checkpoint, plus slot-only logits, fast delta rule, vision cache and exact near-tie recompute).
- `onejev_prompt.py` — Flide `flide_onejev` prompt/slot port copied from the local Benson runtime scripts (Apache-2.0; see file header).
- `render-report.mjs` — generates `report.html` in the git-ignored `reports/onejev-vs-snowflake/` directory.

## Reproduce

```bash
node benchmarks/decision-models/run.mjs
node benchmarks/decision-models/render-report.mjs
```

About 5–6 minutes on the reference machine for 272 OneJev decisions plus Snowflake ranking. Optional environment overrides:

- `ONEJEV_MODEL_DIR` — folder containing `model.safetensors` and `config.json` (default `%LOCALAPPDATA%\Benson\Models\OneJev\OneJev1.6-0.8B`; if pointed at the parent `OneJev` folder, the runner resolves the nested checkpoint).
- `ONEJEV_PYTHON` — Python executable with `torch`, `transformers`, `pillow` (default `%LOCALAPPDATA%\Benson\Runtime\onejev\venv\Scripts\python.exe`).
- `ONEJEV_THREADS` — PyTorch threads (default 12; the local provider defaults to logical CPUs).
- `ONEJEV_WORKER` — worker script to run instead of the baseline `onejev_worker.py` (e.g. `native-host/src/decisions/onejev_worker.py`).
- `ONEJEV_BENCH_OUT` — write results JSON to another path instead of `reports/onejev-vs-snowflake/results.json`.
- `BENCHMARK_BROWSER_BIN` — Chromium-compatible browser executable for page capture.

No models are downloaded or copied by the benchmark.
