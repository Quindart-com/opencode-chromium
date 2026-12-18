<p align="center"><img src="assets/logo.svg" width="112" alt="OpenCode Browser Plugin"></p>
<h1 align="center">OpenCode Browser Plugin</h1>
<p align="center">Your browser, connected to your coding agent.<br>Four compact tools. Local action memory. Optional decision assistance.</p>
<p align="center">
<a href="https://www.npmjs.com/package/opencode-chromium"><img alt="npm version" src="assets/npm-version.svg"></a>
<a href="https://www.npmjs.com/package/opencode-chromium"><img alt="npm downloads" src="https://img.shields.io/npm/dw/opencode-chromium?color=2563eb"></a>
<a href="https://github.com/Quindart-com/opencode-chromium/discussions"><img alt="Community" src="https://img.shields.io/badge/community-discussions-2563eb?logo=github"></a>
<a href="https://glama.ai/mcp/servers/Quindart-com/opencode-chromium"><img alt="Glama MCP server listing" src="https://glama.ai/mcp/servers/Quindart-com/opencode-chromium/badges/score.svg"></a>
<a href="https://serverdex.io/server/io-github-quindart-com-opencode-chromium?utm_source=badge"><img alt="Opencode Chromium — listed on Serverdex" src="https://serverdex.io/brand/badge.svg" width="123" height="40" loading="lazy"></a>
<a href="https://mcpservers.org/servers/quindart-com/opencode-chromium"><img alt="Listed on mcpservers.org" src="https://mcpservers.org/badge.svg"></a>
</p>
<p align="center">
<a href="https://chromewebstore.google.com/detail/opencode-chromium/hdljmmpfnhojebplbbgdgejoobmjcbml"><img alt="Install for Chromium" src="https://img.shields.io/badge/Chrome_Web_Store-Install-2563eb?style=for-the-badge&logo=googlechrome&logoColor=white"></a>
<a href="https://addons.mozilla.org/firefox/addon/opencode-browser-plugin/"><img alt="Firefox Add-ons" src="https://img.shields.io/badge/Firefox_Add--ons-Install-2563eb?style=for-the-badge&logo=firefoxbrowser&logoColor=white"></a>
</p>

## Highlights

- **One small toolset for every agent.** `browser_run`, `browser_observe`, `browser_session` and `browser_finalize` work the same way in Codex, Claude Code, Claude Desktop, OpenCode 1.x and 2.x, DeepSeek Harness, Google Antigravity, Cursor, Windsurf, VS Code, Gemini CLI, Cline, Zed, any MCP client and the JavaScript SDK.
- **Pages read as compact text** *(new in 2.0.5)*. `browser_observe` mode `read` returns the page as short lines with `[ref]` targets, using far fewer tokens than a screenshot. A repeat read returns only what changed. Act on a ref directly with `target: { "ref": … }`.
- **Background tabs and guarded sites** *(new in 2.0.5)*. Agent tabs keep rendering without being brought forward, so several agents can work in parallel. Input uses genuine pointer and keyboard events, so sites that block devtools still work.
- **Your tabs stay yours** *(2.0.1)*. A session controls only the tabs it opened or that you let it claim. With the browser extension, finished work stays open in a blue group for your review.
- **Updates that never interrupt work** *(2.0)*. Each new release is checked before use. Sessions already running stay on their version until they finish. Rollback works the same way.
- **Local first.** Search and the optional action memory run on your machine. Cloud decision assistance and screenshot sharing stay off until you turn them on.

[What's new in each release →](https://quindart-com.github.io/opencode-chromium/updates/)

## Get started

For Chromium, Firefox, or LibreWolf, install the matching browser extension. For Ladybird, follow the [experimental setup instructions](#ladybird-agent-setup). To connect your agent app:

```sh
npx -y opencode-chromium@latest setup --all
```

Setup shows what changed and keeps transactional backups. Preview with `--dry-run --json`. Quit and reopen desktop harnesses, or reconnect MCP in terminal clients. **Firefox and LibreWolf also require launching with remote debugging enabled**; see the [Firefox launch instructions](#firefox-agent-setup).

<details><summary><strong>Codex CLI and Codex Desktop</strong></summary>

```sh
npx -y opencode-chromium@latest setup --targets codex
```

Both use the shared Codex MCP configuration. A native Codex plugin bundles the MCP server and browser skill; see the [Codex guide](docs/codex.md#native-plugin) for marketplace installation.
The marketplace can track GitHub directly; no local clone is required. See [updates and startup recovery](docs/codex.md#marketplace-updates-and-recovery) if Codex shows an older version or loads the skill without browser tools.
</details>
<details><summary><strong>Claude Code</strong></summary>

```sh
npx -y opencode-chromium@latest setup --targets claude-code
```
</details>
<details><summary><strong>Claude Desktop</strong></summary>

```sh
npx -y opencode-chromium@latest setup --targets claude-desktop
```

Supported setup targets: Windows and macOS.
</details>
<details><summary><strong>Google Antigravity</strong></summary>

```sh
npx -y opencode-chromium@latest setup --targets antigravity
```

Setup uses `~/.gemini/config/mcp_config.json` or the existing legacy file at `~/.gemini/antigravity/mcp_config.json`. Reopen Antigravity to load the browser tools after setup.
</details>

<details><summary><strong>OpenCode</strong></summary>

```sh
npx -y opencode-chromium@latest setup --targets opencode
```

Uses the native adapter by default and the detected version's configuration format. [OpenCode guide](docs/opencode.md).
</details>
<details><summary><strong>DeepSeek Harness</strong></summary>

```sh
npx -y opencode-chromium@latest setup --targets dsh
```

Registers MCP in the Cordis profile patch. [Harness guide](docs/universal-clients.md).
</details>
<details><summary><strong>Generic MCP client</strong></summary>

Add this stdio server to your client's MCP configuration:

```json
{
  "mcpServers": {
    "browser": {
      "command": "npx",
      "args": ["-y", "opencode-chromium@latest", "mcp"]
    }
  }
}
```

[Full MCP guide](docs/mcp.md).
</details>
<details><summary><strong>JavaScript SDK</strong></summary>

```sh
npm install opencode-chromium
```

```js
import { createBrowserAgent } from "opencode-chromium/sdk";
```

[SDK examples and lifecycle](docs/direct-sdk.md).
</details>

## Choose your harness

<p>
<a href="https://developers.openai.com/codex"><img alt="Codex" src="https://img.shields.io/badge/Codex-111827?logo=openai&logoColor=white"></a>
<a href="https://claude.com/product/claude-code"><img alt="Claude Code" src="https://img.shields.io/badge/Claude_Code-D97757?logo=claude&logoColor=white"></a>
<a href="https://claude.ai/download"><img alt="Claude Desktop" src="https://img.shields.io/badge/Claude_Desktop-D97757?logo=claude&logoColor=white"></a>
<a href="https://opencode.ai"><img alt="OpenCode" src="https://img.shields.io/badge/OpenCode-211E1E?logo=opencode&logoColor=white"></a>
<a href="https://antigravity.google"><img alt="Google Antigravity" src="https://img.shields.io/badge/Google_Antigravity-4285F4?logo=google&logoColor=white"></a>
<a href="https://www.npmjs.com/package/@deepseek-ai/dsh"><img alt="DeepSeek Harness" src="https://img.shields.io/badge/DeepSeek_Harness-4D6BFE?logo=deepseek&logoColor=white"></a>
<a href="https://cursor.com/guides/coding-agent-mcp"><img alt="Cursor" src="https://img.shields.io/badge/Cursor-171717?logo=cursor&logoColor=white"></a>
<a href="https://docs.devin.ai/desktop/devin-local/customizations#configuration"><img alt="Windsurf / Devin Desktop" src="https://img.shields.io/badge/Windsurf%20%2F%20Devin%20Desktop-145E63?logo=windsurf&logoColor=white"></a>
<a href="https://code.visualstudio.com/docs/agents/reference/mcp-configuration"><img alt="VS Code" src="https://img.shields.io/badge/VS_Code-007ACC"></a>
<a href="https://geminicli.com/docs/tools/mcp-server/"><img alt="Gemini CLI" src="https://img.shields.io/badge/Gemini_CLI-4285F4?logo=googlegemini&amp;logoColor=white"></a>
<a href="https://docs.cline.bot/mcp/mcp-overview"><img alt="Cline CLI" src="https://img.shields.io/badge/Cline_CLI-1B1B1F?logo=cline&logoColor=white"></a>
<a href="https://zed.dev/docs/ai/mcp"><img alt="Zed" src="https://img.shields.io/badge/Zed-084CCF?logo=zedindustries&logoColor=white"></a>
<a href="https://modelcontextprotocol.io/clients"><img alt="Any MCP client" src="https://img.shields.io/badge/Any_MCP_client-2563eb?logo=modelcontextprotocol&logoColor=white"></a>
</p>

| Harness | Setup target |
| --- | --- |
| Codex | `--targets codex` |
| Claude Code · Claude Desktop | `--targets claude-code` · `--targets claude-desktop` |
| OpenCode 1.x and 2.x | `--targets opencode` |
| Google Antigravity | `--targets antigravity` |
| DeepSeek Harness | `--targets dsh` |
| Cursor | `--targets cursor` |
| Windsurf / Devin Desktop | `--targets windsurf` |
| VS Code (editor MCP profile) | `--targets vscode` |
| Gemini CLI | `--targets gemini-cli` |
| Cline CLI | `--targets cline` |
| Zed | `--targets zed` |
| Any MCP client · JavaScript SDK | [Universal clients](docs/universal-clients.md) · [SDK](docs/direct-sdk.md) |

Run `npx -y opencode-chromium@latest setup --targets <target>`, or `setup --all` for every harness found on this machine.

VS Code setup writes the default profile’s `mcp.json`. Copilot can forward eligible entries from the editor profile. For another profile, open **MCP: Open User Configuration** and pass its file with `--config vscode=/absolute/path/to/mcp.json`. That flag applies to one invocation. Set `OPENCODE_BROWSER_VSCODE_CONFIG` to the absolute path in the environment used for setup and future updates to keep using that file. [VS Code MCP forwarding](https://code.visualstudio.com/docs/agents/reference/mcp-configuration#editor-forwarding-to-copilot)

Windsurf setup prefers the current Devin config and falls back to an existing `~/.codeium/windsurf/mcp_config.json`. For a different file, use `--config windsurf=/absolute/path/to/mcp_config.json` or set `OPENCODE_BROWSER_WINDSURF_CONFIG`. [Windsurf MCP configuration](https://docs.devin.ai/windsurf/plugins/cascade/mcp#mcp-config-json)

`setup --all` can miss Cline when only the IDE extension is installed. Open **Configure MCP Servers** in Cline and run `setup --targets cline --config cline=/absolute/path/to/cline_mcp_settings.json`. For older Cline installs in VS Code on Windows, pass `--config "cline=$env:APPDATA\Code\User\globalStorage\saoudrizwan.claude-dev\settings\cline_mcp_settings.json"` in PowerShell. Set `OPENCODE_BROWSER_CLINE_CONFIG` to keep using the same file for later setup and updates. [Cline MCP configuration](https://docs.cline.bot/mcp/mcp-overview#manual-config), [legacy paths](https://github.com/cline/cline-community#for-cline-in-vs-codecursor)

## Choose your browser

<p>
<a href="https://www.google.com/chrome/"><img alt="Download Chrome" src="https://img.shields.io/badge/Chrome-4285F4?logo=googlechrome&logoColor=white"></a>
<a href="https://www.microsoft.com/edge/download"><img alt="Download Edge" src="assets/badges/edge.svg"></a>
<a href="https://brave.com/download/"><img alt="Download Brave" src="https://img.shields.io/badge/Brave-FB542B?logo=brave&logoColor=white"></a>
<a href="https://www.chromium.org/getting-involved/download-chromium/"><img alt="Download Chromium" src="https://img.shields.io/badge/Chromium-3057A4?logo=googlechrome&logoColor=white"></a>
<a href="https://www.firefox.com/download/"><img alt="Download Firefox" src="https://img.shields.io/badge/Firefox-FF7139?logo=firefoxbrowser&logoColor=white"></a>
<a href="https://librewolf.net/installation/"><img alt="Download LibreWolf" src="https://img.shields.io/badge/LibreWolf-00ACFF?logo=librewolf&logoColor=white"></a>
<a href="https://ladybird.org/download/"><img alt="Download Ladybird (Experimental)" src="https://img.shields.io/badge/Ladybird%20%28Experimental%29-B91C1C"></a>
</p>

| Browser family | Connection | Setup |
| --- | --- | --- |
| Chrome, Edge, Brave, Chromium | Chromium extension and CDP | Store extension + native host |
| Firefox, LibreWolf, Zen, Waterfox | Firefox extension and WebDriver BiDi | Signed add-on, native host and Remote Agent. [Tested fork versions and setup](docs/firefox.md#tested-firefox-forks) |
| Ladybird **⚑ Experimental** | Built-in WebDriver | Managed headless browser on Linux and Apple silicon macOS. [Setup instructions](#ladybird-agent-setup) |

Firefox 140+ and LibreWolf have desktop discovery on Windows, macOS and Linux. Deep reads and trusted clicks were verified on LibreWolf 158.0.1-2 and Waterfox 6.6.17 on Windows x64, and Zen 1.24.2b on Windows x64 and Linux x86-64 Wayland. [Compatibility](docs/compatibility.md)

Named profiles choose the browser. Agents keep the same four tools: `browser_run`, `browser_observe`, `browser_session`, and `browser_finalize`. Sessions own their tabs, targets are checked against the live page, and uploads require confirmation by default. [Runtime operations](docs/runtime-updates.md#profiles-and-sessions) · [Security](docs/security.md).

Chromium leaves finished tabs open in a blue group for human review. With approval, an agent can move an eligible personal or review tab into its green session group. Releasing a claimed tab restores its original group. The same session can reclaim an unchanged finalized tab. Finalization closes the managed Ladybird browser.

<details><summary><strong>Visual checks, frames and debugging</strong></summary>

Optional capability packs provide snapshot/pixel diffs, bounded frame inspection, experimental WebMCP discovery, detailed network and console inspection, and Chromium performance traces. Agents request these descriptions when needed, so the default tool list stays compact. Sessions can name their tab groups for the task. [Examples and limits](docs/mcp.md#optional-capabilities).

</details>

## Benchmarks

The evaluator runs public browser tools on seeded local pages and independently verifies the intended effects. Five matched Chromium trials used the same targeted-read workflow on both builds.

| Chromium benchmark | Master reference | Evaluation build |
| --- | ---: | ---: |
| Verified actions | 130 / 140 | **140 / 140** |
| Estimated tool tokens per verified action | 1,789 | **1,620** |
| Full action p50 / p95 | 1.45 s / 5.21 s | **1.23 s / 5.11 s** |

On stock Firefox 157.0.1, the evaluation verified **25 of 25** smoke actions across five matched runs.

Five interleaved trials per tool used the same Chromium executable. Each tool verified 140 actions and passed all 10 abstention checks. The runs recorded zero wrong or extra effects.

| Tool | Estimated tool tokens per verified action | Verified action p50 / p95 |
| --- | ---: | ---: |
| OpenCode Browser Plugin | **1,617** | 1.24 s / 5.12 s |
| Playwright MCP | 5,915 | 1.15 s / **1.57 s** |
| Chrome DevTools MCP | 8,072 | **0.44 s** / 6.22 s |

[Tool versions, session times and measurement scope](docs/benchmarking.md#comparison-with-other-browser-tools)

| Clients sharing one Chromium browser | 1 | 4 | 8 |
| --- | ---: | ---: | ---: |
| Warm action p95 | 130 ms | 117 ms | 217 ms |
| Verified actions/sec | 13.7 | 42.9 | 47.0 |

Eight-client p95 fell from 1.04 s to **217 ms** after the admission changes. Separate healthy 16-client waves measured 505–563 ms p95. The load runs recorded zero extra effects and zero focus loss. [Fixtures and reproduction commands](docs/benchmarking.md#shared-browser)

| Existing-tab workflow | Approval or setup tested | Observed result |
| --- | --- | --- |
| OpenCode extension | Approval bound to one tab, profile and session | A competing claim had one winner. Release and reclaim preserved the tab. |
| Playwright extension | Tab picker and **Allow** | The selected tab and its neighbor stayed open after disconnect. |
| Browser MCP extension | Match the six-digit code and select **Allow** | The already-open tab could be acted on. The connection refused to close it. |
| Chrome DevTools MCP | Preconfigured loopback CDP endpoint | Reused the seeded tab and left it open after disconnect. |

[Connection versions, timings and untested workflows](docs/benchmarking.md#existing-browser-tabs)

In the paired resource tests, the managed runtime used 31% less CPU per verified action. The six-case Jev test used 46% fewer provider-reported input tokens. [CPU and resident memory](docs/benchmarking.md#cpu-and-resident-memory) · [Decision-model results](docs/benchmarking.md#decision-model-context-and-token-cost)

<a id="firefox-agent-setup"></a>
<details><summary><strong>Enable remote debugging for Firefox and Firefox-based browsers</strong></summary>

**Firefox-based browsers require the Remote Agent to be enabled at launch.** The add-on alone cannot provide the browser-level control used by this plugin: Firefox does not expose Chromium's debugger extension API. The plugin therefore uses WebDriver BiDi for trusted clicks, keyboard input, and native dialogs. Installing the add-on or opening Developer Tools does not enable this connection.

1. Install the Firefox add-on, run setup for your browser and connect the extension. Copy its **profile ID** from **Profiles**. [Fork setup](docs/firefox.md#tested-firefox-forks)
2. Replace `PROFILE_ID` below with that ID and configure the local connection:

   ```sh
   npx -y opencode-chromium@latest firefox configure --profile PROFILE_ID --port 9223
   ```

3. Finish active agent sessions and fully exit the selected browser. Relaunch it with `--remote-debugging-port 9223`, using the same browser profile that registered the extension. Adding the flag while the browser is already running does not enable the Remote Agent.

   **Windows — PowerShell** (adjust the executable path if installed elsewhere):

   ```powershell
   & "C:\Program Files\Mozilla Firefox\firefox.exe" --remote-debugging-port 9223
   # Or LibreWolf:
   & "C:\Program Files\LibreWolf\librewolf.exe" --remote-debugging-port 9223
   ```

   **macOS — Terminal:**

   ```sh
   /Applications/Firefox.app/Contents/MacOS/firefox --remote-debugging-port 9223
   # Or LibreWolf:
   /Applications/LibreWolf.app/Contents/MacOS/librewolf --remote-debugging-port 9223
   ```

   **Linux — Terminal:**

   ```sh
   firefox --remote-debugging-port 9223
   # Or LibreWolf:
   librewolf --remote-debugging-port 9223
   ```

4. Check that the configured port is reachable, then select the matching named profile in your agent:

   ```sh
   npx -y opencode-chromium@latest firefox status --profile PROFILE_ID
   ```

The status command checks port reachability; the extension verifies the browser/tab identity when automation attaches. Repeat the launch flag whenever you start the browser for agent use. For multiple profiles, use a separate port per running browser instance and configure each extension profile accordingly.

Keep remote debugging bound to loopback; do not expose its port to your network. Other local programs can access the Remote Agent, so a dedicated automation profile is recommended. To stop remote debugging, fully exit the browser and relaunch without the flag. See [Firefox setup and troubleshooting](docs/firefox.md) and [Mozilla's Remote Agent security documentation](https://firefox-source-docs.mozilla.org/remote/Security.html).

</details>

<a id="ladybird-agent-setup"></a>
<details><summary><strong>Ladybird (Experimental) setup for Linux and Apple silicon macOS</strong></summary>

Ladybird uses its built-in WebDriver for agent control. You only need Ladybird and the OpenCode Browser Plugin in your agent app.

1. Install [Ladybird](https://ladybird.org/download/). The plugin detects the WebDriver included in the Ubuntu package and the standard macOS app installation.
2. Connect your agent app using the instructions above. For Codex, run:

   ```sh
   npx -y opencode-chromium@latest setup --targets codex
   ```

3. Check that the plugin can find WebDriver:

   ```sh
   npx -y opencode-chromium@latest ladybird status
   ```

   If you installed Ladybird in a custom location, point the plugin at its WebDriver executable:

   ```sh
   npx -y opencode-chromium@latest ladybird configure --driver "/absolute/path/to/WebDriver"
   ```

4. Ask your agent to use **Ladybird (Experimental)** or select the `ladybird` profile. The plugin starts a disposable headless browser when the agent opens its first tab and closes that browser when the session finishes.

See the [Ladybird guide](docs/ladybird.md) for driver paths, troubleshooting, and feature limits.

</details>

## A calmer operating panel

**Overview** shows the local connection, selected decision model, and memory status, with setup guidance when disconnected. **Profiles** lets you name and copy the profile for your agent. **Settings** holds decision assistance, uploads, memory retention, and advanced controls. Detailed usage, timings, and storage controls expand when you need them, with consistent widths and automatic light and dark themes.

Cloud assistance is off by default. Choose Jev through OpenRouter or TypeSafe, or OpenAI Luna through OpenAI Platform or OpenRouter. Separately opt in to bounded screenshots for visual decisions. Experimental image fallback runs only after an unsure text answer, with persistent request caps. Exact matches stay local; timeouts and abstentions retain local results. [Decision assistance, costs and limits](docs/DECISION-PROVIDERS.md) · [Local action memory](docs/action-memory.md).

## Anonymous diagnostics

Anonymous diagnostics are on by default. When permitted, the native host sends reliability counters through Cloudflare Zaraz to Google Analytics. Firefox also requires its optional technical-data permission. Turn reporting off in **Settings → Anonymous diagnostics**. See [what is collected](docs/telemetry.md) and the [privacy policy](docs/PRIVACY.md).

## Site APIs

Site APIs is off by default. Turn on **Site APIs** in Settings to show **Generate APIs** and enable public reads and contributions for the current profile. Copying the prompt stays local and works without Action Memory.

Under **Generate APIs**, check the current hostname or enter up to ten comma-separated sites. Click **Copy agent prompt** and paste it into your connected agent. The prompt includes your browser profile and the active tab ID for the matching site.

The agent tests [named operations](docs/action-memory.md#named-page-operations) on the existing tab and automatically submits verified definitions to the public catalog under your Site APIs opt-in. The page can use its normal signed-in session. Cookies, page values and account identifiers stay out of the recipe. Ask for local-only generation to keep a draft private. Existing single-record recipes remain available through `site.page`.

For a provider-backed public read, the runtime downloads a verified recipe by hostname from Convex. The runtime fetches public data directly from the provider without cookies. Resource IDs stay out of registry requests.

Action Memory alone keeps sharing off. With Site APIs on and Action Memory recording, successful public reads can contribute the supported site and a read category or coarse count. Contributions exclude full URLs, page text and credentials. Turning Site APIs off stops both features and queues withdrawal of recent contributions. See the [privacy policy](docs/PRIVACY.md).

## Updates

Extension updates open [what’s new](https://quindart-com.github.io/opencode-chromium/updates/) once per version in a background tab. Turn this off in the extension’s setup guide.

Published CLI installations set up with `setup --all` stage and verify automatic updates in the background. After at least 10 seconds of runtime inactivity, new connections select the verified release and existing connections keep their worker until reconnect. The global CLI is refreshed from the staged download. **Settings → Updates** shows each component’s version and lets you turn automatic updates off. Development checkouts and explicit pins stay manual. See [runtime operations](docs/runtime-updates.md) for compatibility and recovery details.

## npm downloads

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/npm-downloads-dark.svg">
  <img src="assets/npm-downloads.svg" alt="Weekly npm downloads for opencode-chromium" width="100%">
</picture>

The scheduled chart workflow refreshes these assets. npm download counts are package downloads, not unique users or extension installs.

<details><summary><strong>Manage, update, and troubleshoot</strong></summary>

```sh
npx -y opencode-chromium@latest setup --all --dry-run --json
npx -y opencode-chromium@latest setup --targets codex,opencode
npx -y opencode-chromium@latest manage
npx -y opencode-chromium@latest doctor --json
npx -y opencode-chromium@latest status --json
npx -y opencode-chromium@latest uninstall --targets codex
```

Use `--config harness-id=/absolute/path` for a custom configuration. Existing package names, profiles, and runtime data remain supported. [Connection recovery](docs/runtime-updates.md#connection-recovery).

The extension distinguishes a responding local bridge from harness connections. Its panel shows installed harnesses, observed browser links, versions and heartbeat health, with scoped reconnect buttons and local diagnostics. If the skill is visible but Codex tools are missing, reload this plugin in Manage (disable, then enable) and invoke the skill again in the same chat. Keep Codex and other agents running. See [runtime operations](docs/runtime-updates.md).
</details>

<details><summary><strong>Develop and release</strong></summary>

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build
bun run build:extension
bun run build:extension:firefox
bun run check
bun run check:firefox
```

Both extensions share WXT/React source. Separate output directories prevent one build replacing the other. Forward version bumps on `master` trigger npm and store release workflows. Mozilla submissions can remain pending review before publication. [Architecture](docs/architecture.md) · [Firefox publishing](docs/firefox.md).

For a stale unpacked extension, run `bun src/cli/index.ts dev-extension --source /absolute/checkout --output /absolute/loaded/extension`, then reload it in the browser. This refreshes the existing extension path and labels the build with its source fingerprint while retaining production runtime selection. See [local development extension](docs/runtime-updates.md#local-development-extension).
</details>

Questions and ideas: [Discussions](https://github.com/Quindart-com/opencode-chromium/discussions). Bugs: [Issues](https://github.com/Quindart-com/opencode-chromium/issues). [MIT license](LICENSE).
