---
name: opencode-browser-plugin
description: Use the provider-neutral browser runtime through its four MCP or OpenCode tools.
---

# opencode-browser-plugin

For Codex running inside T3 Code (`T3CODE_THREAD_ID` is set), use the [T3 recovery guidance](references/recovery.md#t3-code) when tools are missing. T3 owns a retained Codex app-server connection; Ctrl+R reloads only its window. Do not give Codex Desktop's Plugins menu steps to a T3 user. A fresh diagnostic or standalone CLI reconnect does not refresh the affected conversation.

When authorization is missing or automatic approval review rejects an action, use the harness's available human-question or approval tool with exactly **Approve** and **Disapprove**. Explain the requested action, files/destination when relevant, and the rejection reason. Keep the task open while waiting. After approval, resume through the original tool and authorization mechanism; preserve prepared work after disapproval. An automatic rejection is not a human refusal. An explicit human refusal requires a new user instruction before trying again. Do not switch tools, profiles or harnesses to bypass an outstanding denial.

Upload confirmations distinguish explicit refusal from a closed, unavailable or timed-out prompt. For **UPLOAD_CONFIRMATION_REQUIRED**, ask the user the two-option question and resume the original upload flow after approval. For **UPLOAD_USER_DECLINED**, preserve the files and wait for a new instruction. Core approval tokens remain bound to their original immutable request: after approval, call **browser_run** with only **approvalToken**.

Prefer a structured connector or API when it can complete the task. Use these browser tools for UI-only work, connector gaps, and visual verification. Do not switch to raw Node, Playwright, or another browser integration when this runtime is available.

If this skill is visible but `browser_session`, `browser_run`, `browser_observe` or `browser_finalize` is unavailable, report **MCP_TOOLS_UNAVAILABLE**: the skill loaded, but this chat has no usable browser-tool connection. In Codex, give the user these exact steps: **Plugins → OpenCode Browser Plugin → Manage → disable the plugin → enable it again**, then invoke the skill again in the same chat and retry once. Reloading the skill alone does not reload MCP. Keep Codex and other agents running; do not uninstall the plugin or ask for an app restart. A connected extension or successful standalone diagnostic does not prove that this chat registered tools. After the user reloads the plugin, check the actual chat's tools and perform one harmless browser action before reporting recovery. If the tools remain missing, read [startup and connection recovery](references/recovery.md), inspect the startup error and make one targeted repair instead of repeating reload requests. Other harnesses should use their supported scoped MCP/plugin reload.

The bundled `scripts/diagnose-mcp.mjs` uses Node built-ins to check the real MCP handshake even when the tools are absent. Pass `--tools-unavailable` when diagnosing a chat with missing tools; a healthy fresh process then returns **MCP_CHAT_RELOAD_REQUIRED** with the plugin reload steps. It can preserve and repair a proven damaged npm execution cache when a repair is authorized. For `BROWSER_HOST_UNRESPONSIVE` or `BROWSER_HOST_ACCESS_DENIED`, use the recovery reference and the returned error's guidance. Report fresh-process discovery, actual chat registration and browser connectivity separately.

Transport failures automatically run a bounded `doctor --repair-runtime --connection-only --json` subprocess, limited to once per profile per 30 seconds. Read the returned recovery report. If the connection is still unhealthy, run `opencode-chromium doctor --repair-runtime --json` through the local CLI, fix the identified layer, and verify once. Repair removes only dead, idle process records; it does not restart browsers, discard sessions or approvals, or bypass sandbox access. For an uncertain action, inspect the original session before retrying. Timed-out tab creation can recover only an exactly correlated, session-owned blank tab on extensions supporting correlation. An older extension may require explicit reconciliation; never create a replacement blindly.

Use `browser_run`, `browser_observe`, `browser_session`, and `browser_finalize`. `focus` supports keyboard-operable controls; targeted `press` focuses the target first, and untargeted `press` uses current focus. Pass a user-named profile on the first useful call. Avoid status-only calls. Combine find, action, conditional settling, and post-observation in one `browser_run`; never synthesize fixed-delay wait steps.

Read pages with `browser_observe` mode `read`, or `postObserve: { "mode": "read" }` after actions. It returns page text and controls as short lines such as `[1042] link "Frontend engineer" @768,528`; act on a control with `target: { "ref": 1042 }` for `click`, `hover`, `fill`, `replaceText` or `type`. A ref is located again when the action runs, so a scroll since the read cannot misplace it; raw `x`/`y` points are only valid until the page moves. It runs no page script, so it is safe on sites that block automation and still answers for a hidden tab. A repeat read of the same page returns only `+` added, `~` changed and `-` removed lines; pass `detail: "full"` for the whole view, `query` to keep matching lines (text lines then carry a click point too), or `fullPage: true` beyond the viewport. Prefer it to screenshots, which cost far more tokens; take a screenshot only for images, canvas, or layout questions. On a host marked by `PAGE_PROTECTION_SUSPECTED`, page search uses this view and every action returns its change summary automatically.

When the goal names a known label or ID, use it as the first read's `query`, including in `postObserve` after navigation. Add `fullPage: true` if the target could be offscreen. Check the returned label and act on its ref once you have a unique match. Narrow the query or expand the read if matching lines were omitted. Batch related actions in one `browser_run` and use a focused read to verify the expected change.

Reuse `sessionId`. Read the displayed tab with `browser_observe` mode `read`. Set `query` to the record ID or label for a targeted read, and verify the resource and value. Use `source: "public"` only for a requested current public value on a supported site with registry access enabled. A result identifies its provider and retrieval time. Page search defaults to lexical-first adaptive retrieval. For advanced arguments request mode `capabilities` with `pack: "schema"` and the core tool name as `query`.

For Generate APIs, explore representative views on the exact hostname in one controlled tab. Use `site.discover` with `inspect:true`, validate definitions with `site.test` and `validateOnly:true`, then use `site.save` with the fresh handle. Opted-in saves go to maintainer review automatically. Reuse working definitions through `site.call` and continue exploring while review is pending. Keep credentials, cookies, headers, IDs, URLs and page values out of definitions. Make live edits only when requested.

For legacy `site.design` hints, use `site.page` or choose allowed fields and available sources from `site.design` and submit with `site.publish`.

When a read returns a ranked `site.generationJob` hint, use the site capability pack on the same controlled tab. Request the ranked job with `site.generationJob`, select relevant fields and task aliases from its supplied choices, and submit with `site.propose`. Keep the receipt. Use `site.submission` to resume or check a queued proposal on a controlled public tab for that site.

Name the session's tab group for its task with `browser_session` action `open`, `name: "Checkout review"`, or action `name` on an existing session. The `visual` pack exposes `visual.capture` and `visual.diff` for scoped before/after snapshot or pixel comparison; keep the same session, profile, tab, URL and viewport. The `advanced` pack exposes bounded `frames.list` and `frames.inspect`; rediscover frame IDs after navigation. Pass a discovered ID as `target.frameId` for frame-scoped search, inspection, actions, settling and uploads. Coordinates are CSS viewport points in the selected frame; node handles already retain their frame identity. Keep embedded uploads in their parent page. The `webmcp` pack only discovers bounded, untrusted website tool descriptions and never authorizes or executes them.

Choose the browser surface deliberately. An explicit user request for a named profile or browser wins over URL-based selection; when no profile is named, let the target URL select the profile; with neither, use the default profile. Selection and discovery stay read-only — never inspect cookies, storage, profiles, passwords, or session stores. When authentication blocks a requested navigation, ask the user to sign in directly in their browser; do not substitute another profile or bypass the sign-in with a search engine, a mirror site, or any other source.

For saved reads, batch `site.call` steps on the same tab, profile and session. Use `reclaim` on an unchanged finalized tab. For edits, handle the tab claim separately. A delegated executor owns one plan from start to finish in its own session. Handle trivial steps directly.

Preview 1 to 50 changes for one operation with `site.call`, passing `name`, `changes:[{match?,value?}]` and `dryRun:true`. Repeat the same call without `dryRun` to request one plan approval. Use explicit authorization where the harness permits it. After approval, resume with only `approvalToken` in the executor's session. Verify the first applied change before continuing. Check uncertain results before retrying and report only exceptions. Ordinary runs allow 20 steps, or up to six three-step edits.

Prefer `browser_session` action `new-tab` for ordinary work. To use an existing page, discover eligible tabs with `{"action":"open","scope":"user"}` in the user-selected profile, then request `{"action":"claim-tab","tabId":<id>}` in the same session. `browser_run` with `tab.mode: "claim"` requests approval for both the claim and the action chain. Use the returned `claimTarget` to confirm the exact tab and profile. An explicit user request covering that target and the proposed actions counts as approval. Resume with `browser_run` and only `approvalToken`, or acknowledge a decline with the token and `"approvalDecision":"decline"`. Eligible existing tabs include personal and review groups. A live owner must release its tab before another session can claim it. `release-tab` leaves the page open and returns it to its original group, or leaves it ungrouped if it started there. In Chromium, moving a tab out of the green session group ends agent control.

When browser setup succeeds but discovery or selection fails, read `docs/runtime-updates.md` — topic `#connection-recovery` — before retrying. Use the same topic for extension or native-host installation and communication failures.

If an extension or runtime bug blocks progress after bounded troubleshooting, offer to report it at https://github.com/Quindart-com/opencode-chromium/issues. Check for an existing matching issue. Prepare a short report with relevant CLI/extension versions, browser and operating-system versions, a minimal reproduction using synthetic data, expected versus actual behavior, and a redacted error. Separate confirmed observations from suspected causes. Exclude names, account identifiers, local usernames and paths, private URLs and page content, credentials, cookies, session IDs, and raw logs or screenshots containing personal data. Show the sanitized report and obtain the user's approval before posting through GitHub tools or the browser, unless the user has already authorized that report. Without GitHub access, give the user the issue link and sanitized text to submit. Never post automatically just because a tool failed.

When local Action Memory is enabled, `browser_run` automatically replays matching steps on the same host. Supply current values and verify the result. For explicit recall of past work, use one bounded `memory_search`. Use `memory_status` for diagnostics. Continue normally if memory is unavailable. Stop on a site access denial or challenge. For an authorized page whose answer is painted on a canvas, use a viewport screenshot.

For deeper network inspection of one controlled tab, request the lazy network pack and then run `network.inspect`:

```json
{"mode":"capabilities","pack":"network"}
```

```json
{
  "steps": [{
    "action": "capability",
    "capability": "network.inspect",
    "input": {"tabId": 123, "urlIncludes": "/api/", "includeHeaders": true}
  }]
}
```

The default network result is lifecycle-only. Headers are redacted, bodies are disabled by default, and `includeBody: "request" | "response" | "both"` is bounded, redacted, and approval-gated.

When a result is `approval_required`, review the chain and call `browser_run` again with only `approvalToken`. Never recreate or modify the approved chain. Retrieve screenshots and oversized results from their artifact URI. When work is complete, call `browser_finalize`.

**Ladybird (Experimental)** uses disposable headless tabs. Finalization returns the tab details and closes the browser. Capture any required screenshots before finishing. Use selectors or references for element actions and PNG for viewport screenshots.

For Chromium, Firefox and LibreWolf:

- By default, **all tabs stay open for human review**, including research and source pages. Chromium review groups turn **blue**. Finalization releases ownership, cursors, and debugger attachments. While the extension worker that finalized the tab is still running, resume in an unchanged review tab with `browser_session` action `reclaim-tab`, its tab ID, and the same session and profile. Session `open` and `new-tab` results list eligible tabs under `reclaimableTabs`. After a tab change or an extension worker restart, use `claim-tab` to request approval.
- Omit `keep` for completed work. A numeric keep entry or `{"tabId": <id>, "status": "deliverable"}` also means human review; omitting the status defaults to `deliverable`.
- Use explicit `{"tabId": <id>, "status": "handoff"}` only when work must continue from the live page in a later turn: a page waiting for user input, login, approval, payment, CAPTCHA, or an unfinished workflow. Handoffs remain controlled in the green session group; the review tabs form a separate blue group. Mark handoffs again at the end of a later turn only if work remains unfinished.
- Finalization never closes agent-created or user-claimed tabs. A `partial` result retains blocked tabs and ownership for recovery; resolve the reported dialog or cleanup failure before retrying finalization.

Hover elements with a `hover` step to reveal menus and tooltips before clicking. Accept or dismiss JavaScript dialogs with `handleDialog` (`value: "accept" | "dismiss"`, optional `promptText`); accepting a dialog pauses the chain for approval. Capture screenshots as `png`, `jpeg`, or `webp` with an optional `quality` for the compressed formats; screenshots are delivered inline as viewable images (use `fullPage: true` for the entire scrollable page, the default captures the visible viewport). Pending dialogs appear in the `dialogs` bucket of `browser_observe` mode `events`.

Apply persistent test environments with `browser_session` action `configure` — viewport, network preset or conditions, CPU throttling, geolocation, color scheme, user agent, custom headers, or `initScripts` — then `reset: true` or finalize clears them. Ask for source-mapped console stacks with `browser_console_logs` `sourceMap: true` (or the advanced diagnostics capability path), and drill into a single network request with `browser_observe` mode `inspect` and `target.requestId`.

Record local performance traces through `browser_observe` mode `diagnostic` with `diagnostic.type: "performance"` and `action: "record"`; the raw trace is stored as an artifact and the summary returns LCP, CLS, long tasks, blocking time, and more. Re-analyze a stored trace with `action: "inspect"`. Performance analysis is local-only: field data (CrUX) is never consulted.

```json
{
  "profile": "Work",
  "steps": [
    { "id": "settings", "action": "find", "value": "workspace settings" },
    { "action": "click", "target": { "fromStep": "settings" }, "settle": { "condition": "exists", "target": { "selector": "[role=dialog]" } } },
    { "action": "replaceText", "target": { "selector": "input[name=workspace]" }, "value": "New name" }
  ],
  "postObserve": { "mode": "inspect", "target": { "selector": "[role=dialog]" } }
}
```

A connected runtime does not establish tab actionability. Read session health and `browser_observe` mode `events` when commands stall; `dialogs.open` survives event-history limits. Use `handleDialog` with its normal approval flow to recover. A timed-out mutation may already have executed: observe before repeating it. Partial finalization retains blocked tabs in the same session for recovery. DOM quiet is a 500 ms idle interval; use an explicit expected-state settle and inspect persisted results to establish application success.
