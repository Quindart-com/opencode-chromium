# Decision assistance

Decision assistance is disabled by default. Select a service under **Settings → Decision assistance** and use **Save & test connection**; cloud services need an API key, while the local OneJev option runs on this computer without one. The key input accepts the key itself; the optional Advanced field accepts an environment-variable name. Selecting and saving a service authorizes bounded search/replay intent and candidate descriptions. Executable actions are never sent. Screenshot sharing is separately opt-in for Jev, Luna, and local OneJev. Treat candidate text and your intent as potentially private.

**Save & test connection** makes one small test request to the selected model using synthetic data. Settings and a replacement key are saved only after successful verification. Rejected credentials, insufficient credits, rate limits, and timeouts appear in the panel; tests never retry automatically. No browser data is used during connection tests.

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

**Settings → Decision assistance → OneJev · Local (this computer)** adds the local multimodal **OneJev1.6-0.8B** checkpoint as an optional decision model. No API key, account, or cloud inference service is used, and existing embedding models and cloud decision providers remain available unchanged.

Place the OneJev model in the same model cache directory used for embedding models: `%LOCALAPPDATA%\OpenCodeBrowser\semantic\models\OmniJev\OneJev1.6-0.8B` on Windows (`~/.cache/opencode-browser/semantic/models/OmniJev/OneJev1.6-0.8B` on macOS/Linux), or set `ONEJEV_MODEL_DIR` to the folder containing `model.safetensors` and `config.json`. `ONEJEV_PYTHON` selects a Python executable with `torch`, `transformers` and `pillow` installed; otherwise the host looks for a managed runtime at `%LOCALAPPDATA%\OpenCodeBrowser\onejev\venv\Scripts\python.exe` (or `~/.cache/opencode-browser/onejev/venv/bin/python` on macOS/Linux). `OPENCODE_BROWSER_SEMANTIC_DIR` / `AGENT_BROWSER_SEMANTIC_DIR` override the model cache root. Other overrides: `ONEJEV_RUNTIME_DIR` (managed Python runtime root), `ONEJEV_THREADS`, `ONEJEV_IDLE_MS` (default 10 minutes; `0` keeps the worker loaded) and `ONEJEV_EXACT_MARGIN` (default 0.06). OneJev never downloads models. The worker loads the model once on first use and stays warm in a background process owned by the native host.

```sh
opencode-chromium providers configure --provider onejev-local --route local --share-text
opencode-chromium providers status
```

Text decisions use a calibrated confidence cutoff of **0.40**; visual decisions use **0.30**. Below the cutoff, or when the model chooses “none”, the call abstains with `insufficient_confidence`, so local search stays authoritative and screenshot sharing (if enabled) can escalate once. Local screenshots never consume the paid cloud image allowance and still require the opt-in **Allow screenshots** checkbox. The worker caches vision features and expanded image tokens per screenshot so repeated decisions on the same screenshot skip the vision tower and image preprocessing.

### Optimizations

- Only the final token's hidden state is projected to the answer-slot rows instead of materializing logits for every position over the full vocabulary.
- A tuned chunked gated-delta-rule uses BF16 dot products with FP32 accumulation, a merged FP32 triangular solve, and chunk-first contiguous batched matmuls.
- Vision features and expanded image tokens are cached per screenshot, and option weights are pre-sliced.
- Near-tie decisions (probability margin below 0.06, or near an acceptance cutoff) are automatically recomputed with the exact FP32 reference kernel; confident decisions keep the faster kernel.

The optional exact recompute adds latency only on genuinely ambiguous requests; `ONEJEV_EXACT_MARGIN=0` disables that safeguard.

## Jev image fallback (experimental)

Enable **Allow experimental image fallback** under either Jev service, then save. CLI users can add `--share-images` to their existing Jev configuration. Upgrades keep image sharing off unless you enable it. Connection testing still sends only synthetic text.

Local matches run first, then the existing Jev 1.13 text model. Only a valid low-confidence text decision can escalate to Jev 1.14 (`jev-1.14.0` directly or `typesafe/jev-1.14` through OpenRouter). Credential, credit, rate, malformed-response and timeout failures never trigger an image request. Capture and both decisions share one 1.5-second deadline. A cold or slow text request can use that deadline before images are considered.

The fallback sends one JPEG from the controlled tab, normally around 110,000 pixels, preserving aspect ratio. Each side stays between 280 and 768 pixels; extreme aspect ratios are skipped. The compressed file is capped at 200 KB. Candidate rectangles use normalized viewport coordinates so resizing preserves their positions. Jev selects a known candidate ID; ordinary live-target checks and approvals still govern actions.

Direct TypeSafe requests use one UUID-referenced asset and the `TypeSafe-Danger-Zone-Images` header. OpenRouter requests use an inline image part instead. See [TypeSafe images](https://docs.typesafe.ai/images) and [OpenRouter's media contract](https://openrouter.ai/docs/guides/community/multimodal-decisions).

All cloud decision images share a persistent allowance of **one request per UTC minute and 20 per UTC day** across local profiles and host processes. Attempts consume reservations even if cancelled or rejected. Successful visual results are reused only after fresh pixels match the cache; uncertain text results are briefly cached to avoid repeated text charges. Provider settings, model, tab, page state and image identity separate cached decisions. There are no automatic provider retries. Revoking screenshot consent prevents new image sends, including queued calls.
