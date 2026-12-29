# Decision assistance

Decision assistance is disabled by default. Select a service under **Settings → Decision assistance** and use **Save & test connection**; cloud services need an API key, while the local OneJev option runs on this computer without one. The key input accepts the key itself; the optional Advanced field accepts an environment-variable name. Selecting and saving a service authorizes bounded search/replay intent and candidate descriptions. Executable actions are never sent. Screenshot sharing is separately opt-in for Jev, Luna and local OneJev. Treat candidate text and your intent as potentially private.

**Save & test connection** makes one small, billable request to the selected model using synthetic data. Settings and a replacement key are saved only after successful verification. Rejected credentials, insufficient credits, rate limits, and timeouts appear in the panel; tests never retry automatically. No browser data is used during connection tests.

Saved keys live in private native-host state. Windows encrypts them with the current user's DPAPI identity; macOS/Linux use an owner-only credential file and state directory. Keys are never stored in extension storage, returned in status, or logged. A saved service key takes precedence over its environment variable. Advanced settings can remove the saved key; disabling Jev preserves it for later use.

Overview reports local attempts, selected/abstained decisions, tests, response latency, and provider-reported tokens/cost from a bounded recent usage window. Missing usage or cost is shown as unreported, not treated as free. Harness tokens are separate. Usage records contain no query, page text, recipe, candidate ID, or credential.

For OpenRouter, make `OPENROUTER_API_KEY` available in the native host process environment, then run:

```sh
opencode-chromium providers configure --provider jev --route openrouter --share-text
opencode-chromium providers status
```

For TypeSafe directly, use `--route typesafe` and `TYPESAFE_API_KEY`. An explicit `--key-env NAME` overrides the environment fallback. Preferences store only the variable name; direct keys are stored separately. Disable cloud calls with `providers configure --provider off`.

OpenRouter uses its [documented Decisions endpoint](https://openrouter.ai/blog/tutorials/how-to-use-jev/). Its evaluated build is pinned to `typesafe/jev-1.13-20260917`; TypeSafe direct uses `jev-1.13.0`. Requests never silently switch services. Timeouts, unavailable credentials, invalid IDs, and low confidence preserve deterministic fallback results. The agent remains responsible for action sequences, browser-state checks, and approvals.

OpenAI Luna is available through OpenRouter with model `openai/gpt-6-luna-decisions` and the same Decisions endpoint. Select **OpenAI Luna through OpenRouter** and save/test your connection. Existing provider choices stay unchanged on upgrade. CLI: `opencode-chromium providers configure --provider openai-decisions --route openrouter --share-text`.

For direct OpenAI Platform access, select **OpenAI Luna · OpenAI Platform** and save/test an OpenAI API key. This uses OpenAI's Decisions API and model `gpt-6-luna`. The OpenAI and OpenRouter keys occupy separate private credential slots; switching services preserves both. CLI: `opencode-chromium providers configure --provider openai-decisions --route openai --share-text`. Screenshot sharing is separately opt-in and sends images to the selected service.

Luna uses the same acceptance thresholds on both routes. It requires at least 0.65 confidence and at least 0.70 probability for the winning choice. Text, capture and image inference share a 3-second budget. The host starts an image fallback only when at least 1.75 seconds remain.

Enable screenshot sharing separately in Settings or with `--share-images`. For an ambiguous page decision, at most one JPEG screenshot of the controlled tab is shared, bounded to 300 KB before base64 encoding. Exact named matches never capture an image. Coalescing includes provider, model, page state, and tab identity. Visual cache entries also include image identity. Revoking consent prevents sending new images. Validated candidate IDs and probabilities can only reorder existing targets. Normal live checks and approvals remain authoritative.

Requests follow the [multimodal state contract](https://openrouter.ai/docs/guides/community/multimodal-decisions): text plus a base64 `image_url` part with low detail. [Luna documentation](https://openrouter.ai/openai/gpt-6-luna-decisions). Images may contain private page content.

Decision assistance only ranks targets already found locally. Exact matches stay local; timeouts, low confidence and unavailable services preserve local results. See [Benchmarks](benchmarking.md) for measured results and limits.

## Local OneJev (this computer)

**Settings → Decision assistance → OneJev · Local (this computer)** adds the local multimodal **OneJev1.6-0.8B** checkpoint as an optional decision model. No API key, account, or network request is used, and existing embedding models (including Snowflake Arctic Embed XS) and cloud decision providers remain available unchanged.

The native host reads the already-installed checkpoint in place from `%LOCALAPPDATA%\Benson\Models\OneJev\OneJev1.6-0.8B` (macOS/Linux: `~/.local/share/Benson/Models/OneJev/OneJev1.6-0.8B`) and runs it with the shared local Python runtime (`%LOCALAPPDATA%\Benson\Runtime\onejev\venv\Scripts\python.exe`, or `~/.local/share/Benson/Runtime/onejev/venv/bin/python`). Overrides: `ONEJEV_MODEL_DIR`, `ONEJEV_PYTHON`, `ONEJEV_THREADS`, `ONEJEV_IDLE_MS` (default 10 minutes; `0` keeps the worker loaded) and `ONEJEV_EXACT_MARGIN` (default 0.06). When `ONEJEV_MODEL_DIR` or `ONEJEV_PYTHON` is set explicitly, it is used exclusively so a typo cannot silently select another install. OneJev never downloads models; the Python runtime needs `torch`, `transformers` and `pillow` (the Benson runtime provides them).

**Save & test connection** loads the model, runs one synthetic local decision, records it in local usage as a free call, and saves the settings only when the runtime returns the expected answer. The worker is a warm background process owned by the native host: the model loads once (about 6–7 seconds including Python imports), stays warm for later requests, and shuts down after the idle period. Cold load is not part of ordinary request latency after warm-up.

```sh
opencode-chromium providers configure --provider onejev-local --route local --share-text
opencode-chromium providers status
```

Text decisions use a calibrated confidence cutoff of **0.40**; visual decisions use **0.30**. Below the cutoff, or when the model chooses “none”, the call abstains with `insufficient_confidence`, so local search stays authoritative and screenshot sharing (if enabled) can escalate once. The local pipeline uses the production screenshot contract unchanged: bounded candidate rectangles become `bounds1000(...)` viewport fractions and the screenshot is resized to at most 110,592 pixels, sides 280–768 px, JPEG quality 0.45, at most 200 KB. Local screenshots never consume the paid cloud image allowance (one request per UTC minute, 20 per day); they still require the opt-in **Allow screenshots** checkbox and pass the request-rate guard. The worker caches vision features and expanded image tokens per screenshot (LRU, 8 entries), so repeated decisions on the same screenshot skip the vision tower and image preprocessing.

### Speed and accuracy

The shipped worker (`native-host/src/decisions/onejev_worker.py`, also copied to `native-host/dist/decisions/`) is the same official BF16 checkpoint with these accuracy-preserving optimizations:

- Only the final token's hidden state is projected to the answer-slot rows instead of materializing logits for every position over the 248,320-token vocabulary.
- A tuned chunked gated-delta-rule replaces the slow reference loop: BF16 dot products with FP32 accumulation, a merged FP32 triangular solve, and chunk-first contiguous 3-D batched matmuls.
- Vision features and expanded image tokens are cached per screenshot, and per-request option weights are pre-sliced.
- Near-tie decisions (probability margin below 0.06, or near an acceptance cutoff) are automatically recomputed with the exact FP32 reference kernel, so ambiguous decisions match the unoptimized model. Confident decisions keep the faster kernel.

Measured on the same 48 complex text tasks and 16 screenshot tasks (`benchmarks/decision-models/`, Ryzen 9 8945HS, 16 threads):

| Workload | Baseline BF16 worker | Optimized local worker | Latency change |
| --- | ---: | ---: | ---: |
| Text slate p50 | 753 ms | 481 ms | −36% |
| Text slate p95 | 890 ms | 649 ms | −27% |
| Text + screenshot, complex p50 | 1,114 ms | 662 ms | −41% |
| Visual suite, screenshot p50 | 888 ms | 517 ms | −42% |
| Snowflake → OneJev pipeline p50 | 1,085 ms | 693 ms | −36% |

Accuracy is unchanged: 41/48 text slate (37/40 answerable, 4/8 no-match), 42/48 Snowflake → OneJev pipeline, and 11/16 screenshot suite (vs 3/16 for text-only OneJev and Snowflake); no decision changed across 224 benchmark arms, with 21/272 jobs recomputed exactly. Costs are local CPU memory (~3.0 GiB peak RSS) and no per-request dollars. The optional exact recompute adds latency only on genuinely ambiguous requests; use `ONEJEV_EXACT_MARGIN=0` to trade that safeguard for speed. Deliberately ambiguous flat-distribution prompts (such as the 16 visual-suite tasks answered text-only) hit that path often and are slower than the baseline, while screenshots and ordinary page requests are faster. Full results: [Decision benchmark README](../benchmarks/decision-models/README.md).

## Jev image fallback (experimental)

Enable **Allow experimental image fallback** under either Jev service, then save. CLI users can add `--share-images` to their existing Jev configuration. Upgrades keep image sharing off unless you enable it. Connection testing still sends only synthetic text.

Local matches run first, then the existing Jev 1.13 text model. Only a valid low-confidence text decision can escalate to Jev 1.14 (`jev-1.14.0` directly or `typesafe/jev-1.14` through OpenRouter). Credential, credit, rate, malformed-response and timeout failures never trigger an image request. Capture and both decisions share one 1.5-second deadline. A cold or slow text request can use that deadline before images are considered.

The fallback sends one JPEG from the controlled tab, normally around 110,000 pixels, preserving aspect ratio. Each side stays between 280 and 768 pixels; extreme aspect ratios are skipped. The compressed file is capped at 200 KB. Candidate rectangles use normalized viewport coordinates so resizing preserves their positions. This helps distinguish controls with identical labels or visual differences. Jev selects a known candidate ID; ordinary live-target checks and approvals still govern actions. The experimental Box API is not used for unrestricted coordinate clicks.

Direct TypeSafe requests use one UUID-referenced asset and the `TypeSafe-Danger-Zone-Images` header. OpenRouter requests use an inline image part instead. See [TypeSafe images](https://docs.typesafe.ai/images) and [OpenRouter's media contract](https://openrouter.ai/docs/guides/community/multimodal-decisions).

All decision images, including Luna, share a persistent allowance of **one request per UTC minute and 20 per UTC day** across local profiles and host processes. Attempts consume reservations even if cancelled or rejected. Successful visual results are reused only after fresh pixels match the cache; uncertain text results are briefly cached to avoid repeated text charges. Provider settings, model, tab, page state and image identity separate cached decisions. There are no automatic provider retries. Revoking screenshot consent prevents new image sends, including queued calls.

### Cost and measured limits

As of October 22, 2026, Jev 1.14 costs **$0.042 per million input tokens**, with free output. Images count toward input tokens without a separate image fee. TypeSafe has not published a formula for image token counts; JPEG bytes are not a token estimate. Read actual `usage.input_tokens` and reported cost. [TypeSafe pricing](https://docs.typesafe.ai/models), [image accounting](https://docs.typesafe.ai/images#image-tokens), [OpenRouter pricing](https://openrouter.ai/typesafe/jev-1.14).

One synthetic two-button fixture through OpenRouter on October 22 produced:

| Jev 1.14 input | Reported input tokens | Reported cost | Response time | Result |
| --- | ---: | ---: | ---: | --- |
| Text | 415 | $0.000017430 | 1,509 ms | Abstained |
| Text + 768×576 JPEG | 1,631 | $0.000068502 | 592 ms | Correct target |
| Text + 384×288 JPEG | 763 | $0.000032046 | 607 ms | Correct target |

These are single requests using a 5-second measurement timeout, not a benchmark or a latency guarantee. The runtime retains its 1.5-second total budget. Token differences include image and request-structure overhead. At the measured smaller size, 1,000 text-plus-image fallback pairs would cost about $0.0495 at the current rate; other pages can differ. Request caps bound frequency, not dollar spending. Set an upstream API-key spending limit for a financial cap; cancelled requests may still be billed.
