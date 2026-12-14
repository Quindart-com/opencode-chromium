import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { identifyHarness } from "../../src/shared/connections.ts";
import { harnessEnv } from "../../src/shared/harnesses.ts";
import { managedConfiguration, planConfiguration, SERVER_ID } from "../../src/management/configuration.ts";
import { harnessConfigPath } from "../../src/management/harness-paths.ts";
import { planHarness, type Harness } from "../../src/management/harnesses.ts";
import { applyTransaction } from "../../src/management/transaction.ts";

test("Antigravity setup defaults to the current file and merges either existing config as strict JSON", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-test-"));
  const key = harnessEnv("antigravity", "CONFIG");
  const saved = process.env[key];
  delete process.env[key];
  try {
    const current = path.join(home, ".gemini", "config", "mcp_config.json");
    const legacy = path.join(home, ".gemini", "antigravity", "mcp_config.json");
    const existing = { mcpServers: { other: { command: "keep", args: ["other"], env: { FIXTURE: "value" } } } };
    const runtime = path.join(home, "runtime"), interpreter = path.join(runtime, "node");
    expect(harnessConfigPath("antigravity", home)).toBe(current);
    const write = (expectedPath: string) => {
      fs.mkdirSync(path.dirname(expectedPath), { recursive: true });
      fs.writeFileSync(expectedPath, JSON.stringify(existing));
      const harness = { id: "antigravity", configPath: harnessConfigPath("antigravity", home), supported: true } as Harness;
      expect(harness.configPath).toBe(expectedPath);
      const install = () => planHarness(harness, runtime, "install", interpreter);
      applyTransaction([install()]);
      const installed = fs.readFileSync(expectedPath, "utf8");
      expect(JSON.parse(installed)).toEqual({ mcpServers: { ...existing.mcpServers,
        [SERVER_ID]: { command: interpreter, args: [path.join(runtime, "mcp.mjs")] },
      } });
      expect(managedConfiguration(installed, harness.id, path.join(runtime, "mcp.mjs"))).toBe(true);
      expect(install().after).toBe(installed);
      applyTransaction([planHarness(harness, runtime, "uninstall")]);
      expect(JSON.parse(fs.readFileSync(expectedPath, "utf8"))).toEqual(existing);
    };
    write(legacy);
    expect(fs.existsSync(current)).toBe(false);
    write(current);
    expect(JSON.parse(fs.readFileSync(legacy, "utf8"))).toEqual(existing);
    expect(() => planConfiguration('{ "mcpServers": {} /* fixture */ }',
      { client: "antigravity", serverPath: "mcp.mjs" })).toThrow("Invalid JSON");
    expect(identifyHarness("Google Antigravity")).toBe("antigravity");
  } finally {
    if (saved === undefined) delete process.env[key]; else process.env[key] = saved;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
