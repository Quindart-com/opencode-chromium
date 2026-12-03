import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { BrowserHostRpcError, browserRequest, chooseBrowserProfile, closeBrowserClients, listBrowserProfiles, validateJsonRpcResponse } from "../../src/browser/client.ts";
import { FrameDecoder, writeFrame } from "../../src/shared/node-framing.ts";
import { writeProfileRegistration } from "../../src/shared/profile-registry.ts";
import { selectProfile } from "../../src/core/profiles.ts";

test("validates successful JSON-RPC responses", () => {
  const result = validateJsonRpcResponse({ jsonrpc: "2.0", id: 1, result: { ok: true } }, 1, "ping");

  assert.deepEqual(result, { ok: true });
});

test("ignores responses for other request ids", () => {
  const result = validateJsonRpcResponse({ jsonrpc: "2.0", id: 2, result: { ok: true } }, 1, "ping");

  assert.equal(result, null);
});

test("rejects invalid successless responses", () => {
  assert.throws(
    () => validateJsonRpcResponse({ jsonrpc: "2.0", id: 1 }, 1, "ping"),
    /exactly one of result or error/,
  );
});

test("preserves JSON-RPC error details", () => {
  assert.throws(
    () => validateJsonRpcResponse({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "boom", data: { tabId: 1 } } }, 1, "ping"),
    (error) => error instanceof BrowserHostRpcError && error.code === -32000 && error.data.tabId === 1,
  );
});

test("chooses the only connected browser profile by default", () => {
  assert.deepEqual(chooseBrowserProfile([{ profileId: "profile-a" }]), { profileId: "profile-a" });
});

test("requires explicit selection when multiple browser profiles are connected", () => {
  assert.throws(
    () => chooseBrowserProfile([{ profileId: "profile-a" }, { profileId: "profile-b" }]),
    /Multiple browser profiles/,
  );
});

test("auto-discovered Ladybird preserves the only connected extension as the default", () => {
  const ladybird = { profileId: "ladybird", profileLabel: "Ladybird (Experimental)", experimental: true };
  const work = { profileId: "work" }, home = { profileId: "home" };
  for (const select of [chooseBrowserProfile, selectProfile]) {
    assert.equal(select([ladybird, work]), work);
    assert.equal(select([work, ladybird], "ladybird"), ladybird);
    assert.equal(select([ladybird]), ladybird);
    assert.throws(() => select([ladybird, work, home]), { code: "PROFILE_SELECTION_REQUIRED" });
  }
  assert.equal(selectProfile([work, ladybird], ladybird.profileLabel), ladybird);
});

test("does not fall back when a selected browser profile is disconnected", () => {
  assert.throws(
    () => chooseBrowserProfile([{ profileId: "profile-a" }], "profile-b"),
    /Browser profile is not connected: profile-b/,
  );
});

function testIpcPath(name) {
  if (process.platform === "win32") return `\\\\.\\pipe\\opencode-browser-test-${process.pid}-${name}`;
  return path.join(os.tmpdir(), `opencode-browser-test-${process.pid}-${name}.sock`);
}

function createFakeProfileHost({ profileId, profileLabel, respondToStatus = true, ignoredStatusRequests = 0 }) {
  const ipcPath = testIpcPath(profileId);
  let connections = 0;
  let statusRequests = 0;
  if (process.platform !== "win32") fs.rmSync(ipcPath, { force: true });

  const server = net.createServer((socket) => {
    connections += 1;
    const decoder = new FrameDecoder({
      onMessage: (message) => {
        if (message.method === "host.status") {
          statusRequests++;
          if (!respondToStatus || statusRequests <= ignoredStatusRequests) return;
          void writeFrame(socket, {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              connected: true,
              ipcClients: 1,
              startedAt: "2026-01-01T00:00:00.000Z",
              profile: { profileId, profileLabel, browserName: "Chromium", ipcPath },
            },
          });
          return;
        }

        void writeFrame(socket, { jsonrpc: "2.0", id: message.id, result: { method: message.method, profileId } });
      },
    });
    socket.on("data", (chunk) => decoder.push(chunk));
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(ipcPath, () => {
      writeProfileRegistration({
        profileId,
        profileLabel,
        browserName: "Chromium",
        ipcPath,
        startedAt: "2026-01-01T00:00:00.000Z",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
      });
      resolve({
        ipcPath,
        get connections() { return connections; },
        get statusRequests() { return statusRequests; },
        close: () => new Promise((done) => server.close(() => {
          if (process.platform !== "win32") fs.rmSync(ipcPath, { force: true });
          done();
        })),
      });
    });
  });
}

test("discovers and routes to live browser profile hosts", async () => {
  const previousRegistry = process.env.OPENCODE_BROWSER_PROFILE_REGISTRY_DIR;
  const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-browser-registry-test-"));
  process.env.OPENCODE_BROWSER_PROFILE_REGISTRY_DIR = registryDir;
  const host = await createFakeProfileHost({ profileId: "profile-a", profileLabel: "work" });

  try {
    const profiles = await listBrowserProfiles();
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0].profileId, "profile-a");
    assert.equal(profiles[0].profileLabel, "work");
    assert.equal(Object.hasOwn(profiles[0], "ipcPath"), false);

    const result = await browserRequest("ping", { profile_id: "profile-a" });
    assert.deepEqual(result, { method: "ping", profileId: "profile-a" });
    assert.equal(host.connections, 1, "profile status and action should reuse one IPC connection");
  } finally {
    closeBrowserClients();
    await host.close();
    fs.rmSync(registryDir, { recursive: true, force: true });
    if (previousRegistry === undefined) delete process.env.OPENCODE_BROWSER_PROFILE_REGISTRY_DIR;
    else process.env.OPENCODE_BROWSER_PROFILE_REGISTRY_DIR = previousRegistry;
  }
});

test("an unresponsive registered host gives recovery guidance instead of no browser profile", async () => {
  const previousRegistry = process.env.OPENCODE_BROWSER_PROFILE_REGISTRY_DIR;
  const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-probe-timeout-"));
  process.env.OPENCODE_BROWSER_PROFILE_REGISTRY_DIR = registryDir;
  const host = await createFakeProfileHost({ profileId: "slow-profile", profileLabel: "test", respondToStatus: false });
  try {
    await assert.rejects(listBrowserProfiles({ fresh: true, timeoutMs: 20 }), error => {
      assert.equal(error.code, "BROWSER_HOST_UNRESPONSIVE");
      assert.match(error.message, /doctor --repair-runtime/);
      assert.equal(error.uncertain, false);
      return true;
    });
    assert.equal(host.statusRequests, 1, "an explicit probe budget must not be expanded by a retry");
  } finally {
    closeBrowserClients(); await host.close(); fs.rmSync(registryDir, { recursive: true, force: true });
    if (previousRegistry === undefined) delete process.env.OPENCODE_BROWSER_PROFILE_REGISTRY_DIR;
    else process.env.OPENCODE_BROWSER_PROFILE_REGISTRY_DIR = previousRegistry;
  }
});

test("a missed default status probe gets one bounded read-only retry", async () => {
  const previousRegistry = process.env.OPENCODE_BROWSER_PROFILE_REGISTRY_DIR;
  const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-probe-retry-"));
  process.env.OPENCODE_BROWSER_PROFILE_REGISTRY_DIR = registryDir;
  const host = await createFakeProfileHost({ profileId: "busy-profile", profileLabel: "test", ignoredStatusRequests: 1 });
  try {
    const profiles = await listBrowserProfiles({ fresh: true });
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0].profileId, "busy-profile");
    assert.equal(host.statusRequests, 2);
    assert.equal(host.connections, 1, "the retry should reuse the live host connection");
  } finally {
    closeBrowserClients(); await host.close(); fs.rmSync(registryDir, { recursive: true, force: true });
    if (previousRegistry === undefined) delete process.env.OPENCODE_BROWSER_PROFILE_REGISTRY_DIR;
    else process.env.OPENCODE_BROWSER_PROFILE_REGISTRY_DIR = previousRegistry;
  }
});
