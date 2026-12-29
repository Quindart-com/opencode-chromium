# Runtime operations

opencode-chromium separates the globally installed CLI, stable controller, desired managed release, active workers, harness adapters, and browser extension. They can legitimately have different versions. Compatibility is negotiated from control-protocol and tool-contract capabilities, not version equality.

Run `opencode-chromium setup --all` once to install the fixed controller and stable `host.mjs`, `mcp.mjs`, and `plugin.mjs` launchers. Harness and native-messaging configuration always targets those launchers, never a release directory or source checkout. Credentials, memory, artifacts, profiles, and settings remain in stable data directories outside immutable releases.

For a 1.x host, use `npx -y opencode-chromium@latest setup --all` in a terminal so setup runs from the current published package, rather than the old installed CLI. Run it outside a source checkout and use Node.js 24 or newer. After browser work finishes, choose **Reconnect local bridge** in the extension and reconnect MCP in your agent once. The older host cannot install the new controller through its update API; the extension shows this setup path instead of repeatedly offering an update that cannot start. Saved keys and tabs are preserved.

## Blue-green activation

An update is downloaded into a separate staging directory and checked for package identity, version, required entrypoints, and build integrity. With automatic updates enabled, the controller waits until requests and pending approvals have finished and the runtime has been quiet for at least 10 seconds. It then atomically publishes the verified release as the desired runtime. A staging or activation failure leaves the selected runtime in place. Failed downloads back off before retrying, and automatic checks pause while offline.

After an extension reload, MCP checks for the returning profile on its regular 15-second heartbeat and tells the agent to refresh its tool list. Managed stdio connections also check for new runtime builds before requests and while idle. The controller keeps the connection open and switches workers only after calls, sessions and approvals finish and the new worker completes a compatible handshake. If startup fails, the old worker keeps serving requests. A change to the protocol or capabilities requires a new client connection. Existing processes pick up this controller on their next normal start.

Browser compatibility is negotiated separately from package versions. Every published runtime declares the extension wire contracts it supports and must retain the immediately previous contract. A legacy extension that does not advertise a contract is treated as contract 1. The stable broker routes that browser profile to the desired release when compatible or to the retained fallback otherwise, so npm/CLI publication can safely precede Chrome Web Store approval. Raw version skew is informational and never disables browsing.

The last successfully active, unleased release becomes the fallback. Desired and fallback releases are retained. Older releases are eligible for collection only after seven days and only when no live lease references them. Rollback assigns fallback as desired and uses the same drain process; it does not terminate user sessions.

Lease cleanup is proof-based rather than age-based. A clean disconnect with unfinished sessions leaves a non-blocking tombstone; a crash leaves its last heartbeat. After a five-minute grace period, authenticated controller reconciliation requires the owner to be closed or dead, any recorded approval to be absent or expired, no live replacement lease to claim the same session ID, and the extension to report no pending command, upload approval, or native dialog. Reconciliation detaches automation and releases ownership without closing tabs. A recent or unverifiable session remains untouched. An unreachable profile registration is ignored and removed only when its host process is dead and its last registration is at least fifteen minutes old; if the profile reconnects before cleanup, it keeps its sessions and adopts the desired worker normally.

Compatible patch and minor releases may apply automatically. A major release requires one explicit approval showing its breaking changes. The controller updates itself by atomically preparing the next-run bootstrap while keeping capability negotiation backward compatible.

From a shell, run `opencode-chromium updates install`. If it reports `approval_required`, review the release notes and rerun with `--approve-major` to approve the upgrade.

The browser checks npm for compatible releases while connected. Automatic updates reuse the verified download to refresh an existing global npm or Bun CLI installation. If the package manager fails, the managed runtime stays available and the CLI update retries later. **Check and install updates** also refreshes the controller, native host registration, and managed client configurations. Setup remembers a global npm prefix or a Bun global install identified through its standard directory or environment overrides. A Bun update requires the global prefix to contain its own package manifest and the installed CLI.

On Windows the runtime lives at `%LOCALAPPDATA%/OpenCode/browser`. On macOS and Linux it lives at `~/.config/opencode/browser`. The native host and managed MCP configurations use Node.js 24 or later. Setup prefers the existing managed interpreter or a stable system Node. If the only compatible interpreter is in a cache or temporary directory, setup copies it to the runtime's `node/` directory before writing launchers. If the host cannot start because a previously configured interpreter disappeared, run `opencode-chromium setup --all` with a working Node.js 24 or later to repair the launchers and client configs.

## Status and controls

The extension reports separate rows for:

- extension;
- globally installed CLI;
- stable controller;
- desired managed runtime;
- active worker versions; and
- harness or marketplace adapters.

States include available, staging, draining, blocked, major approval required, rollback available, and failed. For example, a global CLI at 2.0.5 with a selected 2.0.4 runtime and a staged 2.0.5 release is a reconcilable component mismatch, not an “old CLI.” A new extension connected to a legacy host reports that the compatibility bridge is required and never calls an unsupported update method.

The stable controller exposes `control.capabilities`, `control.status`, `control.update`, `control.job`, `control.rollback`, and `control.reconcile`. Jobs persist across host reconnection and return structured state and error codes. Recovery details sanitize connection identities and do not expose credentials or private paths.

## Profiles and sessions

The live registry distinguishes a stable profile fingerprint, optional human label, transient connection ID, browser family and version, extension version, and connection generation. One connected profile is selected automatically. Multiple profiles require an exact label or ID; duplicate labels return `PROFILE_LABEL_AMBIGUOUS`, and a disconnected selected profile returns `PROFILE_DISCONNECTED` without silently choosing another profile.

Use `browser_session` to open, create, claim, release, and name tabs. Claiming an existing page requires the user's explicit request or permission. Reconnects invalidate stale tab handles, and one session cannot claim another profile's tabs. Call `browser_finalize` when finished. Deliverable tabs remain open in a blue review group; only an explicit handoff retains ownership in the active group.

In Chromium, claiming a tab moves it into the session's green group. `release-tab` returns it to its original group or leaves it ungrouped if it started there. Moving a tab out of the green group ends agent control, including for handoffs. Reordering tabs within the group keeps them controlled. While the extension worker that finalized the tab is still running, use `browser_session` action `reclaim-tab` with the original session and profile to resume in an unchanged tab in its blue review group. Use the normal approved claim after a tab change or an extension worker restart.

Agents should still call `browser_finalize`; automatic reconciliation is a crash/disconnect safety net, not a substitute for choosing deliverable versus handoff state. `control.reconcile` and the broker's periodic maintenance use the same idempotent checks, so repeated or concurrent recovery attempts do not take ownership from a live connection.

## Connection recovery

The harness panel distinguishes a responding local bridge from an initialized harness link and a received tool call. Links heartbeat every 15 seconds and become stale after 45 seconds. A successful install or reload command alone never marks a harness connected.

Use the guarded Connect or Reconnect action for the affected harness. It refreshes this plugin's configuration and supported tool catalog without restarting the application or unrelated MCP servers. Existing browser sessions remain pinned. If Codex loaded the skill but the current chat has no tools, use **Plugins → OpenCode Browser Plugin → Manage → disable → enable**, then invoke the skill again in the same chat.

For profile discovery failures, open a session again without a profile label, confirm the browser is running and unlocked, and discard only stale tab handles. A missing tab does not invalidate the whole session. For native-host failures, run setup and `doctor`, confirm the extension is enabled, then reload the extension or browser. Inspect the sanitized doctor result before reinstalling.

Harness-specific recovery is also available from the CLI:

```sh
opencode-chromium harness reconnect codex
opencode-chromium harness reconnect opencode
opencode-chromium harness reconnect dsh
opencode-chromium harness reconnect claude-code
opencode-chromium harness reconnect claude-desktop
opencode-chromium harness reconnect antigravity
opencode-chromium harness reconnect t3
```

Controls are restricted to trusted extension pages. Websites and browser-agent IPC callers cannot start local controller jobs.

## Local development extension

Browser reload reads the exact directory selected by **Load unpacked**; it does not rebuild source code. Publish a current development build with:

```sh
bun src/cli/index.ts dev-extension --source /absolute/current/checkout --output /absolute/loaded/extension
```

The output retains the extension ID, records a source fingerprint, and does not change the desired production runtime or provider settings. Reload the extension after publication. A development extension can use an older compatible runtime; unavailable capabilities are reported explicitly.
