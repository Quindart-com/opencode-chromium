# Firefox and Firefox-based browsers

Firefox uses the Remote Agent for trusted clicks, keyboard input, and native dialogs. The add-on connects your profile to the local bridge. Both connections are required.

## Guided setup

1. Install the [Firefox add-on](https://addons.mozilla.org/firefox/addon/opencode-browser-plugin/) and run `npx -y opencode-chromium@latest setup --all` if you haven’t already configured your agent.
2. Open the extension and connect it. Copy the profile ID from **Profiles** and replace `PROFILE_ID` in the commands below.

   ```sh
   npx -y opencode-chromium@latest firefox configure --profile PROFILE_ID --port 9223
   ```

3. Finish active browser sessions and quit Firefox completely. Relaunch the same profile using the command for your operating system. For a fork, use that browser’s executable.

   **Windows (PowerShell)**

   ```powershell
   & "C:\Program Files\Mozilla Firefox\firefox.exe" --remote-debugging-port 9223
   ```

   **macOS**

   ```sh
   /Applications/Firefox.app/Contents/MacOS/firefox --remote-debugging-port 9223
   ```

   **Linux**

   ```sh
   firefox --remote-debugging-port 9223
   ```

4. Check the port from a second terminal, then select the matching browser profile in your agent.

   ```sh
   npx -y opencode-chromium@latest firefox status --profile PROFILE_ID
   ```

Include the launch flag each time you start Firefox for agent use. If multiple profiles run at once, configure each with a separate port. The status command checks reachability. When the agent connects, the extension checks the tab’s identity before taking control.

The remote port is a local automation boundary. Other local programs can connect to it; use a dedicated profile when appropriate and close that browser when finished. Do not expose the port or use remote host flags. [Mozilla Remote Agent security](https://firefox-source-docs.mozilla.org/remote/Security.html).

## Tested Firefox forks

| Browser | Verified systems and behavior |
| --- | --- |
| LibreWolf 158.0.1-2 | Windows x64. The native connection, deep viewport read, trusted click by reference and session finalization passed. Setup also discovers LibreWolf on macOS and Linux. |
| Waterfox 6.6.17 | Windows x64, with an explicit executable. The native connection, deep viewport read, trusted click by reference and finalization passed. |
| Zen 1.24.2b (Gecko 160) | Windows x64 and native Linux x86-64 Wayland. The extension connected to the native host, read a deep page, clicked by reference and verified the resulting text. Linux also exercised the signed 2.0.5 add-on with the candidate runtime. |

For a native Zen installation on Linux, setup discovers `zen` or `zen-browser` on `PATH` and the standard `/opt` locations. For an extracted build, set `OPENCODE_BROWSER_ZEN_EXECUTABLE` to its executable before setup. Zen uses Mozilla's native-messaging manifest directory. [Zen native-messaging lookup](https://github.com/zen-browser/desktop/issues/10622)

On Windows, Zen and Waterfox accept Mozilla's native host registration. When you only have the fork installed, point `OPENCODE_BROWSER_FIREFOX_EXECUTABLE` at its executable while running setup in PowerShell.

```powershell
$env:OPENCODE_BROWSER_FIREFOX_EXECUTABLE = 'C:\path\to\zen.exe' # or waterfox.exe
npx -y opencode-chromium@latest setup --all
Remove-Item Env:OPENCODE_BROWSER_FIREFOX_EXECUTABLE
```

Launch the fork itself with `--remote-debugging-port 9223`, then use its profile ID with the `firefox configure` and `firefox status` commands above. LibreWolf's privacy settings must permit its Remote Agent.

If a fresh Zen profile returns `VIEWPORT_UNAVAILABLE`, finish Zen's welcome screen and display the tab before repeating `browser_observe` with `mode: "read"`. The welcome screen can leave a loaded background tab with no rendering area. To read a known element while it stays in the background, use `mode: "inspect"` with `target.selector`. Both the read with a completed profile and the selector recovery on a fresh profile were verified on Windows x64.

## Capabilities

Core browsing uses WebDriver BiDi for trusted pointer/keyboard input, evaluation, navigation, screenshots, dialogs, and approved file inputs. Extension session ownership still controls admission and finalization. Native groups are used where supported; ownership bookkeeping applies otherwise. Raw CDP, Chromium traces, and capabilities the Firefox backend does not implement return an explicit unsupported result. PNG and JPEG screenshots are supported; WebP is unavailable on Firefox.

The `read` observation and `target { ref }` actions work on Firefox. Firefox has no DOM snapshot domain, so the view is built by a function running in an isolated WebDriver BiDi sandbox. Page script cannot see or change that sandbox, and it adds nothing to the page's globals. Unlike Chromium, click-listener detection is approximated from pointer cursors and inline handlers. A very large page is trimmed to stay within the 1 MB browser message limit: the visible area and its surroundings are always kept, then the rest of the page in document order. Any other result over that limit returns a `RESULT_TOO_LARGE` error instead of dropping the browser connection.

Windows, macOS, and Linux discovery includes Firefox and LibreWolf. Firefox 140+ is required. LibreWolf privacy settings may disable its Remote Agent; the health check reports this rather than silently changing preferences. No Android setup is provided. See release verification notes for the browsers and flows actually exercised.

Download observations are limited to the current session's controlled tabs. The
backend detects support for attributed download events: Firefox 144 introduced
download starts, and Firefox 145 added completion and cancellation. Earlier
versions can still browse, but download observations explicitly identify the
unsupported lifecycle states. Unrelated browser downloads are never used as a
fallback. Update Firefox or LibreWolf to get full download lifecycle reporting.
Observed URLs omit credentials, query strings, and fragments, and filenames omit
local directory paths. [Firefox 144 WebDriver changes](https://fxdx.dev/firefox-webdriver-newsletter-144/)
· [Firefox 145 WebDriver changes](https://fxdx.dev/firefox-webdriver-newsletter-145/).

## Reproducible build and listed releases

Use Bun 1.3.6, the committed lockfile, and the repository version being submitted:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run zip:extension:firefox
bun run check:firefox
bun run firefox:submit -- --dry-run
```

The Firefox workflow validates pull requests without publishing. On a forward version bump reaching master, it uploads a listed AMO version with source and build instructions. Repository secrets `WEB_EXT_API_KEY` (issuer) and `WEB_EXT_API_SECRET` authenticate publication. Credentials never belong in committed files or release notes.

The workflow retains the archive, source archive, and returned signed artifacts. Before uploading it checks for an existing version to avoid duplicate retries. Submission and publication are different states: a successful upload can be pending Mozilla review. The npm release does not imply that AMO has approved the add-on.

[Native manifest contract](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Native_manifests) · [web-ext publishing reference](https://extensionworkshop.com/documentation/develop/web-ext-command-reference/).
