# MCP integration

For [supported clients](../README.md#agent-setup), setup writes the MCP configuration for you. Use the following example for an MCP client that accepts a JSON `mcpServers` configuration.

## Manual configuration

Complete the [browser setup](../README.md#quick-start) to install the extension and local bridge. Add this server to your client’s MCP configuration, keeping any existing server entries.

```json
{
  "mcpServers": {
    "opencode-browser-plugin": {
      "command": "npx",
      "args": ["-y", "opencode-chromium@latest", "mcp"]
    }
  }
}
```

Reconnect MCP and try the [first prompt](../README.md#try-your-first-prompt). Look for `browser_run`, `browser_observe`, `browser_session`, and `browser_finalize` in your client’s tool list.

## Running from source

From a development checkout, choose the first command for stdio or the second for HTTP.

```powershell
bun src/adapters/mcp/server.ts
bun run mcp:http
```

Options:

```text
--transport=stdio|http
--host=127.0.0.1
--port=3210
--auth-token-env=AGENT_BROWSER_AUTH_TOKEN
--allowed-origin=PATTERN
--blocked-origin=PATTERN
```

The public surface is exactly `browser_run`, `browser_observe`, `browser_session`, and `browser_finalize`. Internal operations remain implementation details behind those four tools.

Origin policy is server-level and never per-call. `--allowed-origin` and `--blocked-origin` accept globs such as `https://*.example.com`; equivalent environment variables are `AGENT_BROWSER_ALLOWED_ORIGINS` and `AGENT_BROWSER_BLOCKED_ORIGINS` (comma- or semicolon-separated). Requested navigations and subsequent controlled-page URLs are checked. Redirect detection does not prevent the initial network request; see [policy limits](security.md). Uploads can be restricted with `AGENT_BROWSER_ALLOWED_FILE_ROOTS`.

Cloud or remote MCP clients use the same core contract. For tab-level network debugging, call `browser_observe` with `mode: "capabilities"` and `pack: "network"`, then execute the returned `network.inspect` capability through `browser_run`; it is intentionally not registered as a fifth MCP tool.

stdio reserves stdout for MCP JSON-RPC. HTTP is loopback-only by default and refuses non-loopback binding without a bearer token. `/healthz` reports the contract version and server health; `/mcp` serves Streamable HTTP.

Artifacts are registered as resources using `browser://sessions/{sessionId}/artifacts/{artifactId}`. Screenshots and oversized values are not injected into the ordinary model context.

Programmatic clients can use `structuredContent` for the complete reply. The text can omit the plugin version, an echoed profile ID, and artifact IDs already in the URI. An element without a `frameId` inherits `observation.frameId`. Treat node and document IDs as opaque strings.

## Reading pages

`browser_observe` with `mode: "read"` returns the page as compact text instead of pixels. Each control gets a short line with a ref and a click point, such as `[1042] link "Frontend engineer" @768,528`. Pass `postObserve: { "mode": "read" }` to `browser_run` to read the page again after a set of actions.

```json
{ "action": "click", "target": { "ref": 1042 } }
```

- **Refs** work with `click`, `hover`, `fill`, `replaceText` and `type`. The control is located again when the action runs, so a scroll since the read cannot misplace it. Raw `x`/`y` points are valid only until the page moves.
- **Repeat reads** of the same page return only `+` added, `~` changed and `-` removed lines. Pass `detail: "full"` for the whole view, `query` to keep matching lines, or `fullPage: true` to include content beyond the viewport.
- **Reads work in background tabs** without running page scripts. Browser restrictions still apply to protected pages. On a host marked `PAGE_PROTECTION_SUSPECTED`, page search uses this view and every action returns its change summary automatically.

Prefer reads to screenshots, which cost far more tokens. Use screenshots for images, canvas and layout questions. Background agent tabs keep rendering without being brought forward, so pointer input and screenshots work there, and several agents can work in parallel.

If the goal already names a record or control, give its exact label or ID to the navigation's `postObserve`, for example `{ "mode": "read", "query": "INV-1042", "fullPage": true }`. Combine the query and full-page scope when the target could be below the fold. Check the returned control label and ref. If the view omits matching lines, narrow the query or expand the read before choosing a target. Use a targeted read for the expected confirmation after the action.

## Optional capabilities

Discover a pack with `browser_observe` using `mode: "capabilities"` and the pack name. Execute a capability in `browser_run`: `{ "action": "capability", "capability": "visual.capture", "input": { "kind": "both" } }`. Pass the same profile, session and controlled tab throughout.

| Pack | Capabilities | Use |
| --- | --- | --- |
| `visual` | `visual.capture`, `visual.diff`, map and screenshot | Capture a `snapshot`, `pixels`, or `both` baseline. Pass the returned `baseline` URI to `visual.diff`; get added/removed/changed controls, changed-pixel ratio, bounds and a highlighted PNG artifact. |
| `advanced` | `frames.list`, `frames.inspect` | Discover up to 20 frames at depth 3 by default; explicit ceilings are 50 frames and depth 8. Inspect by returned `frameId`, with up to 2,000 characters by default. |
| `webmcp` | `webmcp.discover` | Discover experimental website tools, up to 20 entries by default (maximum 30). Schemas and descriptions are bounded. Discovery never executes a tool. Unavailable browsers return `supported: false`. |
| `network` | `network.inspect` | Inspect request lifecycle, timings, failures and redacted headers; request/response bodies need explicit approval. |
| `events` | `events.console`, `events.network` | Read bounded tab events; console inspection supports source maps on explicit request. |

Pixel comparisons use a per-channel tolerance (`threshold`, default 0.1), not perceptual similarity. Baselines belong to their original session, profile, tab and URL, expire with other artifacts, and require matching dimensions. Use a stable viewport or `clip` (maximum 1,600 × 1,200, two million pixels), settle the relevant state and avoid animations. Large or non-PNG captures fail explicitly. Changes outside the capture/visible control set are not measured.

Use `frames.list`, then pass a returned ID as `target.frameId` to search, inspect, extract, focus, click, press, fill, assert, settle, or upload inside that frame. The default stays the top document; searches do not automatically combine every frame. Search results carry frame identity, and node handles retain their frame and document identity. Rediscover after frame navigation or replacement. Both same-origin and cross-origin frames follow the existing origin policy and tab ownership checks.

Coordinates with a frame target are CSS viewport coordinates within that frame. Trusted input and the visible cursor are translated through its ancestors. An unresolved iframe coordinate target returns `FRAME_TARGET_REQUIRED`; a covered ancestor returns `FRAME_OBSTRUCTED`. Rotated or perspective-transformed frames return `UNSUPPORTED_FRAME` for coordinate input. Keep the embedded parent open when uploading. File selection (`set:true`) confirms the browser received files; verify the application's preview or crop state separately.

`focus` accepts focusable controls, including links, buttons, readonly inputs, selects and contenteditable regions. `press` with a target focuses it before dispatch; without a target it uses current focus. Enter retains its approval flow. Ordinary Chromium clicks preserve background page activation; controls requiring trusted pointer input can use `diagnostics.cdp` after inspecting a fresh screenshot. Convert image coordinates to CSS viewport coordinates using the returned capture geometry, send matched mouse press/release events, then verify the resulting UI and native-dialog events.

Observations include `observation.capturedAt`, `documentId`, `frameId`, revision and scope. DOM quiet means 500 ms without relevant changes, not proof that the application saved a value. Use an explicit `settle` condition for the expected outcome and reopen persisted settings when appropriate. Unsettled or uncertain mutations are excluded from successful memory recipes.

The extension's runtime connection is separate from tab health, returned with session tab listings. Check `browser_observe` mode `events` for `dialogs.open` when page commands stall. Event reads and `handleDialog` use a recovery path without attaching first; accepting a prompt still requires approval. Timeout details identify phase, method, tab and known dialog type. A timeout can occur after a mutation ran: inspect current state before repeating it. `browser_finalize` can return `status:"partial"` with per-tab results; handle the blocked dialog and finalize again using the same session.

Name tab groups with `browser_session` action `open`, `name: "Checkout review"`, or action `name` to rename an existing session. Browsers without native groups keep the session label internally.

For Chromium performance traces, use `browser_observe` with `mode: "diagnostic"`, `diagnostic: { "type": "performance", "action": "record", "durationMs": 1000 }`. The trace stays in a local artifact and the result includes timing insights. Re-analyze with action `inspect` and `artifact` set to that URI. Firefox reports tracing as unsupported.

## Codex configuration

For the published package, use the [Codex guide](codex.md#one-command-setup). The following example uses a local development build.

```toml
[mcp_servers.opencode-browser-plugin]
command = "bun"
args = ["C:\\absolute\\path\\to\\dist\\adapters\\mcp\\server.js"]
required = true
startup_timeout_sec = 20
tool_timeout_sec = 120
enabled_tools = ["browser_run", "browser_observe", "browser_session", "browser_finalize"]
default_tools_approval_mode = "writes"
```
