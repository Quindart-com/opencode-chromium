# Codex CLI and Codex Desktop

Codex CLI and Desktop share the browser integration. Choose [one-command setup](#one-command-setup) for the standard installation or [the native plugin](#native-plugin) to manage it through the Codex marketplace.

## One-command setup

1. Install [Node.js](https://nodejs.org/) 24 or newer and the extension from the [Chrome Web Store](https://chromewebstore.google.com/detail/opencode-chromium/hdljmmpfnhojebplbbgdgejoobmjcbml) or [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/opencode-browser-plugin/).
2. Run the following in a terminal. If you already ran `setup --all` and Codex was detected, skip this step.

   ```sh
   npx -y opencode-chromium@latest setup --targets codex
   ```

   Setup backs up changed configuration files, registers the local browser bridge, and installs the browser tools and skill. To preview the changes, append `--dry-run --json`.
3. In Codex CLI, reconnect MCP or start a new terminal session. In Codex Desktop, quit and reopen the app. If you use Firefox, complete the [Remote Agent setup](firefox.md#guided-setup).

Ask Codex to test the connection.

> Open https://example.com in a new tab and tell me the page heading.

The expected heading is **Example Domain**. To select a particular browser, add the name shown in the extension’s **Profiles** panel to your prompt.

## Native plugin

The marketplace plugin bundles the browser skill and MCP configuration. Codex downloads the plugin from GitHub, so you can install it without a local checkout.

Install the browser extension and Node.js as described above. Then run these commands with the Codex CLI.

```sh
codex plugin marketplace add Quindart-com/opencode-chromium --ref master --sparse .codex-plugin --sparse .agents/plugins --sparse skills --sparse docs --sparse assets
codex plugin add opencode-browser-plugin@quindart-browser
npx -y opencode-chromium@latest setup --targets codex
```

The last command installs the local runtime and registers the browser bridge. When setup detects the enabled native plugin, it removes the duplicate manual browser server registration and uses the bundled skill. Reopen Codex and try the [connection test](#one-command-setup).

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| `MCP_RUNTIME_SETUP_REQUIRED` | Run the setup command above to install the local runtime. |
| Codex Desktop lists the skill but the chat has no browser tools | Open **Plugins → OpenCode Browser Plugin → Manage**, disable the plugin, then enable it and invoke the skill again in the same chat. |
| Codex CLI has no browser tools | Run `codex mcp list` to check manual registrations. Reconnect MCP or relaunch the CLI after changing the configuration. |
| The tools are available but the browser is missing | Open the extension, check **Overview**, and follow [connection recovery](runtime-updates.md#connection-recovery). |
| Browser tools appear twice | Check for both the native plugin and a manual server registration. If you use the plugin, remove the duplicate registration with `codex mcp remove opencode-browser-plugin`. |

For startup errors, see the [diagnostic guide](../skills/opencode-browser-plugin/references/recovery.md).

## Marketplace updates and recovery

The marketplace catalog and local runtime have separate versions. Production setup and managed MCP startup attempt a catalog refresh once per new runtime version when you use the native plugin from `quindart-browser`. To refresh the GitHub catalog yourself, run this command.

```sh
codex plugin marketplace upgrade quindart-browser
```

Reopen the plugin browser, select **Quindart Browser**, install the available update, and start a new chat. If a local development checkout lists an older version, run `npx -y opencode-chromium@latest doctor --json` to compare the project listing with the CLI version.

## Manual MCP registration

Use this option if you manage your own Codex MCP configuration and already have the browser bridge installed. Register the server once.

```sh
codex mcp add opencode-browser-plugin -- npx -y opencode-chromium@latest mcp
codex mcp list
```

The `mcp` command ships with `opencode-chromium`. Replace legacy registrations that reference the retired `opencode-chromium-mcp` package.

For a local development build, use the following PowerShell command with the absolute path to the built server.

```powershell
codex mcp add opencode-browser-plugin -- bun C:\absolute\path\to\dist\adapters\mcp\server.js
```
