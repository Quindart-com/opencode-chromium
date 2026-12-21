import { test, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { parse } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { manageSetup, formatSetupResult } from "../../src/management/setup.ts";
import type { Harness } from "../../src/management/harnesses.ts";
import { harnessConfigPath } from "../../src/management/harness-paths.ts";
import { identifyHarness } from "../../src/shared/connections.ts";
import { harnessEnv } from "../../src/shared/harnesses.ts";
import { refreshPublishedSetup } from "../../src/control/update.ts";
import { directoryHash,inspectHarnessSkills } from "../../src/cli/skills.ts";
import { planSkills } from "../../src/management/skills.ts";
import { applyTransaction } from "../../src/management/transaction.ts";
import { managedConfiguration, SERVER_ID } from "../../src/management/configuration.ts";

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "browser-setup-flow-"));
  const root = path.join(home, "package"), dir = path.join(home, "runtime");
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "dist/build-manifest.json"), "{}");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "1.9.2" }));
  fs.cpSync(path.join(process.cwd(), "skills"), path.join(root, "skills"), { recursive: true });
  const specs = [
    ["codex", path.join(home, ".codex/config.toml"), '# keep model\nmodel = "chosen"\n[mcp_servers.other]\ncommand = "keep"\n'],
    ["opencode", path.join(home, ".config/opencode/opencode.jsonc"), '{\n // keep preference\n "theme": "system", "plugins": ["other"]\n}'],
    ["claude-code", path.join(home, ".claude.json"), '{"mcpServers":{"other":{"command":"keep"}}}'],
    ["claude-desktop", path.join(home, "Claude/claude_desktop_config.json"), '{"mcpServers":{"other":{"command":"keep"}}}'],
    ["dsh", path.join(home, ".dsh/profiles/web/cordis.patch.yml"), "[]\n"],
  ];
  const rows: Harness[] = specs.map(([id, configPath, text]) => {
    fs.mkdirSync(path.dirname(configPath!), { recursive: true }); fs.writeFileSync(configPath!, text!);
    return { id: id as Harness["id"], label: id!, configPath: configPath!, detected: true, installed: true, supported: true, managed: false,
      executable: null, version: id === "opencode" ? "2.0.0" : "1.0.0", restart: "terminal" };
  });
  const hostPath = path.join(dir, "native-host-launcher"), registration = path.join(dir, "native-manifest.json");
  let registrations = 0, restarts = 0;
  const interpreter = path.join(dir, "node", process.platform === "win32" ? "node.exe" : "node");
  const environment = { home, root, dir, rows,
    nodeRuntime: () => interpreter,
    planHosts: () => ({ hostPath, registry: [], changes: [hostPath, registration].map(filePath => ({ filePath,
      before: fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : null, after: "local native host fixture\n" })) }),
    registerHosts: () => { registrations++; }, restart: async () => { restarts++; return []; } };
  return { home, root, dir, rows, registration, interpreter, environment, counters: () => ({ registrations, restarts }) };
}

test("targeted setup previews all changes, registers a host, preserves unrelated config, and stays idempotent", async () => {
  const f = fixture();
  try {
    const before = fs.readFileSync(f.rows[0]!.configPath, "utf8");
    const preview = await manageSetup(["--targets", "codex", "--dry-run", "--json"], false, f.environment);
    expect(fs.readFileSync(f.rows[0]!.configPath, "utf8")).toBe(before);
    expect(fs.existsSync(f.dir)).toBe(false);
    expect(f.counters()).toEqual({ registrations: 0, restarts: 0 });
    expect(formatSetupResult(preview)).toContain("would change");
    expect(preview.browserSetup).toStartWith("Will register");
    const first = await manageSetup(["--targets", "codex", "--json"], false, f.environment);
    expect(first.targets).toEqual(["codex"]);
    expect(formatSetupResult(first)).toContain("https://chromewebstore.google.com/");
    expect(formatSetupResult(first)).toContain("allow extensions from other stores if prompted");
    expect(formatSetupResult(first)).toContain("Ask your agent to open https://example.com using the browser tools.");
    expect(first.backups).toHaveLength(1);
    expect(fs.existsSync(f.registration)).toBe(true);
    const installed = parseToml(fs.readFileSync(f.rows[0]!.configPath, "utf8"));
    expect(installed.model).toBe("chosen");
    expect((installed.mcp_servers as Record<string, Record<string, unknown>>).other?.command).toBe("keep");
    expect((installed.mcp_servers as Record<string, Record<string, unknown>>)["opencode-browser-plugin"]?.command).toBe(f.interpreter);
    expect(fs.existsSync(path.join(f.home, ".codex/skills/opencode-browser-plugin/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(f.home, ".claude"))).toBe(false);
    const second = await manageSetup(["--targets", " codex,codex ", "--json"], false, f.environment);
    expect(second.changedFiles).toEqual([]);
    expect(second.backups).toEqual([]);
    expect(formatSetupResult(second)).toStartWith("Already up to date");
    const rows = f.rows.map(row => ({ ...row, managed: managedConfiguration(fs.readFileSync(row.configPath, "utf8"), row.id, path.join(f.dir, "plugin.mjs")) }));
    const health = inspectHarnessSkills({ harnesses: rows, homedir: f.home, source: path.join(f.root, "skills/opencode-browser-plugin") });
    expect(health.clients).toEqual(["codex"]);
    expect(health.skills).toHaveLength(1);
    expect(health.skills.every(skill => skill.installed && skill.parity)).toBe(true);
    expect(health.codexEnabled).toBe(true);
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
});

test("setup stages only applied attempts and preserves transaction failures", async () => {
  const f = fixture();
  const diagnostics = path.join(f.dir, "diagnostics");
  const { environment } = f;
  try {
    await manageSetup(["--all", "--dry-run"], false, environment);
    await manageSetup(["--json"], false, environment);
    expect(fs.existsSync(diagnostics)).toBe(false);
    const args = ["--targets", "codex"];
    await expect(manageSetup(args, false, { ...environment, registerHosts() { throw Error("fixture failure"); } })).rejects.toThrow("rolled back");
    await manageSetup(args, false, environment);
    await manageSetup(args, true, environment);
    expect(fs.readdirSync(diagnostics).sort()).toEqual(["funnel-setup_completed.pending", "funnel-setup_failed.pending"]);
    for (const file of fs.readdirSync(diagnostics)) {
      expect(JSON.parse(fs.readFileSync(path.join(diagnostics, file), "utf8"))).toMatchObject({ harness_target: "codex" });
    }
    expect(JSON.parse(fs.readFileSync(path.join(diagnostics, "funnel-setup_failed.pending"), "utf8")))
      .toMatchObject({ setup_stage: "native_host_register", error_code: "SETUP_FAILED" });
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
});

test("setup refreshes a previously managed MCP command even when the client is off PATH", async () => {
  const f = fixture();
  try {
    await manageSetup(["--all", "--json"], false, f.environment);
    const row = f.rows[0]!;
    const old = JSON.stringify(path.join(f.home, ".build", "node24-npm-cache", "node.exe"));
    const stale = fs.readFileSync(row.configPath, "utf8").replace(/command = .+node(?:\.exe)?"/, "command = " + old);
    fs.writeFileSync(row.configPath, stale);
    row.installed = false; row.managed = true;
    const repaired = await manageSetup(["--all", "--json"], false, f.environment);
    expect(repaired.targets).toContain(row.id);
    expect(fs.readFileSync(row.configPath, "utf8")).toContain(JSON.stringify(f.interpreter));
    expect(fs.readFileSync(row.configPath, "utf8")).not.toContain("node24-npm-cache");
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
});

test("published update refreshes managed targets while explicit setup --all discovers new targets", async () => {
  const f = fixture();
  try {
    const claude = f.rows.find(row => row.id === "claude-code")!;
    const newConfig = path.join(f.home, "cursor.json");
    const cursor: Harness = { ...claude, id: "cursor", configPath: newConfig, managed: false };
    const environment = { ...f.environment, rows: [claude, cursor] };
    await manageSetup(["--targets", "claude-code", "--json"], false, environment);
    const launcher = path.join(f.dir, "mcp.mjs");
    claude.installed = false;
    claude.managed = managedConfiguration(fs.readFileSync(claude.configPath, "utf8"), claude.id, launcher);

    const cli = path.join(f.root, "dist/cli/index.js"), argsFile = path.join(f.home, "args.json");
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.writeFileSync(cli, `require("node:fs").writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));`);
    await refreshPublishedSetup(f.dir, f.root);
    const [command, ...args] = JSON.parse(fs.readFileSync(argsFile, "utf8")) as string[];
    expect(command).toBe("setup");
    expect(args).toContain("--managed-only");
    const refreshed = await manageSetup(args, false, environment);
    expect(refreshed.targets).toEqual(["claude-code"]);
    expect(fs.existsSync(newConfig)).toBe(false);

    const discovered = await manageSetup(["--all", "--json"], false, environment);
    expect(discovered.targets).toEqual(["claude-code", "cursor"]);
    expect(managedConfiguration(fs.readFileSync(newConfig, "utf8"), cursor.id, launcher)).toBe(true);
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
});

test("new MCP targets merge and remove only their browser server in the current config files", async () => {
  const f = fixture();
  const roaming = path.join(f.home, "roaming"), xdg = path.join(f.home, "xdg");
  const code = process.platform === "win32" ? roaming : process.platform === "darwin" ? path.join(f.home, "Library/Application Support") : xdg;
  const specs = [
    ["cursor", path.join(f.home, ".cursor/mcp.json"), "mcpServers", "Cursor"],
    ["windsurf", path.join(process.platform === "win32" ? roaming : xdg, "devin/mcp_config.json"), "mcpServers", "Devin Desktop"],
    ["vscode", path.join(code, "Code/User/mcp.json"), "servers", "Visual Studio Code"],
    ["gemini-cli", path.join(f.home, ".gemini/settings.json"), "mcpServers", "Gemini CLI"],
    ["cline", path.join(f.home, ".cline/data/settings/cline_mcp_settings.json"), "mcpServers", "Cline"],
    ["zed", process.platform === "win32" ? path.join(roaming, "Zed/settings.json") : path.join(process.platform === "darwin" ? path.join(f.home, ".config") : xdg, "zed/settings.json"), "context_servers", "Zed"],
  ] as const;
  const keys = ["APPDATA", "XDG_CONFIG_HOME", "FLATPAK_XDG_CONFIG_HOME", "GEMINI_CLI_HOME", "CLINE_DIR", "CLINE_DATA_DIR", "CLINE_MCP_SETTINGS_PATH", ...specs.map(([id]) => harnessEnv(id, "CONFIG"))];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const ids = specs.map(([id]) => id).join(",");
  const args = ["--targets", ids, "--json"];
  try {
    for (const key of keys) delete process.env[key];
    process.env.APPDATA = roaming;
    process.env.XDG_CONFIG_HOME = xdg;
    const rows: Harness[] = specs.map(([id, expectedPath, key, label]) => {
      const configPath = harnessConfigPath(id, f.home);
      expect(configPath).toBe(expectedPath);
      expect(identifyHarness(label)).toBe(id);
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      const comment = id === "vscode" || id === "zed" ? "// keep preference\n" : "";
      const owned = id === "zed" ? `, "${SERVER_ID}": ${JSON.stringify({ command: "old", args: [path.join(f.dir, "mcp.mjs")], enabled: false })}` : "";
      fs.writeFileSync(configPath, `{\n${comment}"preferences": {"theme": "dark"}, "${key}": {"other": {"command": "keep"}${owned}}\n}\n`);
      return { id, label, configPath, detected: true, installed: true, supported: true, managed: false, executable: null, version: null,
        restart: id === "vscode" ? "desktop" : "terminal" };
    });
    const environment = { ...f.environment, rows };
    const first = await manageSetup([...args, "--restart"], false, environment);
    expect(first.targets).toEqual(ids.split(","));
    expect(formatSetupResult(first)).toContain("Restart Visual Studio Code manually");
    for (const [id, file, key] of specs) {
      const installed = fs.readFileSync(file, "utf8");
      expect(parse(installed)).toEqual({ preferences: { theme: "dark" }, [key]: {
        other: { command: "keep" }, [SERVER_ID]: {
          ...(id === "vscode" ? { type: "stdio" } : {}), ...(id === "zed" ? { enabled: false } : {}),
          command: f.interpreter, args: [path.join(f.dir, "mcp.mjs")],
        },
      } });
      expect(managedConfiguration(installed, id, path.join(f.dir, "mcp.mjs"))).toBe(true);
      if (id === "vscode" || id === "zed") expect(installed).toContain("// keep preference");
    }
    expect((await manageSetup(args, false, environment)).changedFiles).toEqual([]);
    await manageSetup(args, true, environment);
    for (const [id, file, key] of specs) {
      const removed = fs.readFileSync(file, "utf8");
      expect(parse(removed)).toEqual({ preferences: { theme: "dark" }, [key]: { other: { command: "keep" } } });
      expect(managedConfiguration(removed, id, path.join(f.dir, "mcp.mjs"))).toBe(false);
    }
    process.env.GEMINI_CLI_HOME = path.join(f.home, "gemini");
    expect(harnessConfigPath("gemini-cli", f.home)).toBe(path.join(f.home, "gemini/.gemini/settings.json"));
    process.env.CLINE_DATA_DIR = path.join(f.home, "data");
    expect(harnessConfigPath("cline", f.home)).toBe(path.join(f.home, "data/settings/cline_mcp_settings.json"));
    process.env.CLINE_MCP_SETTINGS_PATH = path.join(f.home, "custom.json");
    expect(harnessConfigPath("cline", f.home)).toBe(path.join(f.home, "custom.json"));
  } finally {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    fs.rmSync(f.home, { recursive: true, force: true });
  }
});

test("setup --all connects only detected supported apps and uninstall leaves browser registration in place", async () => {
  const f = fixture();
  try {
    f.rows[3]!.supported = false; f.rows[4]!.installed = false;
    const untouched = f.rows.slice(3).map(row => fs.readFileSync(row.configPath, "utf8"));
    const first = await manageSetup(["--all", "--json"], false, f.environment);
    expect(first.targets).toEqual(["codex", "opencode", "claude-code"]);
    expect(f.rows.slice(3).map(row => fs.readFileSync(row.configPath, "utf8"))).toEqual(untouched);
    expect(fs.readFileSync(f.rows[1]!.configPath, "utf8")).toContain('"theme": "system"');
    const installed = await manageSetup(["--all", "--json"], false, f.environment);
    expect(installed.changedFiles).toEqual([]);
    await manageSetup(["--targets", "codex,opencode,claude-code", "--json"], true, f.environment);
    expect(fs.existsSync(f.registration)).toBe(true);
    expect((parseToml(fs.readFileSync(f.rows[0]!.configPath, "utf8")).mcp_servers as Record<string, unknown>)["opencode-browser-plugin"]).toBeUndefined();
    expect(fs.existsSync(path.join(f.home, ".codex/skills/opencode-browser-plugin/SKILL.md"))).toBe(false);
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
});

test("setup preserves an enabled native Codex plugin without adding duplicate MCP tools or skills", async () => {
  const f = fixture();
  try {
    fs.appendFileSync(f.rows[0]!.configPath, '[plugins."opencode-browser-plugin@quindart-browser"]\nenabled = true\n');
    const result = await manageSetup(["--targets", "codex", "--json"], false, f.environment);
    expect(result.nativePlugins).toEqual(["codex"]);
    expect(fs.existsSync(path.join(f.home, ".codex/skills"))).toBe(false);
    const config = parseToml(fs.readFileSync(f.rows[0]!.configPath, "utf8"));
    expect((config.mcp_servers as Record<string, unknown>)["opencode-browser-plugin"]).toBeUndefined();
    expect((config.plugins as Record<string, Record<string, unknown>>)["opencode-browser-plugin@quindart-browser"]?.enabled).toBe(true);
    expect(formatSetupResult(result)).toContain("native browser plugin");
    expect(result.pluginUpdates).toMatchObject([{ id: "codex", command: "codex plugin marketplace upgrade quindart-browser" }]);
    expect(formatSetupResult(result)).toContain("codex plugin marketplace upgrade quindart-browser");
    const health = inspectHarnessSkills({ harnesses: [{ ...f.rows[0]!, managed: true }], homedir: f.home, source: path.join(f.root, "skills/opencode-browser-plugin") });
    expect(health.clients).toEqual(["codex"]);
    expect(health.nativePlugins).toEqual(["codex"]);
    expect(health.skills).toEqual([]);
    expect(health.codexEnabled).toBe(true);
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
});

test("skill health catches an explicitly disabled or stale Codex browser skill", async () => {
  const f = fixture();
  try {
    await manageSetup(["--targets", "codex", "--json"], false, f.environment);
    const harnesses = [{ ...f.rows[0]!, managed: true }];
    const options = { harnesses, homedir: f.home, source: path.join(f.root, "skills/opencode-browser-plugin") };
    fs.appendFileSync(f.rows[0]!.configPath, '[[skills.config]]\npath="opencode-browser-plugin/SKILL.md"\nenabled=false\n');
    expect(inspectHarnessSkills(options).codexEnabled).toBe(false);
    fs.appendFileSync(path.join(f.home, ".codex/skills/opencode-browser-plugin/SKILL.md"), "\nold content");
    expect(inspectHarnessSkills(options).skills[0]!.parity).toBe(false);
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
});

test("setup --all recognizes an existing custom configuration without requiring a default config", async () => {
  const f = fixture();
  try {
    for (const row of f.rows) { row.detected = false; row.installed = false; }
    const custom = path.join(f.home, "custom-codex.toml");
    fs.writeFileSync(custom, '# custom preference\nmodel = "chosen"\n');
    const result = await manageSetup(["--all", "--config", "codex=" + custom, "--json"], false, f.environment);
    expect(result.targets).toEqual(["codex"]);
    expect(parseToml(fs.readFileSync(custom, "utf8")).model).toBe("chosen");
    expect(fs.readFileSync(f.rows[0]!.configPath, "utf8")).not.toContain("[mcp_servers.opencode-browser-plugin]");
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
});

test("invalid targets and a failing native registration leave all harness configs unchanged", async () => {
  const f = fixture();
  try {
    const before = f.rows.map(row => fs.readFileSync(row.configPath, "utf8"));
    for (const args of [["--targets"], ["--targets", "--json"], ["--targets", "codex,"], ["--all", "--targets", "codex"], ["--targets", "unknown"]]) {
      await expect(manageSetup(args, false, f.environment)).rejects.toThrow();
    }
    await expect(manageSetup(["--all", "--json"], false, { ...f.environment, registerHosts: () => { throw new Error("fixture registration failure"); } })).rejects.toThrow("rolled back");
    expect(f.rows.map(row => fs.readFileSync(row.configPath, "utf8"))).toEqual(before);
    expect(fs.existsSync(f.registration)).toBe(false);
    expect(fs.existsSync(path.join(f.dir, "runtime.json"))).toBe(false);
    expect(fs.existsSync(path.join(f.home, ".codex/skills/opencode-browser-plugin/SKILL.md"))).toBe(false);
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
});

test("setup help is noninteractive and never creates runtime or client files", () => {
  const f = fixture();
  try {
    const before = f.rows.map(row => fs.readFileSync(row.configPath, "utf8"));
    const output = execFileSync(process.execPath, [path.join(process.cwd(), "src/cli/index.ts"), "setup", "--help"], {
      encoding: "utf8", timeout: 15000, windowsHide: true,
      env: { ...process.env, OPENCODE_BROWSER_RUNTIME_DIR: f.dir, CODEX_HOME: path.join(f.home, ".codex") },
    });
    expect(output).toContain("setup --all");
    expect(output).toContain("--dry-run");
    expect(f.rows.map(row => fs.readFileSync(row.configPath, "utf8"))).toEqual(before);
    expect(fs.existsSync(f.dir)).toBe(false);
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
}, 20000);

test.each([
  ["one installed app", ["codex"], ["codex"], null, false, ["codex"], false],
  ["a leftover config only", ["codex"], [], null, false, [], false],
  ["a manually selected config-only app", ["codex"], [], null, false, ["codex"], true],
  ["an override for an uninstalled app", ["codex"], [], "codex", false, ["codex"], false],
  ["an installed app and an override for a different app", ["codex"], ["codex"], "opencode", false, [], false],
  ["two installed apps", ["codex", "opencode"], ["codex", "opencode"], null, false, [], false],
  ["CI with a TTY", ["codex"], ["codex"], null, true, null, false],
] as const)("interactive setup with %s", (_label, detected, installed, override, ci, expected, toggle) => {
  const f = fixture();
  try {
    const rows = f.rows.map(row => ({ ...row, installed: installed.some(id => row.id === id), detected: detected.some(id => row.id === id) }));
    const args = ["--dry-run", ...(override ? ["--config", `${override}=${path.join(f.home, "new-config")}`] : [])];
    const setup = pathToFileURL(path.resolve("src/management/setup.ts"));
    const child = spawnSync(process.execPath, ["-e", `
      import { manageSetup } from ${JSON.stringify(setup.href)};
      const input = process.stdin;
      input.isTTY = process.stdout.isTTY = true;
      input.resume = input.pause = () => input;
      input.setRawMode = enabled => {
        if (enabled) setImmediate(() => {
          if (${toggle}) input.emit("keypress", "", { name: "space" });
          input.emit("keypress", "", { name: "return" });
        });
      };
      const result = await manageSetup(${JSON.stringify(args)}, false, {
        ...${JSON.stringify({ rows, home: f.home, root: f.root, dir: f.dir })},
        nodeRuntime: () => process.execPath,
        planHosts: () => ({ changes: [], registry: [], hostPath: "", warnings: [] }),
      });
      console.log(JSON.stringify(result.targets ?? []));
    `], { encoding: "utf8", windowsHide: true, timeout: 10000, env: { ...process.env, CI: ci ? "true" : undefined } });
    expect(child.error).toBeUndefined();
    if (ci) {
      expect(child.status).toBe(1);
      expect(child.stderr).toContain("setup --all");
      expect(child.stdout).not.toContain("Space toggles an app");
    } else {
      expect(child.status).toBe(0);
      expect(JSON.parse(child.stdout.trim().split("\n").at(-1)!)).toEqual(expected);
    }
    expect(fs.existsSync(f.dir)).toBe(false);
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
}, 15000);

test("skill upgrades retain transaction backups without reporting them as stale instructions", () => {
  const f = fixture();
  try {
    const source = path.join(f.root, "skills/opencode-browser-plugin");
    applyTransaction(planSkills(f.root, ["opencode"], false, f.home));
    fs.appendFileSync(path.join(source, "SKILL.md"), "\nUpdated recovery guidance.\n");
    const applied = applyTransaction(planSkills(f.root, ["opencode"], false, f.home));
    expect(applied.backups.length).toBeGreaterThan(0);
    expect(applied.backups.every(file => fs.existsSync(file))).toBe(true);
    const target = path.join(f.home, ".agents/skills/opencode-browser-plugin");
    expect(directoryHash(target).sha256).toBe(directoryHash(source).sha256);
    fs.appendFileSync(path.join(target, "SKILL.md"), "\nStale edit.\n");
    expect(directoryHash(target).sha256).not.toBe(directoryHash(source).sha256);
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
});
