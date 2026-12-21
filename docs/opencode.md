# OpenCode

## Setup

Install the [browser extension](../README.md#quick-start), then run this command in a terminal.

```sh
npx -y opencode-chromium@latest setup --targets opencode
```

Reopen OpenCode and try the [first prompt](../README.md#try-your-first-prompt). If you use Firefox, [enable the Remote Agent](firefox.md#guided-setup) before testing the connection.

Setup detects the installed OpenCode version and writes the matching configuration. OpenCode 1.18 and 1.19 use the `plugin` key. OpenCode 2.x uses `plugins` and loads the managed launcher’s `v2` directory.

## Manual configuration

Install the package once (`npm install -g opencode-chromium`) and reference it from the global `~/.config/opencode/opencode.json`. For OpenCode 1.x:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["opencode-chromium"]
}
```

For OpenCode 2.x, use the `plugins` key with the same value. Pin a version with an npm spec such as `"opencode-chromium@2.0.5"` if you prefer locked upgrades. For a local build, reference the compiled adapter:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["file:///absolute/path/to/dist/adapters/opencode/index.js"]
}
```

The `setup` path sets `codemode: false` and returns cleanup for repeated activation and reload. It accepts a context that exposes `tools.add`, `tool.add`, `addTool` or `tool.transform`. The cleanup function also exposes the tool definitions to test harnesses.

Use MCP instead only when you need compatibility mode. Enabling both creates duplicate tools, and `doctor` reports it.
