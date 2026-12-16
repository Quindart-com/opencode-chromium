import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Keep both distribution manifests tied to the published npm package. */
export function syncReleaseMetadata(root, { check = false } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(pkg.version ?? "")) throw new Error("Invalid package version");
  const file = path.join(root, ".codex-plugin/plugin.json");
  const plugin = JSON.parse(fs.readFileSync(file, "utf8"));
  const registryFile = path.join(root, "server.json");
  const server = JSON.parse(fs.readFileSync(registryFile, "utf8"));
  const npm = server.packages.filter(p => p.registryType === "npm" && p.identifier === pkg.name);
  if (npm.length !== 1 || !pkg.mcpName || server.name !== pkg.mcpName) {
    throw new Error("MCP Registry name or npm package identifier does not match package.json");
  }
  const updates = [];
  if (plugin.version !== pkg.version) updates.push([file, plugin]);
  if (server.version !== pkg.version || npm[0].version !== pkg.version) {
    npm[0].version = pkg.version;
    updates.push([registryFile, server]);
  }
  if (check && updates.length) throw new Error("Release metadata is stale. Run npm run version to sync it from package.json.");
  for (const [target, manifest] of updates) {
    manifest.version = pkg.version;
    fs.writeFileSync(target, JSON.stringify(manifest, null, 2) + "\n");
  }
  return { version: pkg.version, changed: updates.length > 0 };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  console.log(JSON.stringify(syncReleaseMetadata(root, { check: process.argv.includes("--check") })));
}
