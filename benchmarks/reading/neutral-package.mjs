import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const publishedBaselineIntegrity = "sha512-numASLq5D8LcKEJtuA4AEK4lLocGDbliw9m0hxilfqSOXrEmJ29oMMYUqTdOqN8GJ9Px+dQYjT2uAxa7TlG7zg==";

export function verifyPackage(archive, root, integrity) {
  const bytes = fs.readFileSync(archive);
  assert.equal("sha512-" + createHash("sha512").update(bytes).digest("base64"), integrity, "Package integrity changed");
  const options = { encoding: "utf8", windowsHide: true, maxBuffer: 8 * 1024 * 1024 };
  const list = (...args) => execFileSync("tar", args, options).trimEnd().split(/\r?\n/);
  const members = list("-tzf", archive);
  assert(members.every(name => /^package(?:\/|$)/.test(name) && !/[\\:]/.test(name) && !name.includes("\0") && !name.split("/").includes("..")));
  assert(list("-tvzf", archive).every(line => /^[-d]/.test(line)), "Expected only ordinary package files and directories");
  const files = members.filter(name => name !== "package" && !name.endsWith("/"));
  assert.equal(new Set(files).size, files.length);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "neutral-benchmark-package-"));
  try {
    execFileSync("tar", ["-xzf", archive, "-C", tmp], options);
    for (const member of files) {
      const installed = path.join(root, member.slice("package/".length));
      assert(fs.readFileSync(path.join(tmp, member)).equals(fs.readFileSync(installed)), "Installed member differs: " + member);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
  return { integrity, sha256: createHash("sha256").update(bytes).digest("hex"), files: files.length };
}
