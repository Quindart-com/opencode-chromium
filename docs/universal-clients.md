# Connect an agent

Start with the [agent setup commands](../README.md#agent-setup). OpenCode uses its native plugin by default. Codex can use either [standard setup or the marketplace plugin](codex.md). Other supported clients use MCP.

## Custom client configuration

To use a different configuration file for one setup command, pass `--config client-id=/absolute/path`. To use that file for future updates, set the corresponding environment variable where setup and the runtime can read it.

### VS Code

Setup writes the default profile’s `mcp.json`. To use a different profile, open **MCP: Open User Configuration** and pass the path to the file you opened.

```sh
npx -y opencode-chromium@latest setup --targets vscode --config vscode=/absolute/path/to/mcp.json
```

Set `OPENCODE_BROWSER_VSCODE_CONFIG` for future updates. Copilot can forward eligible servers from the editor profile. [VS Code MCP forwarding](https://code.visualstudio.com/docs/agents/reference/mcp-configuration#editor-forwarding-to-copilot)

### Windsurf and Devin Desktop

Setup uses the current Devin configuration when available. It also recognizes an existing `~/.codeium/windsurf/mcp_config.json`. Set `OPENCODE_BROWSER_WINDSURF_CONFIG` for a custom path, or supply it once.

```sh
npx -y opencode-chromium@latest setup --targets windsurf --config windsurf=/absolute/path/to/mcp_config.json
```

[Windsurf MCP configuration](https://docs.devin.ai/windsurf/plugins/cascade/mcp#mcp-config-json)

### Cline

If you installed only the IDE extension, automatic discovery may miss Cline. Open **Configure MCP Servers** in Cline, then pass the path to your settings file.

```sh
npx -y opencode-chromium@latest setup --targets cline --config cline=/absolute/path/to/cline_mcp_settings.json
```

For older Cline installations in VS Code on Windows, use PowerShell.

```powershell
npx -y opencode-chromium@latest setup --targets cline --config "cline=$env:APPDATA\Code\User\globalStorage\saoudrizwan.claude-dev\settings\cline_mcp_settings.json"
```

Set `OPENCODE_BROWSER_CLINE_CONFIG` to reuse the same file. [Cline MCP configuration](https://docs.cline.bot/mcp/mcp-overview#manual-config) · [Legacy paths](https://github.com/cline/cline-community#for-cline-in-vs-codecursor)

### Google Antigravity

Run `npx -y opencode-chromium@latest setup --targets antigravity`, then reopen Antigravity. Setup uses `~/.gemini/config/mcp_config.json` or the existing legacy file at `~/.gemini/antigravity/mcp_config.json`.

### DeepSeek Harness

Run `npx -y opencode-chromium@latest setup --targets dsh` to register the MCP server in the Cordis profile patch. Its default path is `~/.dsh/profiles/web/cordis.patch.yml`.

### T3 Code

Run `npx -y opencode-chromium@latest setup --targets t3` to register the browser MCP server in T3 Code's `settings.json` under `mcpServers.opencode-browser-plugin`, using its `enabled` and `transport` (`type: "stdio"`, `command`, `args`, `env`) schema. Other MCP servers and T3 Code settings are preserved.

T3 Code's data directory is `$T3CODE_HOME` when set, otherwise `~/.t3`; setup writes `userdata/settings.json` inside it. Restart T3 Code (or start a new thread after setup) to reload the MCP tool list. Set `OPENCODE_BROWSER_T3_CONFIG` or pass `--config t3=/absolute/path/to/settings.json` to target another settings file.

## Other clients

Use [manual MCP configuration](mcp.md#manual-configuration) for other MCP clients or the [JavaScript SDK](direct-sdk.md) for a custom agent. The SDK accepts `openai`, `anthropic`, `gemini`, and `mcp` schema formats. All four use the same browser runtime and support [optional capabilities](mcp.md#optional-capabilities).

## Agent Skills surface

The bundled skill ([`skills/opencode-browser-plugin/SKILL.md`](../skills/opencode-browser-plugin/SKILL.md)) follows the open [Agent Skills](https://agentskills.io) standard, so any skills-compatible client can discover it from the standard locations without a provider-specific adapter.

Install it for every compatible client at once:

```powershell
opencode-chromium install --client skills
opencode-chromium install --client skills --dry-run
opencode-chromium uninstall --client skills
```

`install --client skills` copies the skill to:

- `~/.codex/skills/opencode-browser-plugin/` — this Codex build's user skill home
- `~/.claude/skills/opencode-browser-plugin/` — Claude Code, OpenCode, Cursor, Copilot
- `~/.agents/skills/opencode-browser-plugin/` — the cross-provider standard location

For Codex it also updates `~/.codex/config.toml`: it backs up the file, removes any stale `[[skills.config]]` entry pointing at the legacy `opencode-browser-adapter` skill, and appends an enabled `[[skills.config]]` entry for the installed `SKILL.md` (this Codex build requires explicit enablement rather than pure auto-discovery). Uninstall removes the skill directories and the config entry, and never touches unrelated skills.

The skill ships with [`agents/openai.yaml`](../skills/opencode-browser-plugin/agents/openai.yaml) so ChatGPT and Codex desktop can present it in the Skills picker and declare the browser MCP connector as a dependency.
