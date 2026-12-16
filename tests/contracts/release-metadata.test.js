import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { syncReleaseMetadata } from "../../scripts/sync-release-metadata.mjs";

test("release metadata follows package.json, preserves plugin fields and rejects drift without writing in CI", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-metadata-"));
  try {
    fs.mkdirSync(path.join(root, ".codex-plugin"));
    const pkg = { name: "fixture", mcpName: "io.github.Owner/fixture", version: "1.10.2" };
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(pkg));
    const registry = path.join(root, "server.json");
    const server = { name: pkg.mcpName, version: "1.10.1", packages: [
      { registryType: "npm", identifier: pkg.name, version: "1.10.1", transport: { type: "stdio" } },
    ] };
    fs.writeFileSync(registry, JSON.stringify(server));
    const file = path.join(root, ".codex-plugin/plugin.json");
    const initial = JSON.stringify({ name: "fixture", version: "1.10.1", requires_local_executor: true });
    fs.writeFileSync(file, initial);
    assert.throws(() => syncReleaseMetadata(root, { check: true }), /stale/);
    assert.equal(fs.readFileSync(file, "utf8"), initial);
    assert.deepEqual(JSON.parse(fs.readFileSync(registry, "utf8")), server);
    assert.deepEqual(syncReleaseMetadata(root), { version: "1.10.2", changed: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { name: "fixture", version: "1.10.2", requires_local_executor: true });
    assert.deepEqual(syncReleaseMetadata(root, { check: true }), { version: "1.10.2", changed: false });
    const synced = JSON.parse(fs.readFileSync(registry, "utf8"));
    assert.equal(synced.version, pkg.version);
    assert.equal(synced.packages[0].version, pkg.version);
    server.version = pkg.version;
    fs.writeFileSync(registry, JSON.stringify(server));
    assert.throws(() => syncReleaseMetadata(root, { check: true }), /stale/);
    syncReleaseMetadata(root);
    server.packages[0].version = pkg.version;
    assert.deepEqual(JSON.parse(fs.readFileSync(registry, "utf8")), server);
    fs.writeFileSync(registry, JSON.stringify({ ...server, name: server.name.toLowerCase() }));
    assert.throws(() => syncReleaseMetadata(root), /does not match/);
  } finally {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^release-metadata-/);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
