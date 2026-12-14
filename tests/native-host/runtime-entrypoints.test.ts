import { test,expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

function linkedInstall() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-entrypoints-"));
  const alias = path.join(root, "linked-install");
  fs.symlinkSync(process.cwd(), alias, process.platform === "win32" ? "junction" : "dir");
  return { root, alias, close() {
    if (!fs.lstatSync(alias).isSymbolicLink()) throw new Error("Unexpected fixture link");
    fs.rmSync(root, { recursive: true, force: true });
  } };
}

test("packaged MCP help starts through a linked installation directory", async () => {
  const fixture = linkedInstall();
  try {
    const { stdout } = await promisify(execFile)("node", [path.join(fixture.alias, "dist/adapters/mcp/server.js"), "--help"], { encoding: "utf8", timeout: 15000, windowsHide: true });
    expect(stdout).toContain("Usage: opencode-chromium-mcp");
  } finally { fixture.close(); }
}, 16000);
