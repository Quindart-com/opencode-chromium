import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { harnessEnv,type HarnessId } from "../shared/harnesses.ts";

function preferExistingLegacy(current: string, legacy: string) {
  return !fs.existsSync(current) && fs.existsSync(legacy) ? legacy : current;
}

/** Standard config locations, respecting each harness's environment overrides. */
export function harnessConfigPath(client: HarnessId, home = os.homedir()) {
  const target = client === "opencode-mcp" ? "opencode" : client;
  const override = process.env[harnessEnv(target, "CONFIG")];
  if (override) return path.resolve(override);
  if (target === "opencode" && process.env.OPENCODE_CONFIG) return path.resolve(process.env.OPENCODE_CONFIG);
  const roaming = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
  const appSupport = path.join(home, "Library", "Application Support");
  const dotConfig = path.join(home, ".config");
  const xdgConfig = process.env.XDG_CONFIG_HOME ?? dotConfig;
  if (client === "dsh") return path.join(process.env.DSH_HOME ?? path.join(home, ".dsh"), "profiles", "web", "cordis.patch.yml");
  if (client === "claude-code") return path.join(process.env.CLAUDE_CONFIG_DIR ?? home, ".claude.json");
  if (client === "claude-desktop") return path.join(process.platform === "win32" ? roaming : appSupport, "Claude", "claude_desktop_config.json");
  if (client === "antigravity") return preferExistingLegacy(path.join(home, ".gemini", "config", "mcp_config.json"), path.join(home, ".gemini", "antigravity", "mcp_config.json"));
  if (client === "codex") return path.join(process.env.CODEX_HOME ?? path.join(home, ".codex"), "config.toml");
  if (client === "t3") return path.join(process.env.T3CODE_HOME?.trim() || path.join(home, ".t3"), "userdata", "settings.json");
  if (client === "cursor") return path.join(home, ".cursor", "mcp.json");
  if (client === "windsurf") return preferExistingLegacy(path.join(process.platform === "win32" ? roaming : xdgConfig, "devin", "mcp_config.json"),
    path.join(home, ".codeium", "windsurf", "mcp_config.json"));
  if (client === "vscode") return path.join(process.platform === "win32" ? roaming : process.platform === "darwin" ? appSupport : xdgConfig, "Code", "User", "mcp.json");
  if (client === "gemini-cli") return path.join(process.env.GEMINI_CLI_HOME ?? home, ".gemini", "settings.json");
  if (client === "cline") {
    const settings = process.env.CLINE_MCP_SETTINGS_PATH?.trim();
    if (settings) return path.resolve(settings);
    const data = process.env.CLINE_DATA_DIR ?? path.join(process.env.CLINE_DIR ?? path.join(home, ".cline"), "data");
    return path.join(data, "settings", "cline_mcp_settings.json");
  }
  if (client === "zed") return process.platform === "win32" ? path.join(roaming, "Zed", "settings.json") :
    path.join(process.platform === "darwin" ? dotConfig : process.env.FLATPAK_XDG_CONFIG_HOME ?? xdgConfig, "zed", "settings.json");
  return path.join(xdgConfig, "opencode", "opencode.json");
}
