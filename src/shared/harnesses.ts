/** Product metadata shared by setup, runtime reporting and the extension. */
export const harnessDefinitions = {
  codex: { label: "Codex", command: "codex", packages: ["@openai/codex"], icon: "/images/harness/codex-light.png", clientPattern: "codex", desktop: "Codex" },
  opencode: { label: "OpenCode", command: "opencode", packages: ["@opencode/cli", "opencode-ai"], icon: "/images/harness/opencode.svg", clientPattern: "opencode", desktop: null },
  dsh: { label: "DeepSeek Harness", command: "dsh", packages: ["@deepseek-ai/dsh"], icon: "/images/harness/deepseek.svg", clientPattern: "deepseek|\\bdsh\\b", desktop: null },
  "claude-code": { label: "Claude Code", command: "claude", packages: ["@anthropic-ai/claude-code"], icon: "/images/harness/claude-code.svg", clientPattern: "claude[\\s_-]*code", desktop: null, mcpKey: "mcpServers" },
  "claude-desktop": { label: "Claude Desktop", command: "", packages: [], icon: "/images/harness/claude-desktop.svg", clientPattern: "claude[\\s_-]*desktop", desktop: "Claude", mcpKey: "mcpServers" },
  antigravity: { label: "Google Antigravity", command: "antigravity", packages: [], icon: "/images/harness/antigravity.svg", clientPattern: "antigravity", desktop: "Antigravity", mcpKey: "mcpServers", standaloneMcp: true },
  cursor: { label: "Cursor", command: "cursor", packages: [], icon: null, clientPattern: "\\bcursor\\b", desktop: "Cursor", mcpKey: "mcpServers", standaloneMcp: true },
  windsurf: { label: "Windsurf / Devin Desktop", command: "windsurf", packages: [], icon: null, clientPattern: "windsurf|devin|cascade", desktop: "Windsurf", mcpKey: "mcpServers", standaloneMcp: true },
  vscode: { label: "VS Code", command: "code", packages: [], icon: null, clientPattern: "vs[\\s_-]*code|visual studio code|github copilot", desktop: "Visual Studio Code", mcpKey: "servers", standaloneMcp: true },
  "gemini-cli": { label: "Gemini CLI", command: "gemini", packages: ["@google/gemini-cli"], icon: null, clientPattern: "\\bgemini\\b", desktop: null, mcpKey: "mcpServers", standaloneMcp: true },
  cline: { label: "Cline CLI", command: "cline", packages: ["cline"], icon: null, clientPattern: "\\bcline\\b", desktop: null, mcpKey: "mcpServers", standaloneMcp: true },
  zed: { label: "Zed", command: "zed", packages: [], icon: null, clientPattern: "\\bzed\\b", desktop: "Zed", mcpKey: "context_servers", standaloneMcp: true },
  t3: { label: "T3 Code", command: "t3", packages: [], icon: "/images/harness/t3.png", clientPattern: "t3[\\s_-]*code|\\bt3\\b", desktop: "T3 Code", mcpKey: "mcpServers", standaloneMcp: true },
} as const;
export type HarnessTarget = keyof typeof harnessDefinitions;
export type HarnessId = HarnessTarget | "opencode-mcp";
export const harnessTargets = Object.keys(harnessDefinitions) as HarnessTarget[];
export const harnessClients = [...harnessTargets, "opencode-mcp"] as const;
export const harnessLabels = { ...Object.fromEntries(harnessTargets.map(id => [id, harnessDefinitions[id].label])) as Record<HarnessTarget, string>, claude: "Claude", mcp: "MCP client", sdk: "JavaScript / CLI" };
export const harnessEnv = (id: HarnessTarget, kind: "EXECUTABLE" | "CONFIG") => "OPENCODE_BROWSER_" + id.replaceAll("-", "_").toUpperCase() + "_" + kind;
