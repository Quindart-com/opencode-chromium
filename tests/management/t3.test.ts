import { test, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { managedConfiguration, planConfiguration, SERVER_ID } from "../../src/management/configuration.ts";
import { harnessConfigPath } from "../../src/management/harness-paths.ts";
import { detectHarnesses, type Harness } from "../../src/management/harnesses.ts";
import { manageSetup } from "../../src/management/setup.ts";
import { identifyHarness } from "../../src/shared/connections.ts";
import { harnessEnv, harnessTargets } from "../../src/shared/harnesses.ts";

test("T3 Code config path honors T3CODE_HOME and explicit config overrides", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "t3-config-path-"));
  const keys = ["T3CODE_HOME", "OPENCODE_BROWSER_T3_CONFIG"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    delete process.env.T3CODE_HOME;
    delete process.env.OPENCODE_BROWSER_T3_CONFIG;
    expect(harnessConfigPath("t3", home)).toBe(path.join(home, ".t3", "userdata", "settings.json"));
    process.env.T3CODE_HOME = path.join(home, "custom-t3");
    expect(harnessConfigPath("t3", home)).toBe(path.join(home, "custom-t3", "userdata", "settings.json"));
    process.env.OPENCODE_BROWSER_T3_CONFIG = path.join(home, "override.json");
    expect(harnessConfigPath("t3", home)).toBe(path.join(home, "override.json"));
  } finally {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("T3 Code setup writes its enabled stdio transport schema and preserves other servers", () => {
  const serverPath = path.join(os.tmpdir(), "fixture-runtime", "mcp.mjs");
  const options = { client: "t3" as const, serverPath, interpreter: "node" };
  const before = JSON.stringify({
    theme: "dark",
    mcpServers: {
      other: { enabled: true, transport: { type: "http", url: "https://example.invalid/mcp", headers: [] } },
    },
  }, null, 2) + "\n";
  const after = planConfiguration(before, options);
  expect(JSON.parse(after)).toEqual({
    theme: "dark",
    mcpServers: {
      other: { enabled: true, transport: { type: "http", url: "https://example.invalid/mcp", headers: [] } },
      [SERVER_ID]: { enabled: true, transport: { type: "stdio", command: "node", args: [serverPath], env: [] } },
    },
  });
  expect(managedConfiguration(after, "t3", serverPath)).toBe(true);
  expect(planConfiguration(after, options)).toBe(after);

  const disabled = JSON.stringify({
    mcpServers: {
      [SERVER_ID]: {
        enabled: false,
        transport: {
          type: "stdio", command: "old-node", args: [serverPath],
          env: [{ name: "BROWSER_LABEL", value: "Work", sensitive: false }],
        },
      },
    },
  });
  const repaired = planConfiguration(disabled, options);
  const parsed = JSON.parse(repaired);
  expect(parsed.mcpServers[SERVER_ID]).toEqual({
    enabled: true,
    transport: {
      type: "stdio", command: "node", args: [serverPath],
      env: [{ name: "BROWSER_LABEL", value: "Work", sensitive: false }],
    },
  });
  expect(managedConfiguration(repaired, "t3", serverPath)).toBe(true);
  expect(planConfiguration(repaired, options)).toBe(repaired);

  const removed = planConfiguration(repaired, { ...options, action: "uninstall" });
  expect(JSON.parse(removed)).toEqual({ mcpServers: {} });
  expect(managedConfiguration(removed, "t3", serverPath)).toBe(false);
  expect(planConfiguration(removed, { ...options, action: "uninstall" })).toBe(removed);
});

test("T3 Code setup rejects foreign servers under the browser name and malformed settings", () => {
  const serverPath = path.join(os.tmpdir(), "fixture-runtime", "mcp.mjs");
  const options = { client: "t3" as const, serverPath, interpreter: "node" };
  for (const transport of [
    { type: "http", url: "https://example.invalid/mcp", headers: [] },
    { type: "stdio", command: "node", args: [path.join(os.tmpdir(), "foreign", "mcp.mjs")], env: [] },
  ]) {
    const before = JSON.stringify({ mcpServers: { [SERVER_ID]: { enabled: true, transport } } });
    expect(managedConfiguration(before, "t3", serverPath)).toBe(false);
    expect(() => planConfiguration(before, options)).toThrow("name collision");
    expect(() => planConfiguration(before, { ...options, action: "uninstall" })).toThrow("name collision");
  }
  expect(() => planConfiguration("{broken", options)).toThrow();
});

test("T3 Code is identified, detected, and reported as a managed desktop MCP target", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "t3-discovery-"));
  const keys = ["T3CODE_HOME", ...harnessTargets.flatMap(id => [harnessEnv(id, "EXECUTABLE"), harnessEnv(id, "CONFIG")])];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    for (const id of harnessTargets) {
      process.env[harnessEnv(id, "EXECUTABLE")] = path.join(home, "absent-" + id);
      process.env[harnessEnv(id, "CONFIG")] = path.join(home, id + ".json");
    }
    delete process.env[harnessEnv("t3", "CONFIG")];
    process.env.T3CODE_HOME = path.join(home, "t3-home");
    expect(identifyHarness("T3 Code")).toBe("t3");
    expect(identifyHarness("t3")).toBe("t3");
    const configPath = harnessConfigPath("t3", home);
    expect(configPath).toBe(path.join(home, "t3-home", "userdata", "settings.json"));
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const binary = path.join(home, "t3.cmd"); fs.writeFileSync(binary, "fixture");
    const config = planConfiguration("{}\n", { client: "t3", serverPath: path.join(home, "runtime", "mcp.mjs"), interpreter: "node" });
    fs.writeFileSync(configPath, config);
    process.env[harnessEnv("t3", "EXECUTABLE")] = binary;
    const row = detectHarnesses(home, { versions: false, dir: path.join(home, "runtime") }).find(item => item.id === "t3");
    expect(row).toMatchObject({ label: "T3 Code", installed: true, detected: true, supported: true, managed: true, restart: "desktop" });
    expect(row?.configPath).toBe(configPath);
  } finally {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("managed setup installs, previews restart guidance, and uninstalls T3 Code settings", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "t3-setup-flow-"));
  const root = path.join(home, "package"), dir = path.join(home, "runtime");
  const configPath = path.join(home, ".t3", "userdata", "settings.json");
  const serverPath = path.join(dir, "mcp.mjs");
  try {
    fs.mkdirSync(path.join(root, "dist"), { recursive: true });
    fs.writeFileSync(path.join(root, "dist", "build-manifest.json"), "{}");
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "1.9.2" }));
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({
      preferences: { theme: "dark" },
      mcpServers: { other: { enabled: true, transport: { type: "http", url: "https://example.invalid/mcp", headers: [] } } },
    }, null, 2) + "\n");
    const row: Harness = {
      id: "t3", label: "T3 Code", configPath, detected: true, installed: true, supported: true, managed: false,
      executable: null, version: null, restart: "desktop",
    };
    const interpreter = path.join(dir, "node", process.platform === "win32" ? "node.exe" : "node");
    const hostPath = path.join(dir, "host");
    const environment = {
      home, root, dir, rows: [row],
      nodeRuntime: () => interpreter,
      planHosts: () => ({ hostPath, registry: [], changes: [{ filePath: hostPath,
        before: fs.existsSync(hostPath) ? fs.readFileSync(hostPath, "utf8") : null, after: "host fixture\n" }] }),
      registerHosts: () => {},
      restart: async () => [],
    };
    const preview = await manageSetup(["--targets", "t3", "--dry-run", "--json"], false, environment);
    expect(preview.changedFiles).toContain(configPath);
    expect(fs.readFileSync(configPath, "utf8")).not.toContain(SERVER_ID);
    const installed = await manageSetup(["--targets", "t3", "--json"], false, environment);
    expect(installed.targets).toEqual(["t3"]);
    expect(installed.pendingReload).toEqual([{ id: "t3", instruction: "Restart T3 Code manually to reload MCP configuration." }]);
    expect(JSON.parse(fs.readFileSync(configPath, "utf8")).mcpServers[SERVER_ID]).toEqual({
      enabled: true,
      transport: { type: "stdio", command: interpreter, args: [serverPath], env: [] },
    });
    expect((await manageSetup(["--targets", "t3", "--json"], false, environment)).changedFiles).toEqual([]);
    await manageSetup(["--targets", "t3", "--json"], true, environment);
    expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toEqual({
      preferences: { theme: "dark" },
      mcpServers: { other: { enabled: true, transport: { type: "http", url: "https://example.invalid/mcp", headers: [] } } },
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
