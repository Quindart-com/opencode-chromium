# Ladybird ⚑ Experimental

Ladybird adds an independent rendering engine for inspecting pages and trying common browser actions. The plugin runs it headless in a disposable profile. A detected or configured driver appears as **Ladybird (Experimental)** in the normal profile selector.

## Setup

1. Install [Ladybird](https://ladybird.org/download/). The plugin looks for the Ubuntu package's WebDriver at `/opt/ladybird/bin/ladybird-driver` on Linux (`/opt/ladybird/bin/WebDriver` in packages before 2026.50) and for `/Applications/Ladybird.app/Contents/MacOS/WebDriver` on Apple silicon macOS.
2. Connect your agent app using the normal plugin setup. For example, use `npx -y opencode-chromium@latest setup --targets codex` for Codex. Ladybird's built-in WebDriver supplies the browser connection.
3. Check that the plugin can find the driver, then choose **Ladybird (Experimental)** in your agent.

    npx -y opencode-chromium@latest ladybird status

For an unpacked package, a source build, or a custom installation directory, point the CLI at the executable shipped with or built alongside your browser.

    npx -y opencode-chromium@latest ladybird configure --driver "/absolute/path/to/WebDriver"

Add `--dry-run` to preview a change. Use `ladybird configure --label "Layout QA"` to name the profile. Its ID stays `ladybird`. When one connected extension and Ladybird are available, opening a session without a profile selects the extension.

Select the profile by the ID `ladybird` or its displayed label. For example, send this to `browser_session` to open the profile, then use `new-tab` or start `browser_run` with a navigation step.

    {"action":"open","profile":"ladybird","sessionId":"ladybird-check"}

The first managed tab launches the driver on an OS-assigned loopback port. If startup fails, check the driver path and the browser's runtime libraries. The headless launcher uses CPU painting for screenshot compatibility.

## Runtime settings

These CLI commands apply to the runtime shared by the agent apps and browser profiles.

| Setting | Commands |
| --- | --- |
| Diagnostics | `diagnostics status`, `diagnostics on`, `diagnostics off` and `diagnostics summary` control and inspect the local tool journal. |
| Managed runtime updates | `updates status`, `updates on` and `updates off` inspect or change automatic updates after setup. Install Ladybird itself through its distributor. |
| Action Memory | `memory enable`, `memory pause`, `memory resume`, `memory disable` and `memory status` use the same local store as the extension. Ladybird records eligible steps under the `ladybird` profile. |
| Decision provider | `providers status` and `providers configure --help` show the runtime-wide provider and text-sharing settings used for eligible saved-recipe selection. Ladybird page search uses the local lexical implementation. |

## What works in this implementation

- Navigate to HTTP(S) pages, reload, move backward or forward, and manage tabs spawned for the current session.
- Read DOM text and controls, search by words, and use a selector or a returned reference for supported element actions. References stay scoped to the tab and become stale when their element is detached or the document is replaced.
- Click, focus, type in text fields, send common keyboard actions, and capture viewport PNG screenshots. On the tested alpha, Ladybird emitted trusted click and keydown events but marked the text input event as untrusted. Sites that depend on trusted input events may behave differently.
- Finish the session with `browser_finalize`. It returns managed tab details and closes the browser and its driver. The runtime also closes the browser on shutdown or after ten minutes without browser operations.

Ladybird uses the DOM for observations and supports basic lexical search. Personal tabs, visible handoff, file picking and uploads, raw CDP, frame targeting, network and console diagnostics, origin-restricted sessions, and full-page or clipped captures are unavailable in this implementation. Navigation waits for the document to finish loading on every request. The alpha can stall element clicks with the earlier WebDriver page-load strategy.

Keep the driver on loopback. The plugin starts its own local process, and a Ladybird WebDriver port accepts local automation without authentication.

## Verify on a pinned build

    bun run build
    LADYBIRD_TEST_DRIVER=/opt/ladybird/bin/ladybird-driver node scripts/verify-ladybird.js

The integration check previews and persists CLI settings, opens the named profile and runs the four public tools against a local form fixture. It removes the temporary configuration and browser session after the run. The PR workflow installs the candidate npm tarball and runs the check on Ladybird 2026.50.0 for Ubuntu 24.04 amd64 and 2026.47.7 for Apple silicon macOS.
