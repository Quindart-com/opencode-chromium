import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ownedRoots = new Set();

export function createMemoryRoot() {
  const base = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(base, "open-code-memory-test-"));
  ownedRoots.add(root);
  return root;
}

export function removeMemoryRoot(root) {
  assert.ok(ownedRoots.has(root), "Only delete a temporary directory created by the memory fixture");
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 });
  ownedRoots.delete(root);
}
