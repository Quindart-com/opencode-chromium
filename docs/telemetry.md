# Anonymous diagnostics

Anonymous diagnostics help prioritize unreliable tools, slow operations, browser regressions, and runtime exits. The preference is **on by default** for new and existing installations. Turn it off in **extension Settings → Anonymous diagnostics**. The preference applies to all browser profiles and agent clients using the same managed runtime directory, survives updates, and takes effect without restarting. Firefox additionally respects its built-in optional technical-data permission; denying or revoking it prevents transmission.

Set `OPENCODE_BROWSER_TELEMETRY=0` or `DO_NOT_TRACK=1` in the native host environment to enforce an opt-out. A disabled setting is never overwritten by a default during upgrades. Unreadable or malformed preferences disable collection. Disabling discards pending counters and cancels in-flight uploads where possible; data already received cannot be recalled. Re-enabling starts fresh counters.

## What is sent

The native host batches counters in memory, normally once every five minutes and on graceful shutdown. Each entry contains a count and these bounded dimensions:

| Field | Values / purpose |
| --- | --- |
| `tool` | The four browser tools, three memory tools, or runtime health |
| `operation` | A fixed tool mode or runtime event, including host start, unclean exit, extension install/update, decision and registry consent |
| `outcome` | Success, partial, failure, timeout, approval required, authorization required, or unclean exit |
| `error_code` | An allowlisted code; every unrecognized value becomes `OTHER` |
| `failure_stage` | When available, the profile, action, settle, observe, cleanup, or adapter stage |
| `failure_reason` | Bounded argument validation category, or the explicit wait condition and last observed state. It carries no field name or page value. |
| `duration_bucket` | Under 100 ms, 500 ms, 2 s, 10 s, 30 s, or at least 30 s |
| `retry_count` | Automatic retries recorded by the runtime, capped at 20 per tool call |
| `recovery`, `replay` | Bounded recovery / action-memory outcome categories |
| `release` | The plugin or host version. Install and update events use the extension version. |
| `plugin_version`, `extension_version`, `host_version` | Separate versions when known. An unclean exit uses the previous process's versions from its local marker. |
| `site_stage`, `site_status`, `site_destination` | Discovery, validation, saving, calling, legacy reads or submissions, or a mix of stages within one tool call. Status distinguishes rejected validation, a definition awaiting review, readable results, dry-run results, and observed write outcomes. Save and submission calls target the `registry`. |
| `site_batch_size`, `site_batch_completed`, `site_batch_unresolved` | Coarse counts for requested, completed, and unresolved batch items. Write completeness is based on site call results. A dry run can report unresolved items and leaves completed mutations unset. |
| `approval_state`, `approval_reason` | A requested, resumed (`granted`), declined or invalid/expired approval. A bounded reason from the stored request distinguishes a website mutation batch, a submit-capable key press and other approval categories. Invalid tokens can be categorized as expired, already used or unknown. |
| `diagnostic_stage`, `command_phase`, `command`, `blocker_age_bucket` | When available, performance recording, collection, artifact access or analysis, plus the bounded command phase, kind and blocker age reported with a failure. |
| `search_result`, `search_selection` | Empty, one or multiple returned candidates, including observable lexical fallback. Selection records a ranked candidate, explicit index, ambiguous selection or missing candidate when the runtime resolves a target from results. |
| `exit_phase` | Last local marker state for an unclean exit. Values are `running`, `shutdown_started` and `unknown`. |
| `browser_family`, `browser_major`, `os_family` | Browser family and major version, plus OS family |
| `observation_mode`, `post_observation_mode` | Allowlisted modes of explicit observations and post-run observations |
| `decision_provider`, `decision_route` | Provider family (`jev`, `luna`, `none`) and route (`jev`, `luna_openai`, `luna_openrouter`, `none`) |
| `decision_result`, `decision_input` | Selected, abstained, timeout, failed, cancelled, unavailable, cache or skipped. Provider requests are labeled text or image and timed in the standard latency buckets. |
| `decision_tokens_bucket`, `decision_cost_bucket` | Provider-reported input tokens and cost, summed in memory for each queued counter before bucketing. Absent when the provider reported no value. |
| `embedding_enabled`, `embedding_source`, `embedding_model` | Effective embedding enablement for page search or memory, with a fixed model list and `other` for custom models |
| `embedding_size_bucket`, `embedding_error` | Embedding inputs per inference batch in coarse size ranges, with `load_failed` and `inference_failed` as the only reported error codes. Inference and load failures use the standard latency buckets. |
| `embedding_reason` | Evidence available for an embedding failure, grouped as cache, download, runtime, inference or unknown |
| `memory_enabled`, `memory_steps_bucket` | Action Memory enablement and the range of reused steps in a replay attempt |
| `operation` values for tabs | `tab_reuse` in the same session, `tab_pickup` of another agent's finished tab, and `tab_reclaim` for a one-call saved read |
| `registry_consent` | Effective state of shared reads and task-pattern contribution at profile registration, diagnostics re-enable or preference changes |
| `catalog_usage` | A catalog resolution hit, resolution miss or successful verified read. Saved definitions can produce `page_hit` or `page_miss` on discovery, `page_read` on use, and `page_share` or `page_share_pending` on submission. `page_save` remains valid for historical local drafts. |
| `harness_target`, `setup_stage` | The selected setup harness, `multiple` for a group, or `browser_only`. Failed applied setups can identify runtime preparation, harness configuration, native-host planning or registration, applying changes, restart or marketplace. |
| `install_age_bucket` | `d7_plus` or `d30_plus` for a return at least 7 or 30 days after the first observed run |

The embedding allowlist is `snowflake-arctic-embed-xs`, `snowflake-arctic-embed-m`, `embeddinggemma-300m`, and `qwen3-0.6b-retrieval`. Size buckets are `zero`, `one`, `2_5`, `6_16`, and `gte_17`. Site batches, memory replay steps and embedding input sizes use the same ranges. Cached vectors do not count as inference. Enablement snapshots count observations of settings, which can occur multiple times for one installation.

A failed `site.test` validation counts as a failure even when the enclosing tool returns normally. A successful trace capture whose inline analysis fails counts as partial. A write batch counts verified and already-present items as complete. Verification describes the state observed in the browser during the call. The approval categories measure runtime requests and valid token resumptions. Expiry and reuse distinctions rely on local memory of up to 128 retired token digests for five minutes. The runtime cannot observe whether the caller asked a human, obtained a separate decision, or delegated the work. Search result and selection counts measure tool behavior. Ground truth about the intended target comes from a benchmark or an independent verification.

Decision input-token ranges are `zero`, `lt_1k`, `lt_10k`, `lt_100k`, and `gte_100k`. Provider-reported cost ranges in USD are `zero`, `lt_0_01`, `lt_0_10`, `lt_1`, and `gte_1`. Nonzero ranges start at the previous upper bound. Exact token totals and spend stay in memory for diagnostics, and only ranges are sent. The feature counts include decision requests made during browsing and exclude connection tests.

No browsed URLs or domains, page text, page titles, screenshots, DOM, clipboard contents, form values, selectors, search queries, credentials, profile names or IDs, session IDs, account IDs, paths, raw error messages, stacks, or tool arguments are included. Records use a strict allowlist schema in the native host. Unknown fields are rejected rather than forwarded. There is no session replay, autocapture, persistent analytics ID, fingerprint, or background browsing monitor.

The native host records its start after browser registration and updates its local running marker when its shutdown handler begins. A later host can count a dead process once as an **unclean exit** if the process left its marker behind. An older marker has unknown phase. The last recorded phase cannot identify the cause of exit. Live concurrent hosts are ignored. Local PIDs and generation tokens stay on the device. Remote tool outcome coverage begins once a host can be selected. Extension installs and updates are best effort while the extension can reach the native host.

## Delivery

The standard package sends diagnostics to Quindart's Cloudflare Zaraz HTTP Events API for forwarding to Google Analytics 4. Batches use a fresh client ID, a fixed receiver page label and bounded event parameters for browser and OS. The host discards the response body. The request body has no IP, raw user agent or geolocation. Zaraz receives normal connection metadata. The Cloudflare zone controls forwarding and consent.

A local operator can override the HTTPS receiver with `OPENCODE_BROWSER_TELEMETRY_URL`. The receiver must match the transport selected in the package. An empty override disables uploads and leaves the local diagnostics journal available while diagnostics are enabled.

Custom builds can use the standalone collector transport at `/v1/diagnostics`. It validates requests, discards malformed or oversized payloads before forwarding and denies advertising consent. Each GA4 request gets a fresh analytics client ID. When deployed as a Cloudflare Worker, the collector uses Cloudflare's request country and first-level region codes as GA4's `user_location`. It uses the validated diagnostics dimensions for GA4's `device` fields. The collector excludes source IPs, cities, coordinates and raw user-agent strings. Geography describes the network egress, which can differ when using a VPN or proxy. [Cloudflare request metadata](https://developers.cloudflare.com/workers/runtime-apis/request/#incomingrequestcfproperties) · [GA4 Measurement Protocol](https://developers.google.com/analytics/devguides/collection/protocol/ga4/reference)

### Location and device reporting

Zaraz's built-in GA4 tool can report its Worker location when **Hide Originating IP Address** is enabled. The HTTP Events API accepts an optional device IP but has no input to override geographic properties. Keep IP hiding enabled and use the receiver's **Country code** and **Region code** properties as event parameters if staying on Zaraz. In **Zaraz → Tag setup → Tools Configuration → Third-party tools → Google Analytics 4 → Edit**, select each diagnostics action, choose **Add Field → Add custom field**, and set `edge_country` to **Country code** and `edge_region` to **Region code**. Map `release`, `browser_family`, `browser_major`, `os_family` and any new diagnostics parameters from track properties of the same name where the action uses explicit mappings. Save and publish the Zaraz configuration. In GA4, create event-scoped custom dimensions for the mapped parameters you want to report under **Admin → Data display → Custom definitions**. Read `edge_country` and `edge_region` for Zaraz diagnostics because the Realtime map uses GA4's built-in geography. [Zaraz HTTP Events API](https://developers.cloudflare.com/zaraz/http-events-api/) · [Zaraz IP settings](https://developers.cloudflare.com/zaraz/faq/#google-analytics) · [Zaraz properties](https://developers.cloudflare.com/zaraz/reference/properties-reference/) · [Additional fields](https://developers.cloudflare.com/zaraz/custom-actions/additional-fields/)

For GA4's built-in country, region and device fields, deploy [the collector](../src/telemetry/collector.ts) as a Worker on the preferred proxied hostname's `/v1/diagnostics` route. Create the Measurement Protocol API secret under **GA4 Admin → Data streams → the web stream → Measurement Protocol API secrets**. Bind the stream ID as `GA4_MEASUREMENT_ID` and the API secret as `GA4_API_SECRET` in the Worker's **Settings → Variables and Secrets**. Keep request logging disabled. Set the package's `telemetry.transport` to `collector` and `telemetry.collectorUrl` to the HTTPS Worker route before building. The Worker emits `opencode_tool_outcome` and `opencode_runtime_health`. In **Reports → Realtime**, open **Event count by Event name** and inspect `release`, `operation` and the technical parameters. Check the **Country** comparison or Realtime map for the country of the testing connection. [Worker deployment](https://developers.cloudflare.com/workers/wrangler/commands/workers/#deploy) · [GA4 events report](https://support.google.com/analytics/answer/12926615)

On November 30, 2026, a synthetic batch reached GA4 Realtime through the Quindart Zaraz route. The processed Events report matched Realtime for fixture release `0.0.1`. One success event represented nine occurrences and one failure event represented one occurrence. The resulting fixture failure rate was 10%.

For a standalone collector pilot, start the receiver with `COLLECTOR_RELEASES` set to a comma-separated list of candidate versions. To stop forwarding immediately, restart it with `COLLECTOR_DISCARD=1`. It acknowledges requests with HTTP 204 and forwards zero events. For a Zaraz pilot, apply the release filter and disable forwarding in the zone's GA4 action. Ship the next package with its receiver URL cleared to stop client requests.

Uploads have a four-second timeout, no redirects and no cookies. Ordinary diagnostics have 250 counter slots and use at most 25 slots per request. Ordinary counters are lossy on shutdown, network failure or overflow. Tool execution does not wait for telemetry and retains its original result/error. The preference is checked before recording and uploading, including across concurrent host processes. Firefox permission is checked again before every host upload. A Firefox host discards pending in-memory diagnostics if the extension has already disconnected at shutdown.

### Setup and retention funnel

Sum `occurrences` for each operation on `opencode_runtime_health`.

| Operation | What it measures |
| --- | --- |
| `setup_completed` | First successful CLI setup per runtime directory. The CLI stages one local result per outcome, keeping the first pending attempt in each slot. Only the native host can upload it, subject to its normal preference and browser permission checks. A preference change invalidates earlier pending results. |
| `extension_connected` | First native-host registration by an extension, across browser profiles in the same runtime directory. |
| `first_tool_call` | First reported success among the four browser tools through a connected extension host. |
| `install_returned` | First host launch at or after each age threshold. An install first returning after 30 days can count in both buckets, so report each bucket separately. |

The first permitted host start establishes the local first-run time. Timestamp and milestone files stay on the machine. Each funnel event gets its own request and fresh client ID. Funnel events carry browser family and omit the browser version.

The host holds an exclusive local claim during each delivery and records completion only after a 2xx response. A failed request releases the claim for another permitted attempt. The first host to receive a 2xx wins attribution. Setup uses the saved target and release with that host's browser family. Connection, tool and return events use the first observation queued by the winning host. An interrupted acknowledgement can cause a duplicate on retry. Acknowledged setup failures free their slot for a later failure. Counts cover participating runtime directories.

Both event names and batch version 1 are preserved. Update standalone collectors to receive the new dimensions and codes. On HTTP 400 from a strict collector, the host can retry once with the older parameter shape and codes. Tool samples with new fields need a native host that understands those fields. Zaraz receives the full bounded counters through the existing track properties.

## Reports to prioritize

- Failure rate = failed, partial and timed-out **occurrences** divided by completed success, failed, partial and timed-out occurrences. Exclude approval/authorization pauses from failures.
- Break down by release, browser family/major, tool and operation.
- Rank error codes by occurrences and compare latency buckets across releases.
- Sum occurrences for replay and recovery categories. Multiply retry_count by occurrences before summing retries. Report unclean exits separately from tool outcomes.
- For embedding usage, sum occurrences for `operation=embedding` with `embedding_size_bucket` present. Include load failures when comparing reliability and group by `embedding_source` and `embedding_model`.
- For decision call counts, sum occurrences for `operation=decision` with `decision_input` present, grouped by `decision_route` and `decision_result`. Chart the distribution of token and cost buckets by route. A bucket describes all matching requests in that counter within the outgoing batch.
- For adoption, sum occurrences by `tool`, `observation_mode` and `post_observation_mode`. Use `memory_enabled` and `embedding_enabled` to compare settings snapshots, `memory_steps_bucket` for replay, and `catalog_usage` for catalog hit and miss counts.
- Group Site API outcomes by `site_stage`, `site_status` and `error_code`, and use the three batch ranges for workload and completion distributions. A `pending` save reports that the definition is awaiting registry review, including when the definition was already pending. Compare approval requests by `approval_reason` and resumed approvals by `approval_state`.

### GA4 custom definitions

Create event-scoped custom dimensions with these exact event parameter names. Reuse any already registered definitions.

| Report | Event parameters |
| --- | --- |
| Tool and runtime outcomes | `tool`, `operation`, `outcome`, `error_code`, `failure_stage`, `duration_bucket`, `adapter`, `release`, `recovery`, `replay` |
| Device breakdown | `browser_family`, `browser_major`, `os_family` |
| Zaraz geography, when mapped | `edge_country`, `edge_region` |
| Observation adoption | `observation_mode`, `post_observation_mode` |
| Decision assistance | `decision_provider`, `decision_route`, `decision_result`, `decision_input`, `decision_tokens_bucket`, `decision_cost_bucket` |
| Local embeddings | `embedding_enabled`, `embedding_source`, `embedding_model`, `embedding_size_bucket`, `embedding_error` |
| Action Memory | `memory_enabled`, `memory_steps_bucket` |
| Site registry | `registry_consent`, `catalog_usage` |
| Setup and retention funnel | `harness_target`, `install_age_bucket`. Reuse `operation` and `outcome`. |

Register `occurrences` and `retry_count` as event-scoped custom metrics with the **Standard** unit. `occurrences` is the frequency to sum. `retry_count` is the per-occurrence retry count and needs occurrence weighting for totals. Decision token and cost ranges are dimensions. [GA4 custom definitions](https://support.google.com/analytics/answer/14240153) · [GA4 custom metrics](https://support.google.com/analytics/answer/14239619)

Start with these 15 additional event-scoped definitions. In Zaraz, map each selected custom GA4 action field to a track property of the same name.

| GA4 action | New dimensions |
| --- | --- |
| Both diagnostics events | `plugin_version`, `extension_version`, `host_version` |
| `opencode_tool_outcome` | `site_stage`, `site_status`, `site_batch_size`, `site_batch_completed`, `site_batch_unresolved`, `approval_state`, `approval_reason`, `diagnostic_stage`, `command_phase`, `search_result` |
| `opencode_runtime_health` | `setup_stage`, `embedding_reason` |

For the tool action, the 13 new fields plus `tool`, `operation`, `outcome`, `error_code`, `failure_stage`, `release`, `occurrences`, `retry_count`, `edge_country` and `edge_region` use 23 parameter slots. Count existing mappings and any reserved parameters when configuring the action. Keep the runtime action within the same 25-parameter ceiling for each event. The standalone collector gives core outcomes, counts and stage fields precedence if a record exceeds that ceiling. Raw collector batches and Zaraz track properties retain the complete allowlisted record.

### Local diagnostics summary

Run `opencode-chromium diagnostics summary` for local call counts by release, browser, adapter, tool, outcome, and failure stage. The JSON includes first and last seen times, total elapsed and stage times, request and response JSON byte counts, retries, and how often mutation dispatch was acknowledged or uncertain. An acknowledgement records what the browser runtime reported. Verification of the effect belongs to the caller or benchmark fixture.

The local summary can include profile selection failures even when the call never reached a browser host. Approval requests, declined uploads, and an invalid or expired approval token have their own categories and are excluded from the failure-rate denominator. Byte counts measure the tool's JSON. Model provider usage is measured by the benchmark.

The journal uses the same diagnostics preference and environment opt-outs. It keeps up to seven days of bounded, best-effort records on this machine and reports the current preference generation. Busy queues, closed processes, and failed writes can leave gaps. Exact times and byte counts stay local, and records contain only the allowlisted fields even when the upload endpoint is unconfigured.

These metrics measure participating traffic. Opt-outs and dropped batches mean they cannot establish total installations, unique people, or complete crash counts.

Before release, update Chrome Web Store privacy-practice disclosures and the Firefox listing to match this policy. Collection is for product reliability; it is not used for advertising.
