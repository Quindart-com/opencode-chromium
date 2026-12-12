# Action Memory

Action Memory is an opt-in, local, **vector-searchable record of agent browser
actions** that makes prior successful routes reusable across sessions and
self-corrects over time. It is off by default.

It records only structured signatures — action names, hostnames and short element
labels — never typed text, form values, keystrokes, clipboard contents, full URLs,
window titles, paths, screenshots, or accessibility trees. The store stays on your
machine.

## Enable or disable

```powershell
opencode-chromium memory enable     # opt in (off by default)
opencode-chromium memory status     # inspect state and success statistics
opencode-chromium memory pause      # pause capture, keep the store
opencode-chromium memory resume     # resume capture
opencode-chromium memory disable    # stop capture, keep the store
opencode-chromium memory delete --yes  # destroy the store, sidecars and migration backups
```

`enable` initializes the SQLite store and verifies read/write before enabling
capture. Enabling does not start recording plaintext content — it starts
recording structured signatures.

## What is recorded

One high-level v2 action record per executed browser step, built from fixed fields:

- the high-level action enum (for example `click`, `fill`, or `navigate`);
- the target **hostname** when the extension reported it (`github.com`);
- the action verb derived from the capability;
- an optional **bounded element label** (at most 64 characters of the
  accessible name of the interacted element, passed explicitly by the agent at
  the action step — for example `Pay`); form values and typed text are never
  part of a signature.

Plus lifecycle metadata: confirmed/failed counts, first/last seen times,
opaque session id, and failure contexts (error code, step index, chain id,
count, last hit time).

The following are **never** stored: screenshots, typed text, keystrokes,
clipboard contents, raw tool arguments or results, file paths, window titles,
full URLs or URL paths, and accessibility trees.

## Contributing task patterns

Action Memory alone keeps sharing off. Turning on **Site APIs** in Settings shows **Generate APIs** and enables public reads and contributions for this profile. The popup ranks sites locally and sends the selected hostname when you request generation. Reopen the popup within 15 minutes to resume a pending request.

While Action Memory is recording and Site APIs is on, successful agent reads on supported public routes can contribute the site and a coarse usage count or read category. The registry uses these signals to prioritize public APIs. Contributions exclude full URLs, page text and typed values. Turning Site APIs off stops reads and contributions, clears pending generation keys and queues withdrawal of recent contributions. See the [privacy policy](PRIVACY.md).

### Named page operations

Enable Site APIs and use **Copy agent prompt** on a supported HTTPS page. Paste the prompt into an agent with the current browser tools. No saved actions are required. If the site capability pack lacks `site.discover`, reconnect the agent's browser MCP server to the new runtime.

1. Claim the existing tab once and keep its session, profile and tab ID until the task is done. A Site API run with no controlled tab or with `tab.mode="new"` stops before creating a tab. Call a known operation directly. Otherwise use `site.discover` with `{"localOnly":true}`. Saved operations return a compact list without scanning the page. For changes, pass `inspect:true` to get selectors and a fresh handle, or `within` to sample one row.
2. Preview a definition using `site.test`. For example, use `{"operation":{"name":"listItems","mode":"list","rows":"li.item","columns":[{"name":"label","select":"b"}]}}`. Selectors support tags, classes, roles and up to three descendant levels. Use `:self` for the row's own text. Each required column must match one visible value. Use `optional:true` for a missing cell, `one` for a single record, or `count` with empty columns for a row count.
3. Pass the discovery handle and an `operations` array to `site.save` on the same page within two minutes. A matching name replaces a stale local definition. Other names are preserved. Local drafts are scoped to the profile, site and consent grant.
4. Call `site.call` with `{"localOnly":true,"name":"listItems","params":{"query":"blue","offset":0,"limit":5}}`. Use `field` and `equals` together for exact matches. Results cover at most 300 visible rows already loaded in the document. Check `clipped` for partial results. Reads do not navigate, submit forms or access a site's private API.

Publishing or proposing an API requires approval. Only generic operation names, fields and selectors from the shared vocabulary can be published. Keep custom identifiers and tenant-specific hosts local.

Batch related `site.call` steps in one `browser_run` with `returnMode:"all"` and small limits. Release the claimed tab once after the last call. If you lose access, request a new claim for that same tab.

Shared operations require the matching registry upgrade. Use shared discovery and explicitly approve `site.share` only after reviewing the definitions for private information. A replacement requires the same proposal from a second signing key within 24 hours. Legacy mappings use `site.design`, `site.publish` and `site.page`.

**Provider-backed reads** are separate. An eligible read can return a ranked API job hint to the current browser agent. The agent uses `site.generationJob` and `site.propose` to design and submit a public read from the supplied operations, fields and task aliases. The registry verifies the design on independent resources before serving it to other installations. Each local runtime runs the verified recipe locally against the resource on its controlled tab. Each submission has a receipt. Use `site.submission` on a controlled public tab for that site to resume it or check the result. An eligible read can also resume it automatically.

## Success and failure semantics

- A **success** never duplicates a row: the matching signature's
  `confirmed_count` is incremented and its `last_seen` refreshed (the vector
  is "already there").
- A **failure** records the signature (or refreshes it) and upserts a
  `failure_context` keyed by signature + error code + step: repeated failures
  increment that context, forming a negative lesson.
- Search ranking is `cosine similarity × confidence`, where
  `confidence = (confirmed + 1) / (confirmed + failed + 1)`, ties broken by
  recency. Failures rank below confirmed routes and return with a
  `failed_count` badge.

## Chains

Every high-level `browser_run` step produces exactly one memory record, no
matter how many low-level RPCs the step expands to. `click` stays `click`;
it never degrades into the CDP call that happened to implement it. Steps are
stored as **parameterized recipes** in `memory_actions_v2` /
`memory_chains_v2`: action name, hostname, semantic target (role + sanitized
label, safe selector as fallback), and flags for steps that need a runtime
value or URL at replay time. Typed values, passwords, clipboard contents,
full URLs, and local paths are never stored, and labels pass a privacy
normalizer (emails, UUIDs, long account-like numbers, query strings, tokens,
and filesystem paths are stripped or redacted).

A `memory_search` can return a whole recipe whose steps map 1:1 into
`browser_run.steps` again. Replay is automatic: when memory is enabled,
`browser_run` attempts a remembered recipe before normal exploration and reports
only `{ memory: { used, stepsReused, fallback } }`. Pass `memoryMode: "off"` to
skip memory entirely for one call, or a transient `memoryIntent` to also attempt
bounded semantic recall. Typed values and URLs always come from the caller's own
request, never from stored memory, and stale targets fall back to normal
exploration - never a hard failure. A corrective run records a fresh chain
generation (`replaced_by` lineage).

Browser-session recall uses the selected profile's recipes and action history.
Older chain records lack trustworthy ownership for every step. They stay on
disk as history while replay, semantic search, and recipe suggestions use
new captures.

Recall has two stages, and the first needs no model call:

- **deterministic** - repeating a chain on the same host produces the same
  canonical recipe fingerprint, so the stored recipe is found by exact indexed
  lookup. This is how repeated actions replay with no embedding latency. The
  request carries a single hostname, so recipes that span hosts are not matched
  here; they fall through to semantic recall and are rejected by the per-step
  hostname check.
- **semantic** - only when the caller supplies `memoryIntent`. The query is
  embedded locally and discarded, and a candidate is executed only when it is a
  failure-free head whose similarity clears the replay floor.

Two gates apply, and they are deliberately different:

- the **retrieval threshold** (`DEFAULT_MEMORY_SIMILARITY_THRESHOLD`, 0.42,
  calibrated per embedding profile) decides whether a candidate is worth
  returning at all;
- the **replay floor** adds `MEMORY_REPLAY_SIMILARITY_MARGIN` (0.2) on top of
  that same threshold, so auto-execution is stricter than retrieval and the two
  can never cross. Replays are skipped, with a recorded reason, when a candidate
  is a known negative lesson (`negative_lesson`), when it is not similar enough
  (`below_similarity`), when the request has a different step count
  (`step_count_mismatch`) or different host, action, or target
  (`hostname_mismatch`, `action_mismatch`, `target_mismatch`), when a step needs
  a runtime value or URL the request did not supply (`missing_runtime_value`,
  `missing_runtime_url`), or when the chain would need approval
  (`approval_required`). `memory_status` reports the counts per reason.

Chains evolve like Lego blocks:

- **append / overlap merge** — fragments from different sessions splice on
  shared step boundaries (`merged_of` records the parents);
- **correction** — when a chain step fails, the agent inspects, acts, and the
  confirmed corrective recipe replaces the failed step in a new chain that
  **supersedes** the old one (`replaced_by` lineage, only the head is
  searchable, `supersedes`/`replaced_by` keep full history);
- executing a merged chain is itself the test: success reinforces it, failure
  triggers the next correction generation.

Legacy v1 low-level signatures/chains remain readable for provenance but no
new v1 records are captured and they are not served as replayable memory
(`includeLegacy` opts back in explicitly).

## Maintenance

Negative lessons are scored by `(1 + log2(1 + chain length)) × exp(−age /
(purge days × 0.5))` using the later of `occurred_at` and `last_hit_at` (last
time a search matched the lesson). Longer chains are worth more and are kept
longer.

- **Age-based purge** — negative lessons unused for longer than the purge
  period (default **7 days**) are removed; purely negative signatures that
  lose all contexts are removed too. Confirmed actions are **never
  auto-purged**.
- **Size-based eviction** — when the store crosses its quota (default
  **100 MB**), the lowest-value negative lessons are evicted until the store
  fits; if only confirmed actions remain and the store is still over quota,
  new captures pause and status reports `quota_reached`.
- **Power user mode** — `power_user` unlocks a quota slider from 256 MB up to
  **10 GB**. The database can get large in this mode.
- Manual: `opencode-chromium memory prune [--days N]`, `memory config set
  quota_bytes|purge_days|power_user`.

## Search

```powershell
opencode-chromium memory search "submit my order on the shopping site"
opencode-chromium memory search "checkout" --k 10 --kind chain
opencode-chromium memory search "stripe" --hostname checkout.stripe.com --json
```

The query is embedded locally (same model as page search; transient queries
are never stored) and results pass a calibrated minimum-similarity threshold
before they are returned, so unrelated queries return nothing rather than the
"least bad" match. Results contain recipe summaries, confidence, counts,
hostname/action/label, and chain steps when applicable — never raw content.
Chain recall text is generated entirely from privacy-safe structured fields;
the user's prompt is embedded for the lookup and then discarded.

## Agent access

When enabled (or forced via `OPENCODE_BROWSER_MEMORY=1`), the MCP server and
the OpenCode plugin register three read-only tools:

- `memory_status` — state, model, embedding profile, quota, purge settings,
  counts, replay metrics, embedding health, and a `recent_daily` 14-day
  series built from timestamped usage events;
- `memory_query` — a bounded slice of the selected profile's action metadata
  with optional capability (the high-level action), hostname, session, and ID filters;
- `memory_search` — top-k semantic retrieval of actions or chains.

Agents cannot enable, pause, delete, or change retention through these tools.
The bundled skill and MCP instructions ask the agent to consult memory only
for continue/resume/recall/recent-work requests, to treat results as evidence,
and to continue normally when memory is unavailable.

## Extension dashboard

The extension's popup links to the Action Memory options page in the browser
tab (Chrome extension settings → "Action Memory"):

- **Maintenance tab** — enable/disable, quota slider (power-user-gated),
  purge period, prune now, and rebuild memory index;
- **Dashboard tab** — live-refreshing (while the popup is open) replay
  metrics: replay success rate, unique actions, recipes, replays, steps
  reused, plus total executions, negative lessons, and index readiness. When
  replays were skipped, the dashboard names the dominant reason instead of
  showing a bare placeholder. The 14-day chart is built from timestamped
  `memory_usage_events`, so it shows real daily activity rather than lifetime
  totals projected onto one day.

## Configuration and storage

- Default store location (override with `OPENCODE_BROWSER_MEMORY_DIR`):
  - Windows: `%LOCALAPPDATA%\opencode-browser-plugin\action-memory`
  - macOS: `~/Library/Application Support/opencode-browser-plugin/action-memory`
  - Linux: `${XDG_STATE_HOME:-~/.local/state}/opencode-browser-plugin/action-memory`
- Storage is a SQLite database (`memory.db`, WAL mode) with float32 embedding
  columns; `bun:sqlite` or `node:sqlite` (Node ≥ 22.5) are probed at runtime.
- Embeddings are computed by the native host's local semantic worker; capture
  is non-blocking and degrades gracefully when the model is not yet loaded
  (`OPENCODE_BROWSER_MEMORY_EMBED=0` disables embedding entirely).
- Environment: `OPENCODE_BROWSER_MEMORY=0|1` forces tools on/off for a server
  process; `OPENCODE_BROWSER_MEMORY_DIR` relocates the store.

## Troubleshooting

| Condition | Behavior |
| --- | --- |
| `disabled` | Capture is off; earlier memory remains queryable and searchable. |
| `paused` | Only capture pauses; existing memory remains searchable. |
| `quota_reached` | New signatures are not captured until the quota is raised or memory is pruned/deleted. |
| `events_dropped` | The non-blocking write path dropped events; treat results as possibly incomplete. |
| `embedding_errors` | Embedding attempts failed recently; failed items retry with bounded backoff, or run `opencode-chromium memory reindex`. |
| `index_stale` | More actions than expected lack embeddings (for example after a model/dimension switch); run `opencode-chromium memory reindex` or use the popup's "Rebuild memory index". |
| `queue_backpressure` | The embedding queue is dropping items under load; health reports it instead of failing silently. |
| Model unavailable | Signatures store without embeddings; search returns `memory_model_unavailable` until the model loads. Deterministic replay of a repeated chain still works, because it needs no embedding. |
| Replays stay at zero | No stored recipe matched the request steps on that host yet, or every attempt was skipped. Read `usage.replay_rejections_by_reason` from `memory_status` / `memory.stats` to see which gate rejected the candidates; the Overview tab shows the dominant reason. |
| No SQLite runtime | Status reports `storage_unavailable`; upgrade to Node ≥ 22.5 or Bun ≥ 1.1. |
