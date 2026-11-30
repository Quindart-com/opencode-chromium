import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Use the installed OpenCode v2 client with a separate config, data store and
// loopback server. Its MCP status proves that a real client opened the launcher.
export async function verifyOpenCodeConnection(executable, launcher, runtimeEnv) {
  const dir = await mkdtemp(join(tmpdir(), "release-opencode-"));
  const password = randomBytes(32).toString("hex");
  const env = { ...runtimeEnv, OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: password,
    XDG_DATA_HOME: join(dir, "data"), XDG_STATE_HOME: join(dir, "state"), XDG_CONFIG_HOME: join(dir, "config"), XDG_CACHE_HOME: join(dir, "cache") };
  for (const key of ["OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG_DIR"]) delete env[key];
  let child, closed, base;
  const api = (method, route, body) => fetch(base + route, {
    method, signal: AbortSignal.timeout(20000),
    headers: { Authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64"), "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const route = "/api/experimental/mcp/release-acceptance";
  try {
    const version = execFileSync(executable, ["--version"], { cwd: dir, env, windowsHide: true, encoding: "utf8", timeout: 10000 }).trim();
    assert.match(version, /\bv?2\.\d+\.\d+/);
    child = spawn(executable, ["serve", "--hostname", "127.0.0.1", "--port", "0"], { cwd: dir, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    closed = new Promise(resolve => child.once("close", resolve));
    let startup = "", spawnError;
    child.on("error", error => { spawnError = error; });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", data => {
      startup = (startup + data).slice(-4096);
      base ??= startup.match(/http:\/\/127\.0\.0\.1:\d+\b/)?.[0];
    });
    const deadline = Date.now() + 15000;
    while (!base && !spawnError && child.exitCode === null && Date.now() < deadline) await delay(100);
    assert.ok(base && !spawnError, "OpenCode did not open its private server");
    assert.ok((await api("PUT", route, { config: { type: "local", command: [process.execPath, launcher] } })).ok);
    assert.ok((await api("POST", route + "/connect")).ok);
    const status = await api("GET", "/api/mcp");
    assert.ok(status.ok);
    const connection = (await status.json()).data.find(server => server.name === "release-acceptance");
    assert.equal(connection?.status?.status, "connected");
    return { version, status: "connected" };
  } finally {
    if (base) await api("POST", route + "/disconnect").catch(() => {});
    if (child && child.exitCode === null) child.kill();
    if (closed) await closed;
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
}
