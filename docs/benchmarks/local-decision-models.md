# Offline browser decision model trial

Keep Snowflake Arctic Embed XS and the current decision routes. On 28 held-out text cases, Snowflake plus lexical ranking had the best forced top-one accuracy and ranking quality. MiniLM matched its 14 correct decisions with the trial's abstention gate. It made fewer wrong selections and passed up more answerable requests. The compact instruction models selected wrong candidates too often even when restricted to valid choice tokens.

## Decision quality

| Method | Correct / 28 | Top one / 20 | Correct no-match / 8 | Wrong selections | Missed matches | MRR | nDCG |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Lexical | 10 | 12 | 8 | 0 | 18 | 0.679 | 0.690 |
| Snowflake XS + lexical | 14 | 14 | 2 | 9 | 5 | 0.817 | 0.917 |
| TinyBERT L2 | 13 | 12 | 4 | 7 | 8 | 0.763 | 0.838 |
| MiniLM L6 | 14 | 13 | 6 | 3 | 11 | 0.779 | 0.832 |
| SmolLM2 generated prefix | 6 | 5 | 1 | 19 | 3 | — | — |
| SmolLM2 restricted logits | 6 | 5 | 1 | 19 | 3 | 0.496 | 0.644 |
| Qwen2.5 generated prefix | 5 | 4 | 1 | 10 | 8 | — | — |
| Qwen2.5 restricted logits | 7 | 7 | 2 | 17 | 4 | 0.567 | 0.778 |

Top one and mean reciprocal rank score the first expected target on answerable cases before the abstention gate, wherever a ranking is available. Generators supply only a single choice. nDCG scores graded ordering on the four answerable rank cases. Wrong selections include both selecting the wrong target and selecting a candidate when the task calls for abstention. Missed matches include invalid outputs on answerable cases.

SmolLM2 missed the strict single-letter format on 28 of 28 free-generation trials and Qwen2.5 missed it on 23. Accepting a leading letter followed by a period yielded a recognizable label or explicit X on all SmolLM2 trials and 18 Qwen trials. The remaining 10 Qwen outputs count as incorrect. Constraining logits removed formatting failures and still produced 19 wrong selections for SmolLM2 and 17 for Qwen.

On the four answerable multilingual cases, lexical, Snowflake and both cross-encoders each put the correct target first three times. Restricted Qwen did so once. Neither free-generation mode nor restricted SmolLM2 put the correct multilingual target first. On the four text verification cases, the cross-encoders each made two correct decisions. Lexical, Snowflake, both SmolLM2 modes and restricted Qwen each made one correct decision. These subsets are too small to establish language or verification coverage.

## CPU cost

| Method | Download MB | Load ms | First inference ms | Warm p50 / p95 ms | At 16 candidates p50 / p95 ms | RSS loaded / after / peak MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Lexical | 0 | 222 | 5 | 0.24 / 1.53 | 0.29 / 0.34 | 62 / 67 / 68 |
| Snowflake XS + lexical | 23.69 | 633 | 18 | 7.35 / 9.44 | 11.92 / 18.88 | 146 / 174 / 174 |
| TinyBERT L2 | 5.21 | 296 | 10 | 0.73 / 1.56 | 1.64 / 6.20 | 98 / 108 / 108 |
| MiniLM L6 | 23.86 | 349 | 7 | 3.84 / 6.27 | 10.04 / 14.49 | 122 / 138 / 138 |
| SmolLM2 generated prefix | 184.18 | 913 | 262 | 224 / 269 | 323 / 382 | 395 / 581 / 631 |
| SmolLM2 restricted logits | same weights | 793 | 101 | 123 / 163 | 242 / 268 | 396 / 607 / 685 |
| Qwen2.5 generated prefix | 519.14 | 3,614 | 1,807 | 708 / 1,088 | 557 / 1,023 | 662 / 1,451 / 1,584 |
| Qwen2.5 restricted logits | same weights | 2,293 | 275 | 250 / 298 | 381 / 460 | 854 / 1,784 / 1,820 |

The five unique downloads total 756.07 MB including model config and tokenizer files. Each mode ran in a fresh process on Windows x64 with Node 22.22.2, Transformers.js 4.3.2, native ONNX Runtime and a Ryzen 9 8945HS. ONNX ran on CPU using sequential execution, four intra-op threads and one inter-op thread. Load includes module imports, tokenizers and session creation. Warm latency covers one request after a separate warmup, with Snowflake's query and document caches cleared per request. The 16-candidate timing sample repeats eight queries with extra distractors. Its percentiles are coarse and generation length can vary by prompt. RSS is the working set for the whole process.

## Existing settings-page fixture

On the project's [12-task, 30-unit settings fixture](../../scripts/fixtures/accuracy-settings.json), lexical retrieval placed an accepted target first on 7 of 12 tasks and returned one within its first 16 results on 7. Snowflake plus lexical also ranked 7 first and returned an accepted target within its top 16 on all 12. Reversing all 30 page units kept those hit counts and changed the top candidate ID on two lexical tasks and one Snowflake task.

Every reranker received the same ordered 16 IDs from the original Snowflake retrieval for its query. The paired reversal changed only that pool's order. Each task counts once per condition. The original trial's gates were frozen. On reranker abstention, the fallback uses the original Snowflake leader in both orders.

| Method | Top one original / reversed | Correct with fallback original / reversed | Top candidate changed / 12 | Gated choice changed / 12 | Original p50 / p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Lexical | 7 / 7 | 7 / 7 | 2 | 0 | 0.34 / 0.57 |
| Snowflake XS + lexical | 7 / 7 | 7 / 7 | 0 | 0 | 11.85 / 15.66 |
| TinyBERT L2 | 7 / 7 | 7 / 7 | 0 | 0 | 1.19 / 1.65 |
| MiniLM L6 | 7 / 7 | 7 / 7 | 0 | 0 | 9.75 / 13.31 |
| SmolLM2 restricted logits | 6 / 1 | 6 / 2 | 12 | 12 | 160.10 / 219.89 |
| Qwen2.5 restricted logits | 2 / 1 | 2 / 3 | 12 | 11 | 328.44 / 428.61 |

Each lexical, embedding and cross-encoder reranker selected all six exact matches and abstained on all six paraphrases with the frozen gates. The sole multi-acceptable intent was “stop the emails piling up.” Lexical retrieval returned one of its three valid targets under either order. Snowflake retrieval returned all three. On the fixed pool, all four scalar rankers put a valid email target first under either order. TinyBERT led with the notifications toggle and the others with weekly digest emails. Both restricted instruction models ranked an unrelated control first in both orders. All models were tested on this existing offline fixture, which contains no unanswerable queries.

## Method

The corpus has nine calibration cases and 28 held-out cases. The held-out cases include absent and ambiguous targets, near-duplicate controls, disabled controls, French, Spanish, Japanese, cross-language German candidates, ranking and evidence in page text. Candidate positions rotate. The corpus is synthetic and specific to this trial. One example moves overall accuracy by 3.6 percentage points.

- **Lexical and Snowflake** use the repository's page ranker. Snowflake uses the default q8 model with CLS pooling, normalization, the production query prefix, and the production 72% embedding and 28% lexical blend.
- **Cross-encoders** batch query and candidate description pairs and order raw logits. Lexical, Snowflake and both cross-encoders use a trial-only abstention gate. A minimum score and a minimum winner margin are fitted on the nine calibration cases, maximizing correct decisions with fewer wrong selections as the tie-breaker.
- **Instruction models** receive the query, purpose instructions and labeled candidates in their native chat templates. Greedy generation gets up to eight new tokens. The restricted mode uses one forward pass to compare only the next-token logits of valid candidate letters and X for abstention. Each output label maps to a distinct single token and its logit is checked for finiteness. A candidate wins only when it scores above X.

## Model sources

| Model | Primary model card and license | Pinned ONNX weights |
| --- | --- | --- |
| Snowflake Arctic Embed XS q8 | [Snowflake, Apache-2.0](https://huggingface.co/Snowflake/snowflake-arctic-embed-xs) | [Snowflake ONNX](https://huggingface.co/Snowflake/snowflake-arctic-embed-xs/blob/d8c86521100d3556476a063fc2342036d45c106f/onnx/model_quantized.onnx) |
| MS MARCO TinyBERT L2 q8 | [Sentence Transformers, Apache-2.0](https://huggingface.co/cross-encoder/ms-marco-TinyBERT-L2-v2) | [Xenova ONNX](https://huggingface.co/Xenova/ms-marco-TinyBERT-L-2-v2/blob/b76bb5e1fefd66aa36cd108622d768e86c015ff1/onnx/model_quantized.onnx) |
| MS MARCO MiniLM L6 q8 | [Sentence Transformers, Apache-2.0](https://huggingface.co/cross-encoder/ms-marco-MiniLM-L6-v2) | [Xenova ONNX](https://huggingface.co/Xenova/ms-marco-MiniLM-L-6-v2/blob/a09144355adeed5f58c8ed011d209bf8ee5a1fec/onnx/model_quantized.onnx) |
| SmolLM2-135M-Instruct q4 | [Hugging Face, Apache-2.0](https://huggingface.co/HuggingFaceTB/SmolLM2-135M-Instruct) | [Hugging Face ONNX](https://huggingface.co/HuggingFaceTB/SmolLM2-135M-Instruct/blob/12fd25f77366fa6b3b4b768ec3050bf629380bac/onnx/model_q4.onnx) |
| Qwen2.5-0.5B-Instruct q8 | [Qwen, Apache-2.0](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct) | [ONNX Community conversion](https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/blob/22942cb7d7ba4cc81bb4673549ca4d4614469b5e/onnx/model_quantized.onnx) |

## Fit with the native host

The native host's decision contract accepts select, rank and verify purposes with bounded context and instructions, up to 128 candidate IDs and descriptions, and an optional screenshot. Its result distinguishes selection, abstention and unavailability, and can carry a ranking and confidence. Page search uses up to 16 existing retrieval results, skips clear local matches and applies the decision only to reorder that pool. This trial gave each scorer the full curated pool and used verify fixtures for evidence in page text. The current production verify entry point checks provider connectivity. [Decision contract](../../native-host/src/decisions/provider.ts) · [Page search](../../native-host/src/decisions/search.ts) · [Provider connectivity](../../native-host/src/decisions/connection.ts)

All tested models use text inputs. Screenshot-only evidence such as unlabeled icons or visual placement needs the existing image-assisted path or visual locator. The current provider budgets are 1.5 or 3 seconds depending on the route. The benchmark measures local model work on one machine, with no concurrent native-host workload, browser capture, provider calls, or timeout and cancellation assessment. Its score and logit margins have no calibrated probability interpretation. [Decision timing](../../native-host/src/decisions/timing.ts)

Action memory uses the configured embedding model to index and retrieve stored vectors, and verifies model ID, embedding profile and dimensions before similarity scoring. Cross-encoders produce pair scores and instruction models produce choice logits. Neither supplies the persisted vectors. Recipe decisions also require at least 0.95 confidence and recheck the recipe before replay. This trial establishes neither that confidence nor action-memory vector compatibility. [Embedding entry point](../../native-host/src/semantic-search.ts) · [Memory retrieval](../../native-host/src/memory/embed.ts) · [Recipe decisions](../../native-host/src/decisions/recipes.ts)

## Reproduce

Run from the checkout with its existing dependencies installed.

```text
node scripts/benchmark-local-decisions.mjs --download
node scripts/benchmark-local-decisions.mjs
node scripts/benchmark-local-decisions.mjs --model qwen-choice
node scripts/benchmark-local-decisions.mjs --settings
```

The download command retrieves pinned public ONNX, tokenizer and config files via curl into the git-ignored `reports/local-decision-models/` directory. The benchmark uses local-only Transformers.js loading and prints JSON with per-case results. Model data and settings paths are isolated from the native host's configuration. The benchmark uses no browser profiles, live site data or model API.
