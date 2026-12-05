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
| `duration_bucket` | Under 100 ms, 500 ms, 2 s, 10 s, 30 s, or at least 30 s |
| `retry_count` | Actual automatic read-operation retries, capped at 20 per tool call |
| `recovery`, `replay` | Bounded recovery / action-memory outcome categories |
| `release` | The plugin or host version. Install and update events use the extension version. |
| `browser_family`, `browser_major`, `browser_version`, `os_family` | Browser family, major version and version exposed by the browser, plus OS family. Some browsers expose only a reduced version. |
| `decision_provider`, `decision_result` | Jev, Luna or none, with selected, abstained, timeout, unavailable, cache or skipped |
| `registry_consent` | Changes to shared reads or task-pattern contribution, recorded as enabled or disabled |
| `catalog_usage` | Catalog resolve hit, resolve miss or successful verified catalog read |

No browsed URLs or domains, page text, page titles, screenshots, DOM, clipboard contents, form values, selectors, search queries, credentials, profile names or IDs, session IDs, account IDs, paths, raw error messages, stacks, or tool arguments are included. Records use a strict allowlist schema in the native host. Unknown fields are rejected rather than forwarded. There is no session replay, autocapture, persistent analytics ID, fingerprint, or background browsing monitor.

The native host records its start after browser registration. It leaves a local running marker with the release, browser family/version and local preference generation. A later host can count a dead process once as an **unclean exit**, which can indicate a crash, forced termination or shutdown. Live concurrent hosts are ignored. Local PIDs and generation tokens stay on the device. Remote tool outcome coverage begins once a host can be selected. Extension installs and updates are best effort while the extension can reach the native host.

## Delivery

The standard package sends diagnostics to Quindart's Cloudflare Zaraz HTTP Events API for forwarding to Google Analytics 4. Batches use a fresh client ID, a fixed receiver page label and bounded event parameters for browser and OS. The host discards the response body. The request body has no IP, raw user agent or geolocation. Zaraz receives normal connection metadata. The Cloudflare zone controls forwarding and consent.

A local operator can override the HTTPS receiver with `OPENCODE_BROWSER_TELEMETRY_URL`. The receiver must match the transport selected in the package. An empty override disables uploads and leaves the local diagnostics journal available while diagnostics are enabled.

Custom builds can use the standalone collector transport at `/v1/diagnostics`. It validates requests, discards malformed or oversized payloads before forwarding and denies advertising consent. Each GA4 request gets a fresh analytics client ID. When deployed as a Cloudflare Worker, the collector uses Cloudflare's request country and first-level region codes as GA4's `user_location`. It uses the validated diagnostics dimensions for GA4's `device` fields. The collector excludes source IPs, cities, coordinates and raw user-agent strings. Geography describes the network egress, which can differ when using a VPN or proxy. [Cloudflare request metadata](https://developers.cloudflare.com/workers/runtime-apis/request/#incomingrequestcfproperties) · [GA4 Measurement Protocol](https://developers.google.com/analytics/devguides/collection/protocol/ga4/reference)

### Location and device reporting

Zaraz's built-in GA4 tool can report its Worker location when **Hide Originating IP Address** is enabled. The HTTP Events API accepts an optional device IP but has no input to override geographic properties. Keep IP hiding enabled and use the receiver's **Country code** and **Region code** properties as event parameters if staying on Zaraz. In **Zaraz → Tag setup → Tools Configuration → Third-party tools → Google Analytics 4 → Edit**, select each diagnostics action, choose **Add Field → Add custom field**, and set `edge_country` to **Country code** and `edge_region` to **Region code**. Map `release`, `browser_family`, `browser_version`, `os_family` and any new diagnostics parameters from track properties of the same name where the action uses explicit mappings. Save and publish the Zaraz configuration. In GA4, create event-scoped custom dimensions for the mapped parameters you want to report under **Admin → Data display → Custom definitions**. Read `edge_country` and `edge_region` for Zaraz diagnostics because the Realtime map uses GA4's built-in geography. [Zaraz HTTP Events API](https://developers.cloudflare.com/zaraz/http-events-api/) · [Zaraz IP settings](https://developers.cloudflare.com/zaraz/faq/#google-analytics) · [Zaraz properties](https://developers.cloudflare.com/zaraz/reference/properties-reference/) · [Additional fields](https://developers.cloudflare.com/zaraz/custom-actions/additional-fields/)

For GA4's built-in country, region and device fields, deploy [the collector](../src/telemetry/collector.ts) as a Worker on the preferred proxied hostname's `/v1/diagnostics` route. Create the Measurement Protocol API secret under **GA4 Admin → Data streams → the web stream → Measurement Protocol API secrets**. Bind the stream ID as `GA4_MEASUREMENT_ID` and the API secret as `GA4_API_SECRET` in the Worker's **Settings → Variables and Secrets**. Keep request logging disabled. Set the package's `telemetry.transport` to `collector` and `telemetry.collectorUrl` to the HTTPS Worker route before building. The Worker emits `opencode_tool_outcome` and `opencode_runtime_health`. In **Reports → Realtime**, open **Event count by Event name** and inspect `release`, `operation` and the technical parameters. Check the **Country** comparison or Realtime map for the country of the testing connection. [Worker deployment](https://developers.cloudflare.com/workers/wrangler/commands/workers/#deploy) · [GA4 events report](https://support.google.com/analytics/answer/12926615)

On November 30, 2026, a synthetic batch reached GA4 Realtime through the Quindart Zaraz route. The processed Events report matched Realtime for fixture release `0.0.1`. One success event represented nine occurrences and one failure event represented one occurrence. The resulting fixture failure rate was 10%.

For a standalone collector pilot, start the receiver with `COLLECTOR_RELEASES` set to a comma-separated list of candidate versions. To stop forwarding immediately, restart it with `COLLECTOR_DISCARD=1`. It acknowledges requests with HTTP 204 and forwards zero events. For a Zaraz pilot, apply the release filter and disable forwarding in the zone's GA4 action. Ship the next package with its receiver URL cleared to stop client requests.

Uploads have a four-second timeout, no redirects, no cookies and no retry backlog. The queue is limited to 250 distinct counter combinations, with at most 25 combinations per request. Data is intentionally lossy on shutdown, network failure or overflow. Tool execution does not wait for telemetry and retains its original result/error. The preference is checked before recording and uploading, including across concurrent host processes. Firefox permission is checked again before every upload. A Firefox host discards its pending batch if the extension has already disconnected at shutdown.

## Reports to prioritize

- Failure rate = failed, partial and timed-out **occurrences** divided by completed success, failed, partial and timed-out occurrences. Exclude approval/authorization pauses from failures.
- Break down by release, browser family/major, tool and operation.
- Rank error codes by occurrences and compare latency buckets across releases.
- Sum occurrences for replay and recovery categories. Multiply retry_count by occurrences before summing retries. Report unclean exits separately from tool outcomes.

### Local diagnostics summary

Run `opencode-chromium diagnostics summary` for local call counts by release, browser, adapter, tool, outcome, and failure stage. The JSON includes first and last seen times, total elapsed and stage times, request and response JSON byte counts, retries, and how often mutation dispatch was acknowledged or uncertain. An acknowledgement records what the browser runtime reported. Verification of the effect belongs to the caller or benchmark fixture.

The local summary can include profile selection failures even when the call never reached a browser host. Approval requests, declined uploads, and an invalid or expired approval token have their own categories and are excluded from the failure-rate denominator. Byte counts measure the tool's JSON. Model provider usage is measured by the benchmark.

The journal uses the same diagnostics preference and environment opt-outs. It keeps up to seven days of bounded, best-effort records on this machine and reports the current preference generation. Busy queues, closed processes, and failed writes can leave gaps. Exact times and byte counts stay local, and records contain only the allowlisted fields even when the upload endpoint is unconfigured.

These metrics measure participating traffic. Opt-outs and dropped batches mean they cannot establish total installations, unique people, or complete crash counts.

Before release, update Chrome Web Store privacy-practice disclosures and the Firefox listing to match this policy. Collection is for product reliability; it is not used for advertising.
