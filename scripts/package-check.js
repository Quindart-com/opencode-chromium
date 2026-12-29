#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBrowserAgent } from "../src/adapters/sdk/index.ts";
import { syncReleaseMetadata } from "./sync-release-metadata.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
syncReleaseMetadata(root, { check: true });
const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const metadataErrors = [];
const plugin = JSON.parse(fs.readFileSync(path.join(root, ".codex-plugin/plugin.json"), "utf8"));
const mcp = JSON.parse(fs.readFileSync(path.join(root, plugin.mcpServers), "utf8"));
const pluginServer = mcp.mcpServers?.[plugin.name];
if (pluginServer?.command !== "node" || !pluginServer?.args?.includes("--input-type=module") || !pluginServer.args.some(arg => typeof arg === "string" && arg.includes("MCP_RUNTIME_SETUP_REQUIRED"))) metadataErrors.push("Native Codex MCP must start the installed local runtime without npm or network installation during handshake");
for (const relative of [plugin.skills, plugin.mcpServers, plugin.interface.logo]) {
  const resolved = path.resolve(root, relative);
  if (!resolved.startsWith(root + path.sep) || !fs.existsSync(resolved)) metadataErrors.push(`Native Codex plugin resource is missing or outside the package: ${relative}`);
}
if (packageJson.name !== "opencode-chromium") metadataErrors.push(`Unexpected package name: ${packageJson.name}`);
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(packageJson.version ?? "")) metadataErrors.push(`Invalid package version: ${packageJson.version}`);
if (packageJson.repository?.url !== "git+https://github.com/Quindart-com/opencode-chromium.git") metadataErrors.push("Repository metadata must point to the canonical GitHub repository");
if (packageJson.publishConfig?.access !== "public") metadataErrors.push("Package must be configured for public npm access");
if (packageJson.publishConfig?.registry !== "https://registry.npmjs.org") metadataErrors.push("Package must publish to the public npm registry");
const browserContract = packageJson.browserContractVersion, supportedBrowserContracts = packageJson.supportedBrowserContractVersions;
if (!Number.isSafeInteger(browserContract) || browserContract < 1 || !Array.isArray(supportedBrowserContracts) ||
  supportedBrowserContracts.some(value => !Number.isSafeInteger(value) || value < 1) || new Set(supportedBrowserContracts).size !== supportedBrowserContracts.length ||
  !supportedBrowserContracts.includes(browserContract) || browserContract > 1 && !supportedBrowserContracts.includes(browserContract - 1)) {
  metadataErrors.push("Browser runtime must support the current and immediately previous extension contracts");
}
if (packageJson.bin?.["opencode-chromium"] !== "./dist/cli/index.js") metadataErrors.push("Canonical CLI binary is missing");
if (packageJson.bin?.["opencode-chromium-mcp"] !== "./dist/adapters/mcp/server.js") metadataErrors.push("Canonical MCP binary is missing");
if ((packageJson.exports?.["./server"]?.import ?? packageJson.exports?.["./server"]) !== "./dist/adapters/opencode/index.js") metadataErrors.push("opencode ./server export is missing");
if (metadataErrors.length > 0) throw new Error(metadataErrors.join("\n"));
const required = [
  ".codex-plugin/plugin.json",
  ".mcp.json",
  ".agents/plugins/marketplace.json",
  "assets/logo.svg",
  "dist/core/index.js",
  "dist/adapters/mcp/server.js",
  "dist/adapters/opencode/index.js",
  "dist/adapters/sdk/index.js",
  "dist/cli/index.js",
  "extension/manifest.json",
  "extension-firefox/manifest.json",
  "native-host/dist/runtime.js",
  "native-host/dist/decisions/onejev_worker.py",
  "native-host/dist/memory/profile-stats.js",
  "skills/opencode-browser-plugin/SKILL.md",
  "skills/opencode-browser-plugin/scripts/diagnose-mcp.mjs",
  "skills/opencode-browser-plugin/references/recovery.md",
  "skills/opencode-browser-plugin/agents/openai.yaml",
];
for (const relative of required) if (!fs.existsSync(path.join(root, relative))) throw new Error(`Build/package file is missing: ${relative}`);

if (process.platform !== "win32") {
  for (const relative of ["./dist/cli/index.js", "./dist/adapters/mcp/server.js"]) {
    const mode = fs.statSync(path.join(root, relative)).mode;
    if ((mode & 0o111) === 0) throw new Error(`Bin target is not executable: ${relative}`);
  }
}

const agent = createBrowserAgent();
try {
  const tools = agent.tools("mcp");
  if (tools.length !== 4) throw new Error(`Expected four core tools, found ${tools.length}`);
  console.log(JSON.stringify({ ok: true, coreTools: tools.map((tool) => tool.name) }, null, 2));
} finally {
  agent.close();
}
