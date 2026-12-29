<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="extension-src/public/images/icon128.png">
    <img src="assets/readme-mascot/hello.gif" width="88" height="88" alt="">
  </picture>
</p>

<h1 align="center">OpenCode Browser Plugin</h1>

<p align="center">Give your coding agent access to a browser profile you choose.<br>
It can read pages, fill in forms, and leave the results open for you to review.</p>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/opencode-chromium/hdljmmpfnhojebplbbgdgejoobmjcbml"><img alt="Install from the Chrome Web Store" src="https://img.shields.io/badge/Chrome_Web_Store-073FEF?style=for-the-badge&amp;logo=googlechrome&amp;logoColor=white"></a>
  <a href="https://addons.mozilla.org/firefox/addon/opencode-browser-plugin/"><img alt="Install from Firefox Add-ons" src="https://img.shields.io/badge/Firefox_Add--ons-073FEF?style=for-the-badge&amp;logo=firefoxbrowser&amp;logoColor=white"></a>
</p>

![An agent opens example.com, reports the heading Example Domain, and leaves the tab open for review.](assets/readme/demo.png)

- [Quick start](#quick-start) · [Browser setup](#browser-setup) · [Agent setup](#agent-setup)
- [Examples](#examples) · [Browser tools](#browser-tools) · [Privacy](#privacy)
- [Troubleshooting](#troubleshooting) · [Benchmarks](#benchmarks) · [Contributing](#contributing)

<a id="get-started"></a>

## Quick start

You’ll need [Node.js](https://nodejs.org/) 24 or newer for the published package and a desktop browser.

1. **Install the extension** from the [Chrome Web Store](https://chromewebstore.google.com/detail/opencode-chromium/hdljmmpfnhojebplbbgdgejoobmjcbml) or [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/opencode-browser-plugin/). For Ladybird, use the [experimental setup](docs/ladybird.md#setup).
2. **Connect your agents.** Run the command below in a terminal. It finds and configures supported apps on this computer. To configure a single app, use its [setup command](#agent-setup).

   ```sh
   npx -y opencode-chromium@latest setup --all
   ```

   Setup installs the local bridge between your browser and agent and backs up changed files. Add `--dry-run --json` to preview changes.

3. **Check the connection.** Open the extension and look for **Bridge connected** on the overview screen. If you use Firefox or a Firefox fork, [enable the Remote Agent](docs/firefox.md#guided-setup). Reopen your desktop app or reconnect the Model Context Protocol (MCP) server in your terminal client.

### Try your first prompt

> Open https://example.com in a new tab. Tell me the main heading and leave the tab open for review.

You should see **Example Domain** in the reply. In Chromium, the finished tab appears in a blue group. If you have multiple profiles connected, include the name shown under **Profiles** in your prompt.

<a id="choose-your-browser"></a>
<a id="browser-support"></a>

## Browser setup

| Browser | Connection | Instructions |
| --- | --- | --- |
| Chrome, Edge, Brave, Chromium | Browser extension and Chrome DevTools Protocol | Follow the [quick start](#quick-start). |
| Firefox 140+, LibreWolf, Zen, Waterfox | Signed add-on and WebDriver BiDi | [Configure the Remote Agent](docs/firefox.md#guided-setup) · [Tested forks](docs/firefox.md#tested-firefox-forks) |
| Ladybird (experimental) | Built-in WebDriver | [Install on Linux or Apple silicon macOS](docs/ladybird.md#setup) |

<a id="firefox-agent-setup"></a>

**Firefox** requires a full restart with `--remote-debugging-port 9223` each time you launch it for automation. The [Firefox guide](docs/firefox.md#guided-setup) includes commands for Windows, macOS, and Linux.

<a id="ladybird-agent-setup"></a>

**Ladybird** opens a disposable headless browser on the first request and closes it when the session ends. Select **Ladybird (Experimental)** in your agent.

<a id="choose-your-harness"></a>
<a id="supported-clients"></a>

## Agent setup

If you already ran `setup --all`, you can [try the examples](#examples). To connect a specific app, run its command below. You can combine targets with a comma, as in `--targets codex,opencode`.

| App | Install for this app only |
| --- | --- |
| <img src="assets/readme/apps/codex.png" width="20" height="20" align="center" alt=""> &nbsp;[Codex CLI and Desktop](docs/codex.md#one-command-setup) | `npx -y opencode-chromium@latest setup --targets codex` |
| <img src="assets/readme/apps/opencode.png" width="20" height="20" align="center" alt=""> &nbsp;[OpenCode 1.x and 2.x](docs/opencode.md#setup) | `npx -y opencode-chromium@latest setup --targets opencode` |
| <img src="assets/readme/apps/claude-code.png" width="20" height="20" align="center" alt=""> &nbsp;Claude Code | `npx -y opencode-chromium@latest setup --targets claude-code` |
| <img src="assets/readme/apps/claude-desktop.png" width="20" height="20" align="center" alt=""> &nbsp;Claude Desktop (Windows and macOS) | `npx -y opencode-chromium@latest setup --targets claude-desktop` |
| <img src="assets/readme/apps/antigravity.png" width="20" height="20" align="center" alt=""> &nbsp;[Google Antigravity](docs/universal-clients.md#google-antigravity) | `npx -y opencode-chromium@latest setup --targets antigravity` |
| <img src="assets/readme/apps/dsh.png" width="20" height="20" align="center" alt=""> &nbsp;[DeepSeek Harness](docs/universal-clients.md#deepseek-harness) | `npx -y opencode-chromium@latest setup --targets dsh` |
| <img src="assets/readme/apps/t3.png" width="20" height="20" align="center" alt=""> &nbsp;[T3 Code](docs/universal-clients.md#t3-code) | `npx -y opencode-chromium@latest setup --targets t3` |
| <img src="assets/readme/apps/cursor.png" width="20" height="20" align="center" alt=""> &nbsp;Cursor | `npx -y opencode-chromium@latest setup --targets cursor` |
| <img src="assets/readme/apps/windsurf.png" width="20" height="20" align="center" alt=""> &nbsp;[Windsurf / Devin Desktop](docs/universal-clients.md#windsurf-and-devin-desktop) | `npx -y opencode-chromium@latest setup --targets windsurf` |
| <img src="assets/readme/apps/vscode.png" width="20" height="20" align="center" alt=""> &nbsp;[VS Code](docs/universal-clients.md#vs-code) | `npx -y opencode-chromium@latest setup --targets vscode` |
| <img src="assets/readme/apps/gemini-cli.png" width="20" height="20" align="center" alt=""> &nbsp;Gemini CLI | `npx -y opencode-chromium@latest setup --targets gemini-cli` |
| <img src="assets/readme/apps/cline.png" width="20" height="20" align="center" alt=""> &nbsp;[Cline CLI](docs/universal-clients.md#cline) | `npx -y opencode-chromium@latest setup --targets cline` |
| <img src="assets/readme/apps/zed.png" width="20" height="20" align="center" alt=""> &nbsp;Zed | `npx -y opencode-chromium@latest setup --targets zed` |

For other integrations, see the [Codex marketplace plugin](docs/codex.md#native-plugin), [manual MCP configuration](docs/mcp.md#manual-configuration), or [JavaScript SDK](docs/direct-sdk.md).

## Examples

| Task | Prompt |
| --- | --- |
| Check a local build | “Open http://localhost:3000 in a mobile viewport, expand the navigation menu, and take a screenshot.” |
| Work in an existing tab | “Use my open issue tracker tab. Find the latest comment on issue 42 and summarize the next steps.” |
| Review a form | “Fill out the bug report using the test results from this chat. Leave the form open for me to check before submission.” |

The agent can use tabs it opened. It needs your approval to take control of an existing tab. Uploads require confirmation by default. [Tab ownership and review](docs/runtime-updates.md#profiles-and-sessions)

<a id="tools"></a>
<a id="highlights"></a>

## Browser tools

| Tool | Purpose |
| --- | --- |
| `browser_session` | Choose a profile, open a tab, or request control of an existing one. |
| `browser_observe` | Read a page as compact text with numbered controls. Repeat reads show what changed. |
| `browser_run` | Navigate, click, type, or take screenshots. Combine several actions in one call. |
| `browser_finalize` | Release the session’s tabs for review or keep a task open for handoff. |

The same tools work across clients. See [reading pages](docs/mcp.md#reading-pages) for examples of targeting controls and [optional capabilities](docs/mcp.md#optional-capabilities) for visual comparisons, frames, network inspection, and Chromium performance traces.

<a id="settings-and-privacy"></a>
<a id="a-calmer-operating-panel"></a>
<a id="extension-panel"></a>
<a id="site-apis"></a>
<a id="anonymous-diagnostics"></a>

## Privacy

Search and [Action Memory](docs/action-memory.md) run on your machine. Use **Settings** in the extension to manage memory retention, uploads, and sharing.

| Setting | Default | What it does |
| --- | --- | --- |
| [Cloud decision assistance](docs/DECISION-PROVIDERS.md) | Off | Lets Jev or Luna help choose a page control. Screenshot sharing requires separate permission. |
| [Site APIs](docs/action-memory.md#named-page-operations) | Off | Enables public reads and submits saved site definitions for maintainer review. With Action Memory recording, successful reads can also contribute usage counts. |
| [Anonymous diagnostics](docs/telemetry.md) | On where permitted | Sends reliability counters through Cloudflare Zaraz to Google Analytics. Firefox also requires the optional technical-data permission. |

[Privacy policy](docs/PRIVACY.md) · [Security model](docs/security.md)

<a id="manage-and-troubleshoot"></a>

## Troubleshooting

Run the connection check from a terminal.

```sh
npx -y opencode-chromium@latest doctor --json
```

- **The extension says it’s disconnected.** Confirm that setup completed, open **Overview**, and reconnect the local bridge. [Connection recovery](docs/runtime-updates.md#connection-recovery)
- **Your agent can’t find the tools.** Reconnect the MCP server in your client or reopen the app. For Codex, follow the [Codex troubleshooting guide](docs/codex.md#troubleshooting).
- **Firefox connects but can’t control a tab.** Check the profile ID and launch port using [Firefox setup](docs/firefox.md#guided-setup).

<details>
<summary>Preview setup, check status, or remove an integration</summary>

```sh
npx -y opencode-chromium@latest setup --all --dry-run --json
npx -y opencode-chromium@latest status --json
npx -y opencode-chromium@latest manage
npx -y opencode-chromium@latest uninstall --targets codex
```

Replace `codex` with the client you want to disconnect. The browser extension and native host stay installed.

</details>

## Updates

With automatic updates enabled, the runtime downloads and verifies releases in the background. Existing sessions finish on their current version. To check versions or change this behavior, open **Settings → Updates**. [Release notes](https://quindart-com.github.io/opencode-chromium/updates/) · [Runtime and rollback guide](docs/runtime-updates.md)

## Benchmarks

Across five trials on local test pages, the evaluation build verified **140 of 140 actions in Chromium** and **25 of 25 actions in the smaller Firefox smoke suite**.

[Tool comparisons](docs/benchmarking.md#comparison-with-other-browser-tools) · [Shared browser performance](docs/benchmarking.md#shared-browser) · [Reproduce the results](docs/benchmarking.md#running-them)

<a id="develop-and-release"></a>
<a id="community"></a>

## Contributing

- [Ask a question](https://github.com/Quindart-com/opencode-chromium/discussions) or [propose a feature](https://github.com/Quindart-com/opencode-chromium/discussions/categories/feature-requests).
- [Report a bug](https://github.com/Quindart-com/opencode-chromium/issues) or [report a vulnerability privately](SECURITY.md).
- [Build and test locally](CONTRIBUTING.md#development-setup) · [Architecture](docs/architecture.md) · [Release process](CONTRIBUTING.md#releases) · [MIT license](LICENSE)

<a id="npm-downloads"></a>

<details>
<summary>npm downloads and project directories</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/npm-downloads-dark.svg">
  <img src="assets/npm-downloads.svg" alt="Weekly npm downloads for opencode-chromium" width="100%">
</picture>

The chart counts package downloads. One person may download the package multiple times.

[![npm version](assets/npm-version.svg)](https://www.npmjs.com/package/opencode-chromium) · [Glama](https://glama.ai/mcp/servers/Quindart-com/opencode-chromium) · [Serverdex](https://serverdex.io/server/io-github-quindart-com-opencode-chromium?utm_source=badge) · [MCP Servers](https://mcpservers.org/servers/quindart-com/opencode-chromium)

</details>
