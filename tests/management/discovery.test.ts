import { expect,test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectHarnesses } from "../../src/management/harnesses.ts";
import { harnessConfigPath } from "../../src/management/harness-paths.ts";
import { harnessEnv,harnessTargets } from "../../src/shared/harnesses.ts";
import { configPath } from "../../src/cli/config.ts";
import { browserUserDataRoot,executableCandidates } from "../../src/cli/browsers.ts";

test("custom executable discovery distinguishes installations from stale configuration and shares config overrides with the CLI", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "browser-discovery-"));
  const values: Record<string, string | undefined> = {};
  const set = (key: string, value: string) => { values[key] = process.env[key]; process.env[key] = value; };
  try {
    for (const id of harnessTargets) {
      set(harnessEnv(id, "EXECUTABLE"), path.join(root, "absent-" + id));
      set(harnessEnv(id, "CONFIG"), path.join(root, id + ".json"));
    }
    fs.writeFileSync(harnessConfigPath("codex"), "# old installation\n");
    const binary = path.join(root, "custom-opencode.exe"); fs.writeFileSync(binary, "fixture");
    process.env[harnessEnv("opencode", "EXECUTABLE")] = binary;
    let rows = detectHarnesses(root, { versions: false });
    expect(rows.find(row => row.id === "codex")).toMatchObject({ detected: true, installed: false });
    expect(rows.find(row => row.id === "opencode")).toMatchObject({ installed: true, executable: binary });
    expect(configPath("opencode")).toBe(harnessConfigPath("opencode"));
    const desktop = path.join(root, "custom-claude-desktop.exe"); fs.writeFileSync(desktop, "fixture");
    process.env[harnessEnv("claude-desktop", "EXECUTABLE")] = desktop;
    rows = detectHarnesses(root, { versions: false });
    expect(rows.find(row => row.id === "claude-desktop")).toMatchObject({
      installed: process.platform !== "linux", supported: process.platform !== "linux",
    });
    process.env[harnessEnv("antigravity", "EXECUTABLE")] = desktop;
    const dir = path.join(root, "runtime");
    fs.writeFileSync(harnessConfigPath("antigravity"), JSON.stringify({ mcpServers: { "opencode-browser-plugin": { command: "node", args: [path.join(dir, "mcp.mjs")] } } }));
    expect(detectHarnesses(root, { versions: false, dir }).find(row => row.id === "antigravity")).toMatchObject({
      installed: true, detected: true, supported: true, managed: true, restart: "desktop",
    });
    expect(rows.find(row => row.id === "claude-code")?.installed).toBe(false);
    set("OPENCODE_BROWSER_BRAVE_EXECUTABLE", binary);
    set("OPENCODE_BROWSER_BRAVE_USER_DATA_DIR", path.join(root, "browser-profile"));
    expect(executableCandidates("brave")).toEqual([binary]);
    expect(browserUserDataRoot("brave")).toBe(path.join(root, "browser-profile"));
    process.env.OPENCODE_BROWSER_BRAVE_EXECUTABLE = path.join(root, "absent");
    expect(executableCandidates("brave")).toEqual([]);
  } finally {
    for (const [key, value] of Object.entries(values)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    expect(path.dirname(root)).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(root)).toStartWith("browser-discovery-");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Windsurf prefers the Devin config and falls back to an existing Windsurf config", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "windsurf-discovery-"));
  const override = harnessEnv("windsurf", "CONFIG");
  const previous = Object.fromEntries([override, "APPDATA", "XDG_CONFIG_HOME"].map(key => [key, process.env[key]]));
  try {
    delete process.env[override];
    process.env.APPDATA = path.join(home, "roaming");
    process.env.XDG_CONFIG_HOME = path.join(home, "xdg");
    const current = path.join(process.platform === "win32" ? process.env.APPDATA : process.env.XDG_CONFIG_HOME, "devin/mcp_config.json");
    const legacy = path.join(home, ".codeium/windsurf/mcp_config.json");
    expect(harnessConfigPath("windsurf", home)).toBe(current);
    for (const file of [legacy, current]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "{}\n");
      expect(harnessConfigPath("windsurf", home)).toBe(file);
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("standard harness environment paths and explicit custom OpenCode config remain consistent", () => {
  const keys = ["CODEX_HOME", "DSH_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "OPENCODE_CONFIG", ...harnessTargets.map(id => harnessEnv(id, "CONFIG"))];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const root = path.join(os.tmpdir(), "discovery-paths");
  try {
    for (const key of keys) delete process.env[key];
    process.env.CODEX_HOME = path.join(root, "codex"); process.env.DSH_HOME = path.join(root, "deepseek");
    process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude"); process.env.XDG_CONFIG_HOME = path.join(root, "xdg");
    expect(configPath("codex")).toBe(path.join(root, "codex/config.toml"));
    expect(configPath("dsh")).toBe(path.join(root, "deepseek/profiles/web/cordis.patch.yml"));
    expect(configPath("claude-code")).toBe(path.join(root, "claude/.claude.json"));
    expect(configPath("opencode")).toBe(path.join(root, "xdg/opencode/opencode.json"));
    process.env.OPENCODE_CONFIG = path.join(root, "custom.jsonc");
    expect(configPath("opencode")).toBe(process.env.OPENCODE_CONFIG);
    expect(configPath("opencode-mcp")).toBe(process.env.OPENCODE_CONFIG);
  } finally { for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
});
